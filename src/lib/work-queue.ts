import { HttpError } from "./http-error.ts";

/** The client left before its turn. 5xx, so failure-counting rate limits don't count it. */
const cancelled = () => new HttpError(503, "REQUEST_CANCELLED", "The request was cancelled.");

/**
 * Runs at most `concurrency` tasks at once and lets at most `maxWaiting` more wait their turn.
 * Beyond that it answers 503 SERVER_BUSY with Retry-After at once, so a rush gets a quick "try
 * again in a moment" instead of minutes of waiting, and the server stays responsive.
 */
export class WorkQueue {
  private running = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly concurrency: number;
  private readonly maxWaiting: number;
  private readonly retryAfterSeconds: number;

  constructor(options: { concurrency: number; maxWaiting: number; retryAfterSeconds: number }) {
    this.concurrency = options.concurrency;
    this.maxWaiting = options.maxWaiting;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }

  /**
   * `signal`: when it aborts while the task is still waiting (the client went away), the task leaves
   * the line and never runs, so a rush doesn't spend its capacity on answers nobody will receive.
   */
  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw cancelled();
    if (this.running >= this.concurrency) {
      if (this.waiting.length >= this.maxWaiting) {
        throw new HttpError(503, "SERVER_BUSY", "Lots of people are signing in right now. Try again in a few seconds.", undefined, {
          "Retry-After": String(this.retryAfterSeconds),
        });
      }
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const index = this.waiting.indexOf(go);
          if (index >= 0) this.waiting.splice(index, 1);
          reject(cancelled());
        };
        // Called with this slot handed over; from then on an abort no longer applies.
        const go = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        this.waiting.push(go);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    } else {
      this.running += 1;
    }
    try {
      return await task();
    } finally {
      // Hand the slot straight to the next waiter, or free it.
      const next = this.waiting.shift();
      if (next) next();
      else this.running -= 1;
    }
  }

  get stats() {
    return { running: this.running, waiting: this.waiting.length };
  }
}
