/**
 * Environment config, read once at start-up.
 * Fails fast with a clear message instead of running with a bad value. Production is strict:
 * a setting that would be unsafe if forgotten (error details, proxy hops, CORS) must be set.
 */

function readInt(name: string, value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value === "") return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}, got "${value}".`);
  }
  return number;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Copy .env.example to .env and fill it in.`);
  return value;
}

/** Values known from this repository (CI, docs); never acceptable outside tests. */
const PUBLIC_SECRETS = new Set(["ci-only-secret-not-used-anywhere-else-0123456789"]);

/**
 * At least 32 characters everywhere. In production also refuses low-variety values
 * ("aaaa…", "abcabc…") and secrets published in this repository, which anyone could guess.
 * Generate one: node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
 */
function readSecret(name: string, strict: boolean): Uint8Array {
  const value = required(name);
  if (value.length < 32) throw new Error(`${name} must be at least 32 characters.`);
  if (strict && (new Set(value).size < 16 || PUBLIC_SECRETS.has(value))) {
    throw new Error(`${name} is too easy to guess. Use 48 random bytes (see .env.example).`);
  }
  return new TextEncoder().encode(value);
}

/** Like readSecret, for a secret that may be left unset. Returned as text. */
function readOptionalSecret(name: string): string | undefined {
  if (!process.env[name]) return undefined;
  readSecret(name, process.env.NODE_ENV === "production");
  return process.env[name];
}

/**
 * The Web OAuth client the client secret belongs to (used for the website's code exchange). With
 * one id in GOOGLE_CLIENT_IDS that id is used; with several, GOOGLE_WEB_CLIENT_ID must say which,
 * because sending another client's id with this secret fails every website Google sign-in.
 */
function readWebClientId(): string | undefined {
  const ids = (process.env.GOOGLE_CLIENT_IDS ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  const explicit = process.env.GOOGLE_WEB_CLIENT_ID?.trim();
  if (explicit) {
    if (!ids.includes(explicit)) throw new Error("GOOGLE_WEB_CLIENT_ID must be one of GOOGLE_CLIENT_IDS.");
    return explicit;
  }
  if (process.env.GOOGLE_CLIENT_SECRET && ids.length > 1) {
    throw new Error("GOOGLE_CLIENT_IDS lists several clients: set GOOGLE_WEB_CLIENT_ID to the Web client the GOOGLE_CLIENT_SECRET belongs to.");
  }
  return ids[0];
}

const NODE_ENVS = ["development", "test", "production"] as const;
type NodeEnv = (typeof NODE_ENVS)[number];

/**
 * Must be set on purpose. Defaulting to "development" would show internal error details to
 * clients and ignore the proxy in production if someone forgot it.
 */
function readNodeEnv(): NodeEnv {
  const value = process.env.NODE_ENV;
  const match = NODE_ENVS.find((name) => name === value);
  if (!match) throw new Error(`NODE_ENV must be one of ${NODE_ENVS.join(", ")}, got "${value ?? ""}".`);
  return match;
}

const nodeEnv = readNodeEnv();
const isProduction = nodeEnv === "production";

/** In production: required, and every value must be an https:// origin. */
function readOrigins(name: string, fallback: string): string[] {
  const raw = isProduction ? required(name) : (process.env[name] ?? fallback);
  const origins = raw
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  if (isProduction && origins.some((origin) => !origin.startsWith("https://"))) {
    throw new Error(`${name} must list only https:// addresses in production.`);
  }
  return origins;
}

/**
 * Where every API route lives (default /api/v1). One or more path segments, e.g. /api/v1 or /v2;
 * a trailing slash is dropped. The website's API_URL and the apps must use the same path.
 */
export function parseApiBasePath(rawValue: string | undefined): string {
  const raw = rawValue?.trim() || "/api/v1";
  const path = raw.replace(/\/+$/, "");
  // "." and ".." segments are rewritten by browsers and proxies, so routes would never match.
  if (!/^(\/[A-Za-z0-9._-]+)+$/.test(path) || path.split("/").some((segment) => segment === "." || segment === "..")) {
    throw new Error(`API_BASE_PATH must be a path like /api/v1, got "${raw}".`);
  }
  return path;
}

/**
 * SMTP_HOST set: send through that server. SMTP_USER and SMTP_PASS go together (both or neither:
 * a local catcher like Mailpit needs no login). Gmail: smtp.gmail.com, your address, an App Password.
 */
function readSmtp(): { host: string; user?: string; pass?: string } | undefined {
  const host = process.env.SMTP_HOST?.trim();
  if (!host) return undefined;
  const user = process.env.SMTP_USER?.trim() || undefined;
  const pass = process.env.SMTP_PASS || undefined;
  if (!user !== !pass) throw new Error("Set both SMTP_USER and SMTP_PASS, or neither.");
  return { host, user, pass };
}

const smtp = readSmtp();

function readResendKey(): string | undefined {
  const key = process.env.RESEND_API_KEY || undefined;
  if (isProduction && !smtp && !key) throw new Error("Emails need RESEND_API_KEY or SMTP_HOST (see .env.example).");
  return key;
}

export type S3Config = {
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  endpoint?: string | undefined;
};

export type CloudinaryConfig = {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
};

/** Optional Cloudinary signed upload config. Partial config fails fast. */
function readCloudinary(): CloudinaryConfig | undefined {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim() || undefined;
  const apiKey = process.env.CLOUDINARY_API_KEY?.trim() || undefined;
  const apiSecret = process.env.CLOUDINARY_API_SECRET?.trim() || undefined;

  const present = [cloudName, apiKey, apiSecret].filter(Boolean).length;
  if (present === 0) return undefined;
  if (!cloudName || !apiKey || !apiSecret) {
    throw new Error("Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET together.");
  }
  return { cloudName, apiKey, apiSecret };
}

/** Optional S3-compatible object storage for pre-signed photo uploads. Partial config fails fast. */
function readS3(): S3Config | undefined {
  const bucket = process.env.S3_BUCKET?.trim() || undefined;
  const region = process.env.S3_REGION?.trim() || undefined;
  const accessKeyId = process.env.S3_ACCESS_KEY_ID?.trim() || undefined;
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY || undefined;
  const endpoint = process.env.S3_ENDPOINT?.trim().replace(/\/+$/, "") || undefined;

  const present = [bucket, region, accessKeyId, secretAccessKey].filter(Boolean).length;
  if (present === 0 && !endpoint) return undefined;
  if (!bucket || !region || !accessKeyId || !secretAccessKey) {
    throw new Error("Set S3_BUCKET, S3_REGION, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY together.");
  }
  if (endpoint) {
    let parsed: URL;
    try {
      parsed = new URL(endpoint);
    } catch {
      throw new Error(`S3_ENDPOINT must be a valid URL, got "${endpoint}".`);
    }
    if (isProduction && parsed.protocol !== "https:") {
      throw new Error("S3_ENDPOINT must use https:// in production.");
    }
  }
  return { bucket, region, accessKeyId, secretAccessKey, endpoint };
}

export type RazorpayConfig = {
  keyId: string;
  keySecret: string;
  webhookSecret: string;
  /** "mock": transfers to owners are recorded but not sent (Route needs activated linked accounts). */
  route: "mock" | "live";
};

/**
 * Optional Razorpay (test mode only, ADR 0004). All three keys go together; none set: paying answers
 * 503 PAYMENTS_UNAVAILABLE. Live keys (rzp_live_…) are refused: this project takes no real money.
 */
export function readRazorpay(source: NodeJS.ProcessEnv = process.env): RazorpayConfig | undefined {
  const keyId = source.RAZORPAY_KEY_ID?.trim() || undefined;
  const keySecret = source.RAZORPAY_KEY_SECRET?.trim() || undefined;
  const webhookSecret = source.RAZORPAY_WEBHOOK_SECRET?.trim() || undefined;
  const present = [keyId, keySecret, webhookSecret].filter(Boolean).length;
  if (present === 0) return undefined;
  if (!keyId || !keySecret || !webhookSecret) {
    throw new Error("Set RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET together.");
  }
  if (!keyId.startsWith("rzp_test_")) throw new Error("RAZORPAY_KEY_ID must be a test-mode key (rzp_test_…). Live keys are not allowed.");
  const route = source.RAZORPAY_ROUTE?.trim() || "mock";
  if (route !== "mock" && route !== "live") throw new Error(`RAZORPAY_ROUTE must be mock or live, got "${route}".`);
  return { keyId, keySecret, webhookSecret, route };
}

export const env = {
  nodeEnv,
  isProduction,
  port: readInt("PORT", process.env.PORT, 4000, 1, 65_535),
  /** Prefix of every API route; /health stays at the root for load balancers. */
  apiBasePath: parseApiBasePath(process.env.API_BASE_PATH),
  /** Pooled connection the app uses (on Supabase: port 6543). */
  databaseUrl: required("DATABASE_URL"),
  /**
   * Connections each API process may hold. Processes × this must stay under the database's limit
   * (Neon's pooled URL allows thousands; a direct Postgres connection often only ~100).
   */
  dbPoolMax: readInt("DB_POOL_MAX", process.env.DB_POOL_MAX, 10, 1, 100),
  /**
   * How many proxies sit in front of the API (Render alone: 1; Cloudflare + Render: 2), so
   * req.ip is the real client and rate limits count each client. Required in production.
   */
  trustProxyHops: isProduction
    ? readInt("TRUST_PROXY", required("TRUST_PROXY"), 1, 0, 5)
    : readInt("TRUST_PROXY", process.env.TRUST_PROXY, 0, 0, 5),
  auth: {
    accessSecret: readSecret("JWT_ACCESS_SECRET", isProduction),
    accessTtlSeconds: 15 * 60,
    refreshTtlDays: 30,
    /**
     * libuv worker threads (UV_THREADPOOL_SIZE, default 4). Password hashing uses all but one, so
     * token signing (WebCrypto) and DNS lookups for database connections always get a thread.
     * Set UV_THREADPOOL_SIZE to the number of cores in production.
     */
    hashingThreads: Math.max(1, readInt("UV_THREADPOOL_SIZE", process.env.UV_THREADPOOL_SIZE, 4, 1, 1024) - 1),
    /** bcrypt cost (NFR: 12). Tests may lower it to stay fast; production may not go below 12. */
    bcryptCost: readInt("BCRYPT_COST", process.env.BCRYPT_COST, 12, isProduction ? 12 : 4, 15),
  },
  /**
   * Where uploaded photos are served from: S3/CDN in production. Locally the web app serves the
   * demo photos (its public/items folder), so the default is the web app's address.
   */
  mediaBaseUrl: readOrigins("MEDIA_BASE_URL", "http://localhost:3000")[0] ?? "http://localhost:3000",
  /**
   * Shared secret the website's Next.js server sends in X-Web-Proxy-Key, so the API believes its
   * X-Client-IP header (see web-proxy.ts). Optional; at least 32 random characters when set.
   */
  webProxySecret: readOptionalSecret("WEB_PROXY_SECRET"),
  google: {
    /**
     * OAuth client ids whose Google ID tokens we accept (web, Android, iOS), comma-separated.
     * Empty: Google sign-in answers 503 and only email + password works.
     */
    clientIds: (process.env.GOOGLE_CLIENT_IDS ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
    /**
     * For the website's redirect sign-in (POST /auth/google/code): the Web client's id (default: the
     * first of GOOGLE_CLIENT_IDS) and its client secret, used only to swap Google's one-time code for
     * the user's ID token. Empty secret: that route answers 503.
     */
    webClientId: readWebClientId(),
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || undefined,
  },
  /**
   * Shared store for rate-limit counters (redis:// or rediss://). Required once more than one API
   * instance runs; without it each instance counts on its own and a deploy resets every count.
   */
  redisUrl: process.env.REDIS_URL || undefined,
  email: {
    /** The website, for the links in emails (/verify-email, /reset-password). https in production. */
    webAppUrl: readOrigins("WEB_APP_URL", "http://localhost:3000")[0] ?? "http://localhost:3000",
    /** SMTP server (Gmail, Mailjet, SMTP2GO, Mailpit…). Used instead of Resend when SMTP_HOST is set. */
    smtp: smtp
      ? { ...smtp, port: readInt("SMTP_PORT", process.env.SMTP_PORT, 465, 1, 65_535) }
      : undefined,
    /**
     * Resend (resend.com) API key. Production needs Resend or SMTP, so forgotten-password links really
     * go out. Neither set locally: emails are printed to the console instead.
     */
    resendApiKey: readResendKey(),
    /**
     * Sender. With Resend: an address on a domain verified there (resend.dev only delivers to the
     * Resend account's own address). With Gmail: the Gmail address itself (Gmail rewrites any other).
     */
    from: isProduction
      ? required("EMAIL_FROM")
      : process.env.EMAIL_FROM || (smtp?.user?.includes("@") ? `GearLoop <${smtp.user}>` : "GearLoop <onboarding@resend.dev>"),
  },
  /** Comma-separated list of web origins allowed to call the API. */
  corsOrigins: readOrigins("CORS_ORIGINS", "http://localhost:3000"),
  /** Signed photo uploads (Cloudinary or S3-compatible). Local dev stub is forbidden in production. */
  uploads: {
    cloudinary: readCloudinary(),
    s3: readS3(),
    allowLocalStub: !isProduction && process.env.ALLOW_LOCAL_UPLOAD_STUB === "true",
  },
  /** Razorpay test mode: booking payments, refunds and Route transfers to owners. */
  razorpay: readRazorpay(),
} as const;
