import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiFacade } from './apiFacade';
import { TypedEventBus } from '../core/events';
import { SessionManager } from '../session/sessionManager';
import { ClientKeyStore } from '../storage/clientKeyStore';
import type { TokensData } from '../types';

const now = Date.now();

const createHarness = (overrides?: Partial<TokensData> | null) => {
  let token: TokensData | null =
    overrides === null
      ? null
      : ({
          identifier: 'id-1',
          access_token: 'old-access',
          refresh_token: 'refresh-1',
          expires_at: now + 100_000,
          refresh_expires_at: now + 200_000,
          account_identifier: 'demo',
          ...(overrides ?? {})
        } satisfies TokensData);
  const adapter = {
    lockScope: 'test',
    getTokenData: vi.fn(async () => token),
    setTokenData: vi.fn(async (data: TokensData) => { token = data; }),
    clearTokenData: vi.fn(async () => { token = null; })
  };
  const events = new TypedEventBus();
  const session = new SessionManager(adapter, events);
  const storage = new Map<string, string>();
  const clientKeyStore = new ClientKeyStore({
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => void storage.set(key, value),
    removeItem: (key) => void storage.delete(key)
  });
  return { adapter, events, session, clientKeyStore, getToken: () => token };
};

describe('ApiFacade', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('refreshes once and retries failed auth call', async () => {
    const h = createHarness({
      // ensure we hit the protected call first, then refresh after the error
      expires_at: now + 100_000,
      refresh_expires_at: now + 200_000
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: 'ERROR', reason: 'ACCESS_TOKEN_INVALID' })
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: 'OK',
          identifier: 'id-1',
          account_identifier: 'demo',
          access_token: 'new-access',
          refresh_token: 'new-refresh',
          expires_at: now + 500_000,
          refresh_expires_at: now + 700_000
        })
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: 'OK', pubkey: 'pubkey-123' })
      });
    vi.stubGlobal('fetch', fetchMock);

    const api = new ApiFacade({
      baseUrl: 'http://example.test',
      session: h.session,
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    const result = await api.getPublicKey();
    expect(result).toBe('pubkey-123');
    expect(h.getToken()?.access_token).toBe('new-access');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('forces reauth on grant revoked from protected call', async () => {
    const h = createHarness();
    const reauthSpy = vi.fn();
    h.events.on('reauthRequired', reauthSpy);

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ status: 'ERROR', reason: 'GRANT_REVOKED' })
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = new ApiFacade({
      baseUrl: 'http://example.test',
      session: h.session,
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    await expect(api.getPublicKey()).rejects.toMatchObject({ code: 'GRANT_REVOKED' });
    expect(reauthSpy).toHaveBeenCalledWith({ reason: 'GRANT_REVOKED' });
    expect(h.getToken()).toBeNull();
  });

  it('single-flights concurrent refresh across calls', async () => {
    const h = createHarness({
      // expired so concurrent calls trigger refresh immediately
      expires_at: now - 1,
      refresh_expires_at: now + 60_000
    });

    // Call order can interleave. We respond by inspecting URL.
    const refreshResponse = {
      status: 'OK',
      identifier: 'id-1',
      account_identifier: 'demo',
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      expires_at: now + 500_000,
      refresh_expires_at: now + 700_000
    };

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = new URL(url).pathname;

      if (method === 'POST' && path === '/api/guest/refresh') {
        return { ok: true, json: async () => refreshResponse } as any;
      }
      if (method === 'GET' && path === '/api/v2/user/pubkey') {
        return { ok: true, json: async () => ({ status: 'OK', pubkey: 'pubkey-123' }) } as any;
      }
      return { ok: true, json: async () => ({ status: 'ERROR', reason: 'UNKNOWN' }) } as any;
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = new ApiFacade({
      baseUrl: 'http://example.test',
      session: h.session,
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    const [a, b] = await Promise.all([api.getPublicKey(), api.getPublicKey()]);
    expect(a).toBe('pubkey-123');
    expect(b).toBe('pubkey-123');

    const refreshCalls = fetchMock.mock.calls.filter(([url, init]) => {
      const method = ((init as RequestInit | undefined)?.method ?? 'GET').toUpperCase();
      return method === 'POST' && new URL(url as string).pathname === '/api/guest/refresh';
    });
    expect(refreshCalls.length).toBe(1);
  });

  it('refreshes once across tabs sharing token storage', async () => {
    const tails = new Map<string, Promise<unknown>>();
    vi.stubGlobal('navigator', {
      locks: {
        request: (name: string, fn: () => Promise<unknown>) => {
          const prev = tails.get(name) ?? Promise.resolve();
          const run = prev.then(fn);
          tails.set(name, run.catch(() => {}));
          return run;
        }
      }
    });

    const h = createHarness({ expires_at: now - 1, refresh_expires_at: now + 60_000 });
    const usedRefreshTokens: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === '/api/guest/refresh') {
        usedRefreshTokens.push(JSON.parse(String(init?.body)).refresh_token);
        return {
          ok: true,
          json: async () => ({
            status: 'OK',
            identifier: 'id-1',
            account_identifier: 'demo',
            access_token: 'new-access',
            refresh_token: 'refresh-2',
            expires_at: now + 500_000,
            refresh_expires_at: now + 700_000
          })
        } as any;
      }
      return { ok: true, json: async () => ({ status: 'OK', pubkey: 'pubkey-123' }) } as any;
    });
    vi.stubGlobal('fetch', fetchMock);

    const makeTab = () => new ApiFacade({
      baseUrl: 'http://example.test',
      session: new SessionManager(h.adapter, new TypedEventBus()),
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    await Promise.all([makeTab().getPublicKey(), makeTab().getPublicKey()]);

    expect(usedRefreshTokens).toEqual(['refresh-1']);
    expect(h.getToken()?.refresh_token).toBe('refresh-2');
  });

  it('does not clear or overwrite newer tokens written by another tab during an in-flight refresh error', async () => {
    const h = createHarness({ expires_at: now - 1, refresh_expires_at: now + 60_000 });
    const reauthSpy = vi.fn();
    h.events.on('reauthRequired', reauthSpy);

    const fetchMock = vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === '/api/guest/refresh') {
        await h.adapter.setTokenData({
          identifier: 'id-1',
          account_identifier: 'demo',
          access_token: 'fresh-access',
          refresh_token: 'fresh-refresh',
          expires_at: now + 500_000,
          refresh_expires_at: now + 700_000
        });
        return { ok: true, json: async () => ({ status: 'ERROR', reason: 'REFRESH_TOKEN_REPLAYED' }) } as any;
      }
      return { ok: true, json: async () => ({ status: 'OK', pubkey: 'pubkey-fresh' }) } as any;
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = new ApiFacade({
      baseUrl: 'http://example.test',
      session: h.session,
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    await expect(api.getPublicKey()).resolves.toBe('pubkey-fresh');
    expect(reauthSpy).not.toHaveBeenCalled();
    expect(h.getToken()?.refresh_token).toBe('fresh-refresh');
  });

  it('does not overwrite newer tokens written by another tab when an in-flight refresh succeeds', async () => {
    const h = createHarness({ expires_at: now - 1, refresh_expires_at: now + 60_000 });

    const fetchMock = vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === '/api/guest/refresh') {
        await h.adapter.setTokenData({
          identifier: 'id-1',
          account_identifier: 'demo',
          access_token: 'fresh-access',
          refresh_token: 'fresh-refresh',
          expires_at: now + 500_000,
          refresh_expires_at: now + 700_000
        });
        return {
          ok: true,
          json: async () => ({
            status: 'OK',
            identifier: 'id-1',
            account_identifier: 'demo',
            access_token: 'stale-rotated-access',
            refresh_token: 'stale-rotated-refresh',
            expires_at: now + 400_000,
            refresh_expires_at: now + 600_000
          })
        } as any;
      }
      return { ok: true, json: async () => ({ status: 'OK', pubkey: 'pubkey-fresh' }) } as any;
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = new ApiFacade({
      baseUrl: 'http://example.test',
      session: h.session,
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    await expect(api.getPublicKey()).resolves.toBe('pubkey-fresh');
    expect(h.getToken()?.refresh_token).toBe('fresh-refresh');
  });

  it('preserves replacement tokens without retrying a revoked signing request under an unverified grant', async () => {
    const h = createHarness({ expires_at: now + 100_000, refresh_expires_at: now + 200_000 });
    const reauthSpy = vi.fn();
    h.events.on('reauthRequired', reauthSpy);

    const authHeaders: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('Authorization') ?? '';
      authHeaders.push(auth);
      if (auth === 'Bearer old-access') {
        await h.adapter.setTokenData({
          identifier: 'id-1',
          account_identifier: 'demo',
          access_token: 'key-b-access',
          refresh_token: 'key-b-refresh',
          expires_at: now + 500_000,
          refresh_expires_at: now + 700_000
        });
        return { ok: true, json: async () => ({ status: 'ERROR', reason: 'GRANT_REVOKED' }) };
      }
      return { ok: true, json: async () => ({ status: 'OK', pubkey: 'pubkey-b' }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = new ApiFacade({
      baseUrl: 'http://example.test',
      session: h.session,
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    await expect(api.signEvent('{"kind":1}')).rejects.toMatchObject({ code: 'GRANT_REVOKED' });
    expect(authHeaders).toEqual(['Bearer old-access']);
    expect(reauthSpy).not.toHaveBeenCalled();
    expect(h.getToken()?.refresh_token).toBe('key-b-refresh');

    // A fresh call afterwards uses the preserved replacement tokens cleanly.
    await expect(api.getPublicKey()).resolves.toBe('pubkey-b');
  });

  it('does not restore session when logout clears storage during an in-flight refresh', async () => {
    const h = createHarness({ expires_at: now - 1, refresh_expires_at: now + 60_000 });
    const reauthSpy = vi.fn();
    h.events.on('reauthRequired', reauthSpy);

    const fetchMock = vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === '/api/guest/refresh') {
        await h.adapter.clearTokenData();
        return {
          ok: true,
          json: async () => ({
            status: 'OK',
            identifier: 'id-1',
            account_identifier: 'demo',
            access_token: 'rotated-access',
            refresh_token: 'rotated-refresh',
            expires_at: now + 500_000,
            refresh_expires_at: now + 700_000
          })
        } as any;
      }
      return { ok: true, json: async () => ({ status: 'OK', pubkey: 'pubkey-123' }) } as any;
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = new ApiFacade({
      baseUrl: 'http://example.test',
      session: h.session,
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    await expect(api.getPublicKey()).rejects.toMatchObject({ code: 'NOT_AUTHENTICATED' });
    expect(reauthSpy).not.toHaveBeenCalled();
    expect(h.getToken()).toBeNull();
  });

  it('does not retry under another account when GRANT_REVOKED arrives after account switch', async () => {
    const h = createHarness({ expires_at: now + 100_000, refresh_expires_at: now + 200_000 });
    const reauthSpy = vi.fn();
    h.events.on('reauthRequired', reauthSpy);

    const fetchMock = vi.fn().mockImplementationOnce(async () => {
      await h.adapter.setTokenData({
        identifier: 'id-2',
        account_identifier: 'other',
        access_token: 'other-access',
        refresh_token: 'other-refresh',
        expires_at: now + 500_000,
        refresh_expires_at: now + 700_000
      });
      return { ok: true, json: async () => ({ status: 'ERROR', reason: 'GRANT_REVOKED' }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = new ApiFacade({
      baseUrl: 'http://example.test',
      session: h.session,
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    await expect(api.getPublicKey()).rejects.toMatchObject({ code: 'GRANT_REVOKED' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(reauthSpy).not.toHaveBeenCalled();
    expect(h.getToken()?.refresh_token).toBe('other-refresh');
  });

  it('does not continue protected call under another account if account changes during refresh', async () => {
    const h = createHarness({ expires_at: now - 1, refresh_expires_at: now + 60_000 });
    const reauthSpy = vi.fn();
    h.events.on('reauthRequired', reauthSpy);

    const fetchMock = vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === '/api/guest/refresh') {
        await h.adapter.setTokenData({
          identifier: 'id-2',
          account_identifier: 'other',
          access_token: 'other-access',
          refresh_token: 'other-refresh',
          expires_at: now + 500_000,
          refresh_expires_at: now + 700_000
        });
        return {
          ok: true,
          json: async () => ({
            status: 'OK',
            identifier: 'id-1',
            account_identifier: 'demo',
            access_token: 'stale-rotated-access',
            refresh_token: 'stale-rotated-refresh',
            expires_at: now + 400_000,
            refresh_expires_at: now + 600_000
          })
        } as any;
      }
      return { ok: true, json: async () => ({ status: 'OK', pubkey: 'should-not-run' }) } as any;
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = new ApiFacade({
      baseUrl: 'http://example.test',
      session: h.session,
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    await expect(api.getPublicKey()).rejects.toMatchObject({ code: 'REFRESH_TOKEN_INVALID' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(reauthSpy).not.toHaveBeenCalled();
    expect(h.getToken()?.refresh_token).toBe('other-refresh');
  });

  it('does not let a late GRANT_REVOKED clear storage while a replacement grant refresh is in flight past expiry', async () => {
    vi.stubGlobal('navigator', {});
    let currentTime = 2_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentTime);
    try {
      const grantA: TokensData = {
        identifier: 'id-1',
        account_identifier: 'demo',
        access_token: 'grant-a-access',
        refresh_token: 'grant-a-refresh',
        expires_at: currentTime + 100_000,
        refresh_expires_at: currentTime + 200_000
      };
      const grantB: TokensData = {
        identifier: 'id-1',
        account_identifier: 'demo',
        access_token: 'grant-b-old-access',
        refresh_token: 'grant-b-refresh',
        expires_at: currentTime - 1_000,
        refresh_expires_at: currentTime + 500
      };
      const grantBRotated: TokensData = {
        identifier: 'id-1',
        account_identifier: 'demo',
        access_token: 'grant-b-fresh-access',
        refresh_token: 'grant-b-rotated',
        expires_at: currentTime + 100_000,
        refresh_expires_at: currentTime + 600_000
      };

      const h = createHarness(grantA);
      const reauthSpy = vi.fn();
      h.events.on('reauthRequired', reauthSpy);

      let grantAInFlight!: () => void;
      const onGrantAInFlight = new Promise<void>((resolve) => { grantAInFlight = resolve; });
      let releaseGrantA!: () => void;
      const gateGrantA = new Promise<void>((resolve) => { releaseGrantA = resolve; });

      let grantBRefreshStarted!: () => void;
      const onGrantBRefreshStarted = new Promise<void>((resolve) => { grantBRefreshStarted = resolve; });
      let releaseGrantBRefresh!: () => void;
      const gateGrantBRefresh = new Promise<void>((resolve) => { releaseGrantBRefresh = resolve; });

      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        if (path === '/api/guest/refresh') {
          grantBRefreshStarted();
          await gateGrantBRefresh;
          return { ok: true, json: async () => ({ status: 'OK', ...grantBRotated }) } as any;
        }
        const auth = new Headers(init?.headers).get('Authorization') ?? '';
        if (auth === 'Bearer grant-a-access') {
          grantAInFlight();
          await gateGrantA;
          return { ok: true, json: async () => ({ status: 'ERROR', reason: 'GRANT_REVOKED' }) } as any;
        }
        return { ok: true, json: async () => ({ status: 'OK', pubkey: 'pubkey-b' }) } as any;
      });
      vi.stubGlobal('fetch', fetchMock);

      h.adapter.lockScope = 'shared';
      const apiA = new ApiFacade({
        baseUrl: 'http://example.test',
        session: h.session,
        events: h.events,
        clientKeyStore: h.clientKeyStore
      });
      const apiB = new ApiFacade({
        baseUrl: 'http://example.test',
        session: h.session,
        events: h.events,
        clientKeyStore: h.clientKeyStore
      });

      const callA = apiA.getPublicKey();
      await onGrantAInFlight;

      await h.session.setTokenData(grantB);
      const callB = apiB.getPublicKey();
      await onGrantBRefreshStarted;

      // Advance past grantB's refresh_expires_at and release grantA's late GRANT_REVOKED.
      currentTime += 1_000;
      releaseGrantA();
      await expect(callA).rejects.toMatchObject({ code: 'GRANT_REVOKED' });

      releaseGrantBRefresh();
      await expect(callB).resolves.toBe('pubkey-b');
      expect(h.getToken()?.refresh_token).toBe('grant-b-rotated');
      expect(reauthSpy).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('binds the exact bearer token selected by requireAuth even if storage switches before fetch', async () => {
    const h = createHarness({ expires_at: now + 100_000, refresh_expires_at: now + 200_000 });
    let firstRead = true;
    h.adapter.getTokenData.mockImplementation(async () => {
      if (firstRead) {
        firstRead = false;
        const initial = h.getToken();
        await h.adapter.setTokenData({
          identifier: 'id-2',
          account_identifier: 'other',
          access_token: 'other-access',
          refresh_token: 'other-refresh',
          expires_at: now + 500_000,
          refresh_expires_at: now + 700_000
        });
        return initial;
      }
      return h.getToken();
    });

    const authHeaders: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      authHeaders.push(headers.get('Authorization') ?? '');
      return { ok: true, json: async () => ({ status: 'ERROR', reason: 'GRANT_REVOKED' }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = new ApiFacade({
      baseUrl: 'http://example.test',
      session: h.session,
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    await expect(api.getPublicKey()).rejects.toMatchObject({ code: 'GRANT_REVOKED' });
    expect(authHeaders).toEqual(['Bearer old-access']);
    expect(h.getToken()?.refresh_token).toBe('other-refresh');
  });

  it('serializes refreshes across instances when navigator.locks is unavailable', async () => {
    vi.stubGlobal('navigator', {});

    const h = createHarness({ expires_at: now - 1, refresh_expires_at: now + 60_000 });
    const usedRefreshTokens: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === '/api/guest/refresh') {
        usedRefreshTokens.push(JSON.parse(String(init?.body)).refresh_token);
        await new Promise((resolve) => setTimeout(resolve, 10));
        return {
          ok: true,
          json: async () => ({
            status: 'OK',
            identifier: 'id-1',
            account_identifier: 'demo',
            access_token: 'new-access',
            refresh_token: 'refresh-2',
            expires_at: now + 500_000,
            refresh_expires_at: now + 700_000
          })
        } as any;
      }
      return { ok: true, json: async () => ({ status: 'OK', pubkey: 'pubkey-123' }) } as any;
    });
    vi.stubGlobal('fetch', fetchMock);

    h.adapter.lockScope = 'http://example.test';
    const makeTab = () => new ApiFacade({
      baseUrl: 'http://example.test',
      session: new SessionManager(h.adapter, new TypedEventBus()),
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    await Promise.all([makeTab().getPublicKey(), makeTab().getPublicKey()]);

    expect(usedRefreshTokens).toEqual(['refresh-1']);
    expect(h.getToken()?.refresh_token).toBe('refresh-2');
  });

  it('does not unconditionally clear storage when tokens vanish before refresh lock', async () => {
    const h = createHarness({ expires_at: now - 1, refresh_expires_at: now + 60_000 });
    const reauthSpy = vi.fn();
    h.events.on('reauthRequired', reauthSpy);

    let reads = 0;
    h.adapter.getTokenData.mockImplementation(async () => {
      reads += 1;
      if (reads === 1) return h.getToken();
      return null;
    });

    const api = new ApiFacade({
      baseUrl: 'http://example.test',
      session: h.session,
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    await expect(api.getPublicKey()).rejects.toMatchObject({ code: 'NOT_AUTHENTICATED' });
    expect(h.adapter.clearTokenData).not.toHaveBeenCalled();
    expect(reauthSpy).not.toHaveBeenCalled();
  });

  it('conditionally clears a replacement expired refresh token without wiping a newer sign-in', async () => {
    const h = createHarness({ expires_at: now - 20_000, refresh_expires_at: now - 10_000 });
    const reauthSpy = vi.fn();
    h.events.on('reauthRequired', reauthSpy);

    const initial = h.getToken()!;
    const secondExpired: TokensData = {
      ...initial,
      refresh_token: 'refresh-expired-2',
      refresh_expires_at: now - 5_000
    };
    const freshSignIn: TokensData = {
      ...initial,
      access_token: 'fresh-access',
      refresh_token: 'fresh-refresh',
      expires_at: now + 500_000,
      refresh_expires_at: now + 700_000
    };

    let reads = 0;
    h.adapter.getTokenData.mockImplementation(async () => {
      reads += 1;
      if (reads === 1) return initial;
      if (reads === 2) return secondExpired;
      await h.adapter.setTokenData(freshSignIn);
      return freshSignIn;
    });

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ status: 'OK', pubkey: 'pubkey-fresh' })
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = new ApiFacade({
      baseUrl: 'http://example.test',
      session: h.session,
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    await expect(api.getPublicKey()).resolves.toBe('pubkey-fresh');
    expect(h.adapter.clearTokenData).not.toHaveBeenCalled();
    expect(reauthSpy).not.toHaveBeenCalled();
    expect(h.getToken()?.refresh_token).toBe('fresh-refresh');
  });

  it('refuses to retry signEvent under a different JWT grant sub under the same account on ACCESS_TOKEN_EXPIRED', async () => {
    const toBase64Url = (obj: object) =>
      btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const makeJwt = (sub: string, jti: string) =>
      `${toBase64Url({ alg: 'HS256', typ: 'JWT' })}.${toBase64Url({ sub, jti })}.sig`;
    const grantAJwt = makeJwt('grant-key-a', 'jti-1');
    const grantBJwt = makeJwt('grant-key-b', 'jti-2');

    const h = createHarness({
      identifier: 'id-1',
      account_identifier: 'demo',
      access_token: grantAJwt,
      refresh_token: 'r-grant-a',
      expires_at: now + 100_000,
      refresh_expires_at: now + 200_000
    });
    const reauthSpy = vi.fn();
    h.events.on('reauthRequired', reauthSpy);

    const authHeaders: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      authHeaders.push(new Headers(init?.headers).get('Authorization') ?? '');
      // Another grant for a different key under the SAME account replaced storage.
      await h.adapter.setTokenData({
        identifier: 'id-1',
        account_identifier: 'demo',
        access_token: grantBJwt,
        refresh_token: 'r-grant-b',
        expires_at: now + 500_000,
        refresh_expires_at: now + 700_000
      });
      return { ok: true, json: async () => ({ status: 'ERROR', reason: 'ACCESS_TOKEN_EXPIRED' }) } as any;
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = new ApiFacade({
      baseUrl: 'http://example.test',
      session: h.session,
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    await expect(api.signEvent('{"kind":1}')).rejects.toMatchObject({ code: 'REFRESH_TOKEN_INVALID' });
    expect(authHeaders).toEqual([`Bearer ${grantAJwt}`]);
    expect(reauthSpy).not.toHaveBeenCalled();
    expect(h.getToken()?.refresh_token).toBe('r-grant-b');
  });

  it('retries signEvent when storage rotated within the same JWT grant sub', async () => {
    const toBase64Url = (obj: object) =>
      btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const makeJwt = (sub: string, jti: string) =>
      `${toBase64Url({ alg: 'HS256', typ: 'JWT' })}.${toBase64Url({ sub, jti })}.sig`;
    const grantAJwt1 = makeJwt('grant-key-a', 'jti-1');
    const grantAJwt2 = makeJwt('grant-key-a', 'jti-2');

    const h = createHarness({
      identifier: 'id-1',
      account_identifier: 'demo',
      access_token: grantAJwt1,
      refresh_token: 'r-grant-a-1',
      expires_at: now + 100_000,
      refresh_expires_at: now + 200_000
    });

    const authHeaders: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('Authorization') ?? '';
      authHeaders.push(auth);
      if (auth === `Bearer ${grantAJwt1}`) {
        await h.adapter.setTokenData({
          identifier: 'id-1',
          account_identifier: 'demo',
          access_token: grantAJwt2,
          refresh_token: 'r-grant-a-2',
          expires_at: now + 500_000,
          refresh_expires_at: now + 700_000
        });
        return { ok: true, json: async () => ({ status: 'ERROR', reason: 'ACCESS_TOKEN_EXPIRED' }) } as any;
      }
      return { ok: true, json: async () => ({ status: 'OK', signedEvent: '{"id":"signed-by-a"}' }) } as any;
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = new ApiFacade({
      baseUrl: 'http://example.test',
      session: h.session,
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    await expect(api.signEvent('{"kind":1}')).resolves.toBe('{"id":"signed-by-a"}');
    expect(authHeaders).toEqual([`Bearer ${grantAJwt1}`, `Bearer ${grantAJwt2}`]);
  });

  it('retries the original call when a malformed access token is refreshed into a valid JWT from the same refresh token', async () => {
    const toBase64Url = (obj: object) =>
      btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const freshJwt = `${toBase64Url({ alg: 'HS256', typ: 'JWT' })}.${toBase64Url({ sub: 'grant-1', jti: 'jti-2' })}.sig`;

    const h = createHarness({
      identifier: 'id-1',
      account_identifier: 'demo',
      access_token: 'malformed-not-a-jwt',
      refresh_token: 'r-1',
      expires_at: now + 100_000,
      refresh_expires_at: now + 200_000
    });

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === '/api/guest/refresh') {
        return {
          ok: true,
          json: async () => ({
            status: 'OK',
            identifier: 'id-1',
            account_identifier: 'demo',
            access_token: freshJwt,
            refresh_token: 'r-2',
            expires_at: now + 500_000,
            refresh_expires_at: now + 700_000
          })
        } as any;
      }
      const auth = new Headers(init?.headers).get('Authorization');
      if (auth === 'Bearer malformed-not-a-jwt') {
        return { ok: true, json: async () => ({ status: 'ERROR', reason: 'ACCESS_TOKEN_INVALID' }) } as any;
      }
      expect(auth).toBe(`Bearer ${freshJwt}`);
      return { ok: true, json: async () => ({ status: 'OK', signedEvent: '{"id":"signed-ok"}' }) } as any;
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = new ApiFacade({
      baseUrl: 'http://example.test',
      session: h.session,
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    await expect(api.signEvent('{"kind":1}')).resolves.toBe('{"id":"signed-ok"}');
    expect(h.getToken()?.refresh_token).toBe('r-2');
  });

  it('does not fail a newly signed-in account by joining a previous account refresh', async () => {
    const alice: TokensData = {
      identifier: 'alice',
      account_identifier: 'alice',
      access_token: 'alice-old',
      refresh_token: 'alice-r1',
      expires_at: now - 1,
      refresh_expires_at: now + 600_000
    };
    const bob: TokensData = {
      identifier: 'bob',
      account_identifier: 'bob',
      access_token: 'bob-old',
      refresh_token: 'bob-r1',
      expires_at: now - 1,
      refresh_expires_at: now + 600_000
    };
    const h = createHarness(alice);
    let aliceStarted!: () => void;
    const aliceInFlight = new Promise<void>((resolve) => { aliceStarted = resolve; });
    let releaseAlice!: () => void;
    const gateAlice = new Promise<void>((resolve) => { releaseAlice = resolve; });

    const refreshTokens: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === '/api/guest/refresh') {
        const { refresh_token } = JSON.parse(String(init?.body));
        refreshTokens.push(refresh_token);
        if (refresh_token === 'alice-r1') {
          aliceStarted();
          await gateAlice;
          return {
            ok: true,
            json: async () => ({
              status: 'OK',
              ...alice,
              access_token: 'alice-new',
              refresh_token: 'alice-r2',
              expires_at: now + 500_000
            })
          } as any;
        }
        return {
          ok: true,
          json: async () => ({
            status: 'OK',
            ...bob,
            access_token: 'bob-new',
            refresh_token: 'bob-r2',
            expires_at: now + 500_000
          })
        } as any;
      }
      return { ok: true, json: async () => ({ status: 'OK', pubkey: 'bob-pubkey' }) } as any;
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = new ApiFacade({
      baseUrl: 'http://example.test',
      session: h.session,
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    const aliceCall = api.getPublicKey();
    await aliceInFlight;
    await h.session.setTokenData(bob);

    const bobCall = api.getPublicKey();
    releaseAlice();

    await expect(aliceCall).rejects.toMatchObject({ code: 'REFRESH_TOKEN_INVALID' });
    await expect(bobCall).resolves.toBe('bob-pubkey');
    expect(refreshTokens).toEqual(['alice-r1', 'bob-r1']);
    expect(h.getToken()?.refresh_token).toBe('bob-r2');
  });

  it('keeps a stable refresh lock when both identifier and account_identifier are empty so rotation does not split locks', async () => {
    vi.stubGlobal('navigator', {});
    const h = createHarness({
      identifier: '',
      account_identifier: '',
      access_token: 'a1',
      refresh_token: 'r1',
      expires_at: now - 1_000,
      refresh_expires_at: now + 600_000
    });

    let r1RefreshStarted!: () => void;
    const onR1RefreshStarted = new Promise<void>((resolve) => { r1RefreshStarted = resolve; });
    let releaseR1Refresh!: () => void;
    const gateR1Refresh = new Promise<void>((resolve) => { releaseR1Refresh = resolve; });

    let r2RefreshStarted!: () => void;
    const onR2RefreshStarted = new Promise<void>((resolve) => { r2RefreshStarted = resolve; });
    let releaseR2Refresh!: () => void;
    const gateR2Refresh = new Promise<void>((resolve) => { releaseR2Refresh = resolve; });

    const mintedRefreshTokens: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === '/api/guest/refresh') {
        const { refresh_token } = JSON.parse(String(init?.body)) as { refresh_token: string };
        mintedRefreshTokens.push(refresh_token);
        if (refresh_token === 'r1') {
          r1RefreshStarted();
          await gateR1Refresh;
          return {
            ok: true,
            json: async () => ({
              status: 'OK',
              identifier: '',
              account_identifier: '',
              access_token: 'a2-still-expired',
              refresh_token: 'r2',
              expires_at: now - 500,
              refresh_expires_at: now + 600_000
            })
          } as any;
        }
        if (refresh_token === 'r2') {
          r2RefreshStarted();
          await gateR2Refresh;
          return {
            ok: true,
            json: async () => ({
              status: 'OK',
              identifier: '',
              account_identifier: '',
              access_token: 'a3-fresh',
              refresh_token: 'r3',
              expires_at: now + 500_000,
              refresh_expires_at: now + 700_000
            })
          } as any;
        }
      }
      return { ok: true, json: async () => ({ status: 'OK', pubkey: 'pubkey-ok' }) } as any;
    });
    vi.stubGlobal('fetch', fetchMock);

    h.adapter.lockScope = 'shared-empty-id-slot';
    const makeApi = () => new ApiFacade({
      baseUrl: 'http://example.test',
      useLegacyRefreshLock: false,
      session: h.session,
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    const api1 = makeApi();
    const api2 = makeApi();
    const api3 = makeApi();

    // api1 starts refreshing r1 -> r2 (still expired access_token); api2 queues behind api1 on r1.
    const call1 = api1.getPublicKey();
    await onR1RefreshStarted;
    const call2 = api2.getPublicKey();
    await Promise.resolve();

    // Release r1 refresh; api2 acquires the lock, reads r2 (still expired), and starts minting r2.
    releaseR1Refresh();
    await onR2RefreshStarted;

    // api3 reads r2 directly from storage while api2 is minting r2; api3 must serialize on the SAME lock.
    const call3 = api3.getPublicKey();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(mintedRefreshTokens).toEqual(['r1', 'r2']);
    releaseR2Refresh();

    await Promise.all([call1, call2, call3]);
    expect(mintedRefreshTokens).toEqual(['r1', 'r2']);
    expect(h.getToken()?.refresh_token).toBe('r3');
  });

  it('mints a fresh token for a replacement grant rejected with ACCESS_TOKEN_INVALID instead of joining an older grant refresh', async () => {
    const grant1: TokensData = {
      identifier: 'id-1',
      account_identifier: 'demo',
      access_token: 'grant1-old',
      refresh_token: 'r1',
      expires_at: now - 1,
      refresh_expires_at: now + 600_000
    };
    const grant2: TokensData = {
      identifier: 'id-1',
      account_identifier: 'demo',
      access_token: 'grant2-rejected',
      refresh_token: 'r2',
      expires_at: now + 500_000,
      refresh_expires_at: now + 600_000
    };
    const h = createHarness(grant1);
    let r1Started!: () => void;
    const onR1Started = new Promise<void>((resolve) => { r1Started = resolve; });
    let releaseR1!: () => void;
    const gateR1 = new Promise<void>((resolve) => { releaseR1 = resolve; });

    const bearersSent: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === '/api/guest/refresh') {
        const { refresh_token } = JSON.parse(String(init?.body));
        if (refresh_token === 'r1') {
          r1Started();
          await gateR1;
          return {
            ok: true,
            json: async () => ({
              status: 'OK',
              ...grant1,
              access_token: 'grant1-new',
              refresh_token: 'r1-next',
              expires_at: now + 500_000
            })
          } as any;
        }
        if (refresh_token === 'r2') {
          return {
            ok: true,
            json: async () => ({
              status: 'OK',
              ...grant2,
              access_token: 'grant2-fresh',
              refresh_token: 'r2-next',
              expires_at: now + 500_000
            })
          } as any;
        }
      }
      const auth = new Headers(init?.headers).get('Authorization') ?? '';
      bearersSent.push(auth);
      if (auth === 'Bearer grant2-rejected') {
        return { ok: true, json: async () => ({ status: 'ERROR', reason: 'ACCESS_TOKEN_INVALID' }) } as any;
      }
      return { ok: true, json: async () => ({ status: 'OK', pubkey: 'pubkey-ok' }) } as any;
    });
    vi.stubGlobal('fetch', fetchMock);

    const api = new ApiFacade({
      baseUrl: 'http://example.test',
      session: h.session,
      events: h.events,
      clientKeyStore: h.clientKeyStore
    });

    const firstCall = api.getPublicKey();
    await onR1Started;

    // A replacement grant lands on disk while grant1's refresh is still in flight.
    await h.session.setTokenData(grant2);
    const secondCall = api.getPublicKey();

    releaseR1();
    const [firstResult, secondResult] = await Promise.all([firstCall, secondCall]);
    expect(firstResult).toBe('pubkey-ok');
    expect(secondResult).toBe('pubkey-ok');
    expect(bearersSent).toContain('Bearer grant2-fresh');
    const r2RefreshCalls = fetchMock.mock.calls.filter(([url, init]) => {
      if (new URL(url as string).pathname !== '/api/guest/refresh') return false;
      return JSON.parse(String((init as RequestInit | undefined)?.body)).refresh_token === 'r2';
    });
    expect(r2RefreshCalls.length).toBe(1);
    expect(h.getToken()?.refresh_token).toBe('r2-next');
  });

  it('waits for an in-flight refresh instead of clearing the token when the clock passes refresh_expires_at', async () => {
    vi.stubGlobal('navigator', {});
    let currentTime = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentTime);
    try {
      const expiringToken: TokensData = {
        identifier: 'id-boundary',
        account_identifier: 'demo',
        access_token: 'old-access',
        refresh_token: 'r-boundary',
        expires_at: currentTime - 1_000,
        refresh_expires_at: currentTime + 500
      };
      const rotatedToken: TokensData = {
        identifier: 'id-boundary',
        account_identifier: 'demo',
        access_token: 'fresh-access',
        refresh_token: 'r-rotated',
        expires_at: currentTime + 60_000,
        refresh_expires_at: currentTime + 600_000
      };

      const h = createHarness(expiringToken);
      const reauthSpy = vi.fn();
      h.events.on('reauthRequired', reauthSpy);
      let refreshStarted!: () => void;
      const onRefreshStarted = new Promise<void>((resolve) => { refreshStarted = resolve; });
      let releaseRefresh!: () => void;
      const gateRefresh = new Promise<void>((resolve) => { releaseRefresh = resolve; });

      const fetchMock = vi.fn(async (url: string) => {
        const path = new URL(url).pathname;
        if (path === '/api/guest/refresh') {
          refreshStarted();
          await gateRefresh;
          return {
            ok: true,
            json: async () => ({ status: 'OK', ...rotatedToken })
          } as any;
        }
        return { ok: true, json: async () => ({ status: 'OK', pubkey: 'pubkey-ok' }) } as any;
      });
      vi.stubGlobal('fetch', fetchMock);

      h.adapter.lockScope = 'shared-scope';
      const apiA = new ApiFacade({
        baseUrl: 'http://example.test',
        session: h.session,
        events: h.events,
        clientKeyStore: h.clientKeyStore
      });
      const apiB = new ApiFacade({
        baseUrl: 'http://example.test',
        session: h.session,
        events: h.events,
        clientKeyStore: h.clientKeyStore
      });

      const firstLookup = apiA.getPublicKey();
      await onRefreshStarted;

      // Advance past refresh_expires_at while apiA's valid refresh is still in flight.
      currentTime += 1_000;
      const secondLookup = apiB.getPublicKey();
      await Promise.resolve();
      await Promise.resolve();

      releaseRefresh();
      const [firstResult, secondResult] = await Promise.all([firstLookup, secondLookup]);
      expect(firstResult).toBe('pubkey-ok');
      expect(secondResult).toBe('pubkey-ok');
      expect(h.getToken()?.refresh_token).toBe('r-rotated');
      expect(reauthSpy).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });
});
