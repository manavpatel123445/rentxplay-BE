import { z } from "zod";
import { HttpError } from "./http-error.ts";

/**
 * Opaque list cursors (`?cursor=`). Today a cursor holds an offset; clients must treat it as a
 * black box, so it can become a keyset cursor later without changing the API.
 */

const cursorBody = z.object({ o: z.number().int().min(0) });

export function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset })).toString("base64url");
}

function readCursor(cursor: string): number | null {
  try {
    const raw: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    const parsed = cursorBody.safeParse(raw);
    return parsed.success ? parsed.data.o : null;
  } catch {
    return null;
  }
}

/** The offset in a cursor from a previous page, 0 for the first page. */
export function decodeCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const offset = readCursor(cursor);
  if (offset === null) {
    throw new HttpError(400, "VALIDATION_FAILED", "Some fields need fixing.", {
      cursor: "This page link no longer works. Start the search again.",
    });
  }
  return offset;
}
