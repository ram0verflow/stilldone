/** A promise chain per key: work for the same key runs one at a time. */
export class KeyedLock {
  private tails = new Map<string, Promise<unknown>>();
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.tails.set(key, next);
    void next.catch(() => {}).finally(() => { if (this.tails.get(key) === next) this.tails.delete(key); });
    return next;
  }
}
