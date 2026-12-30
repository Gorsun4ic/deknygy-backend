/**
 * Strict ISBN-10 / ISBN-13 normalization, checksum validation, and payload extraction.
 */

export function isValidIsbn13(isbn: string): boolean {
  if (!/^(?:978|979)\d{10}$/.test(isbn)) {
    return false;
  }
  let sum = 0;
  for (let i = 0; i < 13; i += 1) {
    const digit = isbn.charCodeAt(i) - 48;
    sum += i % 2 === 0 ? digit : digit * 3;
  }
  return sum % 10 === 0;
}

export function isValidIsbn10(isbn: string): boolean {
  if (!/^\d{9}[\dX]$/.test(isbn)) {
    return false;
  }
  let sum = 0;
  for (let i = 0; i < 10; i += 1) {
    const ch = isbn[i];
    const value = ch === 'X' ? 10 : ch.charCodeAt(0) - 48;
    sum += value * (10 - i);
  }
  return sum % 11 === 0;
}

/**
 * Validates and normalizes an ISBN-10 or ISBN-13 string.
 * Strips hyphens, spaces, and "ISBN" prefixes; uppercases trailing 'X'.
 * Returns canonical 10- or 13-character ISBN or null if invalid.
 */
export function normalizeIsbn(
  raw: string | number | null | undefined,
): string | null {
  if (raw === null || raw === undefined) return null;
  const str = String(raw).trim();
  if (!str) return null;

  const cleaned = str
    .replace(/^isbn(?:-?(?:10|13))?[\s:#-]*/i, '')
    .replace(/[\s-]+/g, '')
    .toUpperCase();

  if (isValidIsbn13(cleaned)) {
    return cleaned;
  }
  if (isValidIsbn10(cleaned)) {
    return cleaned;
  }

  // Handle embedded ISBN inside strings like "ISBN: 978-617-679-145-4 (укр.)"
  const isbn13Match = str.match(/(?:978|979)(?:[\s-]?\d){10}/);
  if (isbn13Match) {
    const candidate = isbn13Match[0].replace(/[\s-]+/g, '');
    if (isValidIsbn13(candidate)) {
      return candidate;
    }
  }

  const isbn10Match = str.match(/\b\d(?:[\s-]?\d){8}[\s-]?[\dXx]\b/);
  if (isbn10Match) {
    const candidate = isbn10Match[0].replace(/[\s-]+/g, '').toUpperCase();
    if (isValidIsbn10(candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * Checks whether an entire user search query represents a valid ISBN-10 or ISBN-13.
 */
export function extractIsbnFromQuery(
  rawQuery: string | null | undefined,
): string | null {
  if (!rawQuery) return null;
  const stripped = rawQuery
    .normalize('NFC')
    .replace(/^[\s•\-–—*]+/, '')
    .replace(/^isbn(?:-?(?:10|13))?[\s:#-]*/i, '')
    .trim();

  // Only treat as direct ISBN query if the query contains no extra title/author words
  if (!/^[\d\s\-–—Xx]+$/.test(stripped)) {
    return null;
  }

  const compact = stripped.replace(/[\s\-–—]+/g, '').toUpperCase();
  if (isValidIsbn13(compact) || isValidIsbn10(compact)) {
    return compact;
  }
  return null;
}

const DIRECT_ISBN_KEYS = [
  'isbn',
  'isbn13',
  'isbn_13',
  'isbn10',
  'isbn_10',
  'isbnLocal',
  'isbn_local',
  'ean_isbn',
  'ean',
  'barcode',
  'gtin',
  'gtin13',
  'vendor_code',
  'vendorCode',
  'sku',
  'article',
  'code',
];

function tryExtractFromValue(value: unknown): string | null {
  if (typeof value === 'string' || typeof value === 'number') {
    return normalizeIsbn(value);
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = tryExtractFromValue(item);
      if (found) return found;
    }
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.text === 'string') {
      const found = normalizeIsbn(obj.text);
      if (found) return found;
    }
    if (typeof obj.value === 'string' || typeof obj.value === 'number') {
      const found = normalizeIsbn(obj.value);
      if (found) return found;
    }
    if (typeof obj.label === 'string') {
      const found = normalizeIsbn(obj.label);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Safely scans a bookstore API payload/DTO for a valid ISBN across common field names,
 * nested `data`/`fields`, and `params`/`attributes`/`characteristics` arrays.
 * Only returns values passing strict ISBN-10/ISBN-13 checksum validation.
 */
export function extractIsbnFromPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;

  for (const key of DIRECT_ISBN_KEYS) {
    if (key in record && record[key] != null) {
      const found = tryExtractFromValue(record[key]);
      if (found) return found;
    }
  }

  for (const nestedKey of ['data', 'fields', 'product', 'meta', 'details']) {
    const nested = record[nestedKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const nestedRecord = nested as Record<string, unknown>;
      for (const key of DIRECT_ISBN_KEYS) {
        if (key in nestedRecord && nestedRecord[key] != null) {
          const found = tryExtractFromValue(nestedRecord[key]);
          if (found) return found;
        }
      }
    }
  }

  for (const listKey of [
    'params',
    'attributes',
    'characteristics',
    'allCharacteristics',
    'properties',
  ]) {
    const entries = record[listKey];
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as Record<string, unknown>;
        const rawLabel = e.name ?? e.code ?? e.key ?? e.title;
        const label =
          typeof rawLabel === 'string' ? rawLabel.toLowerCase() : '';
        if (
          label.includes('isbn') ||
          label.includes('ean') ||
          label.includes('штрих')
        ) {
          const found =
            tryExtractFromValue(e.value) ??
            tryExtractFromValue(e.values) ??
            tryExtractFromValue(e.text);
          if (found) return found;
        }
      }
    }
  }

  return null;
}
