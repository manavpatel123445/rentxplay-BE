import { describe, expect, test } from "@jest/globals";
import { HttpError } from "./http-error.ts";
import { WorkQueue } from "./work-queue.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("WorkQueue", () => {
  test("runs at most `concurrency` tasks at once, in arrival order", async () => {
    const queue = new WorkQueue({ concurrency: 2, maxWaiting: 10, retryAfterSeconds: 5 });
    let active = 0;
    let peak = 0;
    const order: number[] = [];
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        queue.run(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await sleep(10);
          order.push(i);
          active -= 1;
        }),
      ),
    );
    expect(peak).toBe(2);
    expect(order).toEqual([0, 1, 2, 3, 4, 5]);
    expect(queue.stats).toEqual({ running: 0, waiting: 0 });
  });

  test("when the wait line is full, answers 503 SERVER_BUSY with Retry-After at once", async () => {
    const queue = new WorkQueue({ concurrency: 1, maxWaiting: 2, retryAfterSeconds: 5 });
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => queue.run(() => sleep(20))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    const refused = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(refused?.reason).toBeInstanceOf(HttpError);
    expect(refused?.reason).toMatchObject({ status: 503, code: "SERVER_BUSY", headers: { "Retry-After": "5" } });
  });

  test("a waiting task whose client left is removed from the line and never runs", async () => {
    const queue = new WorkQueue({ concurrency: 1, maxWaiting: 5, retryAfterSeconds: 5 });
    let ran = false;
    const first = queue.run(() => sleep(30));
    const controller = new AbortController();
    const second = queue.run(() => {
      ran = true;
      return Promise.resolve();
    }, controller.signal);
    expect(queue.stats).toEqual({ running: 1, waiting: 1 });
    controller.abort();
    await expect(second).rejects.toMatchObject({ status: 503, code: "REQUEST_CANCELLED" });
    expect(queue.stats).toEqual({ running: 1, waiting: 0 });
    await first;
    expect(ran).toBe(false);
    expect(queue.stats).toEqual({ running: 0, waiting: 0 });
  });

  test("a failing task frees its slot", async () => {
    const queue = new WorkQueue({ concurrency: 1, maxWaiting: 5, retryAfterSeconds: 5 });
    await expect(queue.run(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await expect(queue.run(() => Promise.resolve("ok"))).resolves.toBe("ok");
  });
});
