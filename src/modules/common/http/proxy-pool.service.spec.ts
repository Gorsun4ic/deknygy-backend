import axios, { type AxiosAdapter } from 'axios';
import { ProxyPoolService } from './proxy-pool.service';
import { attachResilientInterceptors } from './resilient-http.config';

describe('ProxyPoolService & ResilientHttp failover', () => {
  it('parses valid http/https proxies, skips invalid schemes, and redacts credentials in status', () => {
    const pool = new ProxyPoolService({
      proxyUrls: [
        'http://alice:supersecret@ua-vps.example.com:3128',
        'https://bob:anotherpass@eu-proxy.example.com:8443',
        'socks5://ignored.example.com:1080',
        'not-a-valid-url',
      ],
      proxyStores: ['Yakaboo', 'Nashformat'],
    });

    const status = pool.getPoolStatus();
    expect(status.configuredProxies).toBe(2);
    expect(status.proxyStores).toEqual(['Yakaboo', 'Nashformat']);
    expect(status.proxies.map((p) => p.url)).toEqual([
      'http://***:***@ua-vps.example.com:3128/',
      'https://***:***@eu-proxy.example.com:8443/',
    ]);
    expect(JSON.stringify(status)).not.toContain('supersecret');
    expect(JSON.stringify(status)).not.toContain('anotherpass');
  });

  it('routes only PROXY_STORES through proxy first while keeping healthy stores direct', () => {
    const pool = new ProxyPoolService({
      proxyUrls: ['http://ua-proxy.example.com:3128'],
      proxyStores: ['Yakaboo', 'Nashformat'],
    });

    expect(
      pool.shouldUseProxyFirst(
        'https://api2.yakaboo.ua/api/catalog/vue_storefront_catalog_2/product/_search',
      ),
    ).toBe(true);
    expect(pool.shouldUseProxyFirst('https://nashformat.ua/search')).toBe(true);

    // Non-listed healthy stores go direct first (0 proxy overhead)
    expect(pool.shouldUseProxyFirst('https://api.megogo.net/search')).toBe(
      false,
    );
    expect(pool.shouldUseProxyFirst('https://laboratory.ua/search')).toBe(
      false,
    );
  });

  it('isolates proxy cooldowns per target host and recovers after cooldown expires', () => {
    let now = 1_700_000_000_000;
    const pool = new ProxyPoolService({
      proxyUrls: [
        'http://proxy-a.example.com:3128',
        'http://proxy-b.example.com:3128',
      ],
      proxyStores: ['Yakaboo', 'Nashformat'],
      cooldownMs: 60_000,
      nowFn: () => now,
    });

    const first = pool.acquireProxy('https://api2.yakaboo.ua/search');
    expect(first?.id).toBe('proxy-1');

    // Ban proxy-1 on Yakaboo only
    pool.markFailure('proxy-1', 'https://api2.yakaboo.ua/search', 403);

    // Next Yakaboo request skips proxy-1 and selects proxy-2
    const second = pool.acquireProxy('https://api2.yakaboo.ua/search');
    expect(second?.id).toBe('proxy-2');

    // proxy-1 is still healthy for Nashformat!
    const nashProxy = pool.acquireProxy('https://nashformat.ua/search');
    expect(nashProxy?.id).toBe('proxy-1');

    // Advance past cooldown -> proxy-1 recovers for Yakaboo
    now += 61_000;
    const recovered = pool.acquireProxy(
      'https://api2.yakaboo.ua/search',
      new Set(['proxy-2']),
    );
    expect(recovered?.id).toBe('proxy-1');
  });

  it('automatically fails over from proxy-1 (403) to proxy-2 (200) inside Axios interceptor', async () => {
    const pool = new ProxyPoolService({
      proxyUrls: [
        'http://proxy-1.example.com:3128',
        'http://proxy-2.example.com:3128',
      ],
      proxyStores: ['Yakaboo'],
      cooldownMs: 60_000,
    });

    const seenRoutes: string[] = [];
    const mockAdapter: AxiosAdapter = (config) => {
      const activeId = (config as { __activeProxyId?: string }).__activeProxyId;
      seenRoutes.push(activeId ?? 'direct');

      if (activeId === 'proxy-1') {
        const err = new axios.AxiosError(
          'Request failed with status code 403',
          'ERR_BAD_REQUEST',
          config,
          null,
          {
            status: 403,
            statusText: 'Forbidden',
            headers: {},
            config,
            data: 'Cloudflare 403',
          },
        );
        return Promise.reject(err);
      }

      return Promise.resolve({
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
        data: { ok: true, via: activeId },
      });
    };

    const client = axios.create({ adapter: mockAdapter });
    attachResilientInterceptors(
      client,
      { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1 },
      pool,
    );

    const res = await client.post(
      'https://api2.yakaboo.ua/api/catalog/vue_storefront_catalog_2/product/_search',
      { query: 'Кобзар' },
    );

    expect(res.status).toBe(200);
    expect(res.data).toEqual({ ok: true, via: 'proxy-2' });
    expect(seenRoutes).toEqual(['proxy-1', 'proxy-2']);

    const poolStatus = pool.getPoolStatus();
    expect(poolStatus.proxies[0].totalFailures).toBe(1);
    expect(poolStatus.proxies[0].cooledDownHosts[0]?.host).toBe(
      'api2.yakaboo.ua',
    );
    expect(poolStatus.proxies[1].totalSuccesses).toBe(1);
  });

  it('auto-fails-over a direct store request to proxy pool when direct IP gets 403', async () => {
    const pool = new ProxyPoolService({
      proxyUrls: ['http://ua-fallback.example.com:3128'],
      proxyStores: ['Yakaboo'], // Laboratory is NOT listed -> tries direct first
      autoFailover: true,
    });

    const seenRoutes: string[] = [];
    const mockAdapter: AxiosAdapter = (config) => {
      const activeId = (config as { __activeProxyId?: string }).__activeProxyId;
      seenRoutes.push(activeId ?? 'direct');

      if (!activeId) {
        return Promise.reject(
          new axios.AxiosError(
            'Request failed with status code 403',
            'ERR_BAD_REQUEST',
            config,
            null,
            {
              status: 403,
              statusText: 'Forbidden',
              headers: {},
              config,
              data: 'Blocked direct IP',
            },
          ),
        );
      }

      return Promise.resolve({
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
        data: { recovered: true },
      });
    };

    const client = axios.create({ adapter: mockAdapter });
    attachResilientInterceptors(
      client,
      { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1 },
      pool,
    );

    const res = await client.get('https://laboratory.ua/search?q=Кобзар');
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ recovered: true });
    expect(seenRoutes).toEqual(['direct', 'proxy-1']);
  });
});
