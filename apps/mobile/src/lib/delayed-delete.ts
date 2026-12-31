/** Deleting wipes the text at once, so the only honest undo is to wait before doing it. */
export const UNDO_MS = 10_000;

/** Remembers which ids are on their way out, so closing the app cannot bring them back. */
export interface DeleteStore {
  load(): string[];
  save(ids: string[]): void;
}

export interface DelayedDelete {
  /** Ids on their way out. Replaced, never changed in place, so React sees it. */
  pending(): ReadonlySet<string>;
  subscribe(listener: () => void): () => void;
  /** Hides `ids` now and runs the real delete when the time to undo is up. An earlier batch is deleted first. */
  start(ids: readonly string[], run: (ids: string[]) => Promise<unknown>, failed: (err: unknown) => void): void;
  /** After the app was closed in the middle: finish what the store still holds, at the next unlock. */
  resume(store: DeleteStore, run: (ids: string[]) => Promise<unknown>, failed: (err: unknown) => void): void;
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
  let store: DeleteStore | null = null;
  const running = new Set<string>();
  const remember = () => store?.save([...new Set([...running, ...(finish ? pending : [])])]);
  const listeners = new Set<() => void>();
  const set = (next: ReadonlySet<string>) => {
    pending = next;
    for (const listener of listeners) listener();
  };
  const queue = (batch: string[], run: (ids: string[]) => Promise<unknown>, failed: (err: unknown) => void) => {
    finish = () => {
      finish = null;
      for (const id of batch) running.add(id);
      void run(batch)
        .catch(failed)
        .finally(() => {
          for (const id of batch) running.delete(id);
          // A newer batch keeps its own rows hidden.
          if (batch.some((id) => pending.has(id))) set(new Set([...pending].filter((id) => !batch.includes(id))));
          remember();
        });
    };
    set(new Set(batch));
    remember();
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
      queue([...ids], run, failed);
      timer = setTimeout(() => {
        if (ready) finish?.();
        else due = true;
      }, wait);
    },
    resume(from, run, failed) {
      if (store !== null) return;
      store = from;
      const ids = from.load();
      if (ids.length === 0 || pending.size > 0) return;
      queue(ids, run, failed);
      if (ready) finish?.();
      else due = true;
    },
    undo() {
      if (finish === null) return false;
      clearTimeout(timer);
      finish = null;
      due = false;
      set(new Set());
      remember();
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
