export const DEFAULT_API_URL =
  'https://api-k8s.starylev.com.ua/api/v1.1/global-search';

export const API_URL: string = process.env.STARY_LEV_API_URL || DEFAULT_API_URL;

export const BASE_URL: string =
  process.env.STARY_LEV_BASE_URL || 'https://starylev.com.ua';

export const API_SPECIFIC_BOOK_URL: string =
  process.env.STARY_LEV_SPECIFIC_BOOK_API_URL || '';

export const API_LIMIT: number = Number(process.env.STARY_LEV_API_LIMIT) || 10;

export const STORE_NAME: string =
  process.env.STARY_LEV_STORE_NAME || 'Старий Лев';
