import { StaryLevResourceDto } from '../dto/response.dto';
import { formatPrice } from '../../../common/utils/formatPrice';
import { clearIsbn } from '../../../common/utils/clearIsbn';
import { IBookInfo } from '../../../common/interfaces/api/book.info';
import { BASE_URL, STORE_NAME } from '../constants/api.params';

export function formatStaryLevResponse(
  books: StaryLevResourceDto[],
): IBookInfo[] {
  return books.map((book) => {
    const format = book.type === 'book' ? 1 : 2;
    const author = Array.isArray(book.author)
      ? book.author
          .map((item) => item?.name)
          .filter(Boolean)
          .join(', ') || null
      : null;

    return {
      title: book.name,
      author,
      price: book.price != null ? formatPrice(book.price.toString()) : 0,
      available: (book.qty ?? 0) > 0,
      link: `${BASE_URL}/${book.slug}`,
      store: STORE_NAME,
      isbn: book.isbn ? clearIsbn(book.isbn) : null,
      format,
    };
  });
}
