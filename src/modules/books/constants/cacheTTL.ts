// Default 6 hours (configurable via CACHE_TTL or CATALOG_CACHE_TTL_SECONDS)
export const CACHE_TTL =
  Number(process.env.CACHE_TTL) ||
  Number(process.env.CATALOG_CACHE_TTL_SECONDS) ||
  60 * 60 * 6;
