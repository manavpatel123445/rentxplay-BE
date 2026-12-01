import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { env } from "./config/env.ts";
import { errorHandler, notFound } from "./middlewares/errors.ts";
import { apiLimit } from "./middlewares/rate-limit.ts";
import { authRouter } from "./modules/auth/auth.routes.ts";
import { categoriesRouter } from "./modules/catalogue/categories.routes.ts";
import { itemsRouter } from "./modules/items/items.routes.ts";
import { meRouter } from "./modules/users/me.routes.ts";
import { healthRouter } from "./routes/health.ts";

/** Builds the Express app without listening, so tests can use it directly. */
export function createApp() {
  const app = express();

  app.disable("x-powered-by");
  // Behind Render/Cloudflare/a load balancer: trust exactly that many proxies, so req.ip is the
  // client (rate limits count per client) and a client can't fake it with X-Forwarded-For.
  app.set("trust proxy", env.trustProxyHops);
  app.use(helmet());
  app.use(cors({ origin: env.corsOrigins, credentials: true }));
  app.use(express.json({ limit: "1mb" }));
  app.use(cookieParser());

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
  api.use(itemsRouter);
  app.use("/api/v1", api);

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
