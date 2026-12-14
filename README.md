# rentxplay-BE

The RentXPlay API: Node.js + Express 5 + TypeScript. Express runtime with PostgreSQL through Prisma 7. Built so far: auth, `/me`, categories, item browsing, owner listings, admin moderation, bookings, and booking payments with Razorpay test mode (refunds and Route transfers to owners). Pickup, return and completion come next.

## Run it

Needs Node.js 24 or newer (it runs the TypeScript files directly in development).

```bash
npm install
cp .env.example .env
npm run dev
```

Then open http://localhost:4000/health.

## Database (first time)

1. Install PostgreSQL (the EnterpriseDB installer for macOS works), then create the local login and database. It asks for the `postgres` password you set while installing:
   ```bash
   /Library/PostgreSQL/19/bin/psql -U postgres -h localhost -f scripts/create-local-db.sql
   ```
2. Set `SEED_PASSWORD` in `.env`, then create the tables and demo data:
   ```bash
   npm run db:migrate
   npm run db:seed
   ```
3. Check: http://localhost:4000/health/ready returns `{"status":"ready"}`.

Browse the data with `npm run db:studio` (http://localhost:5555).

| Script | What it does |
| --- | --- |
| `npm run dev` | Runs `src/server.ts` and restarts on changes |
| `npm run typecheck` | Checks types without building |
| `npm test` | Jest + Supertest integration tests against your local database (cleans up after itself) |
| `npm run build` | Compiles to `dist/` |
| `npm start` | Runs the compiled build |
| `npm run db:migrate` | Applies migrations (creates new ones after schema changes) |
| `npm run db:seed` | Loads demo categories, users and items (photos are served by the web app locally; see `MEDIA_BASE_URL`) |
| `npm run db:studio` | Opens Prisma Studio to browse tables |

## Production settings

The API refuses to start with unsafe settings. `NODE_ENV` must be `development`, `test` or `production`. In production it also needs `TRUST_PROXY` (proxies in front: 1 on Render, 2 with Cloudflare), `CORS_ORIGINS` and `MEDIA_BASE_URL` with https addresses only, and `BCRYPT_COST` of 12 or more. Set `REDIS_URL` once more than one API instance runs, so rate limits are shared (without it each instance counts on its own). See `.env.example`.

## Type safety

`npm run lint` uses typescript-eslint's strictest type-aware rules: no `any` (written or inferred from Express, Supertest or JSON), no `!` non-null assertions. Read untyped input as `unknown` and check it with Zod (`src/lib/validate.ts`, `src/lib/request.ts`). TypeScript is pinned to 5.9 because typescript-eslint does not support TypeScript 7 yet.

## CI

`.github/workflows/ci.yml` runs on pushes to `main`, `staging`, `dev` and on pull requests: a fresh Postgres 17, `prisma migrate deploy`, then lint, type-check, tests and build.

## Endpoints

| Method | Path | Returns |
| --- | --- | --- |
| GET | `/health` | `{ "status": "ok", "uptimeSeconds": 12 }` |
| GET | `/health/ready` | `200 { "status": "ready" }`, or `503` when the database is unreachable |
| GET | `/api/v1` | API name and version |
| POST | `/api/v1/auth/signup` | `{ email, password }` → always `202`, no body. Emails a "finish signing up" link (or tells a registered email's owner they already have an account) |
| POST | `/api/v1/auth/signup/confirm` | `{ token, password }` from that link → `201 { user, accessToken }` + refresh cookie. Name and phone come later |
| POST | `/api/v1/auth/login` | `{ email, password }` → `200`, same shape. Sign-up and log-in: 5 tries per 15 minutes per IP and per email |
| POST | `/api/v1/auth/google` | `{ idToken }` from Google Sign-In → `201` new / `200` existing, same body as log-in. Only Google-verified emails; needs `GOOGLE_CLIENT_IDS` |
| POST | `/api/v1/auth/refresh` | Rotates the refresh token (cookie, or `{ refreshToken }` for mobile) → new access token |
| POST | `/api/v1/auth/logout` | Revokes the refresh token, clears the cookie → `204` |
| POST | `/api/v1/auth/logout-all` | Revokes all active sessions for the logged-in user → `204` |
| POST | `/api/v1/auth/google/code` | `{ code, codeVerifier, redirectUri, nonce }` from the website's own Google button (redirect sign-in with PKCE); same answers as `/auth/google`. Needs `GOOGLE_CLIENT_SECRET` |
| POST | `/api/v1/me/google` | `{ idToken, nonce }`: connect Google to the logged-in account (same email). Needed when Google sign-in answers `409 LINK_REQUIRES_PASSWORD` |
| GET | `/api/v1/me` | `{ id, email, name, phone, role, phoneVerified, emailVerified, googleConnected }` (name and phone may be null). Needs `Authorization: Bearer <accessToken>`; blocked accounts get `403`, deleted ones `401` |
| GET | `/api/v1/me/sessions` | Active sessions (`{ id, ip, userAgent, createdAt, current }`) |
| DELETE | `/api/v1/me/sessions/:id` | Revoke one of your active sessions → `204` |
| POST | `/api/v1/me/email/verification` | Bearer: email a new verification link → `202` |
| POST | `/api/v1/auth/email/verify` | `{ token }` from the verification email → `{ email, emailVerified: true }` |
| POST | `/api/v1/auth/password/forgot` | `{ email }` → always `202`; emails a reset link if the account exists (locally: printed in the API console) |
| POST | `/api/v1/auth/password/reset` | `{ token, password }` from the reset email → `204`; logs out every device |
| GET | `/api/v1/categories` | Active category groups with their categories and spec fields |
| GET | `/api/v1/items` | Search: `q`, `group`, `category`, `area`, `from` + `to`, `delivery`, `maxPricePaise`, `sort`, `limit`, `cursor` → `{ data, nextCursor }` |
| GET | `/api/v1/items/:idOrSlug` | Item detail with photos, owner's public profile and latest reviews |
| GET | `/api/v1/items/:idOrSlug/availability` | Booked and blocked date ranges (`from`, `to` optional) |
| POST | `/api/v1/items/:idOrSlug/quote` | `{ from, to, handover, addressId? }` → price breakdown in paise |
| POST | `/api/v1/items/:idOrSlug/reports` | Verified user: report a live listing (`scam`, `wrong`, `prohibited`, `other`) |
| POST | `/api/v1/uploads/item-photos` | Verified user: signed upload targets (Cloudinary `POST` or S3 `PUT`) scoped to `items/<userId>/<uuid>.<ext>` |
| GET | `/api/v1/me/items` | Owner's listings (including `pending_review` / `rejected`) |
| POST | `/api/v1/items` | Verified user: create listing (`pending_review`) |
| PATCH | `/api/v1/items/:id` | Owner: edit listing (sensitive changes reset `live` to `pending_review`) |
| PUT | `/api/v1/items/:id/photos` | Owner: attach 3–8 uploaded photos (resets `live` to `pending_review`) |
| POST | `/api/v1/items/:id/pause` · `/resume` | Owner: pause a `live` item or resume a `paused` item |
| DELETE | `/api/v1/items/:id` | Owner: soft-delete (refused if active bookings exist) |
| GET / POST / DELETE | `/api/v1/items/:id/blocks` | Owner: list, create, or delete manual blocked date ranges |
| GET / POST / DELETE | `/api/v1/me/addresses` | Saved delivery addresses (up to 10) |
| POST | `/api/v1/bookings` | Verified user: request a booking `{ itemId, from, to, handover, addressId? }` |
| GET | `/api/v1/me/bookings` | My bookings: `?role=renter\|owner&tab=…` → `{ data, nextCursor }` |
| GET | `/api/v1/bookings/:id` | Renter or owner: detail with price, timeline and `allowedActions` |
| POST | `/api/v1/bookings/:id/approve` · `/reject` · `/cancel` | Owner approves or declines; either side cancels before pickup (paid bookings are refunded per the PRD; an owner gets a strike) |
| POST | `/api/v1/bookings/:id/pay` | Renter, approved booking, inside its 30 minutes → `{ orderId, amountPaise, currency, keyId, expiresAt, bookingCode }` for Razorpay Checkout; a repeat returns the same order. `503 PAYMENTS_UNAVAILABLE` without `RAZORPAY_*` keys |
| POST | `/api/v1/bookings/:id/pay/verify` | `{ razorpayOrderId, razorpayPaymentId, razorpaySignature }` from Checkout → the booking detail, now `paid` |
| POST | `/api/v1/payments/razorpay/webhook` | Razorpay only: `X-Razorpay-Signature` over the raw body; each event handled once |
| GET | `/api/v1/admin/items` | Admin: moderation queue (`?status=pending_review`, oldest first) |
| POST | `/api/v1/admin/items/:id/approve` · `/reject` | Admin: approve (`live`) or reject (`{ reason }`) a listing |
| POST | `/api/v1/admin/users/:id/block` · `/unblock` | Admin: block (revokes sessions, pauses `live` items, cancels open requests) or unblock a user |
| GET | `/api/v1/admin/reports` · `/api/v1/admin/items/:id/reports` | Admin: listing reports, newest first (`?reason=`) |
| GET | `/api/v1/admin/users?q=` | Admin: find accounts by part of email, name or phone (`?status=blocked`, `?role=admin`) |

Every `/api/v1` route is rate limited (600 per minute per IP, 100 per minute per logged-in user, tighter on auth, search and quote): see [Rate limits](docs/02-api-design.md#rate-limits). Over a limit → `429 RATE_LIMITED` with `Retry-After`.

Mobile apps send `"client": "mobile"` on sign-up confirm and login to get the refresh token in the body instead of a cookie. Full rules: [docs/02-api-design.md](docs/02-api-design.md#auth--mvp-fr-01-fr-02).

Unknown routes return `404` with `{ "error": { "code": "not_found", "message": "…" } }`.

## Layout

```
src/
  server.ts          starts the HTTP server, graceful shutdown
  app.ts             builds the Express app (used by tests later)
  config/env.ts      reads and checks environment variables
  lib/               db client, errors, validation, pricing, dates, geo, pagination
  middlewares/       auth guards, rate limits, 404 and error handling
  modules/<name>/    feature routes, schemas, services and tests (auth, users, catalogue, items, uploads, admin)
  routes/            health checks
  types/             Express request typing
```

## Postman

Import `postman/RentXPlay-API.postman_collection.json` and `postman/RentXPlay-local.postman_environment.json`, pick the **RentXPlay local** environment and run the whole collection in order (51 requests, 172 checks: every endpoint, the error codes, refresh-token theft detection, the brute-force limit and other security checks). From the terminal:

```bash
npx newman run postman/RentXPlay-API.postman_collection.json -e postman/RentXPlay-local.postman_environment.json
```

It creates throwaway `postman-…@rentxplay.test` accounts. Re-running within 15 minutes can hit the sign-up limit unless the API runs with `TRUST_PROXY=1` locally.

## Design docs

- [Data model](docs/01-data-model.md): tables, enums, constraints (no double booking), indexes, booking lifecycle
- [API design](docs/02-api-design.md): conventions, every endpoint by module, payments and webhooks, real-time events, background jobs, build order
- [Load test and scaling](docs/03-load-and-scaling.md): measured capacity per endpoint, the login bottleneck, and the scaling plan

Planned next: pickup, return and completion of bookings (they call `releaseOwnerPayout` and `settleDeposit` in `src/modules/payments/payments.service.ts`).
