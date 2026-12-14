import { describe, expect, test } from "@jest/globals";
import { createHmac } from "node:crypto";
import {
  canPay,
  cancellationRefund,
  chargeOf,
  checkoutSignatureIsValid,
  depositSplit,
  hoursBeforePickup,
  ownerShareOf,
  renterRentRefundRate,
  webhookSignatureIsValid,
} from "./payment-rules.ts";

const SECRET = "test_key_secret";
const sign = (secret: string, data: string | Buffer) => createHmac("sha256", secret).update(data).digest("hex");

// Rent ₹2,400, fee ₹240, delivery ₹200, deposit ₹5,000.
const booking = { rentPaise: 240_000, serviceFeePaise: 24_000, deliveryFeePaise: 20_000, depositPaise: 500_000 };

describe("the charge", () => {
  test("rent + service fee + delivery + deposit", () => {
    expect(chargeOf(booking)).toBe(784_000);
  });

  test("owner share is rent less 5% commission (PRD: rent ₹2,100 → owner ₹1,995)", () => {
    expect(ownerShareOf(210_000)).toBe(199_500);
    expect(ownerShareOf(0)).toBe(0);
  });
});

describe("payment window", () => {
  const now = new Date("2026-12-14T10:00:00Z");
  const inMinutes = (m: number) => new Date(now.getTime() + m * 60_000);

  test("open only while approved and before expiresAt", () => {
    expect(canPay({ status: "approved", expiresAt: inMinutes(29) }, now)).toBe("ok");
    expect(canPay({ status: "approved", expiresAt: inMinutes(0) }, now)).toBe("window_closed");
    expect(canPay({ status: "approved", expiresAt: inMinutes(-1) }, now)).toBe("window_closed");
    expect(canPay({ status: "approved", expiresAt: null }, now)).toBe("window_closed");
    expect(canPay({ status: "expired", expiresAt: inMinutes(-1) }, now)).toBe("window_closed");
  });

  test("not before approval, and never twice", () => {
    expect(canPay({ status: "requested", expiresAt: inMinutes(60) }, now)).toBe("not_approved");
    expect(canPay({ status: "cancelled", expiresAt: null }, now)).toBe("not_approved");
    for (const status of ["paid", "picked_up", "returned", "completed", "disputed"]) {
      expect(canPay({ status, expiresAt: null }, now)).toBe("already_paid");
    }
  });

  test("uses the current time by default", () => {
    expect(canPay({ status: "approved", expiresAt: new Date(Date.now() + 60_000) })).toBe("ok");
  });
});

describe("signatures", () => {
  test("checkout: HMAC of order_id|payment_id with the key secret", () => {
    const signature = sign(SECRET, "order_A|pay_B");
    expect(checkoutSignatureIsValid({ orderId: "order_A", paymentId: "pay_B", signature }, SECRET)).toBe(true);
    expect(checkoutSignatureIsValid({ orderId: "order_A", paymentId: "pay_B", signature: signature.toUpperCase() }, SECRET)).toBe(true);
    expect(checkoutSignatureIsValid({ orderId: "order_A", paymentId: "pay_C", signature }, SECRET)).toBe(false);
    expect(checkoutSignatureIsValid({ orderId: "order_A", paymentId: "pay_B", signature }, "other_secret")).toBe(false);
    expect(checkoutSignatureIsValid({ orderId: "order_A", paymentId: "pay_B", signature: signature.slice(2) }, SECRET)).toBe(false);
    expect(checkoutSignatureIsValid({ orderId: "order_A", paymentId: "pay_B", signature: "not-hex!" }, SECRET)).toBe(false);
    expect(checkoutSignatureIsValid({ orderId: "order_A", paymentId: "pay_B", signature: "" }, SECRET)).toBe(false);
  });

  test("webhook: HMAC of the exact raw body with the webhook secret", () => {
    const raw = Buffer.from('{"event":"payment.captured","payload":{}}');
    const signature = sign("whsec", raw);
    expect(webhookSignatureIsValid(raw, signature, "whsec")).toBe(true);
    // Same JSON, different bytes: re-serialising would break the signature.
    expect(webhookSignatureIsValid(Buffer.from('{"event": "payment.captured","payload":{}}'), signature, "whsec")).toBe(false);
    expect(webhookSignatureIsValid(raw, signature, "other")).toBe(false);
    expect(webhookSignatureIsValid(raw, undefined, "whsec")).toBe(false);
    expect(webhookSignatureIsValid(raw, "", "whsec")).toBe(false);
  });
});

describe("cancellation refunds", () => {
  test("hours before pickup count from the pickup day's start in India", () => {
    expect(hoursBeforePickup("2026-12-20", new Date("2026-12-17T18:30:00Z"))).toBe(48);
    expect(hoursBeforePickup("2026-12-20", new Date("2026-12-19T18:30:00Z"))).toBe(0);
  });

  test("renter rate: >48h all, 24–48h half, <24h none", () => {
    expect(renterRentRefundRate(48.01)).toBe(1);
    expect(renterRentRefundRate(48)).toBe(0.5);
    expect(renterRentRefundRate(24)).toBe(0.5);
    expect(renterRentRefundRate(23.99)).toBe(0);
    expect(renterRentRefundRate(-5)).toBe(0);
  });

  test("renter more than 48h before: full rent, deposit and delivery; service fee kept", () => {
    expect(cancellationRefund(booking, "renter", 72)).toEqual({ refundPaise: 760_000, rentRefundPaise: 240_000, keptRentPaise: 0, ownerSharePaise: 0, rate: 1 });
  });

  test("renter 24–48h before: half the rent; the owner keeps the other half less commission", () => {
    expect(cancellationRefund(booking, "renter", 30)).toEqual({ refundPaise: 640_000, rentRefundPaise: 120_000, keptRentPaise: 120_000, ownerSharePaise: 114_000, rate: 0.5 });
  });

  test("renter under 24h: no rent back, but the deposit always is", () => {
    expect(cancellationRefund(booking, "renter", 3)).toEqual({ refundPaise: 520_000, rentRefundPaise: 0, keptRentPaise: 240_000, ownerSharePaise: 228_000, rate: 0 });
  });

  test("owner cancels: the renter gets everything back", () => {
    expect(cancellationRefund(booking, "owner", 3)).toEqual({ refundPaise: 784_000, rentRefundPaise: 240_000, keptRentPaise: 0, ownerSharePaise: 0, rate: 1 });
  });

  test("odd rent rounds to whole paise", () => {
    const odd = { ...booking, rentPaise: 100_001, deliveryFeePaise: 0 };
    const refund = cancellationRefund(odd, "renter", 30);
    expect(refund.rentRefundPaise + refund.keptRentPaise).toBe(100_001);
    expect(Number.isInteger(refund.ownerSharePaise)).toBe(true);
  });
});

describe("deposit split", () => {
  test("the owner keeps a claim clamped to the deposit; the rest is refunded", () => {
    expect(depositSplit(500_000, 0)).toEqual({ refundPaise: 500_000, claimPaise: 0 });
    expect(depositSplit(500_000, 75_000)).toEqual({ refundPaise: 425_000, claimPaise: 75_000 });
    expect(depositSplit(500_000, 900_000)).toEqual({ refundPaise: 0, claimPaise: 500_000 });
    expect(depositSplit(500_000, -10)).toEqual({ refundPaise: 500_000, claimPaise: 0 });
    expect(depositSplit(500_000, 10.6)).toEqual({ refundPaise: 499_989, claimPaise: 11 });
  });
});
