import { withRefreshLock } from './refreshLock.js';

class SessionManager {
    constructor(tokenDataAdapter, events) {
        this.tokenDataAdapter = tokenDataAdapter;
        this.events = events;
    }
    /** The adapter's current lockScope. Not cached: the app may change the string. */
    currentLockScope() {
        const scope = this.tokenDataAdapter.lockScope;
        if (typeof scope !== 'string' || scope.length === 0) {
            throw new Error('tokenDataAdapter.lockScope is required');
        }
        return scope;
    }
    storageLockName() {
        return `sanctum-sdk-storage:${this.currentLockScope()}`;
    }
    async getTokenData() {
        return Promise.resolve(this.tokenDataAdapter.getTokenData());
    }
    async setTokenData(tokensData) {
        await withRefreshLock(this.storageLockName(), async () => {
            await Promise.resolve(this.tokenDataAdapter.setTokenData(tokensData));
        });
        this.events.emit('tokenChange', tokensData);
        this.events.emit('tokensUpdated', tokensData);
        this.events.emit('authStateChanged', 'authenticated');
    }
    async clear() {
        await withRefreshLock(this.storageLockName(), async () => {
            await Promise.resolve(this.tokenDataAdapter.clearTokenData());
        });
        this.events.emit('tokenChange', null);
        this.events.emit('authStateChanged', 'idle');
    }
    async updateTokensAfterRefresh(tokensData) {
        await withRefreshLock(this.storageLockName(), async () => {
            await Promise.resolve(this.tokenDataAdapter.setTokenData(tokensData));
        });
        this.events.emit('tokenChange', tokensData);
        this.events.emit('tokensUpdated', tokensData);
    }
    async updateTokensIfRefreshMatches(expectedRefreshToken, tokensData) {
        const result = await withRefreshLock(this.storageLockName(), async () => {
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
    async clearIfRefreshMatches(expectedRefreshToken) {
        const result = await withRefreshLock(this.storageLockName(), async () => {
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

export { SessionManager };
//# sourceMappingURL=sessionManager.js.map
