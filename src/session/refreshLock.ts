const FALLBACK_QUEUES_KEY = Symbol.for('sanctum-sdk.lockQueues');

function getFallbackQueues(): Map<string, Promise<unknown>> {
  const host = globalThis as Record<PropertyKey, unknown>;
  let queues = host[FALLBACK_QUEUES_KEY] as Map<string, Promise<unknown>> | undefined;
  if (!queues) {
    queues = new Map<string, Promise<unknown>>();
    host[FALLBACK_QUEUES_KEY] = queues;
  }
  return queues;
}

function withFallbackLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const fallbackQueues = getFallbackQueues();
  const prev = fallbackQueues.get(name) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(
    () => undefined,
    () => undefined
  );
  fallbackQueues.set(name, tail);
  void tail.then(() => {
    if (fallbackQueues.get(name) === tail) {
      fallbackQueues.delete(name);
    }
  });
  return next;
}

// Sanctum rotates refresh tokens and revokes the grant when a used one comes back,
// so tabs sharing token storage must refresh one at a time.
export async function withRefreshLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks) return withFallbackLock(name, fn);
  return locks.request(name, fn);
}
