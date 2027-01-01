/*
 * 1 - Physical
 * 2 - E-book
 * 3 - Audio
 */
export type FormatType = 0 | 1 | 2 | 3;

export interface IBookInfo {
  id?: string | null;
  title: string;
  author: string | null;
  price: number | null;
  link: string;
  store: string;
  available?: boolean;
  in_stock?: boolean;
  format: FormatType;
  isbn?: string | null;
  publisher?: string | null;
  optionId?: number;
  _titleSimilarity?: number;
  isCachedPrice?: boolean;
  cachedAt?: string;
}
