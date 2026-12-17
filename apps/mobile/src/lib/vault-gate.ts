
export interface VaultGate {
  run<T>(fn: () => T | Promise<T>): Promise<T>;
  readonly held: boolean;
  readonly pending: number;
}

export function createVaultGate(): VaultGate {
  let tail: Promise<void> = Promise.resolve();
  let held = false;
  let pending = 0;

  async function run<T>(fn: () => T | Promise<T>): Promise<T> {
    pending += 1;
    const previous = tail;
    let release: () => void = () => {};
    tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous.catch(() => undefined);
    held = true;
    try {
      return await fn();
    } finally {
      held = false;
      pending -= 1;
      release();
    }
  }

  return {
    run,
    get held() {
      return held;
    },
    get pending() {
      return pending;
    },
  };
}

export const vaultGate: VaultGate = createVaultGate();
