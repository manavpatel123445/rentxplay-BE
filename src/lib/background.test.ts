import { describe, expect, jest, test } from "@jest/globals";
import { runInBackground, settleBackground } from "./background.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("runInBackground", () => {
  test("caps concurrency at 4, drains all queued work on settleBackground, and catches failures", async () => {
    let active = 0;
    let peak = 0;
    let completed = 0;
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      for (let i = 0; i < 10; i++) {
        runInBackground("test job", async () => {
          active += 1;
          peak = Math.max(peak, active);
          try {
            await sleep(15);
            if (i === 3) throw new Error("expected test failure");
            completed += 1;
          } finally {
            active -= 1;
          }
        });
      }

      await settleBackground();
      expect(peak).toBeLessThanOrEqual(4);
      expect(peak).toBeGreaterThan(1);
      expect(completed).toBe(9);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
