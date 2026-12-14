import { createApp } from "./app.ts";
import { env } from "./config/env.ts";
import { settleBackground } from "./lib/background.ts";
import { closeDatabase } from "./lib/db.ts";
import { closeRedis } from "./lib/redis.ts";
import { startExpirySweeper } from "./modules/bookings/bookings.service.ts";
import { startPaymentSweeper } from "./modules/payments/payments.service.ts";

const server = createApp().listen(env.port, () => {
  console.log(`rentxplay-api listening on http://localhost:${env.port} (${env.nodeEnv})`);
});

if (env.isProduction && !env.redisUrl) {
  console.warn("REDIS_URL is not set: rate limits are counted per instance and reset on every deploy.");
}

// Unanswered requests and unpaid approvals expire even when nobody opens them.
const stopSweeper = startExpirySweeper();
// Refunds and owner transfers whose Razorpay call failed are retried.
const stopPaymentSweeper = startPaymentSweeper();

// Slow clients can't hold a connection for long (slow-loris): headers must arrive within 15 s and
// the whole request within 30 s. Node's defaults are 60 s and 300 s.
server.headersTimeout = 15_000;
server.requestTimeout = 30_000;

// Stop taking new requests, let open ones and emails being sent finish, then exit (PM2, Ctrl+C).
function shutdown(signal: NodeJS.Signals) {
  console.log(`${signal} received, shutting down`);
  stopSweeper();
  stopPaymentSweeper();
  server.close(() => {
    void settleBackground()
      .then(() => Promise.allSettled([closeRedis(), closeDatabase()]))
      .finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
