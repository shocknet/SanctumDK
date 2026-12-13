import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionManager } from './sessionManager';
import { TypedEventBus } from '../core/events';
import type { TokensData } from '../types';

describe('SessionManager', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('emits token and auth state events on set and clear', async () => {
    let token: TokensData | null = null;
    const adapter = {
      lockScope: 'test',
      getTokenData: vi.fn(async () => token),
      setTokenData: vi.fn(async (data: TokensData) => { token = data; }),
      clearTokenData: vi.fn(async () => { token = null; })
    };
    const events = new TypedEventBus();
    const manager = new SessionManager(adapter, events);
    const tokenChange = vi.fn();
    const authState = vi.fn();
    events.on('tokenChange', tokenChange);
    events.on('authStateChanged', authState);

    await manager.setTokenData({
      identifier: 'id-1',
      account_identifier: 'demo',
      access_token: 'a',
      refresh_token: 'b',
      expires_at: Date.now() + 1000,
      refresh_expires_at: Date.now() + 10000
    });
    await manager.clear();

    expect(tokenChange).toHaveBeenCalledTimes(2);
    expect(authState).toHaveBeenCalledWith('authenticated');
    expect(authState).toHaveBeenCalledWith('idle');
  });

  it('serializes clearIfRefreshMatches with external writers via the shared global fallback queue when navigator.locks is unavailable', async () => {
    vi.stubGlobal('navigator', {});
    const lockScope = 'https://sanctum.example';
    const lockName = `sanctum-sdk-storage:${lockScope}`;
    const expired: TokensData = {
      identifier: 'id-1',
      account_identifier: 'demo',
      access_token: 'old',
      refresh_token: 'r-expired',
      expires_at: Date.now() - 1000,
      refresh_expires_at: Date.now() - 500
    };
    const fresh: TokensData = {
      ...expired,
      access_token: 'fresh',
      refresh_token: 'r-fresh',
      expires_at: Date.now() + 60_000,
      refresh_expires_at: Date.now() + 600_000
    };

    let token: TokensData | null = expired;
    let readStarted!: () => void;
    const onReadStarted = new Promise<void>((resolve) => { readStarted = resolve; });
    let allowReadReturn!: () => void;
    const gateRead = new Promise<void>((resolve) => { allowReadReturn = resolve; });

    const adapter = {
      lockScope,
      getTokenData: vi.fn(async () => {
        readStarted();
        await gateRead;
        return token;
      }),
      setTokenData: vi.fn(async (data: TokensData) => { token = data; }),
      clearTokenData: vi.fn(async () => { token = null; })
    };
    const manager = new SessionManager(adapter, new TypedEventBus());

    const clearPromise = manager.clearIfRefreshMatches('r-expired');
    await onReadStarted;

    // External writer (e.g. wallet2 sanctumTokensStore) using the shared global fallback queue.
    const host = globalThis as Record<PropertyKey, unknown>;
    const queues = host[Symbol.for('sanctum-sdk.lockQueues')] as Map<string, Promise<unknown>>;
    expect(queues).toBeInstanceOf(Map);
    const prev = queues.get(lockName) ?? Promise.resolve();
    const externalWrite = prev.then(async () => {
      token = fresh;
    });
    queues.set(lockName, externalWrite.then(() => undefined, () => undefined));

    allowReadReturn();
    const [clearResult] = await Promise.all([clearPromise, externalWrite]);

    expect(clearResult).toEqual({ status: 'revoked' });
    expect(token?.refresh_token).toBe('r-fresh');
  });
});
