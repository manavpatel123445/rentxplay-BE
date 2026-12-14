# RentXPlay API — load test and scaling plan

Measured on 2026-12-01: one API process (Node 26), local Postgres 19 with the demo seed (8 items), Apple M1 with 8 cores, load generator ([autocannon](https://github.com/mcollina/autocannon)) on the same machine. No network between client, API and database, and a tiny catalogue, so treat these as **upper bounds**; repeat on staging with real data before launch.

Each request carried a random client IP so the per-IP rate limits didn't hide the server's capacity (the API trusted `X-Forwarded-For` for the test). 50 parallel connections, 10 seconds per scenario unless noted.

## Results

| Scenario | Requests/s | p50 | p99 | Notes |
| --- | --- | --- | --- | --- |
| `GET /health` (no database) | 42,733 | 1 ms | 2 ms | Ceiling of Node + Express + middleware |
| `GET /categories` (1 query) | 5,334 | 8 ms | 19 ms | |
| `GET /items` search (2 queries) | 3,382 | 14 ms | 25 ms | |
| `GET /items?q=…&from=…&to=…` (heaviest search) | 2,982 | 16 ms | 24 ms | Word match + availability filter |
| `GET /items/:slug` detail (3 queries) | 2,172 | 22 ms | 40 ms | |
| `POST /items/:slug/quote` | 3,856 | 12 ms | 27 ms | |
| `GET /me`, 50 users | 8,106 | 5 ms | 11 ms | Only 5,000 succeeded: the 100/min per-user limit answered the rest with 429 in ~1 ms |
| **`POST /auth/login`, 10 connections** | **3** | **2,799 ms** | **5,009 ms** | bcrypt cost 12 in plain JavaScript |
| **`GET /health` while those logins run** | **17** | **280 ms** | **5,464 ms** | Everything else stalls during logins |
| Flood from one IP (`GET /api/v1`) | 29,909 | 1 ms | 3 ms | 600 served, then 328,397 × 429; refusing is cheap, the server stays up |

No errors or timeouts in any scenario.

## What this means

1. **Log-in is the bottleneck, and it freezes the whole API.** `bcryptjs` hashes in JavaScript on Node's only thread. Ten people logging in at once take ~3 seconds each and stall every other request for seconds. It is also a cheap denial-of-service: an attacker with a few IPs can keep the server busy with wrong-password logins (each still costs a full hash), well inside the rate limits.
   - **Fix (measured):** switch to native hashing, [`@node-rs/bcrypt`](https://github.com/napi-rs/node-rs/tree/main/packages/bcrypt), which runs on libuv's thread pool. Same 20 parallel checks: **15.9/s instead of 3.7/s, and the longest event-loop stall drops from 2,010 ms to 1 ms.** Hashes are interchangeable both ways, so existing passwords keep working and no migration is needed.
   - Then raise `UV_THREADPOOL_SIZE` (default 4) to the number of cores, so logins use all of them.
2. **Everything else is comfortably fast** for launch traffic: 2,000–5,000 requests/s per process on database routes with p99 under 40 ms.
3. **Rate limits hold under load.** Over-limit requests are refused in about a millisecond, so floods cost almost nothing.

## 2,000 people logging in at the same moment

Tested 2026-12-01: 2,000 different accounts, each from its own IP, all send `POST /auth/login` at once (cost-12 password hashes). One API process on an 8-core M1; clients retry on `503` after `Retry-After`, as the apps should. A probe searched items during the rush.

| | Before the fix | After, `UV_THREADPOOL_SIZE=4` (default) | After, `UV_THREADPOOL_SIZE=8` |
| --- | --- | --- | --- |
| Logged in | 2,000 / 2,000 | 2,000 / 2,000 | 2,000 / 2,000 |
| Time until everyone was in | 127 s | 171 s | **92 s** |
| Logins per second | 15.7 | 11.7 | **21.7** |
| First answer (signed in, or "busy, retry in 5 s") | 59–127 s | median 0.8 s, worst 11 s | median 1.5 s, worst 16 s |
| Signed in within 15 s / 30 s / 60 s | 0 / 0 / 4 | 172 / 348 / 702 | 294 / 628 / 1,293 |
| Slowest search during the rush | **114 s** (stalled) | 0.43 s | 0.43 s |
| Server memory peak | 242 MB | 303 MB | 254 MB |

**What was wrong:** native bcrypt runs on libuv's thread pool (4 threads by default), which is also where Node signs JWTs (WebCrypto) and resolves hostnames for new database connections. 2,000 queued password checks filled it, so every finished login waited behind all the others to sign its token, and an unrelated search waited for a database connection. Nobody got in for the first minute.

**The fix** (`src/lib/work-queue.ts`, used by sign-up and log-in): password hashing may use all threads but one, so token signing and DNS always get a thread; logins beyond about 10 seconds of queued work get `503 SERVER_BUSY` with `Retry-After: 5` immediately instead of hanging. Every user gets an answer within seconds, the rest of the API stays fast, and nobody is turned away for good: they retry and get in.

**What to expect, and how to size it.** A cost-12 hash is about 250 ms of one core, so **one server handles roughly 3–4 logins per second per core** (21.7/s measured on 8 cores with 7 hashing threads). Refreshing a session, browsing and everything else costs no hashing. For a rush of N simultaneous logins to finish within T seconds you need about N ÷ T ÷ 3 cores:

| Rush | Target | Cores needed (≈) | e.g. |
| --- | --- | --- | --- |
| 2,000 logins | all in within ~90 s | 8 | 1 × 8-core server |
| 2,000 logins | all in within ~30 s | 24 | 3 × 8-core servers + `REDIS_URL` |
| 2,000 logins | all in within ~10 s | 64–70 | 8–9 × 8-core servers, or autoscaling on CPU |

Cloud vCPUs are often slower than an M1 core; measure on the real instance type. Set `UV_THREADPOOL_SIZE` to the number of cores on every server (`env.ts` reads it). The apps must handle `503 SERVER_BUSY` by waiting `Retry-After` seconds (plus a little random jitter) and retrying.

## 1,000 people signing in with Google at the same moment

Tested 2026-12-02: one API process on the M1, temporary test database, each person from their own IP. Google's side was simulated (a test signing key the server trusts, and a fake token endpoint with 250 ms latency); everything on our side was real: token verification, account creation, sessions, rate limits, database writes.

| Scenario | Result | Time for all 1,000 | Per person (median / p99) | Browsing meanwhile (worst) |
| --- | --- | --- | --- | --- |
| 1,000 **new** people (accounts created) | 1,000 × 201 | 4.3 s (232/s) | 1.3 s / 4.3 s | 0.49 s |
| The same 1,000 **returning** | 1,000 × 200 | 0.8 s (1,324/s) | 0.55 s / 0.75 s | 0.35 s |
| 1,000 via the **website's redirect sign-in** (code exchange with Google) | 1,000 × 200 | 1.0 s (1,038/s) | 0.85 s / 0.92 s | 0.18 s |

1,000 accounts were created with no duplicates or errors; database connections peaked at 11; memory rose by about 140 MB.

**What this means.** Google sign-in is **50–60 times cheaper than password log-in** (no bcrypt: 1,000+/s vs ~22/s), so a Google rush is limited by the **database**, not the CPU: each first sign-in does about 7 queries (look-ups, insert, session, session clean-up) through a pool of 10 connections.

**Things the simulation can't show, and what to do:**

- **Google's Testing mode allows only the test users you list (up to 100).** A real 1,000-person test or launch needs the OAuth app **In production** (brand verification done).
- **Many people behind one IP** (a college Wi-Fi, an office): the per-IP baseline is 600 requests per minute, so a crowd on one network can hit `429`. For a planned event, raise the baseline or rely on the per-user limits.
- **Google's key download:** the first sign-in after a start fetches Google's signing keys; they're cached afterwards. If Google can't be reached, sign-in answers `503` and email login still works.
- **Database:** make the pool size configurable and size it with the Supabase pooler (see the plan below); session clean-up on every sign-in could run less often if first sign-ins become the bottleneck.
- Real Google sign-ins can't be automated at this scale (Google blocks bots, and it would break its terms): use this simulated test for capacity, plus a short manual test with a few real accounts.

## Horizontal and vertical scaling

- **Vertical scaling** = a bigger machine (more CPU and memory) for the same process. One Node.js process runs JavaScript on **one core**, so a bigger machine alone helps little; it pays off only when it runs several API processes (Node cluster / PM2) or work that leaves the main thread (native bcrypt on the thread pool, the database).
- **Horizontal scaling** = more copies (instances) of the API behind a load balancer. This works only if no instance keeps state the others need.

### Tested: 4 instances, one database (2026-12-01)

4 API processes on ports 4101–4104, same Postgres, **no Redis**:

| Check | Result |
| --- | --- |
| Sign up on instance 1, `GET /me` on 2, refresh on 3, replaced-token grace on 4, theft detected on 1, every session ended on 2 | ✅ all as on one instance: sessions are stateless (JWT + refresh tokens in Postgres) |
| 12 wrong passwords from one IP, spread over the 4 instances (limit 5) | ❌ all 12 checked, none blocked: without `REDIS_URL` each instance counts on its own |
| `POST /auth/login` (CPU-bound bcrypt): 1 instance vs 4 | 3/s → 12/s (**×3.8**), p99 2.9 s → 1.8 s |
| `GET /items` search: 1 vs 4 | 3,525/s → 4,443/s (×1.3) |
| `GET /items/:slug` detail: 1 vs 4 | 2,076/s → 2,721/s (×1.3) |
| `GET /health`: 1 vs 4 | 41,151/s → 44,025/s (×1.1) |

CPU-bound work scales almost linearly with instances. The database routes and `/health` show less gain here only because the load generator and Postgres ran on the same laptop and became the limit, not the API; on separate machines expect close to linear gains until the database saturates. 11 database connections were open for 4 instances.

### Readiness

| Area | Status |
| --- | --- |
| Stateless requests (auth, sessions, data in Postgres) | ✅ Ready: any instance can serve any request; no sticky sessions needed |
| Shared rate limits | ⚠️ Supported with `REDIS_URL` (atomic Lua scripts, tested against a mock Redis); must be set before running 2+ instances, and tried against real Redis once |
| Client IP behind the load balancer | ✅ `TRUST_PROXY` (required in production) |
| Health checks for the load balancer | ✅ `/health` (alive), `/health/ready` (database and, when set, Redis; 503 if either is down) |
| Rolling deploys | ✅ graceful shutdown on SIGTERM, request timeouts; the database pool and Redis are closed on exit |
| Database connections | ✅ `DB_POOL_MAX` per process (default 10); processes × `DB_POOL_MAX` must stay under the database's limit (Neon's pooled URL allows thousands) |
| Vertical use of a bigger machine | ✅ native bcrypt (`@node-rs/bcrypt`) off the main thread, `UV_THREADPOOL_SIZE`, and `ecosystem.config.cjs` runs one PM2 process per core |
| Deployment config (instance count, autoscaling on CPU, migrations run once per deploy, not per instance) | ⚠️ PM2 for one server and the Render guide (one free instance, migrations in the build); no multi-server load balancer or autoscaling yet |
| Tracing across instances | ✅ every response has `X-Request-Id` (kept from the proxy when well-formed) and every server error is logged with it; ⚠️ no structured (JSON) logs yet |
| Coming features | Background jobs (BullMQ) must run each job once across instances; Socket.io needs the Redis adapter (both already in the design doc) |
| The database itself | Single shared Postgres is the last bottleneck: indexes and caching first, then a read replica for search/detail if needed |

## Scaling plan, in order

| Step | When | What |
| --- | --- | --- |
| 1 | **Done** (2026-12-01) | Native bcrypt: re-measured with 10 parallel logins, **13 logins/s (was 3)** and `/health` kept answering at **20,986/s with p99 1 ms during the logins (was 17/s, p99 5.4 s)**. Still to do on deploy: set `UV_THREADPOOL_SIZE` to the number of cores. |
| 2 | Before running 2+ instances | Set `REDIS_URL` so rate limits are shared (already supported) and keep `TRUST_PROXY` correct. One Node process uses one core: scale out with more instances (Render instance count) or the Node cluster module / PM2 on a bigger machine. |
| 3 | With step 2 | **Database connections:** each instance opens a pool (node-postgres default: 10). Instances × pool size must stay under the Supabase pooler limit; use the pooled URL (port 6543) and set the pool size explicitly. |
| 4 | As the catalogue grows | Search does a case-insensitive word match that scans `items`. Add a `pg_trgm` GIN index on title and description (or full-text search, planned for P2) before thousands of listings. Watch `EXPLAIN ANALYZE` on the search query. |
| 5 | Before launch | Serve photos from a CDN (`MEDIA_BASE_URL`), and let the proxy/CDN compress JSON (gzip/brotli). `GET /categories` is already cacheable for 5 minutes; keep it at the CDN edge too. |
| 6 | Before launch | Observability: a request log with duration and status (for example `pino-http`), alerts on p99 latency, 5xx rate and 429 rate, and the load balancer health check on `/health/ready`. |
| 7 | Before launch | Re-run this test on staging with realistic data (thousands of items, real network, the production instance size), plus a soak test (30+ minutes) to catch memory growth. |

Already in place: request body limit 1 MB, header and request timeouts (15 s / 30 s) against slow clients, graceful shutdown on SIGTERM, readiness check, per-IP / per-user / per-route rate limits, and limits that fall back to per-instance memory counts if Redis is down (they never switch off).

## Re-running the test

The load script lives outside the repository. To repeat it: start the API with `TRUST_PROXY=1` against a seeded database, then run autocannon per scenario, for example:

```bash
npx autocannon -c 50 -d 10 http://localhost:4000/api/v1/items
```

Without `TRUST_PROXY=1` and a random `X-Forwarded-For` per request, the per-IP limits (600/min overall, 120/min for search) cap what one machine can send, which is the point of them, but hides capacity.
