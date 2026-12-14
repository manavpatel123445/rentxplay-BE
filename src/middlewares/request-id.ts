import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";

/** A request id from a proxy or the website server is kept when it looks like one; else a new one. */
const SAFE_ID = /^[A-Za-z0-9._-]{8,64}$/;

/**
 * Gives every request an id, sent back as X-Request-Id and printed with every server error, so one
 * failing request can be found in the logs of whichever instance served it.
 */
export const requestId: RequestHandler = (req, res, next) => {
  const incoming = req.get("x-request-id");
  req.requestId = incoming && SAFE_ID.test(incoming) ? incoming : randomUUID();
  res.set("X-Request-Id", req.requestId);
  next();
};
