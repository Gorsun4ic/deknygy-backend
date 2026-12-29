export const API_URL =
  process.env.KSD_API_URL || 'https://api.multisearch.io/?id=12529';

export const API_KEY = process.env.KSD_API_KEY || '';

export const STORE_NAME = process.env.KSD_STORE_NAME || 'КСД';

export const API_LIMIT = process.env.KSD_API_LIMIT || 5;

export const API_OFFSET = process.env.KSD_API_OFFSET || 0;

export const API_CATEGORIES = process.env.KSD_API_CATEGORIES || 0;

export const API_LANGUAGES =
  process.env.KSD_API_LANG || process.env.KSD_API_LANGUAGES || 'uk';

export const API_FIELDS = process.env.KSD_API_FIELDS || true;
