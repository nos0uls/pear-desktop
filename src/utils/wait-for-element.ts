export function waitForElement<T extends Element>(
  selector: string,
  options: { maxRetry: number; retryInterval?: number; signal?: AbortSignal },
): Promise<T | null>;
export function waitForElement<T extends Element>(
  selector: string,
  options: { maxRetry?: never; retryInterval?: number; signal: AbortSignal },
): Promise<T | null>;
export function waitForElement<T extends Element>(
  selector: string,
  options?: { maxRetry?: never; retryInterval?: number; signal?: never },
): Promise<T>;
export function waitForElement<T extends Element>(
  selector: string,
  options: {
    maxRetry?: number;
    retryInterval?: number;
    signal?: AbortSignal;
  } = {
    // Infinite by default — callers await elements that may appear much later
    // (e.g. the lyrics tab header only exists on the watch page)
    maxRetry: -1,
    retryInterval: 100,
  },
): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    let retryCount = 0;
    const maxRetry = options.maxRetry ?? -1;
    const retryInterval = options.retryInterval ?? 100;
    const signal = options.signal;

    // Back off the polling rate for long waits so a never-appearing
    // element doesn't keep a 100ms interval hot forever
    const intervalFor = (count: number) => {
      const backoffFactor = 2 ** Math.floor(count / 100);
      return Math.min(retryInterval * backoffFactor, 1000);
    };

    let timer: NodeJS.Timeout;
    const stop = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      stop();
      resolve(null);
    };

    const check = () => {
      if (signal?.aborted) {
        stop();
        resolve(null);
        return;
      }
      if (maxRetry > 0 && retryCount >= maxRetry) {
        stop();
        resolve(null);
        return;
      }
      const elem = document.querySelector<T>(selector);
      if (!elem) {
        retryCount++;
        timer = setTimeout(check, intervalFor(retryCount));
        return;
      }

      stop();
      resolve(elem);
    };
    // An aborted wait resolves null — without cancellation a stopped plugin
    // would keep polling the page forever (maxRetry: -1 never expires)
    signal?.addEventListener('abort', onAbort);
    timer = setTimeout(check, retryInterval);
  });
}
