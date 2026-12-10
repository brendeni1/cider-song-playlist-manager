/**
 * Small helpers shared by the two ways of reading playlists.
 */

/** Runs at most `max` tasks at once; the rest wait their turn. */
export class Limiter {
  private active = 0;
  private waiting: (() => void)[] = [];
  private max: number;

  constructor(max: number) {
    this.max = max;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active++;
    try {
      return await task();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

// Timing of reads since the last takeReadStats(), to show where the time goes
const stats = { requests: 0, ms: 0 };

/** Times one read. */
export async function timedRead<T>(task: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    return await task();
  } finally {
    stats.requests++;
    stats.ms += performance.now() - started;
  }
}

/** The requests made and the time they took, since the last call. */
export function takeReadStats(): { requests: number; ms: number } {
  const snapshot = { ...stats };
  stats.requests = 0;
  stats.ms = 0;
  return snapshot;
}
