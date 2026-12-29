import { HttpService } from '@nestjs/axios';
import { Logger } from '@nestjs/common';
import { firstValueFrom } from 'rxjs';

interface CachedBuildId {
  buildId: string;
  expiresAt: number;
}

const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1 hour
const SAFE_BUILD_ID_PATTERN = /^[A-Za-z0-9_-]{4,128}$/;
const NEXT_DATA_SCRIPT_REGEX =
  /<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i;
const BUILD_ID_FALLBACK_REGEX = /"buildId"\s*:\s*"([A-Za-z0-9_-]{4,128})"/;

const logger = new Logger('NextJsBuildIdHelper');

const buildIdCache = new Map<string, CachedBuildId>();
const inFlightRequests = new Map<string, Promise<string>>();

function normalizeSiteUrl(siteBaseUrl: string): string {
  const parsed = new URL(siteBaseUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported protocol for Next.js site URL: ${parsed.protocol}`,
    );
  }
  return parsed.origin;
}

export function extractNextJsBuildIdFromHtml(html: string): string | null {
  if (typeof html !== 'string' || html.length === 0) {
    return null;
  }

  const scriptMatch = html.match(NEXT_DATA_SCRIPT_REGEX);
  if (scriptMatch?.[1]) {
    try {
      const parsed = JSON.parse(scriptMatch[1]) as { buildId?: unknown };
      if (
        typeof parsed?.buildId === 'string' &&
        SAFE_BUILD_ID_PATTERN.test(parsed.buildId)
      ) {
        return parsed.buildId;
      }
    } catch {
      // Fall through to regex extraction if script payload has unexpected formatting
    }
  }

  const fallbackMatch = html.match(BUILD_ID_FALLBACK_REGEX);
  if (fallbackMatch?.[1] && SAFE_BUILD_ID_PATTERN.test(fallbackMatch[1])) {
    return fallbackMatch[1];
  }

  return null;
}

export function invalidateNextJsBuildId(siteBaseUrl: string): void {
  try {
    const key = normalizeSiteUrl(siteBaseUrl);
    buildIdCache.delete(key);
  } catch {
    // Ignore invalid URLs during invalidation
  }
}

export function clearNextJsBuildIdCache(): void {
  buildIdCache.clear();
  inFlightRequests.clear();
}

export async function getNextJsBuildId(
  httpService: HttpService,
  siteBaseUrl: string,
  options?: { forceRefresh?: boolean; ttlMs?: number; probePath?: string },
): Promise<string> {
  const origin = normalizeSiteUrl(siteBaseUrl);
  const forceRefresh = options?.forceRefresh ?? false;
  const ttlMs = options?.ttlMs ?? DEFAULT_TTL_MS;

  if (!forceRefresh) {
    const cached = buildIdCache.get(origin);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.buildId;
    }
  } else {
    buildIdCache.delete(origin);
  }

  const existingInFlight = inFlightRequests.get(origin);
  if (existingInFlight) {
    return existingInFlight;
  }

  const probeUrl = options?.probePath
    ? new URL(options.probePath, origin).toString()
    : origin;

  const fetchPromise = (async () => {
    try {
      const response = await firstValueFrom(
        httpService.get<string>(probeUrl, {
          headers: {
            Accept: 'text/html,application/xhtml+xml',
          },
          responseType: 'text',
        }),
      );

      const html =
        typeof response.data === 'string'
          ? response.data
          : String(response.data ?? '');
      const buildId = extractNextJsBuildIdFromHtml(html);

      if (!buildId) {
        throw new Error(`Could not extract Next.js buildId from ${probeUrl}`);
      }

      buildIdCache.set(origin, {
        buildId,
        expiresAt: Date.now() + ttlMs,
      });
      logger.log(`Resolved Next.js buildId for ${origin}`);
      return buildId;
    } finally {
      inFlightRequests.delete(origin);
    }
  })();

  inFlightRequests.set(origin, fetchPromise);
  return fetchPromise;
}
