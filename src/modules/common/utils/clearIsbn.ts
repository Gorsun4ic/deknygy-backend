import { normalizeIsbn } from '../../books/utils/isbn.util';

// Normalizes ISBN-10 / ISBN-13 (preserving trailing 'X' on ISBN-10)
export function clearIsbn(isbn: string): string {
  if (!isbn) return '';
  const validated = normalizeIsbn(isbn);
  if (validated) {
    return validated;
  }
  return isbn.replace(/[^0-9Xx]/g, '').toUpperCase();
}
