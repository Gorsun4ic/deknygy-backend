import { type TempMap } from '../../interfaces/temp.map.type';
import { addBookToGroup } from '../../utils/addBookToGroup';
import { createGroupingKey } from '../createGroupingKey';
import {
  type IBookInfo,
  type FormatType,
} from 'src/modules/common/interfaces/api/book.info';
import { mergeAuthorTypoGroups } from './authorTypo';
import { selectDisplayTitle } from '../../utils/selectDisplayTitle';
import { mergeTitleAuthorOverlapGroups } from './authorNameOverlapTitle';
import { mergeTitleSubstring } from './titleSubstring';
import {
  mergeSmartDuplicateGroups,
  sortOffersByInStockPrice,
} from './dedup-matcher.util';
import {
  enrichPublishers,
  normalizeOfferForResponse,
} from '../../utils/publisher-enrichment.util';
import {
  canonicalFormatToCode,
  classifyOfferFormat,
  deduplicateOffersByCanonicalUrl,
} from '../../utils/offer-format.util';

export interface ResolveAndGroupOptions {
  authorAliasMap?: Map<string, number>;
  publisherByIsbn?: Map<string, string>;
}

/**
 * Main function to process a list of book records, group them by normalized title
 * and author, and then merge related groups based on similarity rules.
 * @param books An array of raw IBookInfo objects.
 * @param options Optional grouping/deduplication configuration (e.g. canonical authorAliasMap, publisherByIsbn).
 * @returns An array of final, de-duplicated book groups, keyed by the selected display title.
 */
export function resolveAndGroupBooks(
  books: IBookInfo[],
  options?: ResolveAndGroupOptions,
): Record<
  string,
  { books: Record<Exclude<FormatType, 0>, IBookInfo[]>; similarity: number }
>[] {
  const tempMap: TempMap = {};
  const enrichedBooks = enrichPublishers(books, options?.publisherByIsbn);

  // 1. Initial Grouping Pass
  for (const book of enrichedBooks) {
    // Create a single key for the book (using the full author string)
    const key = createGroupingKey(book);
    const currentBookSimilarity = book._titleSimilarity ?? 0;

    if (!tempMap[key]) {
      tempMap[key] = {
        variants: new Map(),
        formats: { 1: [], 2: [], 3: [] },
        similarity: currentBookSimilarity,
      };
    } else {
      // If the group exists, check if this new book is a better match.
      // If this book has 1.0 and the group currently has 0.72, bump the group to 1.0.
      if (currentBookSimilarity > tempMap[key].similarity) {
        tempMap[key].similarity = currentBookSimilarity;
      }
    }
    // Deterministically classify format (paper/ebook/audio) before bucketing.
    const formatType = canonicalFormatToCode(classifyOfferFormat(book));
    const classifiedBook: IBookInfo =
      book.format === formatType ? book : { ...book, format: formatType };
    addBookToGroup(tempMap[key], classifiedBook, formatType);
  }

  // 2. Merging Passes (Smart non-ISBN & shared-ISBN dedup + legacy typo/overlap/substring guards)
  mergeSmartDuplicateGroups(tempMap, options?.authorAliasMap);
  mergeTitleAuthorOverlapGroups(tempMap);
  mergeAuthorTypoGroups(tempMap);
  mergeTitleSubstring(tempMap);

  // 3. Final Output Generation
  const result: Record<
    string,
    { books: Record<Exclude<FormatType, 0>, IBookInfo[]>; similarity: number }
  >[] = [];
  for (const group of Object.values(tempMap)) {
    // Deduplicate across all format buckets by canonical URL so duplicate store URLs
    // (e.g., Yakaboo www./ua/ paper vs ebook) collapse into one offer with non-paper format winning.
    const allGroupOffers: IBookInfo[] = [
      ...(group.formats[1] ?? []),
      ...(group.formats[2] ?? []),
      ...(group.formats[3] ?? []),
    ];
    const dedupedOffers = deduplicateOffersByCanonicalUrl(allGroupOffers);
    const rebuckets: Record<Exclude<FormatType, 0>, IBookInfo[]> = {
      1: [],
      2: [],
      3: [],
    };

    for (const offer of dedupedOffers) {
      const normalized = normalizeOfferForResponse(offer);
      const resolvedCode = canonicalFormatToCode(
        classifyOfferFormat(normalized),
      );
      rebuckets[resolvedCode].push({
        ...normalized,
        format: resolvedCode,
      });
    }

    for (const formatType of [1, 2, 3] as const) {
      if (rebuckets[formatType].length > 1) {
        sortOffersByInStockPrice(rebuckets[formatType]);
      }
    }
    group.formats = rebuckets;

    // Select the best title variant to use as the key for the final output.
    const displayTitle = selectDisplayTitle(group);

    result.push({
      [displayTitle]: {
        books: group.formats,
        similarity: group.similarity,
      },
    });
  }

  return result.sort((a, b) => {
    const dataA = Object.values(a)[0];
    const dataB = Object.values(b)[0];

    // 1. Sort by Similarity (Descending)
    const simDiff = dataB.similarity - dataA.similarity;
    if (simDiff !== 0) {
      return simDiff;
    }

    // 2. Calculate TOTAL books (sum of lengths of '1', '2', and '3')
    // We use reduce to sum up lengths of all arrays inside the 'books' object
    const countA = Object.values(dataA.books).reduce(
      (sum, arr) => sum + arr.length,
      0,
    );
    const countB = Object.values(dataB.books).reduce(
      (sum, arr) => sum + arr.length,
      0,
    );

    // 3. Sort by Total Count (Descending)
    return countB - countA;
  });
}
