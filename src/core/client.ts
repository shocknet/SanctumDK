import type {
  SanctumDKConfig,
  SanctumDK,
  SanctumDKEvents,
  SessionApi,
  TokenDataAdapter,
  TokensData
} from '../types';
import { TypedEventBus } from './events';
import { getDefaultStorageAdapter } from '../storage/defaultStorage';
import { createStorageTokenDataAdapter, TOKEN_STORAGE_KEY } from '../storage/tokenStore';
import { ClientKeyStore } from '../storage/clientKeyStore';
import { SessionManager } from '../session/sessionManager';
import { ApiFacade } from '../api/apiFacade';
import { WidgetController } from '../widget/widgetController';

const deriveWebsocketUrl = (url: string): string => {
  return url.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
};

const assertUrl = (name: string, value: string): void => {
  try {
    new URL(value);
  } catch {
    throw new Error(`${name} is not a valid URL: ${value}`);
  }
};

const ADAPTER_LOCK_SCOPES_KEY = Symbol.for('sanctum-sdk.adapterLockScopes');
let nextAdapterLockId = 0;

const getAdapterLockScopes = (): WeakMap<TokenDataAdapter, string> => {
  const host = globalThis as Record<PropertyKey, unknown>;
  let scopes = host[ADAPTER_LOCK_SCOPES_KEY] as WeakMap<TokenDataAdapter, string> | undefined;
  if (!scopes) {
    scopes = new WeakMap<TokenDataAdapter, string>();
    host[ADAPTER_LOCK_SCOPES_KEY] = scopes;
  }
  return scopes;
};

const createIsolatedLockScope = (): string => {
  const random =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `adapter:${random}:${++nextAdapterLockId}`;
};

const getCustomAdapterLockScope = (adapter: TokenDataAdapter): string => {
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

export const createSanctumDK = (config: SanctumDKConfig): SanctumDK => {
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
  const storageLockScope = hasCustomAdapter ? customLockScope! : TOKEN_STORAGE_KEY;
  const refreshLockScope = hasCustomAdapter ? customLockScope! : TOKEN_STORAGE_KEY;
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

  const eventApi: SanctumDKEvents = {
    onTokenChange: (handler) => events.on('tokenChange', handler),
    onTokensUpdated: (handler) => events.on('tokensUpdated', handler),
    onReauthRequired: (handler) => events.on('reauthRequired', handler),
    onAuthStateChanged: (handler) => events.on('authStateChanged', handler)
  };

  const sessionApi: SessionApi = {
    getTokenData: () => session.getTokenData(),
    setTokenData: (tokensData: TokensData) => session.setTokenData(tokensData),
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
