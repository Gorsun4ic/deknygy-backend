import type {
  AxiosError,
  AxiosInstance,
  AxiosProxyConfig,
  AxiosRequestConfig,
  InternalAxiosRequestConfig,
} from 'axios';
import { Logger } from '@nestjs/common';

export interface ResilientHttpOptions {
  timeoutMs: number;
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  userAgent: string;
  proxyUrl?: string;
}

export type TransportConfigHook = (
  config: AxiosRequestConfig,
  options: ResilientHttpOptions,
) => AxiosRequestConfig;

interface RetryableAxiosConfig extends InternalAxiosRequestConfig {
  __retryCount?: number;
  __skipRetry?: boolean;
}

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const TRANSIENT_STATUS_CODES = new Set([
  408, 500, 502, 503, 504, 520, 522, 524,
]);
const NON_RETRYABLE_STATUS_CODES = new Set([400, 401, 403, 404, 422, 429]);
const TRANSIENT_ERROR_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNABORTED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'ERR_SOCKET_CLOSED',
]);

let customTransportHook: TransportConfigHook | null = null;

export function registerTransportHook(hook: TransportConfigHook | null): void {
  customTransportHook = hook;
}

export function getResilientHttpOptions(): ResilientHttpOptions {
  return {
    timeoutMs: Number(process.env.API_TIMEOUT) || 5000,
    maxRetries: Number(process.env.HTTP_RETRY_ATTEMPTS ?? 2),
    baseDelayMs: Number(process.env.HTTP_RETRY_BASE_DELAY_MS) || 300,
    maxDelayMs: Number(process.env.HTTP_RETRY_MAX_DELAY_MS) || 2500,
    userAgent: process.env.HTTP_USER_AGENT || DEFAULT_USER_AGENT,
    proxyUrl:
      process.env.OUTBOUND_PROXY_URL ||
      process.env.HTTPS_PROXY ||
      process.env.HTTP_PROXY ||
      undefined,
  };
}

export function getRealisticHeaders(
  userAgent: string = DEFAULT_USER_AGENT,
): Record<string, string> {
  return {
    'User-Agent': userAgent,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'uk-UA,uk;q=0.9,en-US;q=0.8,en;q=0.7',
    'Cache-Control': 'no-cache',
  };
}

export function parseProxyConfig(
  proxyUrl?: string,
): AxiosProxyConfig | undefined {
  if (!proxyUrl || !proxyUrl.trim()) {
    return undefined;
  }

  try {
    const parsed = new URL(proxyUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }

    const protocol = parsed.protocol.replace(':', '');
    const defaultPort = protocol === 'https' ? 443 : 80;
    const port = parsed.port ? Number(parsed.port) : defaultPort;
    if (!Number.isFinite(port) || port <= 0 || port > 65535) {
      return undefined;
    }

    const proxy: AxiosProxyConfig = {
      protocol,
      host: parsed.hostname,
      port,
    };

    if (parsed.username || parsed.password) {
      proxy.auth = {
        username: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password),
      };
    }

    return proxy;
  } catch {
    return undefined;
  }
}

export function redactUrlCredentials(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = '***';
      parsed.password = '***';
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export function extractHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }

  const errObj = error as {
    response?: { status?: number };
    status?: number;
    getStatus?: () => number;
    message?: string;
  };

  if (typeof errObj.response?.status === 'number') {
    return errObj.response.status;
  }
  if (typeof errObj.status === 'number') {
    return errObj.status;
  }
  if (typeof errObj.getStatus === 'function') {
    const status = errObj.getStatus();
    if (typeof status === 'number') {
      return status;
    }
  }
  if (typeof errObj.message === 'string') {
    const match = errObj.message.match(/\bstatus(?:\s*code)?[:\s]+(\d{3})\b/i);
    if (match) {
      return Number(match[1]);
    }
  }
  return undefined;
}

export function isTransientHttpError(error: unknown): boolean {
  const status = extractHttpStatus(error);
  if (status !== undefined) {
    if (NON_RETRYABLE_STATUS_CODES.has(status)) {
      return false;
    }
    return TRANSIENT_STATUS_CODES.has(status);
  }

  if (error && typeof error === 'object') {
    const code = (error as { code?: string }).code;
    if (code && TRANSIENT_ERROR_CODES.has(code)) {
      return true;
    }
  }

  return false;
}

export function computeBackoffDelay(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  randomFn: () => number = Math.random,
): number {
  const exponential = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt));
  const jitter = Math.floor(randomFn() * Math.min(200, exponential * 0.25));
  return Math.min(maxDelayMs, exponential + jitter);
}

export function createBaseAxiosConfig(
  overrideOptions?: Partial<ResilientHttpOptions>,
): AxiosRequestConfig {
  const options: ResilientHttpOptions = {
    ...getResilientHttpOptions(),
    ...overrideOptions,
  };

  const proxy = parseProxyConfig(options.proxyUrl);
  let config: AxiosRequestConfig = {
    timeout: options.timeoutMs,
    headers: getRealisticHeaders(options.userAgent),
    ...(proxy ? { proxy } : {}),
  };

  if (customTransportHook) {
    config = customTransportHook(config, options);
  }

  return config;
}

export function attachResilientInterceptors(
  axiosInstance: AxiosInstance,
  overrideOptions?: Partial<ResilientHttpOptions>,
): void {
  const logger = new Logger('ResilientHttp');
  const options: ResilientHttpOptions = {
    ...getResilientHttpOptions(),
    ...overrideOptions,
  };

  const realisticHeaders = getRealisticHeaders(options.userAgent);
  const proxy = parseProxyConfig(options.proxyUrl);

  axiosInstance.interceptors.request.use((config) => {
    if (!config.timeout) {
      config.timeout = options.timeoutMs;
    }

    for (const [headerName, headerValue] of Object.entries(realisticHeaders)) {
      if (!config.headers.has(headerName)) {
        config.headers.set(headerName, headerValue);
      }
    }

    if (proxy && config.proxy === undefined) {
      config.proxy = proxy;
    }

    if (customTransportHook) {
      const updated = customTransportHook(config, options);
      Object.assign(config, updated);
    }

    return config;
  });

  axiosInstance.interceptors.response.use(
    (response) => response,
    async (error: AxiosError) => {
      const config = error.config as RetryableAxiosConfig | undefined;
      if (!config || config.__skipRetry) {
        return Promise.reject(error);
      }

      const retryCount = config.__retryCount ?? 0;
      if (retryCount >= options.maxRetries || !isTransientHttpError(error)) {
        return Promise.reject(error);
      }

      config.__retryCount = retryCount + 1;
      const delayMs = computeBackoffDelay(
        retryCount,
        options.baseDelayMs,
        options.maxDelayMs,
      );

      logger.warn(
        `Retrying transient HTTP error (${extractHttpStatus(error) ?? error.code ?? 'network'}) for ${redactUrlCredentials(config.url ?? 'unknown')} (attempt ${config.__retryCount}/${options.maxRetries}) in ${delayMs}ms`,
      );

      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return axiosInstance.request(config);
    },
  );
}
