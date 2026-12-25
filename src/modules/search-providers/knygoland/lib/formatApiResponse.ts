import { KnygolandBookDto } from '../dto/response.dto';
import { IBookInfo } from '../../../common/interfaces/api/book.info';
import { STORE_NAME } from '../constants/api.params';
import { formatPrice } from '../../../common/utils/formatPrice';

export function formatKnygolandResponse(
  response: KnygolandBookDto[],
): IBookInfo[] {
  const books = response.filter(
    (book) =>
      (book.price !== '' && book.price != null) ||
      (book.oldPrice !== '' && book.oldPrice != null),
  );
  return books.map((book) => ({
    title: book.title,
    link: book.link,
    price: book.price != null ? formatPrice(String(book.price)) : 0,
    store: STORE_NAME,
    isbn: null,
    publisher: book.publisher,
    format: 1,
    author: null,
    available: book.available || false,
  }));
}
