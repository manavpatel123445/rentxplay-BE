/** Tracking rules: due times, the late fee, actions per status and the tracker. */
import { describe, expect, test } from "@jest/globals";
import {
  allowedActions,
  buildTracker,
  disputeClosesAt,
  effectiveReturnTime,
  hourLabel,
  lateFeeOf,
  pickupWindow,
  returnDueAt,
  returnPhotoCountsFrom,
  type TrackerInput,
} from "./tracking-rules.ts";

const HOUR = 3_600_000;

describe("due times and the late fee", () => {
  test("the item is due back at 8 pm India time on the return day", () => {
    expect(returnDueAt("2026-12-19").toISOString()).toBe("2026-12-19T14:30:00.000Z");
    expect(hourLabel(20)).toBe("8 pm");
    expect(hourLabel(0)).toBe("12 am");
    expect(hourLabel(12)).toBe("12 pm");
  });

  test("1.5 × the day rate for each extra day or part day (PRD: 1 day late at ₹500/day = ₹750)", () => {
    const due = returnDueAt("2026-12-19");
    expect(lateFeeOf(50_000, due, due)).toEqual({ lateDays: 0, lateFeePaise: 0 });
    expect(lateFeeOf(50_000, due, new Date(due.getTime() - HOUR))).toEqual({ lateDays: 0, lateFeePaise: 0 });
    expect(lateFeeOf(50_000, due, new Date(due.getTime() + 60_000))).toEqual({ lateDays: 1, lateFeePaise: 75_000 });
    expect(lateFeeOf(50_000, due, new Date(due.getTime() + 24 * HOUR))).toEqual({ lateDays: 1, lateFeePaise: 75_000 });
    expect(lateFeeOf(50_000, due, new Date(due.getTime() + 25 * HOUR))).toEqual({ lateDays: 2, lateFeePaise: 150_000 });
    // Odd rates round per day, in paise.
    expect(lateFeeOf(33_333, due, new Date(due.getTime() + HOUR)).lateFeePaise).toBe(50_000);
  });

  test("the renter's earlier return photo counts as the return time", () => {
    const confirmed = new Date("2026-12-20T10:00:00Z");
    const photo = new Date("2026-12-19T12:00:00Z");
    expect(effectiveReturnTime(confirmed, photo)).toBe(photo);
    expect(effectiveReturnTime(confirmed, null)).toBe(confirmed);
    expect(effectiveReturnTime(photo, confirmed)).toBe(photo);
  });

  test("a renter's return photo counts only from the start of the return day, and never before pickup", () => {
    const dayStarts = new Date("2026-12-18T18:30:00Z"); // 19 Dec, 00:00 India time
    expect(returnPhotoCountsFrom("2026-12-19", new Date("2026-12-17T05:00:00Z"))).toEqual(dayStarts);
    expect(returnPhotoCountsFrom("2026-12-19", null)).toEqual(dayStarts);
    const lateDayPickup = new Date("2026-12-19T04:00:00Z");
    expect(returnPhotoCountsFrom("2026-12-19", lateDayPickup)).toBe(lateDayPickup);
  });

  test("pickup is open from the pickup day to the return day; disputes close 48 hours after the return", () => {
    expect(pickupWindow("2026-12-16", "2026-12-19", "2026-12-15")).toBe("early");
    expect(pickupWindow("2026-12-16", "2026-12-19", "2026-12-16")).toBe("open");
    expect(pickupWindow("2026-12-16", "2026-12-19", "2026-12-19")).toBe("open");
    expect(pickupWindow("2026-12-16", "2026-12-19", "2026-12-20")).toBe("passed");
    expect(disputeClosesAt(new Date("2026-12-19T00:00:00Z")).toISOString()).toBe("2026-12-21T00:00:00.000Z");
  });
});

describe("allowed actions", () => {
  const ctx = { today: "2026-12-16", now: new Date("2026-12-16T06:00:00Z"), startDay: "2026-12-16", endDay: "2026-12-19", returnedAt: null, reviewed: false };

  test("before payment they are unchanged", () => {
    expect(allowedActions("requested", "owner", ctx)).toEqual(["approve", "reject"]);
    expect(allowedActions("requested", "renter", ctx)).toEqual(["cancel"]);
    expect(allowedActions("approved", "renter", ctx)).toEqual(["pay", "cancel"]);
    expect(allowedActions("approved", "owner", ctx)).toEqual(["cancel"]);
  });

  test("paid: pickup and photos only from the pickup day", () => {
    expect(allowedActions("paid", "renter", { ...ctx, today: "2026-12-15" })).toEqual(["cancel"]);
    expect(allowedActions("paid", "renter", ctx)).toEqual(["pickup", "add_photo", "cancel"]);
    expect(allowedActions("paid", "owner", ctx)).toEqual(["pickup", "add_photo", "cancel"]);
    expect(allowedActions("paid", "owner")).toEqual(["cancel"]);
  });

  test("after pickup: the owner confirms the return, then completes or disputes within 48 hours", () => {
    expect(allowedActions("picked_up", "owner", ctx)).toEqual(["return", "add_photo"]);
    expect(allowedActions("picked_up", "renter", ctx)).toEqual(["add_photo"]);
    const returned = { ...ctx, returnedAt: new Date(ctx.now.getTime() - HOUR) };
    expect(allowedActions("returned", "owner", returned)).toEqual(["complete", "dispute", "add_photo"]);
    expect(allowedActions("returned", "renter", returned)).toEqual(["dispute", "add_photo"]);
    const late = { ...ctx, returnedAt: new Date(ctx.now.getTime() - 49 * HOUR) };
    expect(allowedActions("returned", "owner", late)).toEqual(["complete"]);
    expect(allowedActions("returned", "renter", late)).toEqual([]);
    expect(allowedActions("disputed", "renter", ctx)).toEqual(["add_photo"]);
    expect(allowedActions("completed", "renter", ctx)).toEqual(["review"]);
    expect(allowedActions("completed", "renter", { ...ctx, reviewed: true })).toEqual([]);
    expect(allowedActions("completed", "renter", { ...ctx, completedAt: new Date(ctx.now.getTime() - 15 * 24 * HOUR) })).toEqual([]);
    expect(allowedActions("cancelled", "renter", ctx)).toEqual([]);
  });
});

describe("tracker", () => {
  const base: TrackerInput = {
    status: "paid",
    role: "renter",
    now: new Date("2026-12-14T06:00:00Z"),
    today: "2026-12-14",
    startDay: "2026-12-16",
    endDay: "2026-12-19",
    expiresAt: null,
    createdAt: new Date("2026-12-13T06:00:00Z"),
    approvedAt: new Date("2026-12-13T07:00:00Z"),
    paidAt: new Date("2026-12-13T07:10:00Z"),
    pickedUpAt: null,
    returnedAt: null,
    completedAt: null,
    cancelledAt: null,
    lateFeePaise: 0,
    reviewedAt: null,
    hasPickupPhoto: false,
    actors: { approved: "owner" },
    actions: ["cancel"],
  };
  const states = (tracker: ReturnType<typeof buildTracker>) => tracker.steps.map((step) => `${step.key}:${step.state}`);

  test("a paid booking waits for the pickup day", () => {
    const tracker = buildTracker(base);
    expect(states(tracker)).toEqual(["requested:done", "approved:done", "paid:done", "picked_up:current", "returned:upcoming", "completed:upcoming", "reviewed:upcoming"]);
    expect(tracker.current).toBe("picked_up");
    expect(tracker.steps[1]).toEqual({ key: "approved", state: "done", at: "2026-12-13T07:00:00.000Z", by: "owner" });
    expect(tracker.steps[3]?.at).toBe("2026-12-15T18:30:00.000Z");
    expect(tracker.steps[4]?.at).toBe("2026-12-19T14:30:00.000Z");
    expect(tracker.next).toEqual({ who: "both", action: null, label: "Pickup on 16 Dec", dueAt: "2026-12-15T18:30:00.000Z" });
    expect(tracker.ended).toBeNull();
  });

  test("on the pickup day it asks for a photo, then for the pickup", () => {
    const onDay = { ...base, today: "2026-12-16", now: new Date("2026-12-16T05:00:00Z"), actions: ["pickup", "add_photo", "cancel"] };
    expect(buildTracker(onDay).next).toMatchObject({ who: "both", action: "add_photo" });
    expect(buildTracker({ ...onDay, hasPickupPhoto: true }).next).toMatchObject({ who: "both", action: "pickup" });
  });

  test("out with the renter: the renter returns it by 8 pm, the owner confirms; overdue says so", () => {
    const out = { ...base, status: "picked_up" as const, pickedUpAt: new Date("2026-12-16T05:00:00Z"), actions: ["add_photo"] };
    expect(buildTracker(out).next).toEqual({ who: "renter", action: "add_photo", label: "Return it by 8 pm on 19 Dec", dueAt: "2026-12-19T14:30:00.000Z" });
    expect(buildTracker({ ...out, role: "owner", actions: ["return", "add_photo"] }).next).toMatchObject({ who: "owner", action: "return" });
    expect(buildTracker({ ...out, now: new Date("2026-12-19T15:00:00Z") }).next?.label).toMatch(/^Overdue/);
  });

  test("completed: the review is the last step, per viewer", () => {
    const done = {
      ...base,
      status: "completed" as const,
      pickedUpAt: new Date("2026-12-16T05:00:00Z"),
      returnedAt: new Date("2026-12-19T12:00:00Z"),
      completedAt: new Date("2026-12-19T13:00:00Z"),
      actions: ["review"],
    };
    expect(buildTracker(done).current).toBe("reviewed");
    expect(buildTracker(done).next).toEqual({ who: "renter", action: "review", label: "Rate the owner", dueAt: "2027-01-02T13:00:00.000Z" });
    const reviewed = buildTracker({ ...done, reviewedAt: new Date("2026-12-19T14:00:00Z"), actions: [] });
    expect(reviewed.steps.every((step) => step.state === "done")).toBe(true);
    expect(reviewed.current).toBeNull();
    expect(reviewed.next).toBeNull();
  });

  test("a disputed booking waits on GearLoop", () => {
    const disputed = buildTracker({ ...base, status: "disputed", pickedUpAt: new Date(), returnedAt: new Date(), actions: ["add_photo"] });
    expect(disputed.current).toBe("completed");
    expect(disputed.next).toMatchObject({ who: "admin", action: null });
  });

  test("a cancelled booking skips what it never reached", () => {
    const tracker = buildTracker({ ...base, status: "cancelled", cancelledAt: new Date("2026-12-14T05:00:00Z"), actions: [] });
    expect(states(tracker)).toEqual(["requested:done", "approved:done", "paid:done", "picked_up:skipped", "returned:skipped", "completed:skipped", "reviewed:skipped"]);
    expect(tracker.ended).toEqual({ status: "cancelled", at: "2026-12-14T05:00:00.000Z" });
    expect(tracker.next).toBeNull();
    expect(tracker.current).toBeNull();
    const rejected = buildTracker({ ...base, status: "rejected", approvedAt: null, paidAt: null, actions: [] });
    expect(states(rejected).slice(0, 2)).toEqual(["requested:done", "approved:skipped"]);
  });
});
