import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  normalizeUkrainianApostrophes,
  phoneticSimilarity,
  toPhoneticKey,
} from '../utils/phonetic.util';

export interface ResolvedLocalAuthor {
  authorId?: number;
  author: string;
  matchedAlias: string;
  title: string;
  isAuthorOnly: boolean;
}

export interface ExtractedAuthorRecord {
  canonicalName: string;
  normalizedName: string;
  phoneticKey: string;
  aliases: Array<{
    alias: string;
    normalizedName: string;
    phoneticKey: string;
  }>;
}

interface CandidateSpan {
  phrase: string;
  normalized: string;
  phoneticKey: string;
  startIndex: number;
  endIndex: number;
  tokenCount: number;
  remainingTitle: string;
}

interface TrgmAliasRow {
  alias: string;
  normalizedName: string;
  phoneticKey: string;
  canonicalName: string;
  sim: number;
}

const IGNORED_AUTHOR_VALUES = new Set([
  'невідомий',
  'невідомий автор',
  'без автора',
  'колектив авторів',
  'різні автори',
  'автор невідомий',
  'unknown',
  'various',
  'n/a',
]);

export function normalizeAuthorText(raw: string): string {
  if (!raw) return '';
  const unified = normalizeUkrainianApostrophes(raw);
  const placeholder = '\uE000';
  const protectedApostrophes = unified.replace(
    /(?<=\p{L})'(?=\p{L})/gu,
    placeholder,
  );
  return protectedApostrophes
    .replace(/[^\p{L}\p{N}\s\uE000]+/gu, ' ')
    .replace(/\uE000/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function isInitialToken(token: string): boolean {
  const clean = token.replace(/\.+$/g, '');
  return clean.length <= 2;
}

/**
 * Splits a raw bookstore author string (which may contain multiple comma/semicolon-separated authors)
 * into clean canonical author records plus searchable aliases (full name, reversed order, surname).
 */
export function extractAuthorVariants(
  rawAuthor: string | null | undefined,
): ExtractedAuthorRecord[] {
  if (!rawAuthor || typeof rawAuthor !== 'string') {
    return [];
  }

  const parts = rawAuthor
    .split(/[,;/]|\s+(?:та|and|&)\s+/i)
    .map((part) =>
      normalizeUkrainianApostrophes(part).replace(/\s+/g, ' ').trim(),
    )
    .filter(Boolean);

  const records: ExtractedAuthorRecord[] = [];
  const seenCanonical = new Set<string>();

  for (const part of parts) {
    const normalizedName = normalizeAuthorText(part);
    if (
      !normalizedName ||
      normalizedName.length < 3 ||
      IGNORED_AUTHOR_VALUES.has(normalizedName)
    ) {
      continue;
    }

    const phoneticKey = toPhoneticKey(normalizedName);
    if (!phoneticKey || phoneticKey.length < 3) {
      continue;
    }

    if (seenCanonical.has(normalizedName)) {
      continue;
    }
    seenCanonical.add(normalizedName);

    const aliasMap = new Map<
      string,
      { alias: string; normalizedName: string; phoneticKey: string }
    >();

    const addAlias = (aliasText: string) => {
      const norm = normalizeAuthorText(aliasText);
      const phon = toPhoneticKey(norm);
      if (norm.length >= 3 && phon.length >= 3 && !aliasMap.has(norm)) {
        aliasMap.set(norm, {
          alias: aliasText.trim(),
          normalizedName: norm,
          phoneticKey: phon,
        });
      }
    };

    // 1. Canonical full name
    addAlias(part);

    const tokens = part
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean);

    if (tokens.length === 2) {
      // 2. Reversed name ("Коцюбинський Михайло" <-> "Михайло Коцюбинський")
      addAlias(`${tokens[1]} ${tokens[0]}`);

      // 3. Standalone surname alias
      const [first, second] = tokens;
      if (
        isInitialToken(first) &&
        !isInitialToken(second) &&
        second.length >= 4
      ) {
        addAlias(second);
      } else if (
        isInitialToken(second) &&
        !isInitialToken(first) &&
        first.length >= 4
      ) {
        addAlias(first);
      } else if (second.length >= 4) {
        addAlias(second);
      }
    } else if (tokens.length >= 3) {
      const nonInitials = tokens.filter((t) => !isInitialToken(t));
      const lastNonInitial = nonInitials[nonInitials.length - 1];
      if (lastNonInitial && lastNonInitial.length >= 4) {
        addAlias(lastNonInitial);
      }
      if (nonInitials.length === 2) {
        addAlias(`${nonInitials[0]} ${nonInitials[1]}`);
        addAlias(`${nonInitials[1]} ${nonInitials[0]}`);
      }
    }

    records.push({
      canonicalName: part,
      normalizedName,
      phoneticKey,
      aliases: Array.from(aliasMap.values()),
    });
  }

  return records;
}

@Injectable()
export class AuthorCatalogService {
  private readonly logger = new Logger(AuthorCatalogService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Harvests canonical authors and aliases from scraped books into the local Author catalog,
   * and links BookAuthor join rows when book IDs are provided.
   * Non-fatal by design: DB errors are logged and swallowed so search never fails.
   */
  async harvestAuthorsFromBooks(
    books: Array<{ id?: number; author?: string | null }>,
  ): Promise<number> {
    if (!Array.isArray(books) || books.length === 0) {
      return 0;
    }

    const deduped = new Map<string, ExtractedAuthorRecord>();
    const bookIdsByAuthorNorm = new Map<string, Set<number>>();

    for (const book of books) {
      for (const record of extractAuthorVariants(book.author)) {
        if (!deduped.has(record.normalizedName)) {
          deduped.set(record.normalizedName, record);
        }
        if (typeof book.id === 'number' && book.id > 0) {
          const ids =
            bookIdsByAuthorNorm.get(record.normalizedName) ?? new Set();
          ids.add(book.id);
          bookIdsByAuthorNorm.set(record.normalizedName, ids);
        }
      }
    }

    if (deduped.size === 0) {
      return 0;
    }

    let harvested = 0;

    for (const record of deduped.values()) {
      try {
        // Respect previously merged authors: if this normalizedName already exists as an alias,
        // attach to that canonical author instead of recreating a duplicate author row.
        let authorId: number | null = null;
        if (typeof this.prisma.authorAlias?.findFirst === 'function') {
          const existingAlias = await this.prisma.authorAlias.findFirst({
            where: { normalizedName: record.normalizedName },
            select: { authorId: true },
          });
          if (existingAlias?.authorId) {
            authorId = existingAlias.authorId;
          }
        }

        if (
          authorId === null &&
          typeof this.prisma.author?.findFirst === 'function'
        ) {
          const existingAuthor = await this.prisma.author.findFirst({
            where: { normalizedName: record.normalizedName },
            select: { id: true },
          });
          if (existingAuthor?.id) {
            authorId = existingAuthor.id;
          }
        }

        if (authorId === null) {
          const author = await this.prisma.author.upsert({
            where: { canonicalName: record.canonicalName },
            update: {
              normalizedName: record.normalizedName,
              phoneticKey: record.phoneticKey,
            },
            create: {
              canonicalName: record.canonicalName,
              normalizedName: record.normalizedName,
              phoneticKey: record.phoneticKey,
            },
          });
          authorId = author.id;
        }

        for (const alias of record.aliases) {
          await this.prisma.authorAlias.upsert({
            where: {
              authorId_normalizedName: {
                authorId,
                normalizedName: alias.normalizedName,
              },
            },
            update: {
              alias: alias.alias,
              phoneticKey: alias.phoneticKey,
            },
            create: {
              authorId,
              alias: alias.alias,
              normalizedName: alias.normalizedName,
              phoneticKey: alias.phoneticKey,
            },
          });
        }

        const linkedBookIds = bookIdsByAuthorNorm.get(record.normalizedName);
        if (
          linkedBookIds &&
          linkedBookIds.size > 0 &&
          typeof this.prisma.bookAuthor?.upsert === 'function'
        ) {
          for (const bookId of linkedBookIds) {
            await this.prisma.bookAuthor.upsert({
              where: {
                bookId_authorId: {
                  bookId,
                  authorId,
                },
              },
              update: {},
              create: {
                bookId,
                authorId,
              },
            });
          }
        }

        harvested += 1;
      } catch (error) {
        this.logger.warn(
          `Failed to harvest author "${record.canonicalName}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return harvested;
  }

  /**
   * Builds candidate prefix/suffix token spans from a cleaned query to test against local authors.
   */
  private buildCandidateSpans(cleanedQuery: string): CandidateSpan[] {
    const tokens = cleanedQuery
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean);

    if (tokens.length === 0 || tokens.length > 12) {
      return [];
    }

    const spans: CandidateSpan[] = [];
    const seenSpanKey = new Set<string>();

    const addSpan = (start: number, end: number) => {
      const phrase = tokens.slice(start, end).join(' ');
      const normalized = normalizeAuthorText(phrase);
      const phoneticKey = toPhoneticKey(normalized);
      const tokenCount = end - start;

      // Single-token candidates must be at least 4 chars to prevent false positives on short words
      if (tokenCount === 1 && normalized.length < 4) {
        return;
      }
      if (normalized.length < 3 || phoneticKey.length < 3) {
        return;
      }

      const key = `${start}:${end}`;
      if (seenSpanKey.has(key)) return;
      seenSpanKey.add(key);

      const remainingTokens = [...tokens.slice(0, start), ...tokens.slice(end)];

      spans.push({
        phrase,
        normalized,
        phoneticKey,
        startIndex: start,
        endIndex: end,
        tokenCount,
        remainingTitle: remainingTokens.join(' ').trim(),
      });
    };

    const maxSpan = Math.min(3, tokens.length);
    for (let len = maxSpan; len >= 1; len -= 1) {
      // Prefix span (e.g. "коцюбинський інтермецо" -> "коцюбинський")
      addSpan(0, len);
      // Suffix span (e.g. "інтермецо коцюбинський" -> "коцюбинський")
      if (tokens.length > len) {
        addSpan(tokens.length - len, tokens.length);
      }
    }

    return spans;
  }

  /**
   * Checks if a candidate author's normalized/phonetic name contains a whole token matching the span
   * (e.g. "жадан" -> "сергій жадан", "орвел" -> "джордж орвелл" / "george orwell").
   */
  private matchAuthorByWholeToken(
    span: CandidateSpan,
    authorNormalized: string,
    authorPhonetic: string,
  ): boolean {
    if (
      authorNormalized === span.normalized ||
      authorPhonetic === span.phoneticKey
    ) {
      return true;
    }

    const normTokens = authorNormalized.split(/\s+/).filter(Boolean);
    const phonTokens = authorPhonetic.split(/\s+/).filter(Boolean);

    if (span.tokenCount === 1) {
      if (
        normTokens.includes(span.normalized) ||
        phonTokens.includes(span.phoneticKey)
      ) {
        return true;
      }
      return phonTokens.some(
        (token) =>
          token.length >= 4 &&
          phoneticSimilarity(span.phoneticKey, token) >= 0.8,
      );
    }

    // Multi-token span: every significant token in span must match a token in author
    const spanPhonTokens = span.phoneticKey
      .split(/\s+/)
      .filter((t) => t.length >= 3);
    if (spanPhonTokens.length === 0) {
      return false;
    }
    return spanPhonTokens.every((st) =>
      phonTokens.some((at) => at === st || phoneticSimilarity(st, at) >= 0.8),
    );
  }

  /**
   * Resolves an author from the local Author/AuthorAlias tables (exact + surname token + phonetic + pg_trgm)
   * BEFORE falling back to external providers like Yakaboo.
   */
  async resolveAuthorFromQuery(
    cleanedQuery: string,
  ): Promise<ResolvedLocalAuthor | null> {
    const spans = this.buildCandidateSpans(cleanedQuery);
    if (spans.length === 0) {
      return null;
    }

    // 1. Exact lookup on AuthorAlias normalizedName or phoneticKey
    const normalizedCandidates = [...new Set(spans.map((s) => s.normalized))];
    const phoneticCandidates = [...new Set(spans.map((s) => s.phoneticKey))];

    try {
      const exactMatches = await this.prisma.authorAlias.findMany({
        where: {
          OR: [
            { normalizedName: { in: normalizedCandidates } },
            { phoneticKey: { in: phoneticCandidates } },
          ],
        },
        include: {
          author: true,
        },
        take: 30,
      });

      if (Array.isArray(exactMatches) && exactMatches.length > 0) {
        for (const span of spans) {
          const direct = exactMatches.find(
            (m) =>
              m.normalizedName === span.normalized &&
              Boolean(m.author?.canonicalName),
          );
          if (direct?.author) {
            return {
              authorId: direct.author.id,
              author: direct.author.canonicalName,
              matchedAlias: direct.alias,
              title: span.remainingTitle,
              isAuthorOnly: span.remainingTitle.length === 0,
            };
          }

          const phonetic = exactMatches.find(
            (m) =>
              m.phoneticKey === span.phoneticKey &&
              Boolean(m.author?.canonicalName),
          );
          if (phonetic?.author) {
            return {
              authorId: phonetic.author.id,
              author: phonetic.author.canonicalName,
              matchedAlias: phonetic.alias,
              title: span.remainingTitle,
              isAuthorOnly: span.remainingTitle.length === 0,
            };
          }
        }
      }
    } catch (error) {
      this.logger.warn(
        `Exact local author lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // 2. Direct Author table lookup (full name + individual surname tokens + phonetic key)
    if (typeof this.prisma.author?.findMany === 'function') {
      try {
        const authorOrConditions: Array<Record<string, unknown>> = [
          { normalizedName: { in: normalizedCandidates } },
          { phoneticKey: { in: phoneticCandidates } },
        ];

        for (const span of spans) {
          if (span.normalized.length >= 4) {
            authorOrConditions.push({
              normalizedName: { contains: span.normalized },
            });
          }
          if (span.phoneticKey.length >= 4) {
            authorOrConditions.push({
              phoneticKey: { contains: span.phoneticKey },
            });
          }
        }

        const directAuthors = await this.prisma.author.findMany({
          where: { OR: authorOrConditions },
          take: 30,
        });

        if (Array.isArray(directAuthors) && directAuthors.length > 0) {
          for (const span of spans) {
            const matchedAuthor = directAuthors.find((a) => {
              if (!a?.canonicalName) return false;
              const norm =
                a.normalizedName || normalizeAuthorText(a.canonicalName);
              const phon = a.phoneticKey || toPhoneticKey(a.canonicalName);
              return this.matchAuthorByWholeToken(span, norm, phon);
            });

            if (matchedAuthor) {
              return {
                authorId: matchedAuthor.id,
                author: matchedAuthor.canonicalName,
                matchedAlias: span.phrase,
                title: span.remainingTitle,
                isAuthorOnly: span.remainingTitle.length === 0,
              };
            }
          }
        }
      } catch (error) {
        this.logger.warn(
          `Direct Author table lookup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    // 3. Fuzzy pg_trgm lookup on AuthorAlias and Author (parameterized Prisma.sql)
    const fuzzySpans = spans
      .filter((s) => s.normalized.length >= 4)
      .slice(0, 4);

    for (const span of fuzzySpans) {
      try {
        // 0.60 catches short surname typos like "орвел" vs "орвелл" (trgm=0.625) while JS verification prevents noise
        const minSqlThreshold = span.remainingTitle.length === 0 ? 0.6 : 0.58;
        const minVerifyThreshold =
          span.remainingTitle.length === 0 ? 0.72 : 0.58;

        const rows = await this.prisma.$queryRaw<
          Array<TrgmAliasRow & { authorId?: number }>
        >(Prisma.sql`
          SELECT
            a."id" AS "authorId",
            aa."alias",
            aa."normalizedName",
            aa."phoneticKey",
            a."canonicalName",
            GREATEST(
              similarity(aa."normalizedName", ${span.normalized}),
              similarity(aa."phoneticKey", ${span.phoneticKey})
            ) AS sim
          FROM "AuthorAlias" aa
          INNER JOIN "Author" a ON a."id" = aa."authorId"
          WHERE similarity(aa."normalizedName", ${span.normalized}) >= ${minSqlThreshold}
             OR similarity(aa."phoneticKey", ${span.phoneticKey}) >= ${minSqlThreshold}
          UNION ALL
          SELECT
            a."id" AS "authorId",
            a."canonicalName" AS "alias",
            a."normalizedName",
            a."phoneticKey",
            a."canonicalName",
            GREATEST(
              similarity(a."normalizedName", ${span.normalized}),
              similarity(a."phoneticKey", ${span.phoneticKey})
            ) AS sim
          FROM "Author" a
          WHERE similarity(a."normalizedName", ${span.normalized}) >= ${minSqlThreshold}
             OR similarity(a."phoneticKey", ${span.phoneticKey}) >= ${minSqlThreshold}
          ORDER BY sim DESC
          LIMIT 5
        `);

        if (Array.isArray(rows) && rows.length > 0) {
          for (const candidate of rows) {
            if (!candidate.canonicalName) continue;
            const wholeTokenMatch = this.matchAuthorByWholeToken(
              span,
              candidate.normalizedName ||
                normalizeAuthorText(candidate.canonicalName),
              candidate.phoneticKey || toPhoneticKey(candidate.canonicalName),
            );
            const verifiedSim = Math.max(
              Number(candidate.sim) || 0,
              phoneticSimilarity(span.phrase, candidate.alias),
            );
            if (wholeTokenMatch || verifiedSim >= minVerifyThreshold) {
              return {
                authorId:
                  typeof candidate.authorId === 'number'
                    ? candidate.authorId
                    : undefined,
                author: candidate.canonicalName,
                matchedAlias: candidate.alias,
                title: span.remainingTitle,
                isAuthorOnly: span.remainingTitle.length === 0,
              };
            }
          }
        }
      } catch (error) {
        this.logger.warn(
          `Trigram local author lookup skipped: ${error instanceof Error ? error.message : String(error)}`,
        );
        // If pg_trgm isn't available yet on a local/mock DB, stop retrying raw SQL for remaining spans
        break;
      }
    }

    return null;
  }

  /**
   * Builds a lookup map of normalizedName & phoneticKey -> canonical authorId for a batch of
   * raw author names using a single local AuthorAlias query. Used by deduplication to equate
   * aliases/pseudonyms/bilingual spellings linked to the same Author row.
   */
  async buildAuthorAliasMap(
    rawAuthors: Array<string | null | undefined>,
  ): Promise<Map<string, number>> {
    const aliasMap = new Map<string, number>();
    if (
      !rawAuthors ||
      rawAuthors.length < 2 ||
      typeof this.prisma.authorAlias?.findMany !== 'function'
    ) {
      return aliasMap;
    }

    const normalizedSet = new Set<string>();
    const phoneticSet = new Set<string>();

    for (const raw of rawAuthors) {
      if (!raw || typeof raw !== 'string') continue;
      const parts = raw
        .split(/[,;&/]|\s+(?:та|and)\s+/iu)
        .map((p) => p.trim())
        .filter(Boolean);
      for (const part of parts) {
        const norm = normalizeAuthorText(part);
        const phon = toPhoneticKey(part);
        if (norm.length >= 2) normalizedSet.add(norm);
        if (phon.length >= 3) phoneticSet.add(phon);
      }
    }

    if (normalizedSet.size < 2 && phoneticSet.size < 2) {
      return aliasMap;
    }

    try {
      const matches = await this.prisma.authorAlias.findMany({
        where: {
          OR: [
            ...(normalizedSet.size > 0
              ? [{ normalizedName: { in: Array.from(normalizedSet) } }]
              : []),
            ...(phoneticSet.size > 0
              ? [{ phoneticKey: { in: Array.from(phoneticSet) } }]
              : []),
          ],
        },
        select: {
          authorId: true,
          normalizedName: true,
          phoneticKey: true,
        },
        take: 200,
      });

      if (Array.isArray(matches)) {
        for (const row of matches) {
          if (typeof row?.authorId !== 'number') continue;
          if (row.normalizedName) {
            aliasMap.set(row.normalizedName, row.authorId);
          }
          if (row.phoneticKey) {
            aliasMap.set(row.phoneticKey, row.authorId);
          }
        }
      }
    } catch (error) {
      this.logger.warn(
        `Author alias map lookup skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return aliasMap;
  }
}
