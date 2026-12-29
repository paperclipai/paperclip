const TOTAL_CHARACTER_SLOTS = 12;
const RESERVED_DRAG_OVERLAY_SLOTS = 1;
const SHARED_NON_DRAG_SLOTS = TOTAL_CHARACTER_SLOTS - RESERVED_DRAG_OVERLAY_SLOTS;

const activeNonDragOwners = new Set<symbol>();
const sharedListeners = new Set<() => void>();

function notifyShared() {
  for (const listener of sharedListeners) listener();
}

function createCharacterSlots(limit: number, options: { sharedBudget: boolean }) {
  let owners: ReadonlySet<symbol> = new Set();
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of listeners) listener(); };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (options.sharedBudget) sharedListeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (options.sharedBudget) sharedListeners.delete(listener);
      };
    },
    getSnapshot() { return owners; },
    acquire(id: symbol) {
      if (owners.has(id)) return true;
      if (owners.size >= limit) return false;
      if (options.sharedBudget && activeNonDragOwners.size >= SHARED_NON_DRAG_SLOTS) return false;
      owners = new Set([...owners, id]);
      if (options.sharedBudget) {
        activeNonDragOwners.add(id);
        notifyShared();
      } else {
        notify();
      }
      return true;
    },
    release(id: symbol) {
      if (!owners.has(id)) return;
      const next = new Set(owners);
      next.delete(id);
      owners = next;
      if (options.sharedBudget) {
        activeNonDragOwners.delete(id);
        notifyShared();
      } else {
        notify();
      }
    },
  };
}

export const characterSlot = createCharacterSlots(1, { sharedBudget: true });
export const orgChartCharacterSlots = createCharacterSlots(8, { sharedBudget: true });
export const sidebarGridCharacterSlots = createCharacterSlots(6, { sharedBudget: true });
export const dragOverlayCharacterSlot = createCharacterSlots(RESERVED_DRAG_OVERLAY_SLOTS, { sharedBudget: false });
