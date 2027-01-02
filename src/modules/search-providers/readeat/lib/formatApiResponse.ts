import {
  type FormatType,
  type IBookInfo,
} from '../../../common/interfaces/api/book.info';
import { type ReadEatBookDto, type ReadEatStockDto } from '../dto/response';
import { STORE_NAME, BASE_URL } from '../constants/api.params';
import { formatPrice } from '../../../common/utils/formatPrice';
import { extractIsbnFromPayload } from '../../../books/utils/isbn.util';
import {
  type CanonicalOfferFormat,
  canonicalFormatToCode,
  canonicalizeOfferUrl,
  classifyOfferFormat,
} from '../../../books/utils/offer-format.util';

const READEAT_EBOOK_TYPE_ID = 4;
const READEAT_PAPER_TYPE_ID = 6;
const READEAT_AUDIO_TYPE_ID = 14;

function toNumericTypeId(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function mapFormatString(value: unknown): CanonicalOfferFormat | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (
    normalized === 'abook' ||
    normalized === 'a-book' ||
    normalized === 'audio' ||
    normalized === 'audiobook' ||
    normalized === 'аудіо' ||
    normalized === 'аудіокнига' ||
    normalized.includes('audio') ||
    normalized.includes('аудіо')
  ) {
    return 'audio';
  }
  if (
    normalized === 'ebook' ||
    normalized === 'e-book' ||
    normalized === 'electronic' ||
    normalized === 'digital' ||
    normalized === 'е-книга' ||
    normalized === 'електронна книга' ||
    normalized.includes('ebook') ||
    normalized.includes('e-book')
  ) {
    return 'ebook';
  }
  if (
    normalized === 'paper' ||
    normalized === 'physical' ||
    normalized === 'book' ||
    normalized === 'print' ||
    normalized === 'паперова'
  ) {
    return 'paper';
  }
  return null;
}

function buildDynamicTypeMap(
  products: ReadEatBookDto[],
): Map<number, CanonicalOfferFormat> {
  const typeMap = new Map<number, CanonicalOfferFormat>([
    [READEAT_EBOOK_TYPE_ID, 'ebook'],
    [READEAT_PAPER_TYPE_ID, 'paper'],
    [READEAT_AUDIO_TYPE_ID, 'audio'],
  ]);

  for (const product of products) {
    if (!Array.isArray(product?.other_formats)) {
      continue;
    }
    for (const fmt of product.other_formats) {
      const typeId = toNumericTypeId(fmt?.type_id ?? fmt?.type);
      const mapped = mapFormatString(fmt?.format);
      if (typeId !== null && mapped) {
        typeMap.set(typeId, mapped);
      }
    }
  }

  return typeMap;
}

export function resolveReadEatFormat(
  item: {
    type?: number | string | null;
    type_id?: number | string | null;
    format?: string | number | null;
    apple_id?: string | number | null;
    google_id?: string | number | null;
    title?: string | null;
    link?: string | null;
  },
  dynamicTypeMap?: Map<number, CanonicalOfferFormat>,
): Exclude<FormatType, 0> {
  const typeId = toNumericTypeId(item.type ?? item.type_id);
  const explicitFormatString = mapFormatString(item.format);

  let adapterFormat: CanonicalOfferFormat | null = null;

  if (typeId === READEAT_AUDIO_TYPE_ID) {
    adapterFormat = 'audio';
  } else if (typeId === READEAT_EBOOK_TYPE_ID) {
    adapterFormat = 'ebook';
  } else if (typeId === READEAT_PAPER_TYPE_ID) {
    adapterFormat = 'paper';
  } else if (explicitFormatString) {
    adapterFormat = explicitFormatString;
  } else if (typeId !== null && dynamicTypeMap?.has(typeId)) {
    adapterFormat = dynamicTypeMap.get(typeId) ?? null;
  } else if (item.format === 3 || item.format === '3') {
    adapterFormat = 'audio';
  } else if (item.format === 2 || item.format === '2') {
    adapterFormat = 'ebook';
  } else if (
    (item.apple_id !== null &&
      item.apple_id !== undefined &&
      String(item.apple_id).trim() !== '') ||
    (item.google_id !== null &&
      item.google_id !== undefined &&
      String(item.google_id).trim() !== '')
  ) {
    adapterFormat = 'ebook';
  }

  const adapterCode = canonicalFormatToCode(adapterFormat ?? 'paper');
  const classified = classifyOfferFormat({
    title: item.title,
    link: item.link,
    format: adapterCode,
  });

  return canonicalFormatToCode(classified);
}

function buildReadEatProductLink(
  rawLink?: string | null,
  rawSlug?: string | null,
): string | null {
  const base = BASE_URL.replace(/\/+$/, '');
  const candidate =
    typeof rawLink === 'string' && rawLink.trim()
      ? rawLink.trim()
      : typeof rawSlug === 'string' && rawSlug.trim()
        ? rawSlug.trim()
        : '';

  if (!candidate) {
    return null;
  }
  if (/^https?:\/\//i.test(candidate)) {
    return candidate;
  }

  const normalizedPath = candidate.replace(/^\/+/, '');
  if (
    !rawLink &&
    rawSlug &&
    !normalizedPath.startsWith('product/') &&
    !normalizedPath.startsWith('products/')
  ) {
    return `${base}/product/${normalizedPath}`;
  }
  return `${base}/${normalizedPath}`;
}

function resolveReadEatAvailability(item: {
  available?: boolean | null;
  in_stock?: boolean | null;
  stock?: ReadEatStockDto | null;
}): boolean {
  if (item.available === false || item.in_stock === false) {
    return false;
  }
  if (item.stock?.available === false) {
    return false;
  }
  if (
    typeof item.stock?.type === 'string' &&
    item.stock.type.trim().toLowerCase() === 'out_of_stock'
  ) {
    return false;
  }
  return true;
}

function normalizeReadEatPublisher(publisher?: string | null): string | null {
  if (typeof publisher !== 'string') {
    return null;
  }
  const trimmed = publisher.trim();
  return trimmed ? trimmed : null;
}

function parseReadEatPrice(price?: number | string | null): number {
  if (price === null || price === undefined || price === '') {
    return 0;
  }
  const parsed = formatPrice(String(price));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function formatReadEatResponse(response: ReadEatBookDto[]): IBookInfo[] {
  if (!Array.isArray(response) || response.length === 0) {
    return [];
  }

  const dynamicTypeMap = buildDynamicTypeMap(response);
  const offers: IBookInfo[] = [];
  const seenCanonicalUrls = new Set<string>();
  const seenProductIds = new Set<string>();

  const registerOffer = (
    offer: IBookInfo,
    productId?: number | string | null,
  ) => {
    const canonUrl = canonicalizeOfferUrl(offer.link);
    const idKey =
      productId !== null &&
      productId !== undefined &&
      String(productId).trim() !== ''
        ? String(productId).trim()
        : null;

    if (canonUrl && seenCanonicalUrls.has(canonUrl)) {
      return;
    }
    if (idKey && seenProductIds.has(idKey)) {
      return;
    }

    if (canonUrl) {
      seenCanonicalUrls.add(canonUrl);
    }
    if (idKey) {
      seenProductIds.add(idKey);
    }
    offers.push(offer);
  };

  // First pass: register all top-level products so products[] always takes precedence
  // and prevents duplicates if other_formats references a sibling already in products[].
  const parentMetadata: Array<{
    product: ReadEatBookDto;
    title: string;
    author: string | null;
    publisher: string | null;
    isbn?: string | null;
  }> = [];

  for (const book of response) {
    if (!book) continue;
    const title = (book.title || book.name || '').trim();
    const link = buildReadEatProductLink(book.link, book.slug);
    if (!title || !link) continue;

    const author =
      typeof book.author === 'string' && book.author.trim()
        ? book.author.trim()
        : null;
    const publisher = normalizeReadEatPublisher(book.publisher);
    const isbn = extractIsbnFromPayload(book);
    const format = resolveReadEatFormat(
      {
        type: book.type,
        type_id: book.type_id,
        format: book.format,
        apple_id: book.apple_id,
        google_id: book.google_id,
        title,
        link,
      },
      dynamicTypeMap,
    );

    registerOffer(
      {
        title,
        link,
        price: parseReadEatPrice(book.price),
        store: STORE_NAME,
        available: resolveReadEatAvailability(book),
        isbn,
        publisher,
        format,
        author,
      },
      book.id ?? book.product_id,
    );

    parentMetadata.push({ product: book, title, author, publisher, isbn });
  }

  // Second pass: emit additional formats from other_formats[] ONLY if not already present in products[]
  for (const { product, title, author, publisher, isbn } of parentMetadata) {
    if (
      !Array.isArray(product.other_formats) ||
      product.other_formats.length === 0
    ) {
      continue;
    }

    for (const alt of product.other_formats) {
      if (!alt) continue;
      const altLink = buildReadEatProductLink(alt.link, alt.slug);
      const altPrice = parseReadEatPrice(alt.price);
      if (!altLink || altPrice <= 0) {
        continue;
      }

      const altFormat = resolveReadEatFormat(
        {
          type: alt.type,
          type_id: alt.type_id,
          format: alt.format,
          apple_id: alt.apple_id,
          google_id: alt.google_id,
          title,
          link: altLink,
        },
        dynamicTypeMap,
      );

      registerOffer(
        {
          title,
          link: altLink,
          price: altPrice,
          store: STORE_NAME,
          available: resolveReadEatAvailability(alt),
          isbn: extractIsbnFromPayload(alt) ?? isbn,
          publisher,
          format: altFormat,
          author,
        },
        alt.product_id ?? alt.id,
      );
    }
  }

  return offers;
}
