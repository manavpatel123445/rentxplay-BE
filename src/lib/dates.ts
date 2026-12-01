import { z } from "zod";

/**
 * Rental days are calendar dates (YYYY-MM-DD) in India, not moments. They are compared as
 * strings or as UTC midnights, which is also how Prisma returns Postgres `date` columns.
 */

const DAY_MS = 86_400_000;

const kolkataDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Today's date in Asia/Kolkata, whatever time zone the server runs in. */
export function todayInKolkata(now = new Date()): string {
  return kolkataDay.format(now);
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (negative if `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

/** For Prisma `@db.Date` columns. */
export const toDbDate = (date: string) => new Date(`${date}T00:00:00Z`);
export const fromDbDate = (date: Date) => date.toISOString().slice(0, 10);

function isCalendarDay(value: string): boolean {
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

/** Rentals happen this century; years far outside it are typos or probes. */
const inRange = (value: string) => value >= "2000-01-01" && value <= "2099-12-31";

/** A real calendar day written YYYY-MM-DD between 2000 and 2099 (so 2026-02-30 fails). */
export function isoDate(message = "Use a date like 2026-12-10.") {
  return z
    .string({ error: message })
    .regex(/^\d{4}-\d{2}-\d{2}$/, message)
    .refine(isCalendarDay, message)
    .refine(inRange, "Pick a date between 2000 and 2099.");
}
