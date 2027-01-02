export const DEFAULT_STORE_SCRAPER_TIMEOUT_MS = 3500;
export const DEFAULT_SEARCH_FANOUT_BUDGET_MS = 5000;

export function getStoreScraperTimeoutMs(): number {
  const scraperTimeout = Number(process.env.STORE_SCRAPER_TIMEOUT_MS);
  if (Number.isFinite(scraperTimeout) && scraperTimeout > 0) {
    return scraperTimeout;
  }
  const legacyTimeout = Number(process.env.API_TIMEOUT);
  if (Number.isFinite(legacyTimeout) && legacyTimeout > 0) {
    return legacyTimeout;
  }
  return DEFAULT_STORE_SCRAPER_TIMEOUT_MS;
}

export function getSearchFanoutBudgetMs(): number {
  const budget = Number(process.env.SEARCH_FANOUT_BUDGET_MS);
  if (Number.isFinite(budget) && budget > 0) {
    return budget;
  }
  return DEFAULT_SEARCH_FANOUT_BUDGET_MS;
}

export const API_TIMEOUT = getStoreScraperTimeoutMs();
