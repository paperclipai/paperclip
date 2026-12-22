export function createReceiptSignals() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    committed(receiptId: string) {
      for (const notify of listeners.get(receiptId) ?? []) notify();
    },
    observe(receiptId: string) {
      const group = listeners.get(receiptId) ?? new Set<() => void>();
      let pending = false;
      let wake: (() => void) | undefined;
      const notify = () => {
        if (wake) wake();
        else pending = true;
      };
      group.add(notify);
      listeners.set(receiptId, group);
      return {
        wait(ms: number) {
          if (pending) {
            pending = false;
            return Promise.resolve();
          }
          return new Promise<void>(resolve => {
            function finish() {
              clearTimeout(timer);
              wake = undefined;
              resolve();
            }
            const timer = setTimeout(finish, ms);
            wake = finish;
          });
        },
        close() {
          group.delete(notify);
          if (!group.size && listeners.get(receiptId) === group) listeners.delete(receiptId);
          wake?.();
        },
      };
    },
  };
}
