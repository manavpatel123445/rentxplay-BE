import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { env } from "./config/env.ts";
import { errorHandler, notFound } from "./middlewares/errors.ts";
import { apiLimit } from "./middlewares/rate-limit.ts";
import { requestId } from "./middlewares/request-id.ts";
import { webProxy } from "./middlewares/web-proxy.ts";
import { adminRouter } from "./modules/admin/admin.routes.ts";
import { authRouter } from "./modules/auth/auth.routes.ts";
import { bookingsRouter } from "./modules/bookings/bookings.routes.ts";
import { categoriesRouter } from "./modules/catalogue/categories.routes.ts";
import { itemsRouter } from "./modules/items/items.routes.ts";
import { paymentsRouter, razorpayWebhook, WEBHOOK_PATH } from "./modules/payments/payments.routes.ts";
import { uploadsRouter } from "./modules/uploads/uploads.routes.ts";
import { addressesRouter } from "./modules/users/addresses.ts";
import { meRouter } from "./modules/users/me.routes.ts";
import { healthRouter } from "./routes/health.ts";

/** Builds the Express app without listening, so tests can use it directly. */
export function createApp() {
  const app = express();

  app.disable("x-powered-by");
  // Behind Render/Cloudflare/a load balancer: trust exactly that many proxies, so req.ip is the
  // client (rate limits count per client) and a client can't fake it with X-Forwarded-For.
  app.set("trust proxy", env.trustProxyHops);
  app.use(requestId);
  app.use(helmet());
  app.use(cors({ origin: env.corsOrigins, credentials: true }));
  // Razorpay signs the raw body, so its webhook reads it before JSON parsing (and skips the API limit).
  app.post(`${env.apiBasePath}${WEBHOOK_PATH}`, ...razorpayWebhook);
  // The largest real body (a Google ID token, a quote) is a few KB; photos go straight to S3.
  app.use(express.json({ limit: "100kb" }));
  app.use(cookieParser());
  // Before any rate limit: the website server may vouch for its visitor's IP.
  app.use(webProxy);

  app.use(healthRouter);

  const api = express.Router();
  // Every API route, per IP. /health stays unlimited for load balancers.
  api.use(apiLimit);
  api.get("/", (_req, res) => {
    res.json({ name: "rentxplay-api", version: "v1" });
  });
  api.use("/auth", authRouter);
  api.use(meRouter);
  api.use(categoriesRouter);
  api.use(uploadsRouter);
  api.use(itemsRouter);
  api.use(addressesRouter);
  api.use(bookingsRouter);
  api.use(paymentsRouter);
  api.use("/admin", adminRouter);
  app.use(env.apiBasePath, api);

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
