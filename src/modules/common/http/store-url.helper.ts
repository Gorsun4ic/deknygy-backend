export type QueryParamValue = string | number | boolean | undefined | null;

/**
 * Builds a clean HTTP(S) search URL by merging:
 * 1. Existing query parameters already embedded in `baseUrl` (preserved as-is),
 * 2. `defaultParams` (applied ONLY when not already present in `baseUrl`),
 * 3. `overrideParams` (always applied, e.g. the live `query` / `q` term).
 */
export function buildStoreSearchUrl(
  baseUrl: string,
  defaultParams: Record<string, QueryParamValue> = {},
  overrideParams: Record<string, QueryParamValue> = {},
): string {
  const url = new URL(baseUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported store API protocol: ${url.protocol}`);
  }

  for (const [key, value] of Object.entries(defaultParams)) {
    if (
      value !== undefined &&
      value !== null &&
      String(value).length > 0 &&
      !url.searchParams.has(key)
    ) {
      url.searchParams.set(key, String(value));
    }
  }

  for (const [key, value] of Object.entries(overrideParams)) {
    if (value !== undefined && value !== null) {
      url.searchParams.set(key, String(value));
    }
  }

  return url.toString();
}

/**
 * Safely extracts the final non-empty URL path segment (slug) after stripping
 * any query string or hash fragment. Returns null if the URL is invalid or
 * does not match the optional required path substring.
 */
export function extractUrlSlug(
  rawUrl: string | undefined | null,
  requiredPathSegment?: string,
): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return null;
  }

  try {
    const parsed = new URL(rawUrl);
    if (requiredPathSegment && !parsed.pathname.includes(requiredPathSegment)) {
      return null;
    }
    const segments = parsed.pathname
      .split('/')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (segments.length === 0) {
      return null;
    }
    const slug = decodeURIComponent(segments[segments.length - 1]);
    if (!slug || slug === '.' || slug === '..' || slug.includes('/')) {
      return null;
    }
    return slug;
  } catch {
    return null;
  }
}

export function safeDecodeParam(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
