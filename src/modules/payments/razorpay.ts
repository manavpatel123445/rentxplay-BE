/**
 * The Razorpay REST API (test mode), through fetch: orders, refunds and Route transfers. Only ids and
 * amounts in paise go in and out; card and bank details never reach this server.
 * Tests swap in a fake with useRazorpayForTests.
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { env, type RazorpayConfig } from "../../config/env.ts";
import { HttpError } from "../../lib/http-error.ts";

type Notes = Record<string, string>;

export interface PaymentGateway {
  createOrder(input: { amountPaise: number; receipt: string; notes: Notes }): Promise<{ id: string; amount: number }>;
  /** A payment's state: "authorized" until captured, then "captured" (or "failed", "refunded"). */
  fetchPayment(paymentId: string): Promise<{ status: string }>;
  /**
   * Refunds part or all of a captured payment. `status` is Razorpay's: "pending" or "processed".
   * `idempotencyKey` (our row id): Razorpay answers a repeat with the first refund instead of a second.
   */
  refund(paymentId: string, input: { amountPaise: number; receipt: string; notes: Notes; idempotencyKey: string }): Promise<{ id: string; status: string }>;
  /** Every payment made against an order, newest first: finds a capture whose webhook never came. */
  orderPayments(orderId: string): Promise<{ id: string; status: string; amount: number }[]>;
  /** Route: the transfer we already made from this payment for row `rowId` (by its notes), if any. */
  findTransfer(paymentId: string, rowId: string): Promise<{ id: string } | null>;
  /** Route: sends part of a captured payment to a linked account, optionally held. */
  transfer(paymentId: string, input: { account: string; amountPaise: number; onHold: boolean; notes: Notes }): Promise<{ id: string }>;
  /** Route: lets a held transfer settle to the owner. */
  releaseTransfer(transferId: string): Promise<void>;
  /** Route: takes back part of a transfer. */
  reverseTransfer(transferId: string, amountPaise: number): Promise<{ id: string }>;
}

export type Razorpay = Omit<RazorpayConfig, "route"> & { route: RazorpayConfig["route"]; gateway: PaymentGateway };

const API = "https://api.razorpay.com/v1";
const TIMEOUT_MS = 10_000;

const errorBody = z.object({ error: z.object({ description: z.string().optional(), code: z.string().optional() }) });

/** The real client: HTTP basic auth with the key id and secret. */
export function razorpayGateway(config: { keyId: string; keySecret: string }, fetchImpl: typeof fetch = fetch): PaymentGateway {
  const auth = `Basic ${Buffer.from(`${config.keyId}:${config.keySecret}`).toString("base64")}`;

  async function call<S extends z.ZodType>(method: "GET" | "POST" | "PATCH", path: string, body: object | null, schema: S, headers: Record<string, string> = {}): Promise<z.output<S>> {
    let res: Response;
    try {
      res = await fetchImpl(`${API}${path}`, {
        method,
        headers: { Authorization: auth, ...(body && { "Content-Type": "application/json" }), ...headers },
        ...(body && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      console.error(`razorpay ${method} ${path} failed:`, error);
      throw providerError(`no answer from Razorpay (${error instanceof Error ? error.name : "network error"})`);
    }
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const parsed = errorBody.safeParse(json);
      console.error(`razorpay ${method} ${path} answered ${res.status}:`, parsed.success ? parsed.data.error : json);
      const why = parsed.success ? [parsed.data.error.code, parsed.data.error.description].filter(Boolean).join(": ") : "";
      throw providerError(`Razorpay answered ${res.status}${why ? ` ${why}` : ""}`);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      console.error(`razorpay ${method} ${path}: unexpected response`, parsed.error.issues);
      throw providerError("Razorpay sent an unexpected response");
    }
    return parsed.data;
  }

  return {
    fetchPayment: (paymentId) => call("GET", `/payments/${encodeURIComponent(paymentId)}`, null, z.object({ status: z.string() })),
    createOrder: ({ amountPaise, receipt, notes }) =>
      call("POST", "/orders", { amount: amountPaise, currency: "INR", receipt, notes }, z.object({ id: z.string(), amount: z.number() })),
    refund: (paymentId, { amountPaise, receipt, notes, idempotencyKey }) =>
      call("POST", `/payments/${encodeURIComponent(paymentId)}/refund`, { amount: amountPaise, speed: "normal", receipt, notes }, z.object({ id: z.string(), status: z.string() }), {
        "X-Refund-Idempotency": idempotencyKey,
      }),
    orderPayments: async (orderId) =>
      (await call("GET", `/orders/${encodeURIComponent(orderId)}/payments`, null, z.object({ items: z.array(z.object({ id: z.string(), status: z.string(), amount: z.number() })) }))).items,
    findTransfer: async (paymentId, rowId) => {
      const notes = z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional();
      const list = await call("GET", `/payments/${encodeURIComponent(paymentId)}/transfers`, null, z.object({ items: z.array(z.object({ id: z.string(), notes })) }));
      const match = list.items.find((item) => item.notes !== undefined && !Array.isArray(item.notes) && item.notes.gearloop_payment_id === rowId);
      return match ? { id: match.id } : null;
    },
    transfer: async (paymentId, { account, amountPaise, onHold, notes }) => {
      const body = { transfers: [{ account, amount: amountPaise, currency: "INR", on_hold: onHold, notes }] };
      const result = await call("POST", `/payments/${encodeURIComponent(paymentId)}/transfers`, body, z.object({ items: z.array(z.object({ id: z.string() })).min(1) }));
      return { id: result.items[0]?.id ?? "" };
    },
    releaseTransfer: async (transferId) => {
      await call("PATCH", `/transfers/${encodeURIComponent(transferId)}`, { on_hold: false }, z.object({ id: z.string() }));
    },
    reverseTransfer: (transferId, amountPaise) =>
      call("POST", `/transfers/${encodeURIComponent(transferId)}/reversals`, { amount: amountPaise }, z.object({ id: z.string() })),
  };
}

/**
 * A failed Razorpay call. Users see the generic message; `detail` keeps Razorpay's own reason (such as
 * "BAD_REQUEST_ERROR: Duplicate receipt found") for the payment row's failure reason and support.
 */
export class RazorpayError extends HttpError {
  readonly detail: string;

  constructor(detail: string) {
    super(502, "PAYMENT_PROVIDER_ERROR", "The payment service didn't answer. Try again in a minute.");
    this.detail = detail;
  }
}

const providerError = (detail: string) => new RazorpayError(detail);

const mockId = (prefix: string) => `${prefix}_mock_${randomBytes(7).toString("hex")}`;

/**
 * RAZORPAY_ROUTE=mock: orders and refunds go to Razorpay test mode, but transfers to owners are only
 * recorded (Route needs activated linked accounts, which demo owners don't have).
 */
export function withMockRoute(gateway: PaymentGateway): PaymentGateway {
  return {
    ...gateway,
    transfer: () => Promise.resolve({ id: mockId("trf") }),
    findTransfer: () => Promise.resolve(null),
    releaseTransfer: () => Promise.resolve(),
    reverseTransfer: () => Promise.resolve({ id: mockId("rvrsl") }),
  };
}

let testOverride: Razorpay | null = null;
let live: Razorpay | null = null;

/** Tests: use this config and gateway instead of env (null restores env). */
export function useRazorpayForTests(razorpay: Razorpay | null) {
  testOverride = razorpay;
}

/** The configured Razorpay, or 503 PAYMENTS_UNAVAILABLE when the keys aren't set. */
export function razorpay(): Razorpay {
  if (testOverride) return testOverride;
  const config = env.razorpay;
  if (!config) throw new HttpError(503, "PAYMENTS_UNAVAILABLE", "Payments aren't switched on yet. Try again later.");
  if (!live) {
    const gateway = razorpayGateway(config);
    live = { ...config, gateway: config.route === "mock" ? withMockRoute(gateway) : gateway };
  }
  return live;
}
