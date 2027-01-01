import { IBookInfo } from '../../common/interfaces/api/book.info';
import { deduplicateOffersByCanonicalUrl } from '../utils/offer-format.util';

export const uniqifyBooks = (books: IBookInfo[]): IBookInfo[] => {
  const withLinks = books.filter((book) => Boolean(book?.link));
  return deduplicateOffersByCanonicalUrl(withLinks);
};
