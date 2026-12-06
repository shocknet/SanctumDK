import type { TypedEventBus } from '../core/events';
import type { SessionManager } from '../session/sessionManager';
import type { ClientKeyStore } from '../storage/clientKeyStore';
import type { SanctumApi } from '../types';
type ApiFacadeDeps = {
    baseUrl: string;
    lockScope?: string;
    useLegacyRefreshLock?: boolean;
    session: SessionManager;
    events: TypedEventBus;
    clientKeyStore: ClientKeyStore;
};
export declare class ApiFacade implements SanctumApi {
    private deps;
    private readonly refreshPromises;
    private readonly guestClient;
    constructor(deps: ApiFacadeDeps);
    private createClient;
    private emitReauthAndThrow;
    private resolveExpiredRefreshToken;
    private requireAuth;
    private isRefreshableAuthError;
    private refreshTokensSingleFlight;
    private refreshAcrossTabs;
    private resolveReplacedMintTokens;
    private mintFromRefreshToken;
    private unwrapResult;
    private withRefreshRetry;
    getPublicKey(): Promise<string>;
    getRelays(): Promise<Record<string, {
        read: boolean;
        write: boolean;
    }>>;
    signEvent(event: string): Promise<string>;
    encrypt(plaintext: string, pubkey: string): Promise<string>;
    decrypt(ciphertext: string, pubkey: string): Promise<string>;
    createAuthHeader(url: string, method: string, body?: string): Promise<string>;
}
export {};
