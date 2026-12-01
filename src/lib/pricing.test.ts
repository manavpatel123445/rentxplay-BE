/** Unit tests for the pure helpers behind every price and date the API returns. */
import { describe, expect, test } from "@jest/globals";
import { addDays, daysBetween, isoDate, todayInKolkata } from "./dates.ts";
import { distanceKm } from "./geo.ts";
import { dayRate, quote } from "./pricing.ts";

const prices = { oneDay: 50000, threePlus: 40000, sevenPlus: 30000 };

describe("pricing", () => {
  test("the tier rate depends on the rental length: 1–2, 3–6 and 7+ days", () => {
    expect([1, 2, 3, 6, 7, 30].map((days) => dayRate(prices, days))).toEqual([50000, 50000, 40000, 40000, 30000, 30000]);
  });

  test("quote adds a 10% service fee, the delivery fee and the deposit", () => {
    const item = { prices, depositPaise: 500000, deliveryFeePaise: 10000 };
    expect(quote(item, 3, "delivery")).toEqual({
      days: 3,
      ratePaise: 40000,
      rentPaise: 120000,
      serviceFeePaise: 12000,
      deliveryFeePaise: 10000,
      depositPaise: 500000,
      totalPaise: 642000,
    });
    expect(quote(item, 3, "pickup").deliveryFeePaise).toBe(0);
  });

  test("the service fee is rounded to whole paise", () => {
    const item = { prices: { oneDay: 12345, threePlus: 12345, sevenPlus: 12345 }, depositPaise: 0, deliveryFeePaise: null };
    expect(quote(item, 1, "pickup").serviceFeePaise).toBe(1235);
  });
});

describe("dates", () => {
  test("today is the date in India, not on the server", () => {
    expect(todayInKolkata(new Date("2026-11-30T19:00:00Z"))).toBe("2026-12-01");
    expect(todayInKolkata(new Date("2026-11-30T18:00:00Z"))).toBe("2026-11-30");
  });

  test("adds and counts days across month and year ends", () => {
    expect(addDays("2026-12-30", 3)).toBe("2027-01-02");
    expect(daysBetween("2026-12-30", "2027-01-02")).toBe(3);
  });

  test("isoDate accepts only real calendar days", () => {
    const schema = isoDate();
    expect(schema.safeParse("2026-12-10").success).toBe(true);
    expect(schema.safeParse("2026-02-30").success).toBe(false);
    expect(schema.safeParse("10-12-2026").success).toBe(false);
  });
});

describe("geo", () => {
  test("Satellite to Bodakdev is about 2.4 km", () => {
    expect(distanceKm({ lat: 23.0258, lng: 72.5244 }, { lat: 23.0396, lng: 72.5066 })).toBeCloseTo(2.4, 1);
  });
});
