export const DEFAULT_SEARCH_CACHE_TTL_SECONDS = 1800; // 30 minutes
export const DEFAULT_FRESH_OFFER_TTL_HOURS = 12;

export function getSearchCacheTtlSeconds(): number {
  const searchTtl = Number(process.env.SEARCH_CACHE_TTL_SECONDS);
  if (Number.isFinite(searchTtl) && searchTtl > 0) {
    return searchTtl;
  }
  const legacyTtl = Number(process.env.CACHE_TTL);
  if (Number.isFinite(legacyTtl) && legacyTtl > 0) {
    return legacyTtl;
  }
  return DEFAULT_SEARCH_CACHE_TTL_SECONDS;
}

export function getFreshOfferTtlSeconds(): number {
  const freshHours = Number(process.env.FRESH_OFFER_TTL_HOURS);
  if (Number.isFinite(freshHours) && freshHours > 0) {
    return Math.round(freshHours * 60 * 60);
  }
  const legacyCatalogTtl = Number(process.env.CATALOG_CACHE_TTL_SECONDS);
  if (Number.isFinite(legacyCatalogTtl) && legacyCatalogTtl > 0) {
    return legacyCatalogTtl;
  }
  return DEFAULT_FRESH_OFFER_TTL_HOURS * 60 * 60;
}

// Default 30 minutes (configurable via SEARCH_CACHE_TTL_SECONDS or CACHE_TTL)
export const CACHE_TTL = getSearchCacheTtlSeconds();
