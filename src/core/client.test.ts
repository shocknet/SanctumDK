import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSanctumDK } from './client';
import { ErrorCode } from './errors';
import type { SanctumStorageAdapter, TokensData } from '../types';

describe('createSanctumDK', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('destroy() prevents widget.mount() reuse', async () => {
    const client = createSanctumDK({ url: 'https://auth.example.com' });
    await client.destroy();
    expect(() => client.widget.mount({ containerId: 'missing' })).toThrowError(
      expect.objectContaining({ code: ErrorCode.ALREADY_DESTROYED })
    );
  });

  it('serializes built-in token storage writes across clients with different URLs sharing storageAdapter', async () => {
    vi.stubGlobal('navigator', {});
    const backing = new Map<string, string>();
    const expired: TokensData = {
      identifier: 'id-1',
      account_identifier: 'demo',
      access_token: 'old',
      refresh_token: 'r-expired',
      expires_at: Date.now() - 10_000,
      refresh_expires_at: Date.now() - 5_000
    };
    const fresh: TokensData = {
      identifier: 'id-2',
      account_identifier: 'demo-2',
      access_token: 'fresh',
      refresh_token: 'r-fresh',
      expires_at: Date.now() + 60_000,
      refresh_expires_at: Date.now() + 600_000
    };

    let readCount = 0;
    let holdClearRead!: () => void;
    const onClearRead = new Promise<void>((resolve) => { holdClearRead = resolve; });
    let releaseClearRead!: () => void;
    const gateClearRead = new Promise<void>((resolve) => { releaseClearRead = resolve; });

    const storageAdapter: SanctumStorageAdapter = {
      async getItem(key: string) {
        readCount += 1;
        // 1st read is requireAuth(); 2nd read is inside clearIfRefreshMatches()
        if (readCount === 2) {
          holdClearRead();
          await gateClearRead;
        }
        return backing.get(key) ?? null;
      },
      async setItem(key: string, value: string) {
        backing.set(key, value);
      },
      async removeItem(key: string) {
        backing.delete(key);
      }
    };

    const clientA = createSanctumDK({ url: 'https://a.example.test', storageAdapter });
    const clientB = createSanctumDK({ url: 'https://b.example.test', storageAdapter });

    await clientA.session.setTokenData(expired);
    readCount = 0;

    const expiredCall = clientA.api.getPublicKey().catch((err) => err);
    await onClearRead;
    const freshSave = clientB.session.setTokenData(fresh);
    releaseClearRead();

    await Promise.all([expiredCall, freshSave]);

    const stored = await clientB.session.getTokenData();
    expect(stored?.refresh_token).toBe('r-fresh');
  });

  it('serializes refreshes across clients with different URLs sharing built-in storageAdapter', async () => {
    vi.stubGlobal('navigator', {});
    const backing = new Map<string, string>();
    const storageAdapter: SanctumStorageAdapter = {
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key, value) => { backing.set(key, value); },
      removeItem: (key) => { backing.delete(key); }
    };

    const expired: TokensData = {
      identifier: 'id-1',
      account_identifier: 'demo',
      access_token: 'old',
      refresh_token: 'r-1',
      expires_at: Date.now() - 1000,
      refresh_expires_at: Date.now() + 600_000
    };

    const mintedRefreshTokens: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === '/api/guest/refresh') {
        mintedRefreshTokens.push(JSON.parse(String(init?.body)).refresh_token);
        await new Promise((resolve) => setTimeout(resolve, 10));
        return {
          ok: true,
          json: async () => ({
            status: 'OK',
            identifier: 'id-1',
            account_identifier: 'demo',
            access_token: 'fresh-access',
            refresh_token: 'r-2',
            expires_at: Date.now() + 500_000,
            refresh_expires_at: Date.now() + 700_000
          })
        } as any;
      }
      return { ok: true, json: async () => ({ status: 'OK', pubkey: 'pubkey-123' }) } as any;
    });
    vi.stubGlobal('fetch', fetchMock);

    const clientA = createSanctumDK({ url: 'https://a.example.test', storageAdapter });
    const clientB = createSanctumDK({ url: 'https://b.example.test', storageAdapter });
    await clientA.session.setTokenData(expired);

    const [a, b] = await Promise.all([clientA.api.getPublicKey(), clientB.api.getPublicKey()]);
    expect(a).toBe('pubkey-123');
    expect(b).toBe('pubkey-123');
    expect(mintedRefreshTokens).toEqual(['r-1']);
    expect((await clientB.session.getTokenData())?.refresh_token).toBe('r-2');
  });

  it('does not let a stalled custom token adapter read block setTokenData on unrelated adapters', async () => {
    vi.stubGlobal('navigator', {});
    const expired: TokensData = {
      identifier: 'id-stalled',
      account_identifier: 'alice',
      access_token: 'old',
      refresh_token: 'r-expired',
      expires_at: Date.now() - 10_000,
      refresh_expires_at: Date.now() - 5_000
    };
    const fresh: TokensData = {
      identifier: 'id-fresh',
      account_identifier: 'bob',
      access_token: 'fresh',
      refresh_token: 'r-fresh',
      expires_at: Date.now() + 60_000,
      refresh_expires_at: Date.now() + 600_000
    };

    let readCount = 0;
    let holdClearRead!: () => void;
    const onClearRead = new Promise<void>((resolve) => { holdClearRead = resolve; });
    let releaseClearRead!: () => void;
    const gateClearRead = new Promise<void>((resolve) => { releaseClearRead = resolve; });

    const stalledClient = createSanctumDK({
      url: 'https://same.example.test',
      tokenDataAdapter: {
        lockScope: 'https://same.example.test:profile-a',
        getTokenData: async () => {
          readCount += 1;
          // 1st read is requireAuth(); 2nd read is inside clearIfRefreshMatches()
          if (readCount === 2) {
            holdClearRead();
            await gateClearRead;
          }
          return expired;
        },
        setTokenData: () => undefined,
        clearTokenData: () => undefined,
      },
    });

    let bobTokens: TokensData | null = null;
    const otherProfileClient = createSanctumDK({
      url: 'https://same.example.test',
      tokenDataAdapter: {
        lockScope: 'https://same.example.test:profile-b',
        getTokenData: () => bobTokens,
        setTokenData: (tokens) => { bobTokens = tokens; },
        clearTokenData: () => { bobTokens = null; },
      },
    });

    let inMemoryTokens: TokensData | null = null;
    const inMemoryClient = createSanctumDK({
      url: 'https://same.example.test',
      tokenDataAdapter: {
        lockScope: 'https://same.example.test:memory',
        getTokenData: () => inMemoryTokens,
        setTokenData: (tokens) => { inMemoryTokens = tokens; },
        clearTokenData: () => { inMemoryTokens = null; },
      },
    });

    const stalledCall = stalledClient.api.getPublicKey().catch((err) => err);
    await onClearRead;

    // Both an unrelated profile and an independent in-memory client must complete
    // immediately while profile-a's conditional clear read is stalled.
    await otherProfileClient.session.setTokenData(fresh);
    await inMemoryClient.session.setTokenData(fresh);
    expect((await otherProfileClient.session.getTokenData())?.refresh_token).toBe('r-fresh');
    expect((await inMemoryClient.session.getTokenData())?.refresh_token).toBe('r-fresh');

    releaseClearRead();
    await stalledCall;
  });

  it('serializes storage writes across custom token adapters that share the same lockScope', async () => {
    vi.stubGlobal('navigator', {});
    const expired: TokensData = {
      identifier: 'id-1',
      account_identifier: 'alice',
      access_token: 'old',
      refresh_token: 'r-expired',
      expires_at: Date.now() - 10_000,
      refresh_expires_at: Date.now() - 5_000
    };
    const fresh: TokensData = {
      identifier: 'id-2',
      account_identifier: 'alice',
      access_token: 'fresh',
      refresh_token: 'r-fresh',
      expires_at: Date.now() + 60_000,
      refresh_expires_at: Date.now() + 600_000
    };

    let stored: TokensData | null = expired;
    let readCount = 0;
    let holdClearRead!: () => void;
    const onClearRead = new Promise<void>((resolve) => { holdClearRead = resolve; });
    let releaseClearRead!: () => void;
    const gateClearRead = new Promise<void>((resolve) => { releaseClearRead = resolve; });

    const lockScope = 'https://same.example.test:profile-a';
    const clientA = createSanctumDK({
      url: 'https://same.example.test',
      tokenDataAdapter: {
        lockScope,
        getTokenData: async () => {
          readCount += 1;
          if (readCount === 2) {
            holdClearRead();
            await gateClearRead;
          }
          return stored;
        },
        setTokenData: (tokens) => { stored = tokens; },
        clearTokenData: () => { stored = null; },
      },
    });
    const clientB = createSanctumDK({
      url: 'https://same.example.test',
      tokenDataAdapter: {
        lockScope,
        getTokenData: () => stored,
        setTokenData: (tokens) => { stored = tokens; },
        clearTokenData: () => { stored = null; },
      },
    });

    const expiredCall = clientA.api.getPublicKey().catch((err) => err);
    await onClearRead;
    const freshSave = clientB.session.setTokenData(fresh);
    releaseClearRead();

    await Promise.all([expiredCall, freshSave]);
    expect(stored?.refresh_token).toBe('r-fresh');
  });

  it('does not let a stalled refresh with an empty identifier block other profiles or in-memory clients', async () => {
    vi.stubGlobal('navigator', {});
    const now = Date.now();
    const makeExpiring = (account: string, refresh: string): TokensData => ({
      identifier: '',
      account_identifier: account,
      access_token: `${account}-old`,
      refresh_token: refresh,
      expires_at: now - 1_000,
      refresh_expires_at: now + 600_000
    });

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === '/api/guest/refresh') {
        const body = JSON.parse(String(init?.body)) as { refresh_token: string };
        return {
          ok: true,
          json: async () => ({
            status: 'OK',
            identifier: '',
            account_identifier: body.refresh_token,
            access_token: `${body.refresh_token}-fresh`,
            refresh_token: `${body.refresh_token}-next`,
            expires_at: now + 60_000,
            refresh_expires_at: now + 600_000
          })
        } as any;
      }
      const auth = new Headers(init?.headers).get('Authorization') ?? '';
      return { ok: true, json: async () => ({ status: 'OK', pubkey: `pk:${auth}` }) } as any;
    });
    vi.stubGlobal('fetch', fetchMock);

    let aliceReads = 0;
    let aliceStalled!: () => void;
    const onAliceStalled = new Promise<void>((resolve) => { aliceStalled = resolve; });
    let releaseAlice!: () => void;
    const gateAlice = new Promise<void>((resolve) => { releaseAlice = resolve; });

    const aliceTokens = makeExpiring('alice', 'r-alice');
    const aliceClient = createSanctumDK({
      url: 'https://same.example.test',
      tokenDataAdapter: {
        lockScope: 'https://same.example.test:alice',
        getTokenData: async () => {
          aliceReads += 1;
          // 1st read is requireAuth(); 2nd read is inside refreshAcrossTabs() holding Alice's lock
          if (aliceReads === 2) {
            aliceStalled();
            await gateAlice;
          }
          return aliceTokens;
        },
        setTokenData: () => undefined,
        clearTokenData: () => undefined,
      },
    });

    let bobTokens: TokensData | null = makeExpiring('bob', 'r-bob');
    const bobClient = createSanctumDK({
      url: 'https://same.example.test',
      tokenDataAdapter: {
        lockScope: 'https://same.example.test:bob',
        getTokenData: () => bobTokens,
        setTokenData: (tokens) => { bobTokens = tokens; },
        clearTokenData: () => { bobTokens = null; },
      },
    });

    let memTokens: TokensData | null = makeExpiring('mem', 'r-mem');
    const memClient = createSanctumDK({
      url: 'https://same.example.test',
      tokenDataAdapter: {
        lockScope: 'https://same.example.test:mem',
        getTokenData: () => memTokens,
        setTokenData: (tokens) => { memTokens = tokens; },
        clearTokenData: () => { memTokens = null; },
      },
    });

    const aliceCall = aliceClient.api.getPublicKey();
    await onAliceStalled;

    // Both Bob and the independent in-memory client must complete their refreshes
    // immediately while Alice's empty-identifier refresh is stalled.
    const [bobPk, memPk] = await Promise.all([
      bobClient.api.getPublicKey(),
      memClient.api.getPublicKey(),
    ]);
    expect(bobPk).toBe('pk:Bearer r-bob-fresh');
    expect(memPk).toBe('pk:Bearer r-mem-fresh');

    releaseAlice();
    await expect(aliceCall).resolves.toBe('pk:Bearer r-alice-fresh');
  });

  it('reads lockScope when the lock is taken, so a later change is used', async () => {
    const requested: string[] = [];
    vi.stubGlobal('navigator', {
      locks: {
        request: (name: string, fn: () => Promise<unknown>) => {
          requested.push(name);
          return fn();
        }
      }
    });
    const fresh: TokensData = {
      identifier: 'id-1',
      account_identifier: 'demo',
      access_token: 'fresh',
      refresh_token: 'r-fresh',
      expires_at: Date.now() + 60_000,
      refresh_expires_at: Date.now() + 600_000
    };
    const adapter = {
      lockScope: 'profile-a',
      getTokenData: () => fresh,
      setTokenData: () => undefined,
      clearTokenData: () => undefined,
    };
    const client = createSanctumDK({ url: 'https://scope.example.test', tokenDataAdapter: adapter });
    await client.session.setTokenData(fresh);
    adapter.lockScope = 'profile-b';
    await client.session.clear();
    expect(requested).toContain('sanctum-sdk-storage:profile-a');
    expect(requested).toContain('sanctum-sdk-storage:profile-b');
  });

  it('preserves refresh coordination across two clients sharing a tokenDataAdapter lockScope', async () => {
    vi.stubGlobal('navigator', {});
    let stored: TokensData | null = {
      identifier: 'id-shared',
      account_identifier: 'demo',
      access_token: 'old',
      refresh_token: 'r-1',
      expires_at: Date.now() - 1_000,
      refresh_expires_at: Date.now() + 600_000
    };
    const sharedAdapter = {
      lockScope: 'shared-profile',
      getTokenData: () => stored,
      setTokenData: (tokens: TokensData) => { stored = tokens; },
      clearTokenData: () => { stored = null; },
    };

    const minted: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === '/api/guest/refresh') {
        minted.push(JSON.parse(String(init?.body)).refresh_token);
        await new Promise((resolve) => setTimeout(resolve, 10));
        return {
          ok: true,
          json: async () => ({
            status: 'OK',
            identifier: 'id-shared',
            account_identifier: 'demo',
            access_token: 'fresh',
            refresh_token: 'r-2',
            expires_at: Date.now() + 500_000,
            refresh_expires_at: Date.now() + 700_000
          })
        } as any;
      }
      return { ok: true, json: async () => ({ status: 'OK', pubkey: 'pubkey-shared' }) } as any;
    });
    vi.stubGlobal('fetch', fetchMock);

    const clientA = createSanctumDK({ url: 'https://shared.example.test', tokenDataAdapter: sharedAdapter });
    const clientB = createSanctumDK({ url: 'https://shared.example.test', tokenDataAdapter: sharedAdapter });

    const [a, b] = await Promise.all([clientA.api.getPublicKey(), clientB.api.getPublicKey()]);
    expect(a).toBe('pubkey-shared');
    expect(b).toBe('pubkey-shared');
    expect(minted).toEqual(['r-1']);
  });
});
