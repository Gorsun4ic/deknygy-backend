import { type IBookInfo } from '../../common/interfaces/api/book.info';
import { uniqifyBooks } from '../lib/unuiqifyBooks';
import { phoneticSimilarity, toPhoneticKey } from './phonetic.util';
import { applyMerchRankingPenalty } from './merch-penalty.util';

/**
 * Additive phonetic/transliteration matcher used as a fallback when standard
 * same-script fuzzy matching returns 0 results (e.g., "інтермецо" vs "Intermezzo",
 * or "гарі потер" vs "Гаррі Поттер").
 * Does NOT modify or replace existing fuzzyMatching / scoreBooks behavior.
 */
export function matchBooksPhonetically(
  queryTitle: string,
  booksInput: IBookInfo[] | IBookInfo[][],
  author?: string,
): IBookInfo[] {
  const queryPhonetic = toPhoneticKey(queryTitle);
  if (queryPhonetic.length < 3) {
    return [];
  }

  const authorPhonetic = author ? toPhoneticKey(author) : '';
  const authorTokens = authorPhonetic
    .split(/\s+/)
    .filter((token) => token.length >= 3);

  const flatBooks: IBookInfo[] = [];
  for (const item of booksInput) {
    if (Array.isArray(item)) {
      flatBooks.push(...item);
    } else if (item && typeof item === 'object') {
      flatBooks.push(item);
    }
  }

  const shortStopParticles = new Set(['a', 'v', 'u', 'i', 'z', 'ta']);
  const queryTokens = queryPhonetic
    .split(/\s+/)
    .filter((token) => token.length >= 2);
  const substantiveQueryTokens = queryTokens.filter(
    (token) => token.length >= 3 && !shortStopParticles.has(token),
  );
  const effectiveTokens =
    substantiveQueryTokens.length >= 3 ? substantiveQueryTokens : queryTokens;

  const scored: Array<{ book: IBookInfo; score: number }> = [];

  for (const book of flatBooks) {
    if (!book?.title) continue;
    const titlePhonetic = toPhoneticKey(book.title);
    if (!titlePhonetic) continue;

    let titleScore = phoneticSimilarity(queryTitle, book.title);

    if (titlePhonetic === queryPhonetic) {
      titleScore = 1.0;
    } else if (
      queryPhonetic.length >= 4 &&
      (titlePhonetic.includes(queryPhonetic) ||
        (titlePhonetic.length >= 4 && queryPhonetic.includes(titlePhonetic)))
    ) {
      titleScore = Math.max(titleScore, 0.88);
    } else if (effectiveTokens.length > 0) {
      const titleTokens = titlePhonetic.split(/\s+/).filter(Boolean);
      const matchedTokens = effectiveTokens.filter((qt) =>
        titleTokens.some(
          (tt) =>
            tt === qt ||
            (qt.length >= 4 && tt.includes(qt)) ||
            phoneticSimilarity(qt, tt) >= 0.8,
        ),
      );
      const tokenCoverage = matchedTokens.length / effectiveTokens.length;
      if (tokenCoverage >= 0.8) {
        titleScore = Math.max(titleScore, 0.72 + tokenCoverage * 0.18);
      }
    }

    if (titleScore < 0.68) {
      continue;
    }

    let finalScore = titleScore;

    if (authorTokens.length > 0 && book.author) {
      const bookAuthorPhonetic = toPhoneticKey(book.author);
      const authorMatches = authorTokens.some(
        (at) =>
          bookAuthorPhonetic.includes(at) ||
          phoneticSimilarity(at, bookAuthorPhonetic) >= 0.65,
      );
      if (authorMatches) {
        finalScore = Math.min(1.0, titleScore + 0.15);
      } else if (titleScore < 0.85) {
        // Skip weak title matches when author clearly disagrees
        continue;
      }
    }

    scored.push({
      book: {
        ...book,
        _titleSimilarity: Number(finalScore.toFixed(3)),
      },
      score: finalScore,
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return applyMerchRankingPenalty(
    uniqifyBooks(scored.map((entry) => entry.book)),
    queryTitle,
  );
}
