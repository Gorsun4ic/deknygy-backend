import { type IBookInfo } from 'src/modules/common/interfaces/api/book.info';
import { type IBookGroup } from '../../interfaces/book.group';
import { type TempMap } from '../../interfaces/temp.map.type';
import { cleanEbookIndicator } from 'src/modules/common/utils/cleanEbookTitle';
import { normalizeString } from '../../utils/normalizeString';
import { normalizeIsbn } from '../../utils/isbn.util';
import {
  normalizeUkrainianApostrophes,
  phoneticSimilarity,
  toPhoneticKey,
} from '../../utils/phonetic.util';
import { normalizeAuthorText } from '../../catalog/author-catalog.service';
import { getKeys } from '../../utils/getKeys';
import { getGroupLength } from '../../utils/getGroupLength';
import { mergeGroups } from './mergeGroups';

const IGNORED_AUTHORS = new Set([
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

// Matches explicit book/volume numbering: "Книга 1", "Кн. 2", "Том 3", "Частина 1", "Book 2", "Vol. 1", "#2"
const EXPLICIT_BOOK_NUMBER_REGEX =
  /(?:^|[\s.,:;(\[-])(?:книга|кн\.?|том|т\.?|частина|ч\.?|book|vol(?:ume)?\.?|part)\s*(?:№|#)?\s*(\d{1,3})(?=$|[\s.,:;)\]-])/giu;
const HASH_BOOK_NUMBER_REGEX =
  /(?:^|[\s.,:;(\[-])#\s*(\d{1,3})(?=$|[\s.,:;)\]-])/gu;

const LEADING_ENGLISH_ARTICLE_REGEX = /^(?:the|a|an)\s+/i;

export interface ParsedDedupTitle {
  rawTitle: string;
  bookNumber: number | null;
  dedupCoreTitle: string;
  fullNormalizedTitle: string;
}

/**
 * Extracts an explicit volume/book number (e.g. "Книга 1", "Том 2", "Book 1", "#2") from a raw or normalized title.
 */
export function extractExplicitBookNumber(
  title: string | null | undefined,
): number | null {
  if (!title) return null;
  const cleaned = normalizeUkrainianApostrophes(title);

  let found: number | null = null;
  EXPLICIT_BOOK_NUMBER_REGEX.lastIndex = 0;
  let match = EXPLICIT_BOOK_NUMBER_REGEX.exec(cleaned);
  while (match !== null) {
    const parsed = Number.parseInt(match[1], 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      found = parsed;
    }
    match = EXPLICIT_BOOK_NUMBER_REGEX.exec(cleaned);
  }

  if (found !== null) {
    return found;
  }

  HASH_BOOK_NUMBER_REGEX.lastIndex = 0;
  match = HASH_BOOK_NUMBER_REGEX.exec(cleaned);
  while (match !== null) {
    const parsed = Number.parseInt(match[1], 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      found = parsed;
    }
    match = HASH_BOOK_NUMBER_REGEX.exec(cleaned);
  }

  return found;
}

/**
 * Parses a raw book title into its optional explicit book number and normalized dedup core title
 * (with leading English articles "the ", "a ", "an " stripped for deduplication only).
 */
export function parseBookTitleForDedup(rawTitle: string): ParsedDedupTitle {
  const cleanedEbook = cleanEbookIndicator(rawTitle || '')
    .replace(/\s+/g, ' ')
    .trim();
  const bookNumber = extractExplicitBookNumber(cleanedEbook);

  let withoutBookNum = cleanedEbook
    .replace(EXPLICIT_BOOK_NUMBER_REGEX, ' ')
    .replace(HASH_BOOK_NUMBER_REGEX, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip leading English articles ("the ", "a ", "an ") for dedup key normalization
  withoutBookNum = withoutBookNum
    .replace(LEADING_ENGLISH_ARTICLE_REGEX, '')
    .trim();

  const dedupCoreTitle = normalizeString(withoutBookNum);
  const fullNormalizedTitle = normalizeString(
    cleanedEbook.replace(LEADING_ENGLISH_ARTICLE_REGEX, '').trim(),
  );

  return {
    rawTitle: cleanedEbook,
    bookNumber,
    dedupCoreTitle,
    fullNormalizedTitle,
  };
}

/**
 * Splits a multi-author string on ",", ";", "&", "та", "and", "/" into clean individual author names.
 */
export function splitAuthorNames(
  rawAuthor: string | null | undefined,
): string[] {
  if (!rawAuthor || typeof rawAuthor !== 'string') {
    return [];
  }

  return rawAuthor
    .split(/[,;&/]|\s+(?:та|and)\s+/iu)
    .map((part) =>
      normalizeUkrainianApostrophes(part).replace(/\s+/g, ' ').trim(),
    )
    .filter((part) => {
      if (!part) return false;
      const lower = part.toLowerCase();
      return !IGNORED_AUTHORS.has(lower);
    });
}

/**
 * Author-oriented phonetic key that extends toPhoneticKey() with cross-script consonant
 * equivalences common in translated author names (e.g., hard Latin "c" -> "k" for
 * "Leonora Carrington" <-> "Леонора Каррінгтон", "dzh"/"j" folding for "Joshua" <-> "Джошуа").
 */
export function toAuthorPhoneticKey(author: string): string {
  const base = toPhoneticKey(author);
  if (!base) return '';

  return base
    .replace(/dzh/g, 'zh')
    .replace(/j/g, 'zh')
    .replace(/c(?=[aouklr]|$|\s)/g, 'k')
    .replace(/([a-z])\1+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizedLevenshteinSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const m = a.length;
  const n = b.length;
  const maxLen = Math.max(m, n);
  if (maxLen === 0) return 1;

  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i += 1) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const temp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = temp;
    }
  }
  return 1 - dp[n] / maxLen;
}

function tokenPhoneticSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  return Math.max(
    phoneticSimilarity(a, b),
    normalizedLevenshteinSimilarity(a, b),
  );
}

/**
 * Checks whether two single author strings refer to the same person via:
 * 1. Exact normalized match
 * 2. Local Author / AuthorAlias canonical ID resolution (when provided)
 * 3. Cross-script phonetic equivalence & surname + first-name initial/phonetic similarity
 *    (e.g. "Леонора Каррінгтон" <-> "Leonora Carrington", "Кора Рейлі" <-> "Кора Райлі").
 */
export function areSingleAuthorsEquivalent(
  authorA: string,
  authorB: string,
  authorAliasMap?: Map<string, number>,
): boolean {
  const normA = normalizeString(authorA);
  const normB = normalizeString(authorB);
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  if (authorAliasMap && authorAliasMap.size > 0) {
    const idA =
      authorAliasMap.get(normalizeAuthorText(authorA)) ??
      authorAliasMap.get(toPhoneticKey(authorA));
    const idB =
      authorAliasMap.get(normalizeAuthorText(authorB)) ??
      authorAliasMap.get(toPhoneticKey(authorB));
    if (idA !== undefined && idB !== undefined && idA === idB) {
      return true;
    }
  }

  const phonA = toAuthorPhoneticKey(authorA);
  const phonB = toAuthorPhoneticKey(authorB);
  if (!phonA || !phonB) return false;
  if (phonA === phonB) return true;

  const tokensA = phonA.split(/\s+/).filter(Boolean);
  const tokensB = phonB.split(/\s+/).filter(Boolean);
  if (tokensA.length === 0 || tokensB.length === 0) return false;

  // Exact same set of tokens in reversed order (e.g. "Робінсон Джошуа" vs "Джошуа Робінсон")
  if (
    tokensA.length === tokensB.length &&
    [...tokensA].sort().join(' ') === [...tokensB].sort().join(' ')
  ) {
    return true;
  }

  // Single-token author (surname-only) vs multi-token author
  if (tokensA.length === 1 || tokensB.length === 1) {
    const single = tokensA.length === 1 ? tokensA[0] : tokensB[0];
    const multi = tokensA.length === 1 ? tokensB : tokensA;
    if (single.length < 4) return false;
    return multi.some(
      (tok) => tok.length >= 4 && tokenPhoneticSimilarity(single, tok) >= 0.85,
    );
  }

  // Multi-token names: identify best-matching surname token + check first-name/initial compatibility
  // Handle both "First Last" and "Last First" (and "Last F." / "F. Last")
  const checkOrderedPair = (
    firstA: string,
    lastA: string,
    firstB: string,
    lastB: string,
  ): boolean => {
    if (lastA.length < 3 || lastB.length < 3) return false;
    const surnameSim = tokenPhoneticSimilarity(lastA, lastB);
    if (surnameSim < 0.8) return false;

    const initialMatches = firstA[0] === firstB[0];
    const isInitialToken = firstA.length === 1 || firstB.length === 1;
    if (isInitialToken) {
      return initialMatches && surnameSim >= 0.85;
    }

    const firstSim = tokenPhoneticSimilarity(firstA, firstB);
    const combinedSim = Math.max(
      phoneticSimilarity(`${firstA} ${lastA}`, `${firstB} ${lastB}`),
      normalizedLevenshteinSimilarity(
        `${firstA} ${lastA}`,
        `${firstB} ${lastB}`,
      ),
    );

    // Require strong overall similarity (>= 0.85) + compatible first name/initial
    if (surnameSim >= 0.85 && (firstSim >= 0.75 || initialMatches)) {
      return firstSim >= 0.75 || combinedSim >= 0.85;
    }

    return firstSim >= 0.85 && surnameSim >= 0.8 && combinedSim >= 0.85;
  };

  const firstA = tokensA[0];
  const lastA = tokensA[tokensA.length - 1];
  const firstB = tokensB[0];
  const lastB = tokensB[tokensB.length - 1];

  return (
    checkOrderedPair(firstA, lastA, firstB, lastB) ||
    checkOrderedPair(firstA, lastA, lastB, firstB) ||
    checkOrderedPair(lastA, firstA, firstB, lastB)
  );
}

/**
 * Two author lists match if at least one author from list A matches at least one author from list B.
 */
export function areAuthorListsEquivalent(
  authorsA: string[],
  authorsB: string[],
  authorAliasMap?: Map<string, number>,
): boolean {
  if (authorsA.length === 0 || authorsB.length === 0) {
    return false;
  }
  for (const a of authorsA) {
    for (const b of authorsB) {
      if (areSingleAuthorsEquivalent(a, b, authorAliasMap)) {
        return true;
      }
    }
  }
  return false;
}

function containsWholePhrase(haystack: string, needle: string): boolean {
  if (!haystack || !needle) return false;
  return ` ${haystack} `.includes(` ${needle} `);
}

function collectGroupOffers(group: IBookGroup): IBookInfo[] {
  return [
    ...(group.formats[1] || []),
    ...(group.formats[2] || []),
    ...(group.formats[3] || []),
  ];
}

function collectGroupMetadata(group: IBookGroup, fallbackKey: string) {
  const offers = collectGroupOffers(group);
  const isbns = new Set<string>();
  const authors = new Set<string>();
  const titles = new Set<string>();

  for (const offer of offers) {
    const cleanIsbn = normalizeIsbn(offer.isbn);
    if (cleanIsbn) isbns.add(cleanIsbn);
    if (offer.title?.trim()) titles.add(offer.title.trim());
    for (const author of splitAuthorNames(offer.author)) {
      authors.add(author);
    }
  }

  for (const variant of group.variants.keys()) {
    if (variant?.trim()) titles.add(variant.trim());
  }

  if (titles.size === 0) {
    const [keyTitle] = fallbackKey.split('___');
    if (keyTitle && keyTitle !== 'no_title') {
      titles.add(keyTitle);
    }
  }

  const parsedTitles = Array.from(titles).map(parseBookTitleForDedup);
  const explicitNumbers = new Set(
    parsedTitles
      .map((p) => p.bookNumber)
      .filter((n): n is number => n !== null),
  );

  // Representative parsed title: prefer shortest non-empty core title if multiple exist
  const representative =
    [...parsedTitles].sort(
      (a, b) => a.dedupCoreTitle.length - b.dedupCoreTitle.length,
    )[0] ?? parseBookTitleForDedup('');

  return {
    offers,
    isbns,
    authors: Array.from(authors),
    parsedTitles,
    explicitNumbers,
    representative,
  };
}

/**
 * Evaluates whether two book groups represent the same book using strict, deterministic rules:
 * 1. Shared valid ISBN -> merge.
 * 2. Hard guard: conflicting explicit book numbers (e.g. Книга 1 vs Книга 2) -> NEVER merge.
 * 3. Author equivalence via exact, alias, cross-script phonetic, or shared co-author.
 * 4. Title rules:
 *    - Identical dedup core title (leading "the/a/an" stripped) with same book number OR safe Book-1 merge ("Анафема. Книга 1" <-> "Анафема").
 *    - Same explicit book number + shorter core title is a whole phrase inside the longer series-wrapped title.
 *    - Compilations without matching book numbers and substantial extra text are NOT merged.
 */
export function shouldMergeBookGroups(
  groupA: IBookGroup,
  keyA: string,
  groupB: IBookGroup,
  keyB: string,
  authorAliasMap?: Map<string, number>,
): boolean {
  const metaA = collectGroupMetadata(groupA, keyA);
  const metaB = collectGroupMetadata(groupB, keyB);

  // 1. Shared valid ISBN -> always merge
  for (const isbn of metaA.isbns) {
    if (metaB.isbns.has(isbn)) {
      return true;
    }
  }

  // 2. Hard rule: NEVER merge books with conflicting explicit book numbers (e.g. Книга 1 vs Книга 2)
  if (metaA.explicitNumbers.size > 0 && metaB.explicitNumbers.size > 0) {
    const hasSharedBookNumber = Array.from(metaA.explicitNumbers).some((n) =>
      metaB.explicitNumbers.has(n),
    );
    if (!hasSharedBookNumber) {
      return false;
    }
  }

  // 3. Author check
  const hasAuthorsA = metaA.authors.length > 0;
  const hasAuthorsB = metaB.authors.length > 0;
  const authorsMatch =
    hasAuthorsA && hasAuthorsB
      ? areAuthorListsEquivalent(metaA.authors, metaB.authors, authorAliasMap)
      : false;

  // If both groups have authors and they don't match, never merge
  if (hasAuthorsA && hasAuthorsB && !authorsMatch) {
    return false;
  }

  // Compare parsed titles between groups
  for (const tA of metaA.parsedTitles) {
    for (const tB of metaB.parsedTitles) {
      if (!tA.dedupCoreTitle || !tB.dedupCoreTitle) continue;

      const numA = tA.bookNumber;
      const numB = tB.bookNumber;
      if (numA !== null && numB !== null && numA !== numB) {
        continue;
      }

      // Rule A: Exact normalized dedup core title (handles leading "The/A/An" + bilingual/co-author)
      if (tA.dedupCoreTitle === tB.dedupCoreTitle) {
        // Same book number (including both null)
        if (numA === numB) {
          return true;
        }
        // Safe Merge A: "Анафема. Книга 1" <-> "Анафема" (only when explicit number is 1 and authors match or one is missing)
        if (
          (numA === 1 && numB === null) ||
          (numB === 1 && numA === null)
        ) {
          return authorsMatch || !hasAuthorsA || !hasAuthorsB;
        }
      }

      // Rule B: Series wrapper around identical book title + SAME explicit book number
      // Requires matching authors and matching explicit book number (e.g. both Книга 1 or both Книга 2)
      if (authorsMatch && numA !== null && numB !== null && numA === numB) {
        const shorter =
          tA.dedupCoreTitle.length <= tB.dedupCoreTitle.length
            ? tA.dedupCoreTitle
            : tB.dedupCoreTitle;
        const longer =
          tA.dedupCoreTitle.length <= tB.dedupCoreTitle.length
            ? tB.dedupCoreTitle
            : tA.dedupCoreTitle;

        if (shorter.length >= 4 && containsWholePhrase(longer, shorter)) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Chooses which group key should be the merge destination (preferring ISBN-backed,
 * author-anchored, cleaner canonical groups with more offers).
 */
function pickMergeWinner(
  keyA: string,
  groupA: IBookGroup,
  keyB: string,
  groupB: IBookGroup,
): [string, string] {
  const metaA = collectGroupMetadata(groupA, keyA);
  const metaB = collectGroupMetadata(groupB, keyB);

  const hasIsbnA = metaA.isbns.size > 0 ? 1 : 0;
  const hasIsbnB = metaB.isbns.size > 0 ? 1 : 0;
  if (hasIsbnA !== hasIsbnB) {
    return hasIsbnA > hasIsbnB ? [keyB, keyA] : [keyA, keyB];
  }

  const hasAuthorA = metaA.authors.length > 0 ? 1 : 0;
  const hasAuthorB = metaB.authors.length > 0 ? 1 : 0;
  if (hasAuthorA !== hasAuthorB) {
    return hasAuthorA > hasAuthorB ? [keyB, keyA] : [keyA, keyB];
  }

  const countA = getGroupLength(groupA);
  const countB = getGroupLength(groupB);
  if (countA !== countB) {
    return countA > countB ? [keyB, keyA] : [keyA, keyB];
  }

  return keyA.length >= keyB.length ? [keyB, keyA] : [keyA, keyB];
}

/**
 * Runs deterministic non-ISBN (and shared-ISBN) smart deduplication merges across TempMap groups.
 */
export function mergeSmartDuplicateGroups(
  tempMap: TempMap,
  authorAliasMap?: Map<string, number>,
): void {
  let mergedAny = true;

  while (mergedAny) {
    mergedAny = false;
    const keys = getKeys(tempMap);

    outer: for (let i = 0; i < keys.length; i += 1) {
      const keyA = keys[i];
      const groupA = tempMap[keyA];
      if (!groupA) continue;

      for (let j = i + 1; j < keys.length; j += 1) {
        const keyB = keys[j];
        const groupB = tempMap[keyB];
        if (!groupB) continue;

        if (
          shouldMergeBookGroups(groupA, keyA, groupB, keyB, authorAliasMap)
        ) {
          const [srcKey, dstKey] = pickMergeWinner(keyA, groupA, keyB, groupB);
          mergeGroups([[srcKey, dstKey]], tempMap);
          mergedAny = true;
          break outer;
        }
      }
    }
  }
}
