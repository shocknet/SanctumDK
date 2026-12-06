import { TypedEventBus } from './events.js';
import { getDefaultStorageAdapter } from '../storage/defaultStorage.js';
import { createStorageTokenDataAdapter, TOKEN_STORAGE_KEY } from '../storage/tokenStore.js';
import { ClientKeyStore } from '../storage/clientKeyStore.js';
import { SessionManager } from '../session/sessionManager.js';
import { ApiFacade } from '../api/apiFacade.js';
import { WidgetController } from '../widget/widgetController.js';

const deriveWebsocketUrl = (url) => {
    return url.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
};
const assertUrl = (name, value) => {
    try {
        new URL(value);
    }
    catch {
        throw new Error(`${name} is not a valid URL: ${value}`);
    }
};
const ADAPTER_LOCK_SCOPES_KEY = Symbol.for('sanctum-sdk.adapterLockScopes');
let nextAdapterLockId = 0;
const getAdapterLockScopes = () => {
    const host = globalThis;
    let scopes = host[ADAPTER_LOCK_SCOPES_KEY];
    if (!scopes) {
        scopes = new WeakMap();
        host[ADAPTER_LOCK_SCOPES_KEY] = scopes;
    }
    return scopes;
};
const createIsolatedLockScope = () => {
    const random = typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    return `adapter:${random}:${++nextAdapterLockId}`;
};
const getCustomAdapterLockScope = (adapter) => {
    if (adapter.lockScope) {
        return adapter.lockScope;
    }
    const scopes = getAdapterLockScopes();
    let scope = scopes.get(adapter);
    if (!scope) {
        scope = createIsolatedLockScope();
        scopes.set(adapter, scope);
    }
    return scope;
};
const createSanctumDK = (config) => {
    assertUrl('url', config.url);
    const baseUrl = config.url.replace(/\/+$/, '');
    const rawWebsocketUrl = config.websocketUrl ?? deriveWebsocketUrl(baseUrl);
    assertUrl('websocketUrl', rawWebsocketUrl);
    const websocketUrl = rawWebsocketUrl.replace(/\/+$/, '');
    const storageAdapter = config.storageAdapter ?? getDefaultStorageAdapter();
    const tokenDataAdapter = config.tokenDataAdapter ?? createStorageTokenDataAdapter(storageAdapter);
    const events = new TypedEventBus();
    const hasCustomAdapter = Boolean(config.tokenDataAdapter);
    const customLockScope = config.tokenDataAdapter
        ? getCustomAdapterLockScope(config.tokenDataAdapter)
        : undefined;
    const storageLockScope = hasCustomAdapter ? customLockScope : TOKEN_STORAGE_KEY;
    const refreshLockScope = hasCustomAdapter ? customLockScope : TOKEN_STORAGE_KEY;
    const useLegacyRefreshLock = !hasCustomAdapter || Boolean(config.tokenDataAdapter?.lockScope);
    const session = new SessionManager(tokenDataAdapter, events, storageLockScope);
    const clientKeyStore = new ClientKeyStore(storageAdapter, config.getClientKey);
    const apiFacade = new ApiFacade({
        baseUrl,
        lockScope: refreshLockScope,
        useLegacyRefreshLock,
        session,
        events,
        clientKeyStore,
    });
    const widgetController = new WidgetController({
        sanctumUrl: baseUrl,
        websocketUrl,
        session,
        events,
        clientKeyStore,
        returnTo: config.returnTo,
        lifecycleAdapter: config.lifecycleAdapter
    });
    const eventApi = {
        onTokenChange: (handler) => events.on('tokenChange', handler),
        onTokensUpdated: (handler) => events.on('tokensUpdated', handler),
        onReauthRequired: (handler) => events.on('reauthRequired', handler),
        onAuthStateChanged: (handler) => events.on('authStateChanged', handler)
    };
    const sessionApi = {
        getTokenData: () => session.getTokenData(),
        setTokenData: (tokensData) => session.setTokenData(tokensData),
        clear: () => session.clear()
    };
    return {
        api: apiFacade,
        widget: {
            mount: (options) => widgetController.mount(options),
            unmount: () => widgetController.unmount(),
            setTheme: (theme) => widgetController.setTheme(theme)
        },
        session: sessionApi,
        events: eventApi,
        async destroy() {
            widgetController.destroy();
            events.clear();
        }
    };
};

export { createSanctumDK };
//# sourceMappingURL=client.js.map
