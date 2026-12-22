import {
  computeBackoffDelay,
  createBaseAxiosConfig,
  isTransientHttpError,
  parseProxyConfig,
  redactUrlCredentials,
  registerTransportHook,
} from './resilient-http.config';

describe('resilient-http.config', () => {
  afterEach(() => {
    registerTransportHook(null);
  });

  describe('isTransientHttpError', () => {
    it.each([400, 401, 403, 404, 422, 429])(
      'returns false (does NOT retry) for HTTP %i',
      (status) => {
        expect(isTransientHttpError({ response: { status } })).toBe(false);
      },
    );

    it.each([408, 500, 502, 503, 504])(
      'returns true (retries) for transient HTTP %i',
      (status) => {
        expect(isTransientHttpError({ response: { status } })).toBe(true);
      },
    );

    it.each(['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EAI_AGAIN'])(
      'returns true for transient network error code %s',
      (code) => {
        expect(isTransientHttpError({ code })).toBe(true);
      },
    );
  });

  describe('computeBackoffDelay', () => {
    it('grows exponentially and respects maxDelayMs cap', () => {
      const d0 = computeBackoffDelay(0, 300, 2500, () => 0);
      const d1 = computeBackoffDelay(1, 300, 2500, () => 0);
      const d2 = computeBackoffDelay(2, 300, 2500, () => 0);
      const d5 = computeBackoffDelay(5, 300, 2500, () => 0.99);

      expect(d0).toBe(300);
      expect(d1).toBe(600);
      expect(d2).toBe(1200);
      expect(d5).toBeLessThanOrEqual(2500);
    });
  });

  describe('parseProxyConfig', () => {
    it('parses http and https proxy URLs with auth', () => {
      expect(parseProxyConfig('http://user:s3cr3t@proxy.local:8080')).toEqual({
        protocol: 'http',
        host: 'proxy.local',
        port: 8080,
        auth: { username: 'user', password: 's3cr3t' },
      });

      expect(parseProxyConfig('https://proxy.example.com')).toEqual({
        protocol: 'https',
        host: 'proxy.example.com',
        port: 443,
      });
    });

    it('rejects unsupported schemes and malformed URLs', () => {
      expect(parseProxyConfig('socks5://proxy.local:1080')).toBeUndefined();
      expect(parseProxyConfig('not-a-url')).toBeUndefined();
      expect(parseProxyConfig('')).toBeUndefined();
    });
  });

  describe('redactUrlCredentials', () => {
    it('masks embedded username and password in URLs', () => {
      const redacted = redactUrlCredentials(
        'http://alice:supersecret@proxy.local:8080/path',
      );
      expect(redacted).not.toContain('alice');
      expect(redacted).not.toContain('supersecret');
      expect(redacted).toContain('proxy.local:8080');
    });
  });

  describe('registerTransportHook', () => {
    it('allows plugging custom transport configuration', () => {
      registerTransportHook((config) => ({
        ...config,
        headers: {
          ...(config.headers as Record<string, string>),
          'X-Custom-Transport': 'enabled',
        },
      }));

      const config = createBaseAxiosConfig({ timeoutMs: 4500 });
      expect(config.timeout).toBe(4500);
      expect(
        (config.headers as Record<string, string>)['X-Custom-Transport'],
      ).toBe('enabled');
    });
  });
});
