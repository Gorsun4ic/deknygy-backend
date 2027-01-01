import { type IBookGroup } from '../interfaces/book.group';
import { cleanEbookIndicator } from 'src/modules/common/utils/cleanEbookTitle';
import { normalizeIsbn } from '../utils/isbn.util';
import { hasParentheticalEditionTag } from '../lib/merge/dedup-matcher.util';

/**
 * Selects the best display title for the final group.
 * Prefers canonical clean title variants backed by a valid ISBN and without
 * parenthetical edition tags (e.g. "(нова обкл.)"); otherwise selects by
 * highest count, breaking ties by longer title length.
 * @param group The book group object.
 * @returns The selected display title string.
 */
export const selectDisplayTitle = (group: IBookGroup): string => {
  const isbnBackedVariants = new Set<string>();
  const allOffers = [
    ...(group.formats?.[1] || []),
    ...(group.formats?.[2] || []),
    ...(group.formats?.[3] || []),
  ];

  for (const offer of allOffers) {
    if (normalizeIsbn(offer.isbn) && offer.title) {
      isbnBackedVariants.add(cleanEbookIndicator(offer.title).trim());
    }
  }

  let displayTitle = '';
  let bestHasIsbn = -1;
  let bestIsCleanTitle = -1;
  let maxCount = -1;
  let maxLength = -1;

  for (const [variant, count] of group.variants.entries()) {
    const trimmed = variant.trim();
    const len = trimmed.length;
    const hasIsbn = isbnBackedVariants.has(trimmed) ? 1 : 0;
    const isCleanTitle = hasParentheticalEditionTag(trimmed) ? 0 : 1;

    // Selection preference:
    // 1. Backed by an offer with a valid ISBN (when ISBN variants exist in this group)
    // 2. Clean canonical title without parenthetical edition tag like "(нова обкл.)"
    // 3. Highest frequency count
    // 4. Longest clean title on equal counts
    if (
      hasIsbn > bestHasIsbn ||
      (hasIsbn === bestHasIsbn && isCleanTitle > bestIsCleanTitle) ||
      (hasIsbn === bestHasIsbn &&
        isCleanTitle === bestIsCleanTitle &&
        count > maxCount) ||
      (hasIsbn === bestHasIsbn &&
        isCleanTitle === bestIsCleanTitle &&
        count === maxCount &&
        len > maxLength)
    ) {
      displayTitle = variant;
      bestHasIsbn = hasIsbn;
      bestIsCleanTitle = isCleanTitle;
      maxLength = len;
      maxCount = count;
    }
  }
  return displayTitle;
};
