import {
  type FormatType,
  type IBookInfo,
} from 'src/modules/common/interfaces/api/book.info';
import { normalizeIsbn } from './isbn.util';
import { normalizeUkrainianApostrophes } from './phonetic.util';

const IGNORED_PUBLISHERS = new Set([
  '-',
  '—',
  'n/a',
  'na',
  'none',
  'null',
  'unknown',
  'невідомо',
  'невідомий',
  'без видавництва',
]);

// Unicode-safe token delimiter bounds (JS \b does not work reliably on Cyrillic)
const LEFT_BOUND = '(?:^|[\\s.,:;()\\[\\]/|«»"\'’ʼ`_\\-])';
const RIGHT_BOUND = '(?=$|[\\s.,:;()\\[\\]/|«»"\'’ʼ`_\\-])';

interface PublisherRule {
  canonical: string;
  /** Matched against title and URL pathname/slug */
  anyPattern?: RegExp;
  /** Matched ONLY against URL pathname/slug (used for common Ukrainian words/names like "Ранок", "Богдан", "Жорж") */
  slugPattern?: RegExp;
  /** Matched against title when publisher appears in explicit/delimited publisher context */
  titleContextPattern?: RegExp;
}

function buildBoundedRegex(alternatives: string[]): RegExp {
  return new RegExp(
    `${LEFT_BOUND}(?:${alternatives.join('|')})${RIGHT_BOUND}`,
    'iu',
  );
}

const TOP_UKRAINIAN_PUBLISHER_RULES: PublisherRule[] = [
  {
    canonical: 'А-БА-БА-ГА-ЛА-МА-ГА',
    anyPattern: buildBoundedRegex([
      'а-ба-ба-га-ла-ма-га',
      'абабагаламага',
      'ababahalamaha',
      'a-ba-ba-ha-la-ma-ha',
      'ababa',
    ]),
  },
  {
    canonical: 'Видавництво Старого Лева',
    anyPattern: buildBoundedRegex([
      'видавництво\\s+старого\\s+лева',
      'вид-во\\s+старого\\s+лева',
      'старого\\s+лева',
      'всл',
      'starylev',
      'stary[-_ ]lev',
      'vsl',
    ]),
  },
  {
    canonical: 'Клуб Сімейного Дозвілля',
    anyPattern: buildBoundedRegex([
      'клуб\\s+сімейного\\s+дозвілля',
      'klub[-_ ]simeinoho[-_ ]dozvillia',
      'klub[-_ ]simeynogo[-_ ]dozvillya',
    ]),
  },
  {
    canonical: 'КСД',
    anyPattern: buildBoundedRegex(['ксд', 'ksd']),
  },
  {
    canonical: 'Наш формат',
    anyPattern: buildBoundedRegex([
      'наш\\s+формат',
      'nashformat',
      'nash[-_ ]format',
    ]),
  },
  {
    canonical: 'Фоліо',
    anyPattern: buildBoundedRegex(['фоліо', 'folio']),
  },
  {
    canonical: 'Віват',
    anyPattern: buildBoundedRegex(['віват', 'vivat']),
  },
  {
    canonical: 'Лабораторія',
    anyPattern: buildBoundedRegex([
      'лабораторія',
      'laboratory',
      'laboratoriia',
      'laboratoriya',
    ]),
  },
  {
    canonical: 'Фабула',
    anyPattern: buildBoundedRegex(['фабула', 'fabula']),
  },
  {
    canonical: 'BookChef',
    anyPattern: buildBoundedRegex(['bookchef', 'book[-_ ]chef', 'букшеф']),
  },
  {
    canonical: 'КМ-Букс',
    anyPattern: buildBoundedRegex([
      'км[-_ ]?букс',
      'kmbooks',
      'km[-_ ]books',
      'km[-_ ]buks',
    ]),
  },
  {
    canonical: 'РМ',
    anyPattern: buildBoundedRegex([
      'рідна\\s+мова',
      'ridna[-_ ]?mova',
      'видавництво\\s+рм',
      'рм',
    ]),
  },
  {
    canonical: 'Віхола',
    anyPattern: buildBoundedRegex(['віхола', 'vikhola', 'vihola']),
  },
  {
    canonical: 'Книголав',
    anyPattern: buildBoundedRegex([
      'книголав',
      'knigolove',
      'knyholav',
      'knigolav',
    ]),
  },
  {
    canonical: 'Темпора',
    anyPattern: buildBoundedRegex(['темпора', 'tempora']),
  },
  {
    canonical: 'Комубук',
    anyPattern: buildBoundedRegex(['комубук', 'komubook', 'komubuk']),
  },
  {
    canonical: 'Артбукс',
    anyPattern: buildBoundedRegex(['артбукс', 'artbooks', 'artbuks']),
  },
  {
    canonical: 'Богдан',
    anyPattern: buildBoundedRegex([
      'навчальна\\s+книга\\s*[-—]?\\s*богдан',
      'нк[-_ ]?богдан',
      'видавництво\\s+богдан',
      'вид-во\\s+богдан',
    ]),
    slugPattern: buildBoundedRegex(['bohdan', 'nk[-_ ]?bohdan', 'богдан']),
    titleContextPattern: /\(\s*богдан\s*\)|(?:—|\||\/)\s*богдан\s*$/iu,
  },
  {
    canonical: 'Ранок',
    anyPattern: buildBoundedRegex(['видавництво\\s+ранок', 'вид-во\\s+ранок']),
    slugPattern: buildBoundedRegex(['ranok', 'ранок']),
    titleContextPattern: /\(\s*ранок\s*\)|(?:—|\||\/)\s*ранок\s*$/iu,
  },
  {
    canonical: 'Жорж',
    anyPattern: buildBoundedRegex(['видавництво\\s+жорж', 'вид-во\\s+жорж']),
    slugPattern: buildBoundedRegex(['zhorzh', 'жорж']),
    titleContextPattern: /\(\s*жорж\s*\)|(?:—|\||\/)\s*жорж\s*$/iu,
  },
];

/**
 * Normalizes a publisher name string, returning null for empty or placeholder values.
 */
export function normalizePublisherName(
  raw: string | null | undefined,
): string | null {
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    return null;
  }
  if (IGNORED_PUBLISHERS.has(cleaned.toLowerCase())) {
    return null;
  }
  return cleaned;
}

/**
 * Extracts only the URL pathname + query (ignoring store hostnames like vivat.com.ua or
 * nashformat.ua so books from other publishers sold in that store are not misattributed).
 * Bare slugs (e.g. "derzhavets-folio-svitova-klasika-item") are returned as-is.
 */
function extractUrlSlug(url: string | null | undefined): string {
  if (!url || typeof url !== 'string') {
    return '';
  }
  const trimmed = url.trim();
  if (!trimmed) {
    return '';
  }

  let pathAndQuery = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      pathAndQuery = `${parsed.pathname} ${parsed.search}`;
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
 * Lightweight zero-network fallback that extracts a canonical Ukrainian publisher name
 * from a book's title and/or URL slug when scrapers and ISBN inheritance returned null.
 */
export function extractPublisherFromText(
  title?: string | null,
  url?: string | null,
): string | null {
  const cleanTitle =
    typeof title === 'string'
      ? normalizeUkrainianApostrophes(title).replace(/\s+/g, ' ').trim()
      : '';
  const slug = normalizeUkrainianApostrophes(extractUrlSlug(url))
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleanTitle && !slug) {
    return null;
  }

  for (const rule of TOP_UKRAINIAN_PUBLISHER_RULES) {
    if (rule.anyPattern) {
      if (cleanTitle && rule.anyPattern.test(cleanTitle)) {
        return rule.canonical;
      }
      if (slug && rule.anyPattern.test(slug)) {
        return rule.canonical;
      }
    }
    if (rule.titleContextPattern && cleanTitle) {
      if (rule.titleContextPattern.test(cleanTitle)) {
        return rule.canonical;
      }
    }
    if (rule.slugPattern && slug) {
      if (rule.slugPattern.test(slug)) {
        return rule.canonical;
      }
    }
  }

  return null;
}

/**
 * Normalizes an offer price to a valid positive number or null (never 0, negative, NaN, or Infinity).
 */
export function normalizeOfferPrice(rawPrice: unknown): number | null {
  if (typeof rawPrice === 'number') {
    return Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : null;
  }
  if (typeof rawPrice === 'string') {
    const cleaned = rawPrice.replace(/\s+/g, '').replace(',', '.');
    if (!cleaned) return null;
    const parsed = Number.parseFloat(cleaned);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

/**
 * Resolves boolean in-stock status across both legacy `available` and `in_stock` properties.
 */
export function resolveOfferInStock(
  offer: Pick<IBookInfo, 'available' | 'in_stock'>,
): boolean {
  if (typeof offer.in_stock === 'boolean') {
    return offer.in_stock;
  }
  return Boolean(offer.available);
}

/**
 * Progressively enriches `publisher` on a batch of offers with zero extra scraping:
 * 1. Keep existing non-empty `offer.publisher`
 * 2. Inherit from persisted DB ISBN->publisher map or any sibling offer sharing the same valid ISBN
 *    (preferring Yakaboo when multiple non-empty publishers exist for the same ISBN)
 * 3. Fall back to `extractPublisherFromText(offer.title, offer.link)`
 * 4. Propagate newly extracted publishers back to any same-ISBN siblings still missing publisher
 */
export function enrichPublishers(
  books: IBookInfo[],
  persistedPublisherByIsbn?: Map<string, string>,
): IBookInfo[] {
  if (!books || books.length === 0) {
    return [];
  }

  const publisherByIsbn = new Map<string, string>();
  if (persistedPublisherByIsbn) {
    for (const [rawIsbn, rawPub] of persistedPublisherByIsbn.entries()) {
      const cleanIsbn = normalizeIsbn(rawIsbn);
      const cleanPub = normalizePublisherName(rawPub);
      if (cleanIsbn && cleanPub) {
        publisherByIsbn.set(cleanIsbn, cleanPub);
      }
    }
  }

  // Pass 1: harvest explicit publishers from offers with valid ISBNs (Yakaboo takes precedence)
  const yakabooLockedIsbns = new Set<string>();
  for (const book of books) {
    const cleanIsbn = normalizeIsbn(book.isbn);
    const cleanPub = normalizePublisherName(book.publisher);
    if (!cleanIsbn || !cleanPub) continue;

    const isYakaboo = (book.store || '').toLowerCase() === 'yakaboo';
    if (isYakaboo) {
      publisherByIsbn.set(cleanIsbn, cleanPub);
      yakabooLockedIsbns.add(cleanIsbn);
    } else if (
      !yakabooLockedIsbns.has(cleanIsbn) &&
      !publisherByIsbn.has(cleanIsbn)
    ) {
      publisherByIsbn.set(cleanIsbn, cleanPub);
    }
  }

  // Pass 2: enrich via existing -> ISBN inheritance -> regex fallback
  const enriched = books.map((book) => {
    const cleanIsbn = normalizeIsbn(book.isbn);
    let publisher = normalizePublisherName(book.publisher);

    if (!publisher && cleanIsbn) {
      publisher = publisherByIsbn.get(cleanIsbn) ?? null;
    }

    if (!publisher) {
      publisher = extractPublisherFromText(book.title, book.link);
      if (publisher && cleanIsbn && !publisherByIsbn.has(cleanIsbn)) {
        publisherByIsbn.set(cleanIsbn, publisher);
      }
    }

    return {
      ...book,
      publisher: publisher ?? null,
    };
  });

  // Pass 3: propagate any regex-discovered publishers to earlier same-ISBN siblings
  return enriched.map((book) => {
    if (book.publisher) {
      return book;
    }
    const cleanIsbn = normalizeIsbn(book.isbn);
    if (cleanIsbn) {
      const inherited = publisherByIsbn.get(cleanIsbn) ?? null;
      if (inherited) {
        return {
          ...book,
          publisher: inherited,
        };
      }
    }
    return book;
  });
}

/**
 * Normalizes an offer for search responses (backward-compatible):
 * guarantees `publisher: string | null`, `in_stock: boolean`, `available: boolean`,
 * `price: number | null` (0/negative/invalid -> null), and valid `format`.
 */
export function normalizeOfferForResponse(book: IBookInfo): IBookInfo {
  const inStock = resolveOfferInStock(book);
  const normalizedPrice = normalizeOfferPrice(book.price);
  const normalizedPublisher = normalizePublisherName(book.publisher);
  const normalizedFormat: FormatType = [1, 2, 3].includes(book.format)
    ? book.format
    : 1;

  return {
    ...book,
    price: normalizedPrice,
    available: inStock,
    in_stock: inStock,
    publisher: normalizedPublisher,
    format: normalizedFormat,
  };
}
