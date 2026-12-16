import { describe, expect, test } from "@jest/globals";
import { z } from "zod";
import { readRazorpay } from "../../config/env.ts";
import { HttpError } from "../../lib/http-error.ts";
import { razorpay, RazorpayError, razorpayGateway, useRazorpayForTests, withMockRoute } from "./razorpay.ts";

type Call = { url: string; method: string; auth: string | null; idempotency: string | null; body: unknown };

function fakeFetch(answer: (call: Call) => { status: number; json: unknown } | Error) {
  const calls: Call[] = [];
  const impl = (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const call: Call = { url: input instanceof Request ? input.url : String(input), method: init?.method ?? "GET", auth: headers.get("Authorization"), idempotency: headers.get("X-Refund-Idempotency"), body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null };
    calls.push(call);
    const result = answer(call);
    if (result instanceof Error) return Promise.reject(result);
    return Promise.resolve(new Response(JSON.stringify(result.json), { status: result.status, headers: { "Content-Type": "application/json" } }));
  };
  const typed: typeof fetch = impl;
  return { calls, impl: typed };
}

const keys = { keyId: "rzp_test_abc", keySecret: "secret" };

describe("Razorpay REST client", () => {
  test("orders, refunds, transfers, release and reversal send the documented shapes", async () => {
    const { calls, impl } = fakeFetch((call) => {
      if (call.url.endsWith("/orders")) return { status: 200, json: { id: "order_1", amount: 784_000, status: "created" } };
      if (call.url.endsWith("/refund")) return { status: 200, json: { id: "rfnd_1", status: "pending" } };
      if (call.url.endsWith("/transfers") && call.method === "GET") {
        return { status: 200, json: { entity: "collection", items: [{ id: "trf_0", notes: [] }, { id: "trf_9", notes: { gearloop_payment_id: "row_1" } }] } };
      }
      if (call.url.endsWith("/transfers") && call.method === "POST") return { status: 200, json: { entity: "collection", items: [{ id: "trf_1" }] } };
      if (call.url.endsWith("/reversals")) return { status: 200, json: { id: "rvrsl_1" } };
      return { status: 200, json: { id: "trf_1", on_hold: false } };
    });
    const gateway = razorpayGateway(keys, impl);

    expect(await gateway.createOrder({ amountPaise: 784_000, receipt: "RX-ABC", notes: { a: "b" } })).toEqual({ id: "order_1", amount: 784_000 });
    expect(await gateway.refund("pay_1", { amountPaise: 100, receipt: "r", notes: {}, idempotencyKey: "row_1" })).toEqual({ id: "rfnd_1", status: "pending" });
    expect(calls.at(-1)?.idempotency).toBe("row_1");
    expect(await gateway.findTransfer("pay_1", "row_1")).toEqual({ id: "trf_9" });
    expect(await gateway.findTransfer("pay_1", "row_2")).toBeNull();
    expect(await gateway.transfer("pay_1", { account: "acc_1", amountPaise: 228_000, onHold: true, notes: {} })).toEqual({ id: "trf_1" });
    await gateway.releaseTransfer("trf_1");
    expect(await gateway.reverseTransfer("trf_1", 50)).toEqual({ id: "rvrsl_1" });

    expect(calls.map((call) => `${call.method} ${call.url.replace("https://api.razorpay.com/v1", "")}`)).toEqual([
      "POST /orders",
      "POST /payments/pay_1/refund",
      "GET /payments/pay_1/transfers",
      "GET /payments/pay_1/transfers",
      "POST /payments/pay_1/transfers",
      "PATCH /transfers/trf_1",
      "POST /transfers/trf_1/reversals",
    ]);
    expect(calls[0]?.auth).toBe(`Basic ${Buffer.from("rzp_test_abc:secret").toString("base64")}`);
    expect(calls[0]?.body).toEqual({ amount: 784_000, currency: "INR", receipt: "RX-ABC", notes: { a: "b" } });
    expect(calls[1]?.body).toEqual({ amount: 100, speed: "normal", receipt: "r", notes: {} });
    expect(calls[4]?.body).toEqual({ transfers: [{ account: "acc_1", amount: 228_000, currency: "INR", on_hold: true, notes: {} }] });
    expect(calls[5]?.body).toEqual({ on_hold: false });
    expect(calls[6]?.body).toEqual({ amount: 50 });
  });

  test("errors, network failures and odd answers become 502 PAYMENT_PROVIDER_ERROR", async () => {
    const answers = [
      [{ status: 400, json: { error: { code: "BAD_REQUEST_ERROR", description: "Duplicate receipt found for this refund request." } } }, "Razorpay answered 400 BAD_REQUEST_ERROR: Duplicate receipt found for this refund request."],
      [{ status: 500, json: "oops" }, "Razorpay answered 500"],
      [{ status: 200, json: { unexpected: true } }, "Razorpay sent an unexpected response"],
      [new Error("socket hang up"), "no answer from Razorpay (Error)"],
    ] as const;
    for (const [answer, detail] of answers) {
      const gateway = razorpayGateway(keys, fakeFetch(() => answer).impl);
      const error = await gateway.createOrder({ amountPaise: 1, receipt: "x", notes: {} }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(HttpError);
      // Users get the generic message; Razorpay's reason stays on the error for the payment row.
      expect(z.object({ status: z.number(), code: z.string(), message: z.string() }).parse(error)).toEqual({
        status: 502,
        code: "PAYMENT_PROVIDER_ERROR",
        message: "The payment service didn't answer. Try again in a minute.",
      });
      expect(error instanceof RazorpayError && error.detail).toBe(detail);
    }
  });

  test("mock Route records transfers without calling Razorpay", async () => {
    const { calls, impl } = fakeFetch(() => ({ status: 200, json: { id: "order_1", amount: 1 } }));
    const gateway = withMockRoute(razorpayGateway(keys, impl));
    expect((await gateway.transfer("pay_1", { account: "acc_x", amountPaise: 1, onHold: true, notes: {} })).id).toMatch(/^trf_mock_/);
    await gateway.releaseTransfer("trf_mock_1");
    expect((await gateway.reverseTransfer("trf_mock_1", 1)).id).toMatch(/^rvrsl_mock_/);
    expect(calls).toHaveLength(0);
    await gateway.createOrder({ amountPaise: 1, receipt: "x", notes: {} });
    expect(calls).toHaveLength(1);
  });

  test("without keys, paying answers 503 PAYMENTS_UNAVAILABLE", () => {
    useRazorpayForTests(null);
    if (process.env.RAZORPAY_KEY_ID) return; // a developer's .env has test keys: nothing to check
    const error = (() => {
      try {
        razorpay();
        return null;
      } catch (caught) {
        return caught;
      }
    })();
    expect(z.object({ status: z.number(), code: z.string() }).parse(error)).toEqual({ status: 503, code: "PAYMENTS_UNAVAILABLE" });
  });
});

describe("RAZORPAY_* settings", () => {
  const all = { RAZORPAY_KEY_ID: "rzp_test_abc", RAZORPAY_KEY_SECRET: "s", RAZORPAY_WEBHOOK_SECRET: "w" };

  test("none set: off; all set: test mode with mock Route by default", () => {
    expect(readRazorpay({})).toBeUndefined();
    expect(readRazorpay(all)).toEqual({ keyId: "rzp_test_abc", keySecret: "s", webhookSecret: "w", route: "mock" });
    expect(readRazorpay({ ...all, RAZORPAY_ROUTE: "live" })?.route).toBe("live");
  });

  test("refuses partial config, live keys and unknown Route modes", () => {
    expect(() => readRazorpay({ RAZORPAY_KEY_ID: "rzp_test_abc" })).toThrow(/together/);
    expect(() => readRazorpay({ ...all, RAZORPAY_KEY_ID: "rzp_live_abc" })).toThrow(/test-mode/);
    expect(() => readRazorpay({ ...all, RAZORPAY_ROUTE: "maybe" })).toThrow(/RAZORPAY_ROUTE/);
  });
});
