import {
  IBookInfo,
  FormatType,
} from '../../../common/interfaces/api/book.info';
import {
  NashformatBookDataDto,
  NashformatProductDto,
} from '../dto/response.dto';
import { BASE_URL, STORE_NAME } from '../constants/api.params';
import { formatPrice } from '../../../common/utils/formatPrice';
import { extractIsbnFromPayload } from '../../../books/utils/isbn.util';
import {
  canonicalFormatToCode,
  classifyOfferFormat,
} from '../../../books/utils/offer-format.util';

/**
 * Maps a single Nashformat book DTO to the standard IBookInfo interface.
 * @param data The NashformatBookDataDto to map.
 * @returns The mapped IBookInfo object.
 */
export function formatNashformatResponse(
  book: NashformatBookDataDto,
): IBookInfo {
  try {
    const author =
      book?.author && book?.author.length > 0 ? book?.author : null;

    const price = formatPrice(book?.price);

    const link = `${BASE_URL.replace(/\/+$/, '')}/${String(book?.link ?? '').replace(/^\/+/, '')}`;
    const format = canonicalFormatToCode(
      classifyOfferFormat({
        title: book?.title,
        link,
        format: (book?.format as FormatType) || 1,
      }),
    );

    return {
      title: book?.title,
      author,
      price,
      link,
      store: STORE_NAME,
      available: book?.available,
      format,
      isbn: extractIsbnFromPayload(book),
      publisher: undefined,
    };
  } catch (e) {
    throw new Error(`Failed to format Nashformat response: ${e}`);
  }
}

/**
 * Maps the full Nashformat API response to a simplified array of IBookInfo.
 * @param response The NashformatResponseDto received from the API.
 * @returns An array of IBookInfo objects.
 */
export function mapNashformatResponseToBookInfo(
  response: NashformatProductDto[],
): IBookInfo[] {
  if (!response) return [];

  return response.map((book) => formatNashformatResponse(book?.data));
}
