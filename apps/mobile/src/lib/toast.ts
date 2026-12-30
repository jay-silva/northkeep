type Listener = (message: string) => void;
let listener: Listener | null = null;

export function onToast(next: Listener): () => void {
  listener = next;
  return () => {
    if (listener === next) listener = null;
  };
}

/** A short word such as "Saved", shown over whichever screen is open next. */
export function showToast(message: string): void {
  listener?.(message);
}
