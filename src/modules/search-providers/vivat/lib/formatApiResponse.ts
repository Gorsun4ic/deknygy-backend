import { VivatBookDto, VivatDetailedBookDto } from '../dto/response.dto';
import { IBookInfo } from '../../../common/interfaces/api/book.info';
import { STORE_NAME } from '../constants/api.params';
import { formatPrice } from '../../../common/utils/formatPrice';
import { clearIsbn } from '../../../common/utils/clearIsbn';

export function formatVivatResponse(
  books: VivatBookDto[],
  details: Array<VivatDetailedBookDto | undefined>,
): IBookInfo[] {
  return books.map((book, index) => {
    const detail = details[index];

    // Extract author from characteristics
    const authorCharacteristic = detail?.allCharacteristics?.find(
      (char) => char.code === 'author_code_entityelement',
    );
    const author = authorCharacteristic?.value?.[0]?.text || null;

    // Extract ISBN from characteristics
    const isbnCharacteristic = detail?.allCharacteristics?.find(
      (char) => char.code === 'ean_isbn',
    );
    const isbn = isbnCharacteristic?.value?.[0]?.text || null;

    // Extract publisher from characteristics
    const publisherCharacteristic = detail?.allCharacteristics?.find(
      (char) => char.code === 'publisher_code_entityelement',
    );
    const publisher = publisherCharacteristic?.value?.[0]?.text || STORE_NAME;

    // Determine format based on book type
    const format = detail?.bookType?.currentItem?.bookType === 'ebook' ? 2 : 1;

    const rawPrice = detail?.price?.priceRebate;

    return {
      title: book.name,
      author: author,
      price: rawPrice != null ? +formatPrice(rawPrice.toString()) : 0,
      link: book.url,
      store: STORE_NAME,
      available: book.is_presence,
      format: format,
      isbn: isbn ? clearIsbn(isbn) : null,
      publisher: publisher,
    };
  });
}
