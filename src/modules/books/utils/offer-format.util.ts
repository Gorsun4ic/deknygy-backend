import {
  type FormatType,
  type IBookInfo,
} from 'src/modules/common/interfaces/api/book.info';
import { normalizeIsbn } from './isbn.util';
import {
  normalizeOfferPrice,
  normalizePublisherName,
  resolveOfferInStock,
} from './publisher-enrichment.util';

export type CanonicalOfferFormat = 'paper' | 'ebook' | 'audio';

export interface OfferFormatInput {
  title?: string | null;
  link?: string | null;
  url?: string | null;
  format?: FormatType | string | null;
}

const TRACKING_PARAM_PREFIXES = [
  'utm_',
  'fbclid',
  'gclid',
  'yclid',
  'ref',
  'srsltid',
  'mc_cid',
  'mc_eid',
  '_ga',
  '_gl',
];

// E-book URL markers (case-insensitive): /ebook, ebook-, e-book, elektronna, el-kniga, digital, fb2, epub, pdf
const EBOOK_URL_REGEX =
  /(?:\/ebook(?=$|[/_.-])|(?:^|[/_.-])(?:ebook-|e-book|elektronna|el[-_]kniga|digital|fb2|epub|pdf)(?=$|[/_.-]))/iu;

// E-book title markers (case-insensitive): електронна книга, е-книга, ebook, e-book, (epub), (fb2), (pdf)
const EBOOK_TITLE_REGEX =
  /(?:електронна\s+книга|е-?книга|e-?book|\(\s*(?:epub|fb2|pdf)\s*\)|(?:^|[\s.,:;()[\]/|«»"'_-])(?:epub|fb2|pdf)(?=$|[\s.,:;()[\]/|«»"'_-]))/iu;

// Audio URL markers (case-insensitive): audiobook, audio-, аудіокнига, аудіо
const AUDIO_URL_REGEX =
  /(?:\/audio(?=$|[/_.-])|(?:^|[/_.-])(?:audiobook|audio-|audioknyha|audiokniga|аудіокнига|аудіо)(?=$|[/_.-]))/iu;

// Audio title markers (case-insensitive): audiobook, audio-, аудіокнига, аудіо
const AUDIO_TITLE_REGEX =
  /(?:audiobook|audio-|аудіокнига|(?:^|[\s.,:;()[\]/|«»"'_-])аудіо(?=$|[\s.,:;()[\]/|«»"'_-]))/iu;

/**
 * Converts numeric FormatType (1/2/3) or string format names into canonical 'paper' | 'ebook' | 'audio'.
 */
export function formatCodeToCanonicalFormat(
  format?: FormatType | string | null,
): CanonicalOfferFormat {
  if (format === 2 || format === '2') return 'ebook';
  if (format === 3 || format === '3') return 'audio';
  if (typeof format === 'string') {
    const lower = format.trim().toLowerCase();
    if (
      lower === 'ebook' ||
      lower === 'e-book' ||
      lower === 'електронна книга' ||
      lower === 'е-книга'
    ) {
      return 'ebook';
    }
    if (
      lower === 'audio' ||
      lower === 'audiobook' ||
      lower === 'аудіокнига' ||
      lower === 'аудіо'
    ) {
      return 'audio';
    }
  }
  return 'paper';
}

/**
 * Converts canonical 'paper' | 'ebook' | 'audio' into FormatType numeric code (1 | 2 | 3).
 */
export function canonicalFormatToCode(
  format: CanonicalOfferFormat,
): Exclude<FormatType, 0> {
  if (format === 'ebook') return 2;
  if (format === 'audio') return 3;
  return 1;
}

function extractUrlPathAndQuery(rawUrl: string | null | undefined): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';

  let pathAndQuery = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      pathAndQuery = `${parsed.pathname}${parsed.search}`;
    } catch {
      pathAndQuery = trimmed.replace(/^https?:\/\/[^/]+/i, '');
    }
  }

  try {
    return decodeURIComponent(pathAndQuery);
  } catch {
    return pathAndQuery;
  }
}

/**
 * Deterministic offer format classifier applied across store adapters and search-response assembly:
 * - Classifies as 'audio' on audio URL/title markers (audiobook, audio-, аудіокнига, аудіо)
 * - Classifies as 'ebook' on e-book URL/title markers (/ebook, ebook-, e-book, elektronna, el-kniga,
 *   digital, fb2, epub, pdf, електронна книга, е-книга, (epub), (fb2), (pdf))
 * - Otherwise preserves adapter's format or defaults to 'paper'.
 */
export function classifyOfferFormat(
  offer: OfferFormatInput | null | undefined,
): CanonicalOfferFormat {
  if (!offer) return 'paper';

  const title = typeof offer.title === 'string' ? offer.title.trim() : '';
  const urlPath = extractUrlPathAndQuery(offer.url ?? offer.link);
  const adapterFormat = formatCodeToCanonicalFormat(offer.format);

  if (
    adapterFormat === 'audio' ||
    (urlPath && AUDIO_URL_REGEX.test(urlPath)) ||
    (title && AUDIO_TITLE_REGEX.test(title))
  ) {
    return 'audio';
  }

  if (
    adapterFormat === 'ebook' ||
    (urlPath && EBOOK_URL_REGEX.test(urlPath)) ||
    (title && EBOOK_TITLE_REGEX.test(title))
  ) {
    return 'ebook';
  }

  return 'paper';
}

/**
 * Resolves format conflicts when two duplicate canonical URLs disagree on format:
 * always prefers the more specific non-paper format ('ebook' / 'audio') over 'paper'.
 */
export function resolveFormatConflict(
  formatA: CanonicalOfferFormat,
  formatB: CanonicalOfferFormat,
): CanonicalOfferFormat {
  if (formatA === formatB) return formatA;
  if (formatA === 'paper') return formatB;
  if (formatB === 'paper') return formatA;
  if (formatA === 'audio' || formatB === 'audio') return 'audio';
  return 'ebook';
}

/**
 * Canonicalizes an offer URL for deduplication within a book card:
 * - Strips www. and lowercases hostname
 * - Collapses duplicate slashes in path (// -> /)
 * - Strips trailing slashes and tracking query params (utm_*, fbclid, etc.)
 * - For Yakaboo specifically, strips locale prefix (/ua/, /ru/) so
 *   https://www.yakaboo.ua/ua/derzhavec-1886653.html and https://yakaboo.ua/derzhavec-1886653.html
 *   resolve to the same canonical offer.
 */
export function canonicalizeOfferUrl(
  rawUrl: string | null | undefined,
): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';

  try {
    const parsed = new URL(trimmed);
    for (const key of Array.from(parsed.searchParams.keys())) {
      const lower = key.toLowerCase();
      if (TRACKING_PARAM_PREFIXES.some((p) => lower.startsWith(p))) {
        parsed.searchParams.delete(key);
      }
    }

    const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
    let path = parsed.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '');

    if (host === 'yakaboo.ua') {
      path = path.replace(/^\/(?:ua|ru)(?=\/|$)/i, '');
    }

    const query = parsed.searchParams.toString();
    return `${host}${path}${query ? `?${query}` : ''}`;
  } catch {
    let fallback = trimmed
      .toLowerCase()
      .replace(/^https?:\/\/(www\.)?/i, '')
      .replace(/\/{2,}/g, '/')
      .replace(/\/+$/, '');
    if (fallback.startsWith('yakaboo.ua/')) {
      fallback = fallback.replace(
        /^yakaboo\.ua\/(?:ua|ru)(?=\/|$)/i,
        'yakaboo.ua',
      );
    }
    return fallback;
  }
}

/**
 * Deduplicates offers across all formats by canonical URL:
 * - Classifies format deterministically on every offer
 * - Resolves format conflicts by preferring non-paper ('ebook' / 'audio') over 'paper'
 * - Preserves non-null publisher, isbn, author, and id
 * - Prefers live, in-stock, lower valid price, and cleaner URL on duplicates
 */
export function deduplicateOffersByCanonicalUrl(
  offers: IBookInfo[],
): IBookInfo[] {
  if (!offers || offers.length === 0) {
    return [];
  }

  const byKey = new Map<string, IBookInfo>();

  for (const rawOffer of offers) {
    const classifiedFormat = classifyOfferFormat(rawOffer);
    const classifiedCode = canonicalFormatToCode(classifiedFormat);
    const offer: IBookInfo = {
      ...rawOffer,
      format: classifiedCode,
      publisher: normalizePublisherName(rawOffer.publisher),
    };

    const canonUrl = canonicalizeOfferUrl(offer.link);
    const key = canonUrl || `${offer.store}:${offer.link}`;

    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, offer);
      continue;
    }

    const existingFormat = classifyOfferFormat(existing);
    const resolvedFormat = resolveFormatConflict(
      existingFormat,
      classifiedFormat,
    );
    const resolvedFormatCode = canonicalFormatToCode(resolvedFormat);

    const existingInStock = resolveOfferInStock(existing);
    const incomingInStock = resolveOfferInStock(offer);
    const existingPrice = normalizeOfferPrice(existing.price);
    const incomingPrice = normalizeOfferPrice(offer.price);

    // Choose base winner: live over cached, then non-paper match if conflicting, then in-stock, then lower price, then cleaner URL
    const incomingBetterBase =
      (Boolean(existing.isCachedPrice) && !offer.isCachedPrice) ||
      (Boolean(existing.isCachedPrice) === Boolean(offer.isCachedPrice) &&
        ((existingFormat !== resolvedFormat &&
          classifiedFormat === resolvedFormat) ||
          (existingFormat === classifiedFormat &&
            ((!existingInStock && incomingInStock) ||
              (existingInStock === incomingInStock &&
                incomingPrice !== null &&
                (existingPrice === null || incomingPrice < existingPrice)) ||
              (existingInStock === incomingInStock &&
                incomingPrice === existingPrice &&
                offer.link.length < existing.link.length)))));

    const base = incomingBetterBase ? { ...offer } : { ...existing };
    const secondary = incomingBetterBase ? existing : offer;

    base.format = resolvedFormatCode;
    base.publisher =
      normalizePublisherName(base.publisher) ??
      normalizePublisherName(secondary.publisher) ??
      null;
    if (!normalizeIsbn(base.isbn) && normalizeIsbn(secondary.isbn)) {
      base.isbn = normalizeIsbn(secondary.isbn);
    }
    if (!base.author && secondary.author) {
      base.author = secondary.author;
    }
    if (!base.id && secondary.id) {
      base.id = secondary.id;
    }
    if (!resolveOfferInStock(base) && resolveOfferInStock(secondary)) {
      base.available = true;
      base.in_stock = true;
    }
    if (
      normalizeOfferPrice(base.price) === null &&
      normalizeOfferPrice(secondary.price) !== null
    ) {
      base.price = normalizeOfferPrice(secondary.price);
    }

    byKey.set(key, base);
  }

  return Array.from(byKey.values());
}

export interface SortableOfferLike {
  price: number | null;
  in_stock?: boolean;
  available?: boolean;
  format?: FormatType | string | null;
  title?: string | null;
  url?: string | null;
  link?: string | null;
}

function getFormatRank(format: CanonicalOfferFormat): number {
  if (format === 'paper') return 0;
  if (format === 'ebook') return 1;
  return 2;
}

/**
 * Paper-first comparator for offers within a book card:
 * 1. Valid in-stock 'paper' offers (price > 0, ascending)
 * 2. Valid in-stock 'ebook' offers (price > 0, ascending)
 * 3. Valid in-stock 'audio' offers (price > 0, ascending)
 * 4. Out-of-stock offers with price > 0 ('paper' -> 'ebook' -> 'audio', ascending)
 * 5. Offers with price: null (in-stock before out-of-stock, 'paper' -> 'ebook' -> 'audio')
 */
export function compareOffersPaperFirst(
  a: SortableOfferLike,
  b: SortableOfferLike,
): number {
  const aInStock = resolveOfferInStock(a);
  const bInStock = resolveOfferInStock(b);
  const aPrice = normalizeOfferPrice(a.price);
  const bPrice = normalizeOfferPrice(b.price);
  const aFormat = classifyOfferFormat(a);
  const bFormat = classifyOfferFormat(b);

  const getTier = (
    inStock: boolean,
    price: number | null,
    format: CanonicalOfferFormat,
  ): number => {
    const fmtRank = getFormatRank(format);
    if (inStock && price !== null) {
      return fmtRank; // 0: paper, 1: ebook, 2: audio
    }
    if (!inStock && price !== null) {
      return 3 + fmtRank; // 3..5: out-of-stock priced
    }
    if (inStock && price === null) {
      return 6 + fmtRank; // 6..8: in-stock null price
    }
    return 9 + fmtRank; // 9..11: out-of-stock null price
  };

  const tierDiff =
    getTier(aInStock, aPrice, aFormat) - getTier(bInStock, bPrice, bFormat);
  if (tierDiff !== 0) {
    return tierDiff;
  }

  if (aPrice !== null && bPrice !== null) {
    return aPrice - bPrice;
  }
  return 0;
}

/**
 * Computes a book's minPrice using the paper-first rule:
 * 1. Cheapest valid in-stock 'paper' offer (price > 0)
 * 2. Only if zero valid in-stock 'paper' offers exist, cheapest valid in-stock 'ebook' / 'audio'
 * 3. Only if zero valid in-stock offers exist at all, cheapest positive out-of-stock offer (paper first)
 * 4. Otherwise null
 */
export function computePaperFirstMinPrice(
  offers: SortableOfferLike[],
): number | null {
  if (!offers || offers.length === 0) return null;

  const inStockPaperPrices: number[] = [];
  const inStockNonPaperPrices: number[] = [];
  const oosPaperPrices: number[] = [];
  const oosNonPaperPrices: number[] = [];

  for (const offer of offers) {
    const price = normalizeOfferPrice(offer.price);
    if (price === null) continue;
    const inStock = resolveOfferInStock(offer);
    const format = classifyOfferFormat(offer);

    if (inStock) {
      if (format === 'paper') {
        inStockPaperPrices.push(price);
      } else {
        inStockNonPaperPrices.push(price);
      }
    } else if (format === 'paper') {
      oosPaperPrices.push(price);
    } else {
      oosNonPaperPrices.push(price);
    }
  }

  if (inStockPaperPrices.length > 0) {
    return Math.min(...inStockPaperPrices);
  }
  if (inStockNonPaperPrices.length > 0) {
    return Math.min(...inStockNonPaperPrices);
  }
  if (oosPaperPrices.length > 0) {
    return Math.min(...oosPaperPrices);
  }
  if (oosNonPaperPrices.length > 0) {
    return Math.min(...oosNonPaperPrices);
  }
  return null;
}
