import type { TokenDataAdapter, TokensData } from '../types';
import { TypedEventBus } from '../core/events';
export type ConditionalUpdateResult = {
    status: 'updated';
    tokens: TokensData;
} | {
    status: 'replaced';
    tokens: TokensData;
} | {
    status: 'cleared';
};
export type ConditionalClearResult = {
    status: 'revoked';
} | {
    status: 'replaced';
    tokens: TokensData;
} | {
    status: 'cleared';
};
export declare class SessionManager {
    private tokenDataAdapter;
    private events;
    constructor(tokenDataAdapter: TokenDataAdapter, events: TypedEventBus);
    /** The adapter's current lockScope. Not cached: the app may change the string. */
    currentLockScope(): string;
    private storageLockName;
    getTokenData(): Promise<TokensData | null>;
    setTokenData(tokensData: TokensData): Promise<void>;
    clear(): Promise<void>;
    updateTokensAfterRefresh(tokensData: TokensData): Promise<void>;
    updateTokensIfRefreshMatches(expectedRefreshToken: string, tokensData: TokensData): Promise<ConditionalUpdateResult>;
    clearIfRefreshMatches(expectedRefreshToken: string): Promise<ConditionalClearResult>;
}
