import { runInOriginScope } from "@paperclipai/db/support-session-scope";

interface ScheduledTaskEntry {
  key: string;
  at: number;
  seq: number;
  run: () => void;
  heapIndex: number;
}

export function createWorkScheduler() {
  const tasks = new Map<string, ScheduledTaskEntry>();
  const heap: ScheduledTaskEntry[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let armedAt: number | null = null;
  let stopped = false;
  let firing = false;
  let nextSeq = 0;

  function isBefore(a: ScheduledTaskEntry, b: ScheduledTaskEntry): boolean {
    return a.at !== b.at ? a.at < b.at : a.seq < b.seq;
  }

  function siftUp(index: number) {
    let i = index;
    const item = heap[i]!;
    while (i > 0) {
      const parentIndex = (i - 1) >> 1;
      const parent = heap[parentIndex]!;
      if (!isBefore(item, parent)) break;
      heap[i] = parent;
      parent.heapIndex = i;
      i = parentIndex;
    }
    heap[i] = item;
    item.heapIndex = i;
  }

  function siftDown(index: number) {
    let i = index;
    const length = heap.length;
    const item = heap[i]!;
    while (true) {
      const left = (i << 1) + 1;
      if (left >= length) break;
      const right = left + 1;
      let smallest = left;
      if (right < length && isBefore(heap[right]!, heap[left]!)) {
        smallest = right;
      }
      if (!isBefore(heap[smallest]!, item)) break;
      const child = heap[smallest]!;
      heap[i] = child;
      child.heapIndex = i;
      i = smallest;
    }
    heap[i] = item;
    item.heapIndex = i;
  }

  function pushHeap(entry: ScheduledTaskEntry) {
    entry.heapIndex = heap.length;
    heap.push(entry);
    siftUp(entry.heapIndex);
  }

  function popMin(): ScheduledTaskEntry | undefined {
    const length = heap.length;
    if (length === 0) return undefined;
    const min = heap[0]!;
    min.heapIndex = -1;
    const last = heap.pop()!;
    if (length > 1) {
      heap[0] = last;
      last.heapIndex = 0;
      siftDown(0);
    }
    return min;
  }

  function removeFromHeap(entry: ScheduledTaskEntry) {
    const index = entry.heapIndex;
    if (index < 0) return;
    entry.heapIndex = -1;
    const last = heap.pop()!;
    if (index < heap.length) {
      heap[index] = last;
      last.heapIndex = index;
      siftDown(index);
      if (last.heapIndex === index) {
        siftUp(index);
      }
    }
  }

  const nextWakeAt = () => (heap.length > 0 ? heap[0]!.at : null);

  function arm() {
    if (firing) return;
    const next = nextWakeAt();
    if (stopped || next === null) {
      if (timer) clearTimeout(timer);
      timer = null;
      armedAt = null;
      return;
    }
    if (timer !== null && armedAt === next) return;
    if (timer) clearTimeout(timer);
    armedAt = next;
    timer = setTimeout(() => {
      timer = null;
      armedAt = null;
      const now = Date.now();
      const due: ScheduledTaskEntry[] = [];
      while (heap.length > 0 && heap[0]!.at <= now) {
        due.push(popMin()!);
      }
      firing = true;
      try {
        for (const entry of due) {
          if (tasks.get(entry.key) !== entry) continue;
          tasks.delete(entry.key);
          try {
            // A timer armed by one request also serves everyone else's work.
            runInOriginScope(false, entry.run);
          } catch (error) {
            process.emitWarning(`Scheduled work failed: ${String(error)}`);
          }
        }
      } finally {
        firing = false;
      }
      arm();
    }, Math.min(2_147_483_647, Math.max(0, next - Date.now())));
    timer.unref?.();
  }

  return {
    nextWakeAt,
    schedule(key: string, at: number, run: () => void) {
      if (stopped) return;
      if (!Number.isFinite(at)) throw new Error("Work deadline must be finite");
      const existing = tasks.get(key);
      if (existing) {
        removeFromHeap(existing);
      }
      const entry: ScheduledTaskEntry = {
        key,
        at,
        seq: ++nextSeq,
        run,
        heapIndex: -1,
      };
      tasks.set(key, entry);
      pushHeap(entry);
      arm();
    },
    cancel(key: string) {
      const existing = tasks.get(key);
      if (!existing) return;
      tasks.delete(key);
      removeFromHeap(existing);
      arm();
    },
    stop() {
      stopped = true;
      tasks.clear();
      heap.length = 0;
      if (timer) clearTimeout(timer);
      timer = null;
      armedAt = null;
    },
  };
}
