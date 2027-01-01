import { type IBookInfo } from 'src/modules/common/interfaces/api/book.info';
import { type TempMap } from '../../interfaces/temp.map.type';
import { addBookToGroup } from '../../utils/addBookToGroup';
import { normalizeIsbn } from '../../utils/isbn.util';
import { cleanEbookIndicator } from 'src/modules/common/utils/cleanEbookTitle';

export function canonicalizeOfferLink(
  rawUrl: string | null | undefined,
): string {
  if (!rawUrl) return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const trackingPrefixes = ['utm_', 'fbclid', 'gclid', 'yclid', 'ref'];
    for (const key of Array.from(parsed.searchParams.keys())) {
      const lower = key.toLowerCase();
      if (trackingPrefixes.some((p) => lower.startsWith(p))) {
        parsed.searchParams.delete(key);
      }
    }
    const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
    const path = parsed.pathname.replace(/\/+$/, '');
    const query = parsed.searchParams.toString();
    return `${host}${path}${query ? `?${query}` : ''}`;
  } catch {
    return trimmed
      .toLowerCase()
      .replace(/^https?:\/\/(www\.)?/i, '')
      .replace(/\/+$/, '');
  }
}

function mergeOfferIntoFormatList(
  list: IBookInfo[],
  incoming: IBookInfo,
): boolean {
  const incomingCanon = canonicalizeOfferLink(incoming.link);
  const existingIdx = list.findIndex((existing) => {
    const existingCanon = canonicalizeOfferLink(existing.link);
    if (incomingCanon && existingCanon && incomingCanon === existingCanon) {
      return true;
    }
    return (
      existing.title === incoming.title &&
      existing.link === incoming.link &&
      existing.store === incoming.store
    );
  });

  if (existingIdx === -1) {
    return false;
  }

  const existing = list[existingIdx];
  const existingIsbn = normalizeIsbn(existing.isbn);
  const incomingIsbn = normalizeIsbn(incoming.isbn);

  // Prefer live (non-cached) offer while preserving non-null ISBN, author, and publisher
  const preferIncoming =
    Boolean(existing.isCachedPrice) && !incoming.isCachedPrice;
  const winner = preferIncoming ? { ...incoming } : { ...existing };

  if (!normalizeIsbn(winner.isbn) && (incomingIsbn || existingIsbn)) {
    winner.isbn = incomingIsbn || existingIsbn;
  }
  if (!winner.author && (incoming.author || existing.author)) {
    winner.author = incoming.author || existing.author;
  }
  if (!winner.publisher && (incoming.publisher || existing.publisher)) {
    winner.publisher = incoming.publisher || existing.publisher;
  }

  list[existingIdx] = winner;
  return true;
}

export const mergeGroups = (merges: [string, string][], tempMap: TempMap) => {
  for (const [srcKey, dstKey] of merges) {
    const src = tempMap[srcKey]; // Get the source group
    const dst = tempMap[dstKey]; // Get the destination group

    if (!src || !dst) {
      continue;
    }

    // If the group being merged (src) has a better match score than the
    // destination (dst), update dst to use that higher score.
    if (src.similarity > dst.similarity) {
      dst.similarity = src.similarity;
    }

    let movedBookCount = 0;

    // Consolidate formats and title variants with canonical URL duplicate prevention
    for (const formatType of [1, 2, 3] as const) {
      for (const book of src.formats[formatType]) {
        movedBookCount += 1;
        const mergedExisting = mergeOfferIntoFormatList(
          dst.formats[formatType],
          book,
        );
        if (!mergedExisting) {
          addBookToGroup(dst, book, formatType);
        } else {
          const variantKey = cleanEbookIndicator(book.title).trim();
          if (variantKey && !dst.variants.has(variantKey)) {
            dst.variants.set(variantKey, 1);
          }
        }
      }
    }

    // When src had no format items (e.g. unit-test variant-only mocks), preserve src.variants directly
    if (movedBookCount === 0) {
      for (const [variant, count] of src.variants.entries()) {
        dst.variants.set(variant, (dst.variants.get(variant) ?? 0) + count);
      }
    }

    // Reorder destination variants by count (descending) so variants with more books come first
    const sortedDstVariants = Array.from(dst.variants.entries()).sort(
      (a, b) => b[1] - a[1],
    );
    dst.variants.clear();
    for (const [variant, count] of sortedDstVariants) {
      dst.variants.set(variant, count);
    }
    delete tempMap[srcKey]; // Delete the source group from the temporary map
  }
};
