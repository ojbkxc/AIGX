/**
 * 连接数同步合并（对齐 A2A v3.7.5 `accounts-data.ts` `syncConnections` 增量）：
 * - 并发调用合并为同一次底层请求（inflight 合并，不重复打接口）；
 * - 数值集合未变化时不触发上层状态更新（数值不变不通知页面）；
 * - 各订阅方有各自的取消时机：最后一个订阅方放弃时才真正中止底层请求，避免一个刷新的取消连累另一个。
 */

export function sameConnectionCounts(
  prev: ReadonlyMap<string, number> | null | undefined,
  next: ReadonlyMap<string, number>,
): boolean {
  if (!prev || prev.size !== next.size) return false;
  for (const [key, value] of next) {
    if (prev.get(key) !== value) return false;
  }
  return true;
}

export type ConnectionCoalescer<T> = (load: (signal: AbortSignal) => Promise<T>, callerSignal: AbortSignal) => Promise<T>;

export function createConnectionCoalescer<T>(): ConnectionCoalescer<T> {
  let inflight: { controller: AbortController; promise: Promise<T>; subscribers: number } | null = null;
  return (load, callerSignal) => {
    if (!inflight) {
      const controller = new AbortController();
      const entry = { controller, promise: load(controller.signal), subscribers: 0 };
      inflight = entry;
      const clear = () => {
        if (inflight === entry) inflight = null;
      };
      entry.promise.then(clear, clear);
    }
    const entry = inflight;
    entry.subscribers += 1;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let settledResultKnown = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        entry.subscribers -= 1;
        // 所有订阅方都已取消时中止底层请求；请求已结束则无影响
        if (entry.subscribers === 0 && !settledResultKnown) {
          entry.controller.abort();
        }
      };
      const onAbort = () => {
        finish();
        reject(Object.assign(new DOMException('Aborted', 'AbortError')));
      };
      if (callerSignal.aborted) {
        onAbort();
        return;
      }
      callerSignal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        value => {
          settledResultKnown = true;
          if (settled) return;
          callerSignal.removeEventListener('abort', onAbort);
          finish();
          resolve(value);
        },
        error => {
          settledResultKnown = true;
          if (settled) return;
          callerSignal.removeEventListener('abort', onAbort);
          finish();
          reject(error);
        },
      );
    });
  };
}
