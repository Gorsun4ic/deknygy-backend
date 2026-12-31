/**
 * Aggressively normalizes a string (title or author) to create a consistent, canonical key.
 * This function is central to matching similar titles/authors despite typos or variations.
 * @param str The input string (title or author).
 * @returns The aggressively normalized, lowercase string with only core alphanumeric characters.
 */
export const normalizeString = (str: string): string => {
  if (!str) return '';
  return (
    str
      .normalize('NFC') // Normalize Unicode
      .toLowerCase() // Lowercase BEFORE Ukrainian replacements so capital Я/Є/Ї/Ґ/Х/Ь normalize identically
      .replace(/['ʼ’`‘ʹʻ]/g, '') // Strip apostrophe variants inside words (e.g. "Мак'явеллі" -> "макйавелі")
      .replace(/ь/g, '') // Remove soft sign (a common source of variation/error)
      // Aggressive phonetic/typographic normalization for Ukrainian characters:
      .replace(/ґ/g, 'г')
      .replace(/х/g, 'г') // 'х' (kh) and 'г' (h/g) are sometimes confused/used interchangeably in quick-typing/transliteration
      .replace(/я/g, 'йа') // Normalize common vowel/consonant pairs
      .replace(/є/g, 'йе')
      .replace(/ї/g, 'и')
      // Replace separator punctuation, quotes, brackets, dashes, and line breaks with spaces
      .replace(/[.,;:!?()[\]{}«»"“”„—–\-/\s]+/g, ' ')
      .replace(/(.)\1+/g, '$1') // Collapse repeated letters/spaces (e.g., 'aa' -> 'a') to handle minor typos
      .replace(/[^ a-zа-яєії0-9]/g, '') // Keep only core alphanumeric characters and spaces
      .replace(/\s+/g, ' ')
      .trim()
  );
};
