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

function readSecret(name: string): Uint8Array {
  const value = required(name);
  if (value.length < 32) throw new Error(`${name} must be at least 32 characters.`);
  return new TextEncoder().encode(value);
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

export const env = {
  nodeEnv,
  isProduction,
  port: readInt("PORT", process.env.PORT, 4000, 1, 65_535),
  /** Pooled connection the app uses (on Supabase: port 6543). */
  databaseUrl: required("DATABASE_URL"),
  /**
   * How many proxies sit in front of the API (Render alone: 1; Cloudflare + Render: 2), so
   * req.ip is the real client and rate limits count each client. Required in production.
   */
  trustProxyHops: isProduction
    ? readInt("TRUST_PROXY", required("TRUST_PROXY"), 1, 0, 5)
    : readInt("TRUST_PROXY", process.env.TRUST_PROXY, 0, 0, 5),
  auth: {
    accessSecret: readSecret("JWT_ACCESS_SECRET"),
    accessTtlSeconds: 15 * 60,
    refreshTtlDays: 30,
    /** bcrypt cost (NFR: 12). Tests may lower it to stay fast; production may not go below 12. */
    bcryptCost: readInt("BCRYPT_COST", process.env.BCRYPT_COST, 12, isProduction ? 12 : 4, 15),
  },
  /**
   * Where uploaded photos are served from: S3/CDN in production. Locally the web app serves the
   * demo photos (its public/items folder), so the default is the web app's address.
   */
  mediaBaseUrl: readOrigins("MEDIA_BASE_URL", "http://localhost:3000")[0] ?? "http://localhost:3000",
  /** Comma-separated list of web origins allowed to call the API. */
  corsOrigins: readOrigins("CORS_ORIGINS", "http://localhost:3000"),
} as const;
