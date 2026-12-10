import { z } from "zod";
import { HttpError } from "./http-error.ts";

/**
 * Opaque keyset cursors (`?cursor=`). A cursor holds the sort values of the last row on the page;
 * the next page asks for rows that sort after it. Unlike an offset this stays fast deep into a list
 * and never skips or repeats a row when rows are added or removed between pages.
 *
 * A list describes its order once as `SortKey`s. The last key must be unique (the id), so the
 * order is total. Timestamps compare exactly because every row is written through Prisma, which
 * stores millisecond times (a JS Date holds no more).
 */

export type SortKey = {
  field: string;
  dir: "asc" | "desc";
  type: "uuid" | "string" | "number" | "boolean" | "date" | "decimal";
  /** Only for nullable columns: nulls sort after every value. */
  nullsLast?: true;
};

type Value = string | number | boolean | null;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const cursorBody = z.object({ k: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])) });

/** The Prisma `orderBy` for these keys. */
export function orderByKeys(keys: readonly SortKey[]) {
  return keys.map((key) => ({ [key.field]: key.nullsLast ? { sort: key.dir, nulls: "last" as const } : key.dir }));
}

/** The cursor for the page after `row` (the last row shown). */
export function cursorAfter(keys: readonly SortKey[], row: object): string {
  const record = row as Record<string, unknown>;
  const values = keys.map((key): Value => {
    const value = record[key.field];
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return value.toISOString();
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
    // Prisma.Decimal: toFixed() with no digits gives the exact value, never exponent notation.
    if (typeof value === "object" && "toFixed" in value && typeof value.toFixed === "function") {
      return (value.toFixed as () => string).call(value);
    }
    throw new Error(`Can't page by ${key.field}`);
  });
  return Buffer.from(JSON.stringify({ k: values })).toString("base64url");
}

function fits(key: SortKey, value: Value): boolean {
  if (value === null) return key.nullsLast === true;
  switch (key.type) {
    case "uuid":
      return typeof value === "string" && UUID.test(value);
    case "date":
      return typeof value === "string" && !Number.isNaN(Date.parse(value));
    case "decimal":
      return typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    default:
      return typeof value === key.type;
  }
}

function readCursor(keys: readonly SortKey[], cursor: string): Value[] | null {
  try {
    const raw: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    const parsed = cursorBody.safeParse(raw);
    if (!parsed.success || parsed.data.k.length !== keys.length) return null;
    const values = parsed.data.k;
    return keys.every((key, i) => fits(key, values[i] ?? null)) ? values : null;
  } catch {
    return null;
  }
}

const toDb = (key: SortKey, value: Value) => (key.type === "date" && typeof value === "string" ? new Date(value) : value);

/** Rows that sort strictly after `value` on this key alone; null when none can. */
function beyond(key: SortKey, value: Value): object | null {
  if (value === null) return null; // nulls are last: nothing sorts after them on this key
  if (typeof value === "boolean") {
    // Prisma has no lt/gt for booleans; false < true.
    if (key.dir === "asc") return value ? null : { [key.field]: true };
    return value ? { [key.field]: false } : null;
  }
  const op = key.dir === "asc" ? "gt" : "lt";
  const past = { [key.field]: { [op]: toDb(key, value) } };
  return key.nullsLast ? { OR: [past, { [key.field]: null }] } : past;
}

/**
 * The `where` for the page after `cursor`, to AND with the list's own filters. Undefined for the
 * first page. A cursor that doesn't fit these keys (tampered, or from another sort) is a 400.
 */
// The caller names its model's WhereInput; the filter is built field by field from the keys.
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
export function whereAfter<Where>(keys: readonly SortKey[], cursor: string | undefined): Where | undefined {
  if (cursor === undefined) return undefined;
  const values = readCursor(keys, cursor);
  if (values === null) {
    throw new HttpError(400, "VALIDATION_FAILED", "Some fields need fixing.", {
      cursor: "This page link no longer works. Start the search again.",
    });
  }
  // (k1 after v1) OR (k1 = v1 AND k2 after v2) OR …
  const branches: object[] = [];
  keys.forEach((key, i) => {
    const step = beyond(key, values[i] ?? null);
    if (step === null) return;
    const equalBefore = keys.slice(0, i).map((prev, j) => ({ [prev.field]: toDb(prev, values[j] ?? null) }));
    branches.push({ AND: [...equalBefore, step] });
  });
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- built from the caller's own fields
  return { OR: branches } as Where;
}

/** Takes `limit + 1` rows and splits them into the page and the next cursor. */
export function pageOf<Row extends object>(keys: readonly SortKey[], rows: Row[], limit: number) {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { page, nextCursor: rows.length > limit && last ? cursorAfter(keys, last) : null };
}
