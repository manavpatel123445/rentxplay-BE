/**
 * Work that runs after the response has gone out (sending emails), so a slow email service never
 * delays a request, and responses take the same time whether or not an email was sent (a forgotten-
 * password request can't reveal which emails have accounts). Failures are logged, never thrown.
 * Later this becomes a real job queue with retries (BullMQ on Redis).
 */
const pending = new Set<Promise<void>>();

export function runInBackground(label: string, work: () => Promise<unknown>): void {
  const task: Promise<void> = Promise.resolve()
    .then(work)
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
