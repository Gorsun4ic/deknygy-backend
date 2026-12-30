import { extractIsbnFromQuery } from './isbn.util';
import { normalizeUkrainianApostrophes, toPhoneticKey } from './phonetic.util';

export interface NormalizedQueryResult {
  raw: string;
  sanitized: string;
  cleaned: string;
  phoneticKey: string;
  isbn: string | null;
  hasLatin: boolean;
  layoutFallback: string | null;
}

const NOISE_WORDS: ReadonlySet<string> = new Set([
  'книга',
  'книги',
  'книгу',
  'книзі',
  'книгою',
  'книжка',
  'книжки',
  'книжку',
  'книжці',
  'книжкою',
  'купити',
  'ціна',
  'ціни',
  'українською',
]);

/**
 * Standard EN (QWERTY) -> UA (ЙЦУКЕН) keyboard layout mapping.
 * Includes punctuation keys that produce Ukrainian letters (e.g., ';' -> 'ж', '[' -> 'х').
 */
const QWERTY_TO_UA_MAP: Record<string, string> = {
  q: 'й',
  w: 'ц',
  e: 'у',
  r: 'к',
  t: 'е',
  y: 'н',
  u: 'г',
  i: 'ш',
  o: 'щ',
  p: 'з',
  '[': 'х',
  ']': 'ї',
  a: 'ф',
  s: 'і',
  d: 'в',
  f: 'а',
  g: 'п',
  h: 'р',
  j: 'о',
  k: 'л',
  l: 'д',
  ';': 'ж',
  "'": 'є',
  z: 'я',
  x: 'ч',
  c: 'с',
  v: 'м',
  b: 'и',
  n: 'т',
  m: 'ь',
  ',': 'б',
  '.': 'ю',
  '`': "'",
  '~': 'ґ',
};

const URL_PATTERN = /https?:\/\/\S+|www\.\S+/gi;
const KEYCAP_SEQUENCE_PATTERN = /[0-9#*]\uFE0F?\u20E3/gu;
const EMOJI_AND_CONTROL_PATTERN =
  /\p{Extended_Pictographic}|\uFE0E|\uFE0F|\u200D|\u20E3/gu;
const LEADING_LIST_MARKER_PATTERN =
  /^\s*(?:(?:№\s*)?\d{1,3}\s*[.)]\s*|[-–—•*▪▸►●◦]+\s*)+/u;

export function hasLatinCharacters(text: string): boolean {
  return /[a-z]/i.test(text);
}

/**
 * Strips URLs, keycap emojis (e.g., "1️⃣"), standalone emojis, variation selectors,
 * and leading list markers while keeping keyboard punctuation intact for layout detection.
 */
function stripNoiseDecorations(raw: string): string {
  if (!raw) return '';
  return raw
    .normalize('NFC')
    .replace(URL_PATTERN, ' ')
    .replace(KEYCAP_SEQUENCE_PATTERN, ' ')
    .replace(EMOJI_AND_CONTROL_PATTERN, ' ')
    .replace(LEADING_LIST_MARKER_PATTERN, ' ')
    .trim();
}

/**
 * Sanitizes query text while preserving meaningful numbers (e.g., "1984", "48 законів влади")
 * and normalizing Ukrainian apostrophes consistently.
 */
export function sanitizeQueryText(raw: string): string {
  if (!raw) return '';
  const withoutDecorations = stripNoiseDecorations(raw);
  const withNormalizedApostrophes =
    normalizeUkrainianApostrophes(withoutDecorations);

  // Preserve apostrophes only when inside a word (e.g., "мар'яна", "п'ять")
  const placeholder = '\uE000';
  const protectedApostrophes = withNormalizedApostrophes.replace(
    /(?<=\p{L})'(?=\p{L})/gu,
    placeholder,
  );

  return protectedApostrophes
    .replace(/[^\p{L}\p{N}\s\uE000]+/gu, ' ')
    .replace(/\uE000/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Strips standalone Ukrainian filler/intent words ("книга", "купити", "ціна", etc.)
 * only when at least one meaningful token remains.
 */
export function stripNoiseWords(sanitized: string): string {
  if (!sanitized) return '';
  const tokens = sanitized.split(/\s+/).filter(Boolean);
  if (tokens.length <= 1) {
    return sanitized;
  }

  const meaningful = tokens.filter((token) => !NOISE_WORDS.has(token));
  if (meaningful.length === 0) {
    return sanitized;
  }
  return meaningful.join(' ');
}

/**
 * Converts a string typed on an English QWERTY keyboard into Ukrainian ЙЦУКЕН.
 * Example: "lth;fdtwm" -> "державець"
 */
export function convertQwertyToUkrainian(raw: string): string {
  if (!raw) return '';
  const base = stripNoiseDecorations(raw).toLowerCase();
  let converted = '';
  for (const ch of base) {
    converted += QWERTY_TO_UA_MAP[ch] ?? ch;
  }
  return stripNoiseWords(sanitizeQueryText(converted));
}

export class QueryNormalizer {
  static normalize(rawQuery: string | null | undefined): NormalizedQueryResult {
    const raw = typeof rawQuery === 'string' ? rawQuery : '';
    const isbn = extractIsbnFromQuery(raw);
    const sanitized = sanitizeQueryText(raw);
    const cleaned = isbn ? isbn : stripNoiseWords(sanitized);
    const prePunctCleaned = stripNoiseDecorations(raw);
    const latinDetected = !isbn && hasLatinCharacters(prePunctCleaned);

    let layoutFallback: string | null = null;
    if (latinDetected) {
      const converted = convertQwertyToUkrainian(raw);
      if (converted && converted !== cleaned) {
        layoutFallback = converted;
      }
    }

    return {
      raw,
      sanitized,
      cleaned,
      phoneticKey: toPhoneticKey(cleaned),
      isbn,
      hasLatin: latinDetected,
      layoutFallback,
    };
  }
}
