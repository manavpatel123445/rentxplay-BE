/**
 * Work that runs after the response has gone out (sending emails), so a slow email service never
 * delays a request, and responses take the same time whether or not an email was sent (a forgotten-
 * password request can't reveal which emails have accounts). Failures are logged, never thrown.
 * Later this becomes a real job queue with retries (BullMQ on Redis).
 */
import { WorkQueue } from "./work-queue.ts";

const pending = new Set<Promise<void>>();

/**
 * At most 4 jobs at once (each holds a database connection and an email-service connection; Gmail
 * refuses many parallel logins) and 1,000 waiting. Past that a burst's extra jobs fail and are
 * logged instead of exhausting the database pool.
 */
const queue = new WorkQueue({ concurrency: 4, maxWaiting: 1000, retryAfterSeconds: 5 });

export function runInBackground(label: string, work: () => Promise<unknown>): void {
  const task: Promise<void> = Promise.resolve()
    .then(() => queue.run(work))
    .then(
      () => undefined,
      (error: unknown) => {
        console.error(`${label} failed:`, error);
      },
    )
    .finally(() => pending.delete(task));
  pending.add(task);
}

/** Resolves once all background work (including work it started) has finished: shutdown and tests. */
export async function settleBackground(): Promise<void> {
  while (pending.size > 0) await Promise.all(pending);
}
