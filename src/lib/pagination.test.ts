/** Unit tests for keyset cursors: what goes in a cursor and the filter it turns into. */
import { describe, expect, test } from "@jest/globals";
import { Prisma } from "../generated/prisma/client.ts";
import { HttpError } from "./http-error.ts";
import { cursorAfter, orderByKeys, pageOf, type SortKey, whereAfter } from "./pagination.ts";

const ID = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const AT = new Date("2026-12-01T10:00:00.123Z");

const keys: readonly SortKey[] = [
  { field: "popular", dir: "desc", type: "boolean" },
  { field: "ratingAvg", dir: "desc", type: "decimal", nullsLast: true },
  { field: "createdAt", dir: "desc", type: "date" },
  { field: "id", dir: "asc", type: "uuid" },
];

const roundTrip = (row: object) => whereAfter<object>(keys, cursorAfter(keys, row));

describe("keyset cursors", () => {
  test("orderBy follows the keys, nulls last where asked", () => {
    expect(orderByKeys(keys)).toEqual([
      { popular: "desc" },
      { ratingAvg: { sort: "desc", nulls: "last" } },
      { createdAt: "desc" },
      { id: "asc" },
    ]);
  });

  test("the first page has no filter", () => {
    expect(whereAfter(keys, undefined)).toBeUndefined();
  });

  test("rows after a rated, popular row: lower rating or unrated, then older, then higher id", () => {
    const where = roundTrip({ popular: true, ratingAvg: new Prisma.Decimal("4.5"), createdAt: AT, id: ID });
    expect(where).toEqual({
      OR: [
        { AND: [{ popular: false }] },
        { AND: [{ popular: true }, { OR: [{ ratingAvg: { lt: "4.5" } }, { ratingAvg: null }] }] },
        { AND: [{ popular: true }, { ratingAvg: "4.5" }, { createdAt: { lt: AT } }] },
        { AND: [{ popular: true }, { ratingAvg: "4.5" }, { createdAt: AT }, { id: { gt: ID } }] },
      ],
    });
  });

  test("after an unrated, not-popular row only the remaining unrated ones follow", () => {
    const where = roundTrip({ popular: false, ratingAvg: null, createdAt: AT, id: ID });
    expect(where).toEqual({
      OR: [
        { AND: [{ popular: false }, { ratingAvg: null }, { createdAt: { lt: AT } }] },
        { AND: [{ popular: false }, { ratingAvg: null }, { createdAt: AT }, { id: { gt: ID } }] },
      ],
    });
  });

  test("a tampered cursor is a 400", () => {
    const encode = (k: unknown[]) => Buffer.from(JSON.stringify({ k })).toString("base64url");
    for (const cursor of [
      "not-a-cursor",
      encode([true, "4.5", AT.toISOString()]), // too few values
      encode([true, "4.5", AT.toISOString(), "not-a-uuid"]),
      encode([true, "4.5", "yesterday", ID]),
      encode(["yes", "4.5", AT.toISOString(), ID]),
      encode([true, "4.5 OR 1=1", AT.toISOString(), ID]),
      encode([null, "4.5", AT.toISOString(), ID]), // only nullable keys may be null
    ]) {
      expect(() => whereAfter(keys, cursor)).toThrow(HttpError);
    }
  });

  test("pageOf gives a cursor only when there is another row", () => {
    const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
    const idOnly: SortKey[] = [{ field: "id", dir: "asc", type: "string" }];
    expect(pageOf(idOnly, rows, 3).nextCursor).toBeNull();
    const { page, nextCursor } = pageOf(idOnly, rows, 2);
    expect(page).toEqual([{ id: "a" }, { id: "b" }]);
    expect(whereAfter(idOnly, nextCursor ?? "")).toEqual({ OR: [{ AND: [{ id: { gt: "b" } }] }] });
  });
});
