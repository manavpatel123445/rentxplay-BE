import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { Request, RequestHandler } from "express";
import { env } from "../config/env.ts";

/**
 * The website's Next.js server calls this API on behalf of its visitors (server-side login,
 * Google sign-in, refresh). Every such request comes from the Next.js server's own address, so
 * without help all website visitors would share one IP: one person's mistakes would rate-limit
 * everyone, and refresh tokens would record the wrong IP.
 *
 * The Next.js server therefore sends the visitor's address in `X-Client-IP`, together with a
 * shared secret in `X-Web-Proxy-Key` (WEB_PROXY_SECRET). Only when the secret matches is the
 * header believed; anyone else sending `X-Client-IP` is ignored, so it can't be used to dodge
 * rate limits. Such requests are also marked `viaWebProxy`, which makes the Google nonce required.
 */

let secret: Buffer | undefined = env.webProxySecret === undefined ? undefined : Buffer.from(env.webProxySecret);

/** Tests only. */
export function configureWebProxyForTests(value: string | undefined) {
  secret = value === undefined ? undefined : Buffer.from(value);
}

function keyMatches(given: string | undefined): boolean {
  if (secret === undefined || given === undefined) return false;
  const bytes = Buffer.from(given);
  return bytes.length === secret.length && timingSafeEqual(bytes, secret);
}

export const webProxy: RequestHandler = (req, _res, next) => {
  if (keyMatches(req.get("x-web-proxy-key"))) {
    req.viaWebProxy = true;
    const visitor = req.get("x-client-ip")?.trim();
    if (visitor && isIP(visitor) !== 0) req.clientIp = visitor;
  }
  next();
};

/** The visitor's address: from the website server when it vouched for it, else the connection's. */
export const clientIpOf = (req: Request): string | undefined => req.clientIp ?? req.ip;
