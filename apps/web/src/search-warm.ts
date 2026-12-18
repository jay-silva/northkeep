export interface WarmDependencies {
  isUnlocked: () => boolean;
  status: () => Promise<{ runtime: string; embedding_model: string; can_start: boolean }>;
  start: () => Promise<void>;
  listContents: () => Promise<string[]>;
  embed: (text: string) => Promise<unknown>;
  now: () => number;
  retryAfterMs: number;
}

export type WarmState = 'idle' | 'running' | 'done';

export interface SearchWarmer {
  poke(): void;
  reset(): void;
  readonly state: WarmState;
  settled(): Promise<void>;
}

export function createSearchWarmer(deps: WarmDependencies): SearchWarmer {
  let state: WarmState = 'idle';
  let notBefore = 0;
  let current: Promise<void> = Promise.resolve();

  const pass = async (): Promise<void> => {
    let finished = false;
    try {
      if (!deps.isUnlocked()) return;
      let info = await deps.status();
      if (info.runtime !== 'running') {
        if (!info.can_start) return;
        await deps.start();
        info = await deps.status();
        if (info.runtime !== 'running') return;
      }
      if (info.embedding_model !== 'installed') return;
      const contents = await deps.listContents();
      for (const text of contents) {
        if (!deps.isUnlocked()) return;
        await deps.embed(text);
      }
      finished = deps.isUnlocked();
    } catch {
      // A failed launch, a missing model, or an embedder error all mean "not now".
    } finally {
      if (finished) {
        state = 'done';
      } else {
        state = 'idle';
        notBefore = deps.now() + deps.retryAfterMs;
      }
    }
  };

  return {
    poke(): void {
      if (state !== 'idle') return;
      if (deps.now() < notBefore) return;
      if (!deps.isUnlocked()) return;
      state = 'running';
      current = pass();
    },
    reset(): void {
      state = 'idle';
      notBefore = 0;
    },
    get state(): WarmState {
      return state;
    },
    settled(): Promise<void> {
      return current;
    },
  };
}
