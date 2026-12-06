const FALLBACK_QUEUES_KEY = Symbol.for('sanctum-sdk.lockQueues');
function getFallbackQueues() {
    const host = globalThis;
    let queues = host[FALLBACK_QUEUES_KEY];
    if (!queues) {
        queues = new Map();
        host[FALLBACK_QUEUES_KEY] = queues;
    }
    return queues;
}
function withFallbackLock(name, fn) {
    const fallbackQueues = getFallbackQueues();
    const prev = fallbackQueues.get(name) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(() => undefined, () => undefined);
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
async function withRefreshLock(name, fn) {
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (!locks)
        return withFallbackLock(name, fn);
    return locks.request(name, fn);
}

export { withRefreshLock };
//# sourceMappingURL=refreshLock.js.map
