import type { TokenDataAdapter, TokensData } from '../types';
import { TypedEventBus } from '../core/events';
import { withRefreshLock } from './refreshLock';

export type ConditionalUpdateResult =
  | { status: 'updated'; tokens: TokensData }
  | { status: 'replaced'; tokens: TokensData }
  | { status: 'cleared' };

export type ConditionalClearResult =
  | { status: 'revoked' }
  | { status: 'replaced'; tokens: TokensData }
  | { status: 'cleared' };

export class SessionManager {
  constructor(
    private tokenDataAdapter: TokenDataAdapter,
    private events: TypedEventBus
  ) {}

  /** The adapter's current lockScope. Not cached: the app may change the string. */
  currentLockScope(): string {
    const scope = this.tokenDataAdapter.lockScope;
    if (typeof scope !== 'string' || scope.length === 0) {
      throw new Error('tokenDataAdapter.lockScope is required');
    }
    return scope;
  }

  private storageLockName(): string {
    return `sanctum-sdk-storage:${this.currentLockScope()}`;
  }

  async getTokenData(): Promise<TokensData | null> {
    return Promise.resolve(this.tokenDataAdapter.getTokenData());
  }

  async setTokenData(tokensData: TokensData): Promise<void> {
    await withRefreshLock(this.storageLockName(), async () => {
      await Promise.resolve(this.tokenDataAdapter.setTokenData(tokensData));
    });
    this.events.emit('tokenChange', tokensData);
    this.events.emit('tokensUpdated', tokensData);
    this.events.emit('authStateChanged', 'authenticated');
  }

  async clear(): Promise<void> {
    await withRefreshLock(this.storageLockName(), async () => {
      await Promise.resolve(this.tokenDataAdapter.clearTokenData());
    });
    this.events.emit('tokenChange', null);
    this.events.emit('authStateChanged', 'idle');
  }

  async updateTokensAfterRefresh(tokensData: TokensData): Promise<void> {
    await withRefreshLock(this.storageLockName(), async () => {
      await Promise.resolve(this.tokenDataAdapter.setTokenData(tokensData));
    });
    this.events.emit('tokenChange', tokensData);
    this.events.emit('tokensUpdated', tokensData);
  }

  async updateTokensIfRefreshMatches(
    expectedRefreshToken: string,
    tokensData: TokensData
  ): Promise<ConditionalUpdateResult> {
    const result = await withRefreshLock<ConditionalUpdateResult>(this.storageLockName(), async () => {
      const latest = await Promise.resolve(this.tokenDataAdapter.getTokenData());
      if (!latest) {
        return { status: 'cleared' };
      }
      if (latest.refresh_token !== expectedRefreshToken) {
        return { status: 'replaced', tokens: latest };
      }
      await Promise.resolve(this.tokenDataAdapter.setTokenData(tokensData));
      return { status: 'updated', tokens: tokensData };
    });
    if (result.status === 'updated') {
      this.events.emit('tokenChange', result.tokens);
      this.events.emit('tokensUpdated', result.tokens);
    }
    return result;
  }

  async clearIfRefreshMatches(expectedRefreshToken: string): Promise<ConditionalClearResult> {
    const result = await withRefreshLock<ConditionalClearResult>(this.storageLockName(), async () => {
      const latest = await Promise.resolve(this.tokenDataAdapter.getTokenData());
      if (!latest) {
        return { status: 'cleared' };
      }
      if (latest.refresh_token !== expectedRefreshToken) {
        return { status: 'replaced', tokens: latest };
      }
      await Promise.resolve(this.tokenDataAdapter.clearTokenData());
      return { status: 'revoked' };
    });
    if (result.status === 'revoked') {
      this.events.emit('tokenChange', null);
      this.events.emit('authStateChanged', 'idle');
    }
    return result;
  }
}
