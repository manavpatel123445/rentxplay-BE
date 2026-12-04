import type { z } from "zod";
import { HttpError } from "./http-error.ts";

/**
 * Parses untrusted input with a Zod schema. On failure throws 400 `VALIDATION_FAILED`
 * with one message per field (the first problem for each), ready for a form to show.
 */
export function parseBody<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input ?? {});
  if (result.success) return result.data;

  const fields: Record<string, string> = {};
  for (const issue of result.error.issues) {
    const key = issue.path.join(".") || "body";
    fields[key] ??= issue.message;
  }
  throw new HttpError(400, "VALIDATION_FAILED", "Some fields need fixing.", fields);
}

/** Same as parseBody, for `req.query` (every value arrives as a string). */
export const parseQuery = parseBody;

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when `value` is a syntactically valid UUID (checked before querying Postgres `uuid` columns). */
export const isUuid = (value: string): boolean => UUID_RE.test(value);
