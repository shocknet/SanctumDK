import { SanctumDKError, ErrorCode, isReauthReason } from '../core/errors.js';
import { withRefreshLock } from '../session/refreshLock.js';
import httpClient from '../proto/http_client.js';

const ACCESS_TOKEN_REFRESH_SKEW_MS = 60000;
function isSameAccount(a, b) {
    return a.identifier === b.identifier && a.account_identifier === b.account_identifier;
}
function extractJwtSub(accessToken) {
    const parts = accessToken.split('.');
    if (parts.length !== 3 || typeof atob !== 'function')
        return null;
    try {
        const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
        const payload = JSON.parse(atob(padded));
        return typeof payload.sub === 'string' && payload.sub.length > 0 ? payload.sub : null;
    }
    catch {
        return null;
    }
}
function isSameGrantSession(a, b) {
    if (!isSameAccount(a, b))
        return false;
    const subA = extractJwtSub(a.access_token);
    const subB = extractJwtSub(b.access_token);
    if (subA !== null || subB !== null) {
        return subA === subB;
    }
    return true;
}
class ApiFacade {
    constructor(deps) {
        this.deps = deps;
        this.refreshPromises = new Map();
        this.guestClient = this.createClient(() => null);
    }
    createClient(getAccessToken) {
        return httpClient({
            baseUrl: this.deps.baseUrl,
            retrieveGuestAuth: async () => '',
            retrieveGuestSensitiveAuth: async () => '',
            retrieveAccessTokenAuth: async () => {
                const token = getAccessToken();
                if (!token) {
                    throw new SanctumDKError('Not authenticated', ErrorCode.NOT_AUTHENTICATED, false);
                }
                return `Bearer ${token}`;
            },
            retrieveLegacyAccessTokenAuth: async () => '',
            retrieveUserAuth: async () => '',
            encryptCallback: async () => {
                throw new Error('encryption callback not enabled');
            },
            decryptCallback: async () => {
                throw new Error('decryption callback not enabled');
            },
            deviceId: '',
        });
    }
    emitReauthAndThrow(reason) {
        this.deps.events.emit('reauthRequired', { reason });
        throw new SanctumDKError('Re-authentication required', reason, false);
    }
    async resolveExpiredRefreshToken(expectedAccount, initialToken, refreshReplacement, maxChecks = 2) {
        let candidate = initialToken;
        for (let attempt = 0; attempt < maxChecks; attempt += 1) {
            const outcome = await this.deps.session.clearIfRefreshMatches(candidate.refresh_token);
            if (outcome.status === 'cleared') {
                throw new SanctumDKError('Not authenticated', ErrorCode.NOT_AUTHENTICATED, false);
            }
            if (outcome.status === 'revoked') {
                return this.emitReauthAndThrow(ErrorCode.REFRESH_TOKEN_EXPIRED);
            }
            if (!isSameGrantSession(expectedAccount, outcome.tokens)) {
                throw new SanctumDKError('Re-authentication required', ErrorCode.REFRESH_TOKEN_EXPIRED, false);
            }
            if (Date.now() < outcome.tokens.refresh_expires_at) {
                if (Date.now() >= outcome.tokens.expires_at - ACCESS_TOKEN_REFRESH_SKEW_MS) {
                    return refreshReplacement(outcome.tokens);
                }
                return outcome.tokens;
            }
            candidate = outcome.tokens;
        }
        throw new SanctumDKError('Re-authentication required', ErrorCode.REFRESH_TOKEN_EXPIRED, false);
    }
    async requireAuth() {
        const tokenData = await this.deps.session.getTokenData();
        if (!tokenData) {
            throw new SanctumDKError('Not authenticated', ErrorCode.NOT_AUTHENTICATED, false);
        }
        if (Date.now() >= tokenData.refresh_expires_at ||
            Date.now() >= tokenData.expires_at - ACCESS_TOKEN_REFRESH_SKEW_MS) {
            return this.refreshTokensSingleFlight(tokenData);
        }
        return tokenData;
    }
    isRefreshableAuthError(reason) {
        return reason === ErrorCode.ACCESS_TOKEN_EXPIRED || reason === ErrorCode.ACCESS_TOKEN_INVALID;
    }
    async refreshTokensSingleFlight(expected) {
        const grantKey = `${expected.identifier}\0${expected.account_identifier}\0${expected.refresh_token}`;
        const existing = this.refreshPromises.get(grantKey);
        if (existing) {
            return existing;
        }
        const promise = this.refreshAcrossTabs(expected);
        this.refreshPromises.set(grantKey, promise);
        try {
            return await promise;
        }
        finally {
            if (this.refreshPromises.get(grantKey) === promise) {
                this.refreshPromises.delete(grantKey);
            }
        }
    }
    async refreshAcrossTabs(expected) {
        const tokenKey = expected.identifier ||
            expected.account_identifier ||
            extractJwtSub(expected.access_token) ||
            'default';
        const primaryLock = `sanctum-sdk-refresh:${this.deps.lockScope ?? this.deps.baseUrl}:${tokenKey}`;
        const shouldAcquireLegacyUrlLock = this.deps.useLegacyRefreshLock !== false;
        const legacyUrlLock = `sanctum-sdk-refresh:${this.deps.baseUrl}:${expected.identifier}`;
        const evaluateAndRefresh = async () => {
            const current = await this.deps.session.getTokenData();
            if (!current) {
                throw new SanctumDKError('Not authenticated', ErrorCode.NOT_AUTHENTICATED, false);
            }
            if (current.refresh_token !== expected.refresh_token) {
                if (!isSameGrantSession(expected, current)) {
                    throw new SanctumDKError('Re-authentication required', ErrorCode.REFRESH_TOKEN_INVALID, false);
                }
                if (Date.now() >= current.refresh_expires_at) {
                    return this.resolveExpiredRefreshToken(expected, current, (tokens) => this.mintFromRefreshToken(tokens));
                }
                if (Date.now() >= current.expires_at - ACCESS_TOKEN_REFRESH_SKEW_MS) {
                    return this.mintFromRefreshToken(current);
                }
                return current;
            }
            if (Date.now() >= current.refresh_expires_at) {
                return this.resolveExpiredRefreshToken(expected, current, (tokens) => this.mintFromRefreshToken(tokens));
            }
            return this.mintFromRefreshToken(current);
        };
        if (!shouldAcquireLegacyUrlLock || primaryLock === legacyUrlLock) {
            return withRefreshLock(primaryLock, evaluateAndRefresh);
        }
        return withRefreshLock(primaryLock, async () => {
            // Read storage under primaryLock BEFORE acquiring legacyUrlLock so a stalled
            // per-profile storage adapter never blocks other profiles on the legacy lock.
            const precheck = await this.deps.session.getTokenData();
            if (!precheck) {
                throw new SanctumDKError('Not authenticated', ErrorCode.NOT_AUTHENTICATED, false);
            }
            if (precheck.refresh_token !== expected.refresh_token) {
                if (!isSameGrantSession(expected, precheck)) {
                    throw new SanctumDKError('Re-authentication required', ErrorCode.REFRESH_TOKEN_INVALID, false);
                }
                if (Date.now() < precheck.refresh_expires_at &&
                    Date.now() < precheck.expires_at - ACCESS_TOKEN_REFRESH_SKEW_MS) {
                    return precheck;
                }
            }
            return withRefreshLock(legacyUrlLock, evaluateAndRefresh);
        });
    }
    async resolveReplacedMintTokens(stale, replacement, allowReplacementRefresh) {
        if (Date.now() >= replacement.refresh_expires_at) {
            return this.resolveExpiredRefreshToken(stale, replacement, (tokens) => allowReplacementRefresh
                ? this.mintFromRefreshToken(tokens, false)
                : Promise.resolve(tokens));
        }
        if (allowReplacementRefresh && Date.now() >= replacement.expires_at - ACCESS_TOKEN_REFRESH_SKEW_MS) {
            return this.mintFromRefreshToken(replacement, false);
        }
        return replacement;
    }
    async mintFromRefreshToken(stale, allowReplacementRefresh = true) {
        const refresh = await this.guestClient.MintFromRefreshToken({ refresh_token: stale.refresh_token });
        if (refresh.status === 'ERROR') {
            if (isReauthReason(refresh.reason)) {
                const outcome = await this.deps.session.clearIfRefreshMatches(stale.refresh_token);
                if (outcome.status === 'cleared') {
                    throw new SanctumDKError('Not authenticated', ErrorCode.NOT_AUTHENTICATED, false);
                }
                if (outcome.status === 'replaced') {
                    if (isSameGrantSession(stale, outcome.tokens)) {
                        return this.resolveReplacedMintTokens(stale, outcome.tokens, allowReplacementRefresh);
                    }
                    throw new SanctumDKError('Re-authentication required', refresh.reason, false);
                }
                return this.emitReauthAndThrow(refresh.reason);
            }
            throw new SanctumDKError(refresh.reason, refresh.reason);
        }
        const { status: _status, ...tokens } = refresh;
        const outcome = await this.deps.session.updateTokensIfRefreshMatches(stale.refresh_token, tokens);
        if (outcome.status === 'cleared') {
            throw new SanctumDKError('Not authenticated', ErrorCode.NOT_AUTHENTICATED, false);
        }
        if (outcome.status === 'replaced') {
            if (isSameGrantSession(stale, outcome.tokens)) {
                return this.resolveReplacedMintTokens(stale, outcome.tokens, allowReplacementRefresh);
            }
            throw new SanctumDKError('Re-authentication required', ErrorCode.REFRESH_TOKEN_INVALID, false);
        }
        return outcome.tokens;
    }
    async unwrapResult(promise) {
        const result = await promise;
        if (result.status === 'OK') {
            const { status: _status, ...payload } = await result;
            return payload;
        }
        throw new SanctumDKError(result.reason, result.reason);
    }
    async withRefreshRetry(token, fn, allowRefreshRetry = true) {
        const client = this.createClient(() => token.access_token);
        try {
            return await this.unwrapResult(fn(client));
        }
        catch (error) {
            if (!(error instanceof SanctumDKError)) {
                throw error;
            }
            if (error.code === ErrorCode.GRANT_REVOKED) {
                const outcome = await this.deps.session.clearIfRefreshMatches(token.refresh_token);
                if (outcome.status === 'cleared') {
                    throw new SanctumDKError('Not authenticated', ErrorCode.NOT_AUTHENTICATED, false);
                }
                if (outcome.status === 'replaced') {
                    // Preserve the replacement tokens without emitting reauthRequired, and do not
                    // retry under an unverified replacement grant that may belong to another signer key.
                    throw new SanctumDKError('Re-authentication required', ErrorCode.GRANT_REVOKED, false);
                }
                return this.emitReauthAndThrow(ErrorCode.GRANT_REVOKED);
            }
            if (!allowRefreshRetry || !this.isRefreshableAuthError(error.code)) {
                throw error;
            }
            const refreshed = await this.refreshTokensSingleFlight(token);
            return this.withRefreshRetry(refreshed, fn, false);
        }
    }
    async getPublicKey() {
        const token = await this.requireAuth();
        const result = await this.withRefreshRetry(token, (c) => c.GetNostrPubKey());
        return result.pubkey;
    }
    async getRelays() {
        const token = await this.requireAuth();
        const result = await this.withRefreshRetry(token, (c) => c.GetNostrRelays());
        return result.relays;
    }
    async signEvent(event) {
        const token = await this.requireAuth();
        const result = await this.withRefreshRetry(token, (c) => c.SignNostrEvent({ usignedEvent: event }));
        return result.signedEvent;
    }
    async encrypt(plaintext, pubkey) {
        const token = await this.requireAuth();
        const result = await this.withRefreshRetry(token, (c) => c.Nip44Encrypt({ plaintext, pubkey }));
        return result.ciphertext;
    }
    async decrypt(ciphertext, pubkey) {
        const token = await this.requireAuth();
        const result = await this.withRefreshRetry(token, (c) => c.Nip44Decrypt({ ciphertext, pubkey }));
        return result.plaintext;
    }
    async createAuthHeader(url, method, body) {
        const token = await this.requireAuth();
        const result = await this.withRefreshRetry(token, (c) => c.Nip98Event({
            url,
            method: method.toUpperCase(),
            request_body: body
        }));
        return result.authorization_header;
    }
}

export { ApiFacade };
//# sourceMappingURL=apiFacade.js.map
