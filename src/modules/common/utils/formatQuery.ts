import { QueryNormalizer } from '../../books/utils/query-normalizer';

/*
 * Sanitizes and normalizes incoming user query strings before search.
 * Strips emojis/keycaps/list markers/URLs/filler words while keeping meaningful numbers & ISBNs.
 */
export const formatQuery = (query: string): string => {
  if (!query) return '';
  return QueryNormalizer.normalize(query).cleaned;
};
