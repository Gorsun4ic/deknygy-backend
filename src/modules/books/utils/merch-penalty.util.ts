import { type IBookInfo } from '../../common/interfaces/api/book.info';
import { normalizeUkrainianApostrophes } from './phonetic.util';

/**
 * Stems matching non-book merchandise keywords in Ukrainian (covers singular/plural/cases):
 * розмальовка, розфарбовка, наліпки, стікери, блокнот, щоденник,
 * постер, плакат, закладка, пазл, календар.
 */
const MERCH_KEYWORD_STEMS = [
  'розмальовк',
  'розфарбовк',
  'наліпк',
  'стікер',
  'блокнот',
  'щоденник',
  'постер',
  'плакат',
  'закладк',
  'пазл',
  'календар',
] as const;

const MERCH_PENALTY_SCORE = 0.5;
const MERCH_SIMILARITY_PENALTY = 0.35;
const MERCH_MAX_SIMILARITY = 0.45;

function normalizeForMerchCheck(text: string | null | undefined): string {
  if (!text) return '';
  return normalizeUkrainianApostrophes(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function containsMerchKeyword(text: string | null | undefined): boolean {
  const normalized = normalizeForMerchCheck(text);
  if (!normalized) return false;
  const tokens = normalized.split(' ');
  return tokens.some((token) =>
    MERCH_KEYWORD_STEMS.some((stem) => token.startsWith(stem)),
  );
}

/**
 * Returns true if the user's query explicitly asks for merch / accessories
 * (e.g., "розмальовка гаррі поттер", "щоденник анни франк").
 */
export function queryExplicitlyRequestsMerch(
  query: string | null | undefined,
): boolean {
  return containsMerchKeyword(query);
}

/**
 * Returns true if a book title indicates non-book merchandise (coloring books, stickers, posters, etc.).
 */
export function isMerchTitle(title: string | null | undefined): boolean {
  return containsMerchKeyword(title);
}

/**
 * Applies a ranking penalty to non-book merchandise items (reducing both score and _titleSimilarity)
 * UNLESS the user explicitly included a merch keyword in their query.
 * Keeps real books strictly ranked above coloring books and accessories.
 */
export function applyMerchRankingPenalty(
  books: IBookInfo[],
  userQuery: string | null | undefined,
): IBookInfo[] {
  if (!Array.isArray(books) || books.length === 0) {
    return books;
  }
  if (queryExplicitlyRequestsMerch(userQuery)) {
    return books;
  }

  let anyPenalized = false;
  const adjusted = books.map((book) => {
    if (!isMerchTitle(book.title)) {
      return book;
    }

    anyPenalized = true;
    const currentSim =
      typeof book._titleSimilarity === 'number' ? book._titleSimilarity : 0.5;
    const penalizedSim = Number(
      Math.max(
        0.05,
        Math.min(MERCH_MAX_SIMILARITY, currentSim - MERCH_SIMILARITY_PENALTY),
      ).toFixed(3),
    );

    const record = book as IBookInfo & { score?: number };
    const penalizedScore =
      typeof record.score === 'number'
        ? Math.max(0.05, record.score - MERCH_PENALTY_SCORE)
        : undefined;

    return {
      ...book,
      _titleSimilarity: penalizedSim,
      ...(penalizedScore !== undefined ? { score: penalizedScore } : {}),
    };
  });

  if (!anyPenalized) {
    return adjusted;
  }

  return adjusted.sort((a, b) => {
    const aMerch = isMerchTitle(a.title) ? 1 : 0;
    const bMerch = isMerchTitle(b.title) ? 1 : 0;
    if (aMerch !== bMerch) {
      return aMerch - bMerch;
    }
    const simDiff = (b._titleSimilarity ?? 0) - (a._titleSimilarity ?? 0);
    if (simDiff !== 0) {
      return simDiff;
    }
    const aScore = (a as IBookInfo & { score?: number }).score ?? 0;
    const bScore = (b as IBookInfo & { score?: number }).score ?? 0;
    return bScore - aScore;
  });
}
