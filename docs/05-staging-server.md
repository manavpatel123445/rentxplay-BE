# Staging server (VM + PM2)

A staging environment is a copy of production for testing: real HTTPS, a real domain, real Google sign-in, its own database. Everything here also applies to production; only the domain, the database and the secrets differ.

```
Browser ──HTTPS──► Nginx (TLS, ports 80/443)
                     ├── staging.rentxplay.in      ──► website (Next.js, PM2, :3000)
                     └── api-staging.rentxplay.in  ──► API (PM2 cluster, :4000) ──► Redis (local)
                                                                                └─► Postgres (Supabase staging project)
```

## 1. The server (once)

- **Size:** 2–4 vCPU, 4 GB RAM is plenty for staging (Ubuntu 24.04 LTS on AWS EC2, DigitalOcean, Hetzner…).
- **DNS:** A records for `staging.rentxplay.in` and `api-staging.rentxplay.in` → the server's IP.
- **Firewall:** only SSH, HTTP and HTTPS in. Postgres and Redis are never public.

```bash
sudo ufw allow OpenSSH && sudo ufw allow 'Nginx Full' && sudo ufw enable
```

Install Node 24 (the API needs ≥ 24), PM2, Nginx, Redis and Certbot:

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt-get install -y nodejs
```

```bash
sudo apt-get install -y nginx redis-server certbot python3-certbot-nginx && sudo npm install -g pm2
```

Redis listens only on localhost by default on Ubuntu; keep it that way (`bind 127.0.0.1 ::1` in `/etc/redis/redis.conf`).

## 2. Database

Create a **separate Supabase project for staging** (never share production data). From its settings take the pooled connection string (port 6543, `?pgbouncer=true`) for `DATABASE_URL` and the direct one (port 5432) for `DIRECT_URL`.

## 3. The API

```bash
sudo mkdir -p /srv && sudo chown $USER /srv && cd /srv
git clone <repo-url> rentxplay-api && cd rentxplay-api && git checkout staging
npm ci && npm run build
```

Create `/srv/rentxplay-api/.env` (permissions `chmod 600 .env`; never commit it):

```bash
NODE_ENV=production
PORT=4000
API_BASE_PATH=/api/v1
# Nginx is the one proxy in front of the API.
TRUST_PROXY=1
CORS_ORIGINS=https://staging.rentxplay.in
MEDIA_BASE_URL=https://staging.rentxplay.in
DATABASE_URL=<Supabase staging pooled URL, port 6543, ?pgbouncer=true>
DIRECT_URL=<Supabase staging direct URL, port 5432>
JWT_ACCESS_SECRET=<48 random bytes, different from production>
BCRYPT_COST=12
REDIS_URL=redis://127.0.0.1:6379
WEB_PROXY_SECRET=<48 random bytes, same value in the website's env>
GOOGLE_CLIENT_IDS=<staging Web client id>
GOOGLE_WEB_CLIENT_ID=<same Web client id>
GOOGLE_CLIENT_SECRET=<its secret>
# Emails (verify email, reset password): links point at the website.
WEB_APP_URL=https://staging.rentxplay.in
RESEND_API_KEY=<Resend API key>
# Or, before you have a domain, Gmail (App Password) instead of RESEND_API_KEY:
# SMTP_HOST=smtp.gmail.com
# SMTP_USER=<gmail address>
# SMTP_PASS=<app password>
EMAIL_FROM=GearLoop <no-reply@rentxplay.in>
# Only to load demo data into staging once:
SEED_ALLOW_REMOTE=yes
SEED_PASSWORD=<demo password>
```

Generate each secret with `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`.

Apply migrations (once per deploy, never per process), optionally seed, then start:

```bash
npm run db:deploy
```

```bash
npm run db:seed
```

```bash
pm2 start ecosystem.config.cjs --env staging
```

```bash
pm2 startup && pm2 save
```

`pm2 startup` prints one `sudo` command; run it so PM2 (and the API) come back after a reboot. Check: `pm2 ls` shows one `rentxplay-api` process per CPU core, all `online`.

## 4. The website

Same server, its own folder; it needs `API_URL=http://127.0.0.1:4000/api/v1` (server to server, no TLS hop), `SITE_URL=https://staging.rentxplay.in`, `NEXT_PUBLIC_GOOGLE_CLIENT_ID`, `WEB_PROXY_SECRET` (same as the API) and its other settings. Build and run it under PM2 too:

```bash
npm ci && npm run build && pm2 start npm --name rentxplay-web -- start && pm2 save
```

The website's client-IP setting must trust Nginx: Nginx sets `X-Forwarded-For` (one hop), which is the website's default `TRUSTED_PROXY_COUNT=1`.

## 5. Nginx + HTTPS

`/etc/nginx/sites-available/rentxplay-staging`:

```nginx
server {
    server_name api-staging.rentxplay.in;
    client_max_body_size 1m;                     # the API refuses bodies over 100 KB anyway

    location / {
        proxy_pass http://127.0.0.1:4000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;   # exactly one hop: matches TRUST_PROXY=1
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 35s;                  # a little over the API's 30 s request timeout
    }
}

server {
    server_name staging.rentxplay.in;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

`X-Forwarded-For $remote_addr` (not `$proxy_add_x_forwarded_for`) replaces anything a visitor sends, so nobody can fake their IP to dodge rate limits.

```bash
sudo ln -s /etc/nginx/sites-available/rentxplay-staging /etc/nginx/sites-enabled/ && sudo nginx -t && sudo systemctl reload nginx
```

```bash
sudo certbot --nginx -d staging.rentxplay.in -d api-staging.rentxplay.in
```

Certbot adds HTTPS and renews it automatically.

## 6. Google sign-in on staging

In Google Cloud (ideally a separate staging OAuth client):

- Authorized JavaScript origin: `https://staging.rentxplay.in`
- Authorized redirect URI: `https://staging.rentxplay.in/auth/google/callback`
- While the app is in **Testing** mode, add each tester's Google account under Audience → Test users (max 100).

## 7. Deploying an update

```bash
cd /srv/rentxplay-api && git pull && npm ci && npm run build && npm run db:deploy && pm2 reload rentxplay-api
```

`pm2 reload` restarts the processes one at a time; each finishes its open requests first (`kill_timeout` 10 s), so nobody is cut off.

## 8. Checking it

| Check | Command / URL | Expected |
| --- | --- | --- |
| Processes | `pm2 ls` | one `rentxplay-api` per core, `online`; `rentxplay-web` `online` |
| Logs | `pm2 logs rentxplay-api --lines 100` | no errors at start-up |
| Health | `https://api-staging.rentxplay.in/health/ready` | `{"status":"ready"}` |
| Redis in use | logs | no "REDIS_URL is not set" warning |
| Website | `https://staging.rentxplay.in/login` | login page, Google button |
| Tests | Postman collection with `baseUrl=https://api-staging.rentxplay.in` | all checks pass (re-runs within 15 min may hit the sign-up limit) |
| Load | `docs/03-load-and-scaling.md` scenarios against staging | compare with the local numbers |
| Login test plan | `docs/04-login-test-plan.md` | tick the open items |

Monitoring: `pm2 monit` (CPU/memory per process). For alerts later, add an uptime check on `/health/ready`.

## Free alternative: Render + Neon (current staging)

Staging runs for free on **Render** (API, Singapore) with **Neon** Postgres (Singapore, Neon branch `production`). Keep the API and the database in the same region: one booking request runs about ten queries in a row.

**Render web service** (New → Web Service, repo `rentxplay-BE`, branch `staging`, region Singapore, instance Free):

| Setting | Value |
| --- | --- |
| Build command | `npm ci --include=dev && npm run build && npx prisma migrate deploy` |
| Start command | `npm start` |
| Health check path | `/health` (`/health/ready` can fail for a moment while Neon wakes from idle) |

`--include=dev` is needed because `NODE_ENV=production` would make npm skip TypeScript and the Prisma CLI. Migrations run in the build because Render's pre-deploy step is a paid feature; they use `DATABASE_URL_UNPOOLED` (see `prisma7.config.ts`).

**Deploying:** Render builds the `staging` branch, not `dev`. To ship what's on `dev`, fast-forward it: `git push origin dev:staging`. If auto-deploy is off, then Manual Deploy → Deploy latest commit. When a build fails, Render keeps the previous version running, so check that the deploy says **Live**, not just that the site answers.

**`P1002 … advisory lock` in the build:** a connection left over from an earlier migration still holds Prisma's lock. It goes away once Neon closes idle connections; to stop it blocking builds, set `PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK=1` on Render (safe here: only one build runs migrations at a time).

**Environment** (Render → Environment; never commit or paste the values): `NODE_VERSION=24`, `NODE_ENV` (see below), `TRUST_PROXY=1` (see below), `API_BASE_PATH=/api/v1`, `DATABASE_URL` (Neon, pooled), `DATABASE_URL_UNPOOLED` (Neon, direct), `JWT_ACCESS_SECRET` (new, `openssl rand -base64 48`), `BCRYPT_COST=12`, `CORS_ORIGINS` and `WEB_APP_URL` (the staging website, `https://`), `WEB_PROXY_SECRET`, `MEDIA_BASE_URL` and the `CLOUDINARY_*` keys, `GOOGLE_CLIENT_IDS`, `GOOGLE_CLIENT_SECRET`, `RESEND_API_KEY`, `EMAIL_FROM`, and for payments `RAZORPAY_KEY_ID` (`rzp_test_…` only), `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` and `RAZORPAY_ROUTE=mock`. Optional: `DB_POOL_MAX` (default 10). Render sets `PORT`.

- **`NODE_ENV`:** staging runs `development` while the team builds on it: a server error answers with its real message, which helps debugging. Switch to `production` before real users: the API then hides error details and refuses to start without `TRUST_PROXY`, `https://` origins, `EMAIL_FROM`, a strong `JWT_ACCESS_SECRET` and `BCRYPT_COST` of at least 12.
- **No `SMTP_*` on the free plan:** Render blocks outbound SMTP on free services, and with `SMTP_HOST` set the API would try it first. Resend sends over HTTPS. Without a verified domain Resend delivers only to the Resend account's own address.
- **`TRUST_PROXY`:** must make the API see each visitor's real IP, or every visitor shares one rate-limit bucket. Check after each change: sign up a throwaway account, then `GET /api/v1/me/sessions` must show your own public IP (not `::1` or a Cloudflare address), and sending a fake `X-Forwarded-For` must not change it.
- **Razorpay webhook** (Dashboard, Test mode → Webhooks): URL `https://<Render service URL>/api/v1/payments/razorpay/webhook`, the same secret as `RAZORPAY_WEBHOOK_SECRET`, events `payment.captured`, `order.paid`, `payment.failed`, `refund.processed` and `refund.failed`.
- **Sleeping:** free services sleep after 15 minutes without traffic. While asleep, unpaid bookings don't expire, failed refunds aren't retried and reminder emails wait, and the first webhook after a sleep can time out (Razorpay retries it). A free uptime monitor calling `/health` every 10 minutes keeps it awake (one always-on service fits the 750 free hours a month).

**Neon:** connection strings come from `neon env pull --file .env.neon -s postgres` (git-ignored); `.neon` links the folder to the project. Never pull into `.env`, which points at the local database used by tests. Run a command against staging with `set -a && . ./.env.neon && set +a` first (migrations then use Neon's direct URL).

**Seeding staging** (optional demo data): `SEED_ALLOW_REMOTE=yes` plus a strong `SEED_PASSWORD` that differs from the local one, because the demo admin account is reachable on the internet.
