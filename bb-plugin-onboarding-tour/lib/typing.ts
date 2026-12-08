// Types the sample task into the real composer, one character at a time, and
// puts the draft back exactly as it was when the step ends. It never submits.

export interface DraftSnapshot {
  text: string;
  mentions: readonly unknown[];
  isEmpty: boolean;
}

/** The part of bb's composer handle the typist uses. */
export interface DraftWriter {
  read(): DraftSnapshot;
  /** Replace the text; mentions become empty. */
  write(text: string): void;
  /** Put a snapshot back (text and mentions; attachments are left alone). */
  restore(snapshot: DraftSnapshot): void;
}

export type TypingResult = "typed" | "skipped-draft" | "cancelled" | "failed";

export interface TypingOptions {
  /** Milliseconds before character `index`; 0 types everything at once. */
  delay(index: number, char: string): number;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
  /** Called after each write with the text typed so far. */
  onProgress?(typed: string): void;
}

export interface TypingSession {
  readonly done: Promise<TypingResult>;
  /** Stop typing and restore the draft. Safe to call more than once. */
  cleanup(): void;
  /** True while the composer holds text this session wrote. */
  readonly dirty: boolean;
}

/** A natural rhythm: a little slower after spaces and punctuation. */
export function humanDelay(index: number, char: string, previous: string | undefined): number {
  if (index === 0) return 120;
  if (previous && /[,.:;!?]/.test(previous)) return 160;
  if (char === " ") return 55;
  return 32 + ((index * 37) % 23);
}

/**
 * Start typing `text`. A draft that already holds something the person wrote
 * is never touched: the session ends at once with "skipped-draft", and the
 * bubble shows the typing inside its own example instead.
 */
export function startTyping(writer: DraftWriter, text: string, options: TypingOptions): TypingSession {
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let original: DraftSnapshot | null = null;
  let timer: unknown = null;
  let finished = false;
  let wrote = false;
  let resolveDone!: (result: TypingResult) => void;
  const done = new Promise<TypingResult>((resolve) => {
    resolveDone = resolve;
  });
  const finish = (result: TypingResult) => {
    if (finished) return;
    finished = true;
    resolveDone(result);
  };

  try {
    original = writer.read();
  } catch {
    finish("failed");
  }
  if (original && !original.isEmpty) finish("skipped-draft");

  let index = 0;
  const step = () => {
    timer = null;
    if (finished) return;
    index += 1;
    const typed = text.slice(0, index);
    try {
      writer.write(typed);
      wrote = true;
      options.onProgress?.(typed);
    } catch {
      finish("failed");
      return;
    }
    if (index >= text.length) finish("typed");
    else schedule();
  };
  const schedule = () => {
    const ms = options.delay(index, text[index] ?? "");
    if (ms <= 0) {
      // Reduced motion: write the whole text in one go.
      index = text.length - 1;
      step();
      return;
    }
    timer = setTimer(step, ms);
  };
  if (!finished) {
    if (text.length === 0) finish("typed");
    else schedule();
  }

  return {
    done,
    get dirty() {
      return wrote;
    },
    cleanup() {
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      finish("cancelled");
      if (wrote && original) {
        wrote = false;
        try {
          writer.restore(original);
        } catch {
          // The composer is gone (the person navigated away); nothing to restore.
        }
      }
    },
  };
}
