/** Deleting wipes the text at once, so the only honest undo is to wait before doing it. */
export const UNDO_MS = 10_000;

export interface DelayedDelete {
  /** Ids on their way out. Replaced, never changed in place, so React sees it. */
  pending(): ReadonlySet<string>;
  subscribe(listener: () => void): () => void;
  /** Hides `ids` now and runs the real delete when the time to undo is up. An earlier batch is deleted first. */
  start(ids: readonly string[], run: (ids: string[]) => Promise<unknown>, failed: (err: unknown) => void): void;
  undo(): boolean;
  /** False while the app is locked: a delete that comes due then waits for the next unlock. */
  setReady(ready: boolean): void;
}

export function createDelayedDelete(wait = UNDO_MS): DelayedDelete {
  let pending: ReadonlySet<string> = new Set();
  let finish: (() => void) | null = null;
  let ready = true;
  let due = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const set = (next: ReadonlySet<string>) => {
    pending = next;
    for (const listener of listeners) listener();
  };
  return {
    pending: () => pending,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start(ids, run, failed) {
      clearTimeout(timer);
      due = false;
      finish?.();
      const batch = [...ids];
      set(new Set(batch));
      finish = () => {
        finish = null;
        void run(batch)
          .catch(failed)
          .finally(() => {
            // A newer batch keeps its own rows hidden.
            if (batch.some((id) => pending.has(id))) set(new Set([...pending].filter((id) => !batch.includes(id))));
          });
      };
      timer = setTimeout(() => {
        if (ready) finish?.();
        else due = true;
      }, wait);
    },
    undo() {
      if (finish === null) return false;
      clearTimeout(timer);
      finish = null;
      due = false;
      set(new Set());
      return true;
    },
    setReady(next) {
      ready = next;
      if (!ready || !due) return;
      due = false;
      finish?.();
    },
  };
}

export const memoryDelete = createDelayedDelete();
