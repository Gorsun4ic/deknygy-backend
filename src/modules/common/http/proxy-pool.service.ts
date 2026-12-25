import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { redactUrlCredentials } from './resilient-http.config';

export const PROXY_POOL_OPTIONS = 'PROXY_POOL_OPTIONS';

export interface ProxyPoolOptions {
  proxyUrls?: string[];
  proxyStores?: string[];
  cooldownMs?: number;
  autoFailover?: boolean;
  directFirstForListedStores?: boolean;
  nowFn?: () => number;
}

export interface ProxyEntry {
  id: string;
  rawUrl: string;
  redactedUrl: string;
  agent: HttpsProxyAgent<string>;
}

export interface ProxyHostCooldownStatus {
  host: string;
  lastStatus?: number;
  cooldownRemainingMs: number;
}

export interface ProxyNodeStatus {
  id: string;
  url: string;
  totalSuccesses: number;
  totalFailures: number;
  cooledDownHosts: ProxyHostCooldownStatus[];
}

export interface ProxyPoolStatus {
  configuredProxies: number;
  proxyStores: string[];
  autoFailover: boolean;
  directFirstForListedStores: boolean;
  cooldownMs: number;
  proxies: ProxyNodeStatus[];
}

/**
 * Maps human-readable store names (used in PROXY_STORES) to their upstream hostnames
 * so operators can write `PROXY_STORES=Yakaboo,Nashformat` or raw hostnames.
 */
const STORE_NAME_TO_HOSTS: Record<string, string[]> = {
  yakaboo: ['yakaboo.ua', 'api2.yakaboo.ua'],
  nashformat: ['nashformat.ua'],
  apriori: ['apriori-publishing.com'],
  vivat: ['vivat.com.ua', 'vivat-book.com.ua', 'api.multisearch.io'],
  'stary lev': ['starylev.com.ua'],
  starylev: ['starylev.com.ua'],
  megogo: ['megogo.net', 'api.megogo.net'],
  laboratory: ['laboratory.ua'],
  ksd: ['ksd.ua', 'bookclub.ua', 'api.multisearch.io'],
  readeat: ['readeat.com'],
  bookye: ['book-ye.com.ua', 'api.multisearch.io'],
  'book-ye': ['book-ye.com.ua', 'api.multisearch.io'],
  knygoland: ['knigoland.com.ua', 'knygoland.com.ua', 'api.multisearch.io'],
  ridnamova: ['ridna-mova.com'],
  arthuss: ['arthuss.com.ua'],
};

const PROXY_FAILOVER_STATUSES = new Set([403, 407, 429, 502, 503, 504]);
const DIRECT_FAILOVER_STATUSES = new Set([403, 429]);
const PROXY_FAILOVER_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
]);

function parseCsvEnv(value?: string): string[] {
  if (!value || !value.trim()) return [];
  return value
    .split(/[\n,;]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function isValidHttpProxyUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (!parsed.hostname) {
      return false;
    }
    if (parsed.port) {
      const port = Number(parsed.port);
      if (!Number.isFinite(port) || port <= 0 || port > 65535) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function extractHostname(url?: string): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function isProxyFailoverError(
  error: unknown,
  usedProxy: boolean,
): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as {
    response?: { status?: number };
    status?: number;
    code?: string;
  };
  const status = err.response?.status ?? err.status;

  if (typeof status === 'number') {
    return usedProxy
      ? PROXY_FAILOVER_STATUSES.has(status)
      : DIRECT_FAILOVER_STATUSES.has(status);
  }

  if (usedProxy && err.code && PROXY_FAILOVER_ERROR_CODES.has(err.code)) {
    return true;
  }

  return false;
}

@Injectable()
export class ProxyPoolService {
  private readonly logger = new Logger(ProxyPoolService.name);
  private readonly entries: ProxyEntry[] = [];
  private readonly targetHosts = new Set<string>();
  private readonly rawProxyStores: string[] = [];
  private readonly applyToAllStores: boolean;
  private readonly cooldownMs: number;
  private readonly autoFailover: boolean;
  private readonly directFirstForListedStores: boolean;
  private readonly nowFn: () => number;

  // proxyId -> (host -> { cooldownUntil, lastStatus })
  private readonly hostCooldowns = new Map<
    string,
    Map<string, { cooldownUntil: number; lastStatus?: number }>
  >();
  private readonly counters = new Map<
    string,
    { successes: number; failures: number }
  >();
  private roundRobinCursor = 0;

  constructor(
    @Optional()
    @Inject(PROXY_POOL_OPTIONS)
    options?: ProxyPoolOptions,
  ) {
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.cooldownMs =
      options?.cooldownMs ??
      (Number(process.env.PROXY_COOLDOWN_MS) || 10 * 60 * 1000);
    this.autoFailover =
      options?.autoFailover ??
      (process.env.PROXY_AUTO_FAILOVER ?? 'true').toLowerCase() !== 'false';
    this.directFirstForListedStores =
      options?.directFirstForListedStores ??
      (process.env.PROXY_DIRECT_FIRST ?? 'false').toLowerCase() === 'true';

    const configuredUrls = options?.proxyUrls ?? this.loadProxyUrlsFromEnv();
    const seenUrls = new Set<string>();

    configuredUrls.forEach((rawUrl) => {
      const trimmed = rawUrl.trim();
      if (!trimmed || seenUrls.has(trimmed)) return;

      if (!isValidHttpProxyUrl(trimmed)) {
        this.logger.warn(
          `Ignoring invalid proxy URL in proxy pool (only http:// and https:// are supported): ${redactUrlCredentials(trimmed)}`,
        );
        return;
      }

      seenUrls.add(trimmed);
      const id = `proxy-${this.entries.length + 1}`;
      const redactedUrl = redactUrlCredentials(trimmed);
      const agent = new HttpsProxyAgent(trimmed);

      this.entries.push({ id, rawUrl: trimmed, redactedUrl, agent });
      this.hostCooldowns.set(id, new Map());
      this.counters.set(id, { successes: 0, failures: 0 });
    });

    const configuredStores =
      options?.proxyStores ?? parseCsvEnv(process.env.PROXY_STORES);

    if (
      configuredStores.length === 0 ||
      configuredStores.some((s) => s === '*')
    ) {
      this.applyToAllStores = configuredStores.some((s) => s === '*');
      // Default when PROXY_STORES is omitted: route Yakaboo & Nashformat if pool exists,
      // or apply globally only if legacy OUTBOUND_PROXY_URL was set without PROXY_POOL_URLS.
      const usingLegacySingleProxy =
        !options?.proxyUrls &&
        !process.env.PROXY_POOL_URLS &&
        Boolean(
          process.env.OUTBOUND_PROXY_URL ||
          process.env.HTTPS_PROXY ||
          process.env.HTTP_PROXY,
        );

      if (usingLegacySingleProxy && !this.applyToAllStores) {
        this.applyToAllStores = true;
        this.rawProxyStores.push('*');
      } else if (configuredStores.some((s) => s === '*')) {
        this.rawProxyStores.push('*');
      }
    } else {
      this.applyToAllStores = false;
      for (const token of configuredStores) {
        this.rawProxyStores.push(token);
        const normalized = token.toLowerCase();
        const mappedHosts = STORE_NAME_TO_HOSTS[normalized];
        if (mappedHosts) {
          mappedHosts.forEach((h) => this.targetHosts.add(h));
        } else {
          // Treat as a hostname or domain suffix (e.g., api2.yakaboo.ua or yakaboo.ua)
          this.targetHosts.add(
            normalized.replace(/^https?:\/\//, '').split('/')[0],
          );
        }
      }
    }

    if (this.entries.length > 0) {
      this.logger.log(
        `Proxy pool initialized with ${this.entries.length} proxy node(s); ` +
          `proxyStores=${this.applyToAllStores ? '*' : this.rawProxyStores.join(',') || '(auto-failover only)'}; ` +
          `autoFailover=${this.autoFailover}`,
      );
    }
  }

  private loadProxyUrlsFromEnv(): string[] {
    const pool = parseCsvEnv(process.env.PROXY_POOL_URLS);
    if (pool.length > 0) {
      return pool;
    }
    const legacy =
      process.env.OUTBOUND_PROXY_URL ||
      process.env.HTTPS_PROXY ||
      process.env.HTTP_PROXY;
    return legacy ? [legacy] : [];
  }

  hasProxies(): boolean {
    return this.entries.length > 0;
  }

  isAutoFailoverEnabled(): boolean {
    return this.autoFailover && this.entries.length > 0;
  }

  matchesProxyStore(urlOrHost?: string): boolean {
    if (this.entries.length === 0) return false;
    if (this.applyToAllStores) return true;
    if (!urlOrHost) return false;

    const host = urlOrHost.includes('://')
      ? extractHostname(urlOrHost)
      : urlOrHost.toLowerCase();
    if (!host) return false;

    for (const target of this.targetHosts) {
      if (host === target || host.endsWith(`.${target}`)) {
        return true;
      }
    }
    return false;
  }

  shouldUseProxyFirst(url?: string): boolean {
    if (!this.hasProxies()) return false;
    if (!this.matchesProxyStore(url)) return false;
    return !this.directFirstForListedStores;
  }

  private isInCooldown(proxyId: string, host: string): boolean {
    const map = this.hostCooldowns.get(proxyId);
    const state = map?.get(host);
    if (!state) return false;
    if (this.nowFn() >= state.cooldownUntil) {
      map?.delete(host);
      return false;
    }
    return true;
  }

  /**
   * Picks the next healthy proxy for the given target host that has not yet been
   * attempted during the current request. Uses round-robin selection across healthy
   * nodes to distribute traffic evenly.
   */
  acquireProxy(
    targetUrlOrHost: string | undefined,
    excludeProxyIds: ReadonlySet<string> = new Set(),
  ): ProxyEntry | null {
    if (this.entries.length === 0) return null;

    const host =
      (targetUrlOrHost?.includes('://')
        ? extractHostname(targetUrlOrHost)
        : targetUrlOrHost?.toLowerCase()) || 'default';

    const count = this.entries.length;
    const startIdx = this.roundRobinCursor % count;

    for (let offset = 0; offset < count; offset++) {
      const idx = (startIdx + offset) % count;
      const candidate = this.entries[idx];
      if (excludeProxyIds.has(candidate.id)) continue;
      if (this.isInCooldown(candidate.id, host)) continue;

      this.roundRobinCursor = (idx + 1) % count;
      return candidate;
    }

    return null;
  }

  markSuccess(proxyId: string, targetUrlOrHost?: string): void {
    const counter = this.counters.get(proxyId);
    if (counter) {
      counter.successes += 1;
    }
    const host =
      (targetUrlOrHost?.includes('://')
        ? extractHostname(targetUrlOrHost)
        : targetUrlOrHost?.toLowerCase()) || 'default';
    this.hostCooldowns.get(proxyId)?.delete(host);
  }

  markFailure(
    proxyId: string,
    targetUrlOrHost: string | undefined,
    statusCode?: number,
  ): void {
    const counter = this.counters.get(proxyId);
    if (counter) {
      counter.failures += 1;
    }

    const host =
      (targetUrlOrHost?.includes('://')
        ? extractHostname(targetUrlOrHost)
        : targetUrlOrHost?.toLowerCase()) || 'default';
    const cooldownUntil = this.nowFn() + this.cooldownMs;

    this.hostCooldowns
      .get(proxyId)
      ?.set(host, { cooldownUntil, lastStatus: statusCode });

    const entry = this.entries.find((e) => e.id === proxyId);
    this.logger.warn(
      `[ProxyPool] Cooling down ${proxyId} (${entry?.redactedUrl ?? 'unknown'}) for host "${host}" ` +
        `for ${Math.round(this.cooldownMs / 1000)}s after status=${statusCode ?? 'network_error'}`,
    );
  }

  getPoolStatus(): ProxyPoolStatus {
    const now = this.nowFn();
    return {
      configuredProxies: this.entries.length,
      proxyStores: this.applyToAllStores ? ['*'] : [...this.rawProxyStores],
      autoFailover: this.autoFailover,
      directFirstForListedStores: this.directFirstForListedStores,
      cooldownMs: this.cooldownMs,
      proxies: this.entries.map((entry) => {
        const counter = this.counters.get(entry.id) ?? {
          successes: 0,
          failures: 0,
        };
        const hostMap = this.hostCooldowns.get(entry.id);
        const cooledDownHosts: ProxyHostCooldownStatus[] = [];
        if (hostMap) {
          for (const [host, state] of hostMap.entries()) {
            const remaining = state.cooldownUntil - now;
            if (remaining > 0) {
              cooledDownHosts.push({
                host,
                lastStatus: state.lastStatus,
                cooldownRemainingMs: remaining,
              });
            }
          }
        }
        return {
          id: entry.id,
          url: entry.redactedUrl,
          totalSuccesses: counter.successes,
          totalFailures: counter.failures,
          cooledDownHosts,
        };
      }),
    };
  }
}
