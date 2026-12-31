/**
 * Deterministic phonetic & cross-script folding for Ukrainian/Cyrillic and Latin text.
 * Enables matching transliterated or cross-script titles & authors
 * (e.g., "інтермецо" <-> "Intermezzo", "гарі потер" <-> "Гаррі Поттер" <-> "Harry Potter").
 */

const CYRILLIC_TO_LATIN_MAP: Record<string, string> = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  ґ: 'g',
  д: 'd',
  е: 'e',
  є: 'e',
  ж: 'zh',
  з: 'z',
  и: 'i',
  і: 'i',
  ї: 'i',
  й: 'i',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'h',
  ц: 'c',
  ч: 'ch',
  ш: 'sh',
  щ: 'shch',
  ь: '',
  ъ: '',
  ы: 'i',
  э: 'e',
  ё: 'e',
  ю: 'u',
  я: 'a',
};

export function normalizeUkrainianApostrophes(text: string): string {
  if (!text) return '';
  return text.normalize('NFC').replace(/['ʼ’`‘ʹʻ]/g, "'");
}

export function toPhoneticKey(text: string | null | undefined): string {
  if (!text) return '';

  const lower = normalizeUkrainianApostrophes(text)
    .toLowerCase()
    .replace(/['’ʼ`]/g, '');

  // Transliterate Cyrillic characters into simplified Latin
  let transliterated = '';
  for (const ch of lower) {
    transliterated += CYRILLIC_TO_LATIN_MAP[ch] ?? ch;
  }

  // Keep only Latin letters, digits, and whitespace
  const cleaned = transliterated
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return '';

  // Protect digraphs ch/sh/zh before folding standalone h -> g
  const folded = cleaned
    .replace(/shch/g, '§')
    .replace(/ch/g, '¢')
    .replace(/sh/g, '£')
    .replace(/zh/g, '¥')
    // Fold phonetic equivalents
    .replace(/ts|tz/g, 'c')
    .replace(/ck/g, 'k')
    .replace(/ph/g, 'f')
    .replace(/kh/g, 'g')
    .replace(/h/g, 'g')
    .replace(/w/g, 'v')
    .replace(/z/g, 'c')
    .replace(/y/g, 'i')
    // Restore digraphs
    .replace(/§/g, 'shch')
    .replace(/¢/g, 'ch')
    .replace(/£/g, 'sh')
    .replace(/¥/g, 'zh')
    // Collapse repeated consecutive letters (zz -> z -> c, ll -> l, tt -> t, rr -> r)
    .replace(/([a-z])\1+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

  return folded;
}

/**
 * Computes token-aware phonetic similarity in [0, 1] between two strings.
 */
export function phoneticSimilarity(a: string, b: string): number {
  const keyA = toPhoneticKey(a);
  const keyB = toPhoneticKey(b);
  if (!keyA || !keyB) return 0;
  if (keyA === keyB) return 1;

  const compactA = keyA.replace(/\s+/g, '');
  const compactB = keyB.replace(/\s+/g, '');
  if (compactA === compactB) return 0.98;

  // Bigram Dice coefficient (fast, deterministic, matches pg_trgm behavior closely)
  const bigramsA = getNgrams(keyA, 2);
  const bigramsB = getNgrams(keyB, 2);
  if (bigramsA.size === 0 || bigramsB.size === 0) return 0;

  let overlap = 0;
  for (const gram of bigramsA) {
    if (bigramsB.has(gram)) overlap += 1;
  }
  return (2 * overlap) / (bigramsA.size + bigramsB.size);
}

function getNgrams(value: string, n: number): Set<string> {
  const grams = new Set<string>();
  const padded = ` ${value} `;
  for (let i = 0; i <= padded.length - n; i += 1) {
    grams.add(padded.slice(i, i + n));
  }
  return grams;
}

/**
 * Strips non-essential punctuation (commas, periods, quotes, colons, brackets, newlines/tabs)
 * and collapses whitespace while preserving original script/casing as well as word-internal
 * apostrophes (e.g., "Мар'яна") and hyphens (e.g., "Кейт-Елізабет").
 */
export function sanitizeStoreSearchQuery(
  text: string | null | undefined,
): string {
  if (!text) return '';

  const apostrophePlaceholder = '\uE000';
  const hyphenPlaceholder = '\uE001';

  return normalizeUkrainianApostrophes(text)
    .replace(/(?<=\p{L})'(?=\p{L})/gu, apostrophePlaceholder)
    .replace(/(?<=[\p{L}\p{N}])-(?=[\p{L}\p{N}])/gu, hyphenPlaceholder)
    .replace(/[^\p{L}\p{N}\s\uE000\uE001]+/gu, ' ')
    .replace(/\uE000/g, "'")
    .replace(/\uE001/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extracts the contiguous canonical spelling span from a matched catalog title that corresponds
 * to a user's misspelled or transliterated query.
 * Examples:
 * - ("гарі потер", "Гаррі Поттер і філософський камінь") -> "Гаррі Поттер"
 * - ("інтермецо", "Intermezzo") -> "Intermezzo"
 */
export function extractCanonicalQuerySpan(
  userQuery: string | null | undefined,
  canonicalTitle: string | null | undefined,
): string | null {
  if (!userQuery || !canonicalTitle) return null;
  const queryPhon = toPhoneticKey(userQuery);
  const titlePhon = toPhoneticKey(canonicalTitle);
  if (!queryPhon || !titlePhon) return null;

  if (queryPhon === titlePhon) {
    return sanitizeStoreSearchQuery(canonicalTitle) || null;
  }

  const rawWords = normalizeUkrainianApostrophes(canonicalTitle)
    .split(/\s+/)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter(Boolean);

  if (rawWords.length === 0) {
    return null;
  }

  const queryTokenCount = queryPhon.split(/\s+/).filter(Boolean).length;
  const minLen = Math.max(1, queryTokenCount - 1);
  const maxLen = Math.min(rawWords.length, queryTokenCount + 1);

  let bestSpan: string | null = null;
  let bestScore = 0;

  for (let len = minLen; len <= maxLen; len += 1) {
    for (let start = 0; start <= rawWords.length - len; start += 1) {
      const candidate = rawWords.slice(start, start + len).join(' ');
      const candPhon = toPhoneticKey(candidate);
      if (!candPhon) continue;

      let score = phoneticSimilarity(queryPhon, candPhon);
      if (candPhon === queryPhon) {
        score = 1.0;
      }

      // Slightly prefer spans matching the exact query token count on ties
      const lengthBonus = len === queryTokenCount ? 0.01 : 0;
      if (score + lengthBonus > bestScore) {
        bestScore = score + lengthBonus;
        bestSpan = candidate;
      }
    }
  }

  if (bestSpan && bestScore >= 0.82) {
    return sanitizeStoreSearchQuery(bestSpan) || null;
  }

  if (phoneticSimilarity(userQuery, canonicalTitle) >= 0.82) {
    return sanitizeStoreSearchQuery(canonicalTitle) || null;
  }

  return null;
}
