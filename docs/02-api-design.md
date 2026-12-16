# RentXPlay API — design

REST over HTTPS, JSON in and out, versioned under `/api/v1`. One Express app split into modules (auth, users, catalogue, items, bookings, payments, trust, chat, admin), as planned in the HLD. Tables referenced here are in [01-data-model.md](01-data-model.md).

Phase labels follow the PRD: **MVP** ships first, **P2** is Phase 2.

## Conventions

| Topic | Rule |
| --- | --- |
| Base URL | `https://api.rentxplay.in/api/v1` (local: `http://localhost:4000/api/v1`) |
| Format | `Content-Type: application/json`; field names in `camelCase` |
| IDs | UUID strings; items also have a `slug` for web URLs |
| Money | Integer **paise** in fields ending `Paise` (`"rentPaise": 120000` = ₹1,200). Clients format for display |
| Dates | Rental days as `YYYY-MM-DD`; moments as ISO 8601 UTC (`2026-12-10T09:30:00Z`) |
| Auth | `Authorization: Bearer <accessToken>` (JWT, 15 minutes). Refresh token: httpOnly `rx_refresh` cookie on web, request body on mobile |
| Pagination | Cursor based: `?limit=20&cursor=<opaque>` → `{ "data": [...], "nextCursor": "…" \| null }`. `limit` max 50 |
| Idempotency | `POST` endpoints that create bookings or payments take an `Idempotency-Key` header (UUID). A repeat with the same key returns the first response |
| Rate limits | See [Rate limits](#rate-limits). Over the limit → `429 RATE_LIMITED` with `Retry-After` (seconds) |
| CORS | Only the web origins in `CORS_ORIGINS`, with credentials |

### Responses

Single resource: the object itself. Lists: `{ "data": [...], "nextCursor": … }`.

Errors always use one shape (implemented in `src/middlewares/errors.ts`). Codes are `UPPER_SNAKE_CASE`:

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "Some fields need fixing.",
    "fields": { "password": "Use at least one letter and one number." }
  }
}
```

| Status | `code` examples | When |
| --- | --- | --- |
| 400 | `BAD_REQUEST`, `VALIDATION_FAILED` | Malformed JSON, failed Zod validation (`fields` lists each problem) |
| 401 | `UNAUTHENTICATED`, `TOKEN_EXPIRED` | Missing or expired access token |
| 403 | `FORBIDDEN`, `NOT_OWNER`, `ACCOUNT_BLOCKED` | Logged in but not allowed |
| 404 | `NOT_FOUND` | Unknown route or resource (also used for items you may not see) |
| 409 | `DATES_TAKEN`, `INVALID_TRANSITION`, `EMAIL_TAKEN`, `PHONE_TAKEN` | Conflicts with current state |
| 422 | `OUTSIDE_DELIVERY_RADIUS`, `BELOW_MIN_DAYS` | Valid input that breaks a business rule |
| 429 | `RATE_LIMITED` | Too many requests |
| 500 | `INTERNAL_ERROR` | Bug; details only in logs |
| 503 | `SERVER_BUSY` | Too many sign-ins / log-ins queued right now (more than ~10 s of password hashing). Comes with `Retry-After`; wait that long (plus a little jitter) and retry |

Validation messages reuse the frontend's wording (`src/lib/auth/validate.ts` in the web repo), so a form can show them as they come.

### Design rules

Every new endpoint follows these, so a client that has used one resource can guess the next:

- **Paths:** plural lowercase nouns, hyphens not underscores (`/items/:id/blocks`, `/me/bookings`). `/` means "belongs to".
- **Methods:** `GET` reads, `POST` creates, `PATCH` changes some fields, `PUT` replaces a whole set (`PUT /items/:id/photos`), `DELETE` removes.
- **Actions:** anything that isn't create, read, update or delete is `POST /<resource>/:id/<verb>` (`approve`, `cancel`, `pickup`, `pause`), never a `PATCH` of `status`. Actions run side effects (locks, emails, refunds) that a field update would hide.
- **Status codes:** `201` with the new object when something is created, `200` with the object otherwise (including a repeated `POST /bookings`), `204` with no body after a delete, `202` when the work happens later (emails).
- **Lists:** never `404`. No matches is `200` with `"data": []`. `404` is only for one resource that doesn't exist or that you may not see.
- **Sensible defaults:** `limit` 20, newest first, and an obvious value for anything the client leaves out.
- **Same names everywhere:** `camelCase`, no abbreviations (`description`, not `desc`), money always in `…Paise`, rental dates always `from` and `to` (requests, quotes, availability, blocks and bookings). The only short names are the standard ones: `q` for search text and `lat`/`lng`.

Two choices that differ from the usual textbook pattern:

- **An opaque `cursor`, not page numbers.** Clients only pass back the `nextCursor` they were given, so the server can change how paging works without breaking them. The cursor holds the last row's sort values (a keyset, `src/lib/pagination.ts`), so deep pages stay fast and a row added or removed while someone scrolls is never shown twice or skipped. A cursor from another sort or an old offset cursor is a `400` on `cursor`. Where a screen needs a count, the response adds `total`.
- **One `sort` value** (`sort=price`) instead of `sortBy` + `sortOrder`, because each sort has only one direction people want.

## Auth — MVP (FR-01, FR-02)

Sign-up and log-in take **only email and password**. Name and phone are collected later; a booking needs a verified phone.

| Method | Path | Auth | Purpose | Status |
| --- | --- | --- | --- | --- |
| POST | `/auth/signup` | — | `{ email, password }` → always `202`, no body; emails a "finish signing up" link (or, for a registered email, a "you already have an account" note) | Built |
| POST | `/auth/signup/confirm` | — | `{ token, password }` from that link → `201`, the new (verified) account's session, like log-in | Built |
| POST | `/auth/login` | — | Email + password | Built |
| POST | `/auth/refresh` | refresh token | Rotate the refresh token; new access token | Built |
| POST | `/auth/logout` | refresh token | Revoke the refresh token, clear the cookie | Built |
| POST | `/auth/email/verify` | — | `{ token }` from the verification link → `{ email, emailVerified: true }` | Built |
| POST | `/auth/password/forgot` | — | `{ email }` → always `202`, no body; emails a reset link if the account exists | Built |
| POST | `/auth/password/reset` | — | `{ token, password }` from the reset link → `204`; every session ends and Google is disconnected (Gmail and Workspace reconnect at the next Google sign-in; others log in and connect again) | Built |
| POST | `/auth/google` | — | (FR-03) Sign in or sign up with a Google ID token → `201` new account, `200` existing; same body and cookie as log-in | Built |

**Validation** (Zod; the same rules and messages as the web app's `src/lib/auth/validate.ts`):

| Field | Rule | Message |
| --- | --- | --- |
| `email` | Trimmed, lower-cased; empty | Enter your email address. |
| `email` | Must match `/^[^\s@]+@[^\s@]+\.[^\s@]+$/` | Enter an email like name@example.com. |
| `password` (sign-up) | Empty | Enter a password. |
| | Under 8 characters | Use at least 8 characters. |
| | Over 72 **bytes** (bcrypt's limit) | Use 72 characters or fewer. |
| | No letter or no number | Use at least one letter and one number. |
| `password` (log-in) | Empty | Enter your password. |
| | Over 72 bytes (sign-up never allows it, so it can't match) | That email and password don't match. |
| `password` (sign-up confirm) | Empty | Enter the password you chose. |
| | Over 72 bytes | That isn't the password you chose when you signed up. |

**Sign-up is email-first**, so it never tells anyone which emails have accounts, and nobody can plant an account (and a password they know) on someone else's address.

`POST /auth/signup` `{ "email": "kavya@example.com", "password": "rentit2026" }` → `202`, no body, for new and registered emails alike. The password is checked against the rules and hashed for every request before answering (so the timing is the same too); the lookup and the email happen after the response:
- **New email:** a pending sign-up (`pending_signups`: the email, the password hash, the link's SHA-256) and a "Finish signing up" email with `${WEB_APP_URL}/finish-signup?token=…`, valid 24 hours. **No account exists yet**: log-in with that email gets the usual `401 INVALID_CREDENTIALS`. Signing up again replaces the pending sign-up: only the newest link (and its password) works.
- **Registered email:** the owner gets "You already have a GearLoop account" with log-in and reset links; the account is untouched. Blocked or deleted accounts get nothing.

`POST /auth/signup/confirm` `{ "token": "…", "password": "rentit2026", "client"? }` → `201`, same body and cookie as log-in:

```json
// 201, plus Set-Cookie: rx_refresh=…; HttpOnly; Secure; SameSite=Lax; Path=/api/v1/auth
{
  "user": { "id": "…", "email": "kavya@example.com", "name": null, "phone": null, "phoneVerified": false, "emailVerified": true },
  "accessToken": "eyJ…"
}
```

The password must be the one chosen at sign-up, so someone who only has the inbox (not the sign-up) can't finish an account someone else started: a wrong one → `401 INVALID_CREDENTIALS`, `fields.password`: "That isn't the password you chose when you signed up."; after 5 wrong ones the link stops working. Used, expired, replaced or unknown links, and links whose address got an account meanwhile (Google) → `400 INVALID_LINK`. The account starts **verified** (the link proved the inbox). The website opens the link, asks for the password, and is signed in; the Flutter app can call the same endpoint from a deep link, or the user finishes on the website and then logs in in the app.

`POST /auth/login` `{ "email", "password" }` → `200`, same body and cookie as sign-up. A wrong password and an unknown email both get the identical `401 INVALID_CREDENTIALS` with `fields.password`: "That email and password don't match.", and take the same time (bcrypt runs against a dummy hash), so the response never reveals which emails have accounts.

**No duplicate accounts.** Every email is trimmed, Unicode-normalised (NFKC, so fullwidth "ｔｅｓｔ" equals "test") and lower-cased before use, and `users.email` is a case-insensitive unique column, so one address written differently is always one account; simultaneous sign-ups with one email leave one pending sign-up, and simultaneous confirms of its link create exactly one account. Gmail dots and `+tags` are different addresses on purpose (other providers treat them differently); one person, one renter is enforced later by the unique verified phone needed before booking.

**Google sign-in** (`POST /auth/google` `{ "idToken": "…", "client"?: "mobile" }`). The web or app signs the user in with Google and sends the ID token; the API never trusts an email typed by the client. A token is accepted only if:

- it is signed by Google (RS256, checked against Google's published keys, fetched and cached by `jose`), issued by `accounts.google.com`, for one of our OAuth client ids (`GOOGLE_CLIENT_IDS`: web, Android, iOS), and not expired → otherwise `401 INVALID_GOOGLE_TOKEN`;
- Google says `email_verified: true` → otherwise `403 EMAIL_NOT_VERIFIED`. This is what stops "fake" or someone else's addresses: Google has confirmed the person controls that inbox.

Accounts are linked by Google's stable user id (`users.google_sub`), not by email:

| Situation | Result |
| --- | --- |
| Google id already linked | Signed in |
| No account with this email | New account: no password, `emailVerified: true`, name from Google |
| A password account with this email exists, and Google is authoritative for the address (it is `@gmail.com`, or the token has `hd`, a Google Workspace domain) | Linked and marked verified. Because nobody had proven that account's email, its password is removed and every session on it ends: whoever pre-registered the address can't keep a way in ("pre-account hijacking"). From then on it signs in with Google (password reset will be able to add a password back) |
| A password account with this email exists, and Google is **not** authoritative (any other address) | `409 LINK_REQUIRES_PASSWORD` (with `fields.email`): not linked, nothing changes. Google warns `email_verified` "may be true even if ownership changed" for such addresses (an expired domain bought by someone else, a recycled mailbox), so the person logs in with the password and connects Google with `POST /me/google` |
| Email already linked to a different Google id | `409 GOOGLE_ACCOUNT_MISMATCH` |
| Blocked / deleted | `403 ACCOUNT_BLOCKED` / `401` |

**The website's redirect sign-in** (its own "Continue with Google" button, no Google script, so no personalized "Continue as …" button): the authorization-code flow with PKCE, which Google calls its most secure method.

1. The website creates `state`, `nonce` and a PKCE `code_verifier` (kept in short-lived httpOnly cookies) and redirects to `https://accounts.google.com/o/oauth2/v2/auth` with `client_id`, `redirect_uri`, `response_type=code`, `scope=openid email profile`, `state`, `nonce`, `code_challenge` (S256) and `prompt=select_account`.
2. Google redirects back to the website's callback with `code` and `state`; the website checks `state`.
3. The website's server calls `POST /auth/google/code` `{ code, codeVerifier, redirectUri, nonce, client }`. The API swaps the code at `https://oauth2.googleapis.com/token` with the client secret (`GOOGLE_CLIENT_SECRET`, server only) and the verifier, then runs every ID-token check above, including the nonce and the linking rules. Same answers as `POST /auth/google`, plus `401 INVALID_GOOGLE_CODE` (used, expired or mismatched code: start again) and `503 GOOGLE_SIGNIN_UNAVAILABLE` (no secret configured, or Google rejected our client). `POST /me/google/code` does the same to connect Google to the logged-in account.

The redirect URI (`http://localhost:3000/auth/google/callback` locally) must be listed under **Authorized redirect URIs** of the Web client in Google Cloud. The mobile apps keep using `POST /auth/google` with an ID token.

**Connect Google while logged in:** `POST /me/google` (Bearer) `{ "idToken", "nonce" }` → the updated profile. The Google account's email must be the account's email (`409 GOOGLE_EMAIL_MISMATCH`); it can't already belong to another user (`409 GOOGLE_ACCOUNT_IN_USE`) or replace a different connected Google account (`409 GOOGLE_ACCOUNT_IN_USE` / `GOOGLE_ALREADY_CONNECTED`). The password stays; the email counts as verified only when Google is authoritative for it.

Not configured (`GOOGLE_CLIENT_IDS` empty) → `503 GOOGLE_SIGNIN_UNAVAILABLE`. The response adds `passwordRemoved: true` when an existing account was just linked and its unverified password removed, so the client can say "Your account now signs in with Google".

**Nonce.** `{ "idToken", "nonce" }`: the client creates a fresh random nonce (16–128 characters) for each sign-in, passes it to Google Sign-In, and sends it here; the token's `nonce` claim must match, so a token taken from one sign-in can't be replayed in another (`401 INVALID_GOOGLE_TOKEN`). Required for requests from the website server, optional for the mobile apps. Bad tokens: 20 per 15 minutes per IP. `GET /me` and every session body include `emailVerified` and `googleConnected`.

### Emailed links: verify email, reset password

Emails go out through Resend (`RESEND_API_KEY`) or any SMTP server such as Gmail with an App Password (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`); production needs one of them and `EMAIL_FROM`. Locally, with neither, the API prints each email, links included, to its console. Links point at the website (`WEB_APP_URL`): `/finish-signup?token=…`, `/verify-email?token=…` and `/reset-password?token=…`. The website page sends the token to the API with a `POST`, so email scanners that open links can't use them up.

- **Tokens:** 32 random bytes (43 base64url characters). Only the SHA-256 is stored (`email_tokens`). Each works **once**, only the **newest** link of each kind works, and a link only counts for the address it was sent to. Used, expired, replaced or unknown → `400 INVALID_LINK` ("This link has expired or was already used. Ask for a new one."); a malformed token → `400 VALIDATION_FAILED` (`fields.token`).
- **Verify email:** for accounts whose email isn't verified yet (password accounts made before email-first sign-up; new ones are verified by their sign-up link). The link is valid 24 hours. Using it sets `email_verified_at`; it works without being logged in (it may be opened on another device) and answers only `{ email, emailVerified: true }`, never the profile. `POST /me/email/verification` (Bearer) sends a new link → `202`; `409 EMAIL_ALREADY_VERIFIED`; `503 EMAIL_UNAVAILABLE` if the email service fails.
- **Forgot password:** always `202` with no body, at once. The account lookup and the email happen after the response, so neither the answer nor its timing reveals which emails are registered. Blocked, deleted and unknown accounts get nothing. Google-only accounts get a "set a password" link (Google sign-in keeps working).
- **Reset password:** the same password rules as sign-up. The new password is hashed **before** the link is used up, so a weak password (`400`) or a busy server (`503`) doesn't waste it. On success: the password changes, every session on every device ends (access tokens stop at once), the email counts as verified (the link proved the inbox is theirs), and a "your password was changed" email goes out. `204`: the website sends the user to log in.

`emailVerified: false` (only accounts from before email-first sign-up) tells the app to nudge the user; the verified phone is still required before booking.

**The website calls the API from its server** (Next.js Server Actions / route handlers, a "backend for frontend"). It sends `"client": "mobile"` so tokens come back in the body, keeps them in its own httpOnly cookies, and never exposes them to browser JavaScript. Because every such request comes from the website server's address, it also sends:

| Header | Value |
| --- | --- |
| `X-Web-Proxy-Key` | `WEB_PROXY_SECRET`, shared by the API and the website server (32+ random characters) |
| `X-Client-IP` | The visitor's IP as the website server saw it |

The API believes `X-Client-IP` only when the key matches (constant-time comparison); otherwise the header is ignored, so nobody can use it to dodge rate limits. With it, rate limits and session records use each visitor's own IP. Requests with the key must send a Google `nonce`.

**Tokens**

- **Access token:** HS256 JWT, 15 minutes, in the response body. Clients keep it in memory only; its `exp` claim says when to refresh. `401 TOKEN_EXPIRED` means refresh now. It carries `sid`, the refresh-token session it belongs to, and every request checks that session: logging out, a refresh (which replaces the session), theft detection or the 10-device cap end the access token at once instead of 15 minutes later. A tab holding an access token from a session another tab just refreshed gets `TOKEN_EXPIRED` and refreshes.
- **Refresh token:** 32 random bytes, 30 days, stored only as a SHA-256 hash. At most 10 active per account (one per signed-in device); signing in on an 11th ends the oldest. Rows are deleted 30 days after they expire. Web: httpOnly, Secure, SameSite=Lax cookie `rx_refresh`, path `/api/v1/auth` (the auth routes under the API prefix), never readable by JavaScript. Mobile (Flutter): send `"client": "mobile"` on sign-up/login to get `refreshToken` in the body, and send it back as `{ "refreshToken" }`.
- **Rotation:** each refresh revokes the old token and links it to the new one (`replaced_by`). If a revoked token is used again it was probably stolen, so every active token of that user is revoked and they log in again (`401 INVALID_REFRESH_TOKEN`). Exception: within 30 seconds of its rotation, while the newer token is still active (no logout), a replaced token gets its own new token, once (recorded in `grace_used_at`); a second reuse ends every session. Reuse is checked before expiry, so even an expired stolen token ends every session. Two tabs or a retried request refreshing at once then don't log the user out everywhere; the cost is that a stolen token replayed within those 30 seconds also works.

**Rate limits:** see [Rate limits](#rate-limits). Log-in counts only failed attempts.

Passwords are hashed with native bcrypt (`@node-rs/bcrypt`, cost 12) on libuv's thread pool, so logins never block other requests; hashes made by the earlier `bcryptjs` still verify. An account without a password (Google-only) can never be opened by password log-in: only a real stored hash can match, and the stand-in hash used to keep timings equal is made from random bytes at start-up. Request bodies are limited to 100 KB. Emails are at most 254 characters. Every request with an access token re-reads the account, so blocking, deleting or changing the role of a user takes effect at once. In production `JWT_ACCESS_SECRET` must be at least 32 characters with at least 16 different ones, so placeholder values are refused.

**Never logged:** passwords, password hashes, access or refresh tokens. Request bodies are not logged.

## Users — MVP

| Method | Path | Auth | Purpose | Status |
| --- | --- | --- | --- | --- |
| GET | `/me` | Bearer | `{ id, email, name: string \| null, phone: string \| null, role: "user" \| "admin", phoneVerified: boolean, emailVerified: boolean, googleConnected: boolean }` | Built |
| GET | `/me/sessions` | Bearer | List active sessions `{ id, ip, userAgent, createdAt, current }` | Built |
| DELETE | `/me/sessions/:id` | Bearer | Revoke one session owned by the caller → `204` | Built |
| POST | `/auth/logout-all` | Bearer | Revoke all active sessions of the caller → `204` | Built |
| POST | `/me/email/verification` | Bearer | Send a new verification link (the old one stops working) → `202` | Built |
| PATCH | `/me` | Bearer | `{ name }` (2–60 characters); later area, avatar | Later |
| POST | `/me/phone` | Bearer | `{ phone }` (10-digit Indian mobile) → sends a 6-digit OTP | Later |
| POST | `/me/phone/verify` | Bearer | `{ code }` → sets `phone` and `phoneVerifiedAt` | Later |
| GET | `/me/addresses` · POST · DELETE `/:id` | Bearer | Saved delivery addresses: `{ label, line1, line2?, area, pincode, lat, lng }`, at most 10 (`409 TOO_MANY_ADDRESSES`). Bookings keep a copy, so deleting one never changes a booking. PATCH later | Built |
| GET | `/users/:id` | — | Public profile: name, area, rating, rentals, verified badge. Never email or phone | Later |
| POST | `/me/kyc` | Bearer | **P2** (FR-05) Mock KYC document | Later |

**Phone OTP design (FR-02):** the code is stored hashed in Redis under the user id with a 5-minute expiry and an attempt counter; 5 wrong codes lock verification for 15 minutes; resend after 30 seconds. The phone is saved on the user only after a correct code, so `users.phone` (unique, nullable) only ever holds verified numbers. A number already verified by another account → `409 PHONE_TAKEN`.

**Booking gate:** `POST /bookings` needs a verified email (`403 EMAIL_NOT_VERIFIED`). Once phone OTP ships it will also return `403 PHONE_NOT_VERIFIED` until `phoneVerified` is true (one switch: `VERIFICATION_REQUIREMENTS.phone`).

## Catalogue — MVP

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/categories` | — | Active groups with their categories and `specSchema` → `{ data: [{ slug, name, categories: [{ id, slug, name, specSchema, rulesNote }] }] }`. `Cache-Control: public, max-age=300`. **Built** |

## Items — MVP (FR-06 to FR-12)

### Browsing

All four are **built**. `:idOrSlug` takes the item's UUID or its slug; items that aren't `live` (or whose owner is blocked) answer `404 NOT_FOUND`. Search uses a case-insensitive word match for now (full-text index in P2), `sort=distance` and `near` are P2, and `distanceKm` is `null` until then. Availability defaults to the next 90 days (at most 366) and returns `{ from, to, unavailable: [{ from, to }] }` with inclusive ranges; a booking's return day is free. Public item routes ignore an expired or invalid access token (the caller is treated as anonymous). A quote with `addressId` needs a logged-in caller who owns the address. The radius is measured from the item's ~1 km grid square (lat/lng rounded to 0.01°), not its exact point, so repeated quotes can't pin down where the owner lives; the check is accurate to about 0.8 km. Search words match literally (`%` and `_` are not wildcards); dates must fall in 2000–2099.

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/items` | — | Search and filter |
| GET | `/items/:idOrSlug` | — | Item detail |
| GET | `/items/:idOrSlug/availability?from=YYYY-MM-DD&to=YYYY-MM-DD` | — | Booked and blocked ranges, for the calendar |
| POST | `/items/:idOrSlug/quote` | — | Price for dates and handover; the same maths the server charges |
| GET | `/items/:idOrSlug/reviews` | — | Renters' reviews of the item (see [Reviews](#reviews)). **Designed, not built** |

`GET /items` query parameters:

| Param | Example | Notes |
| --- | --- | --- |
| `q` | `ps5` | Full-text on title and description |
| `group`, `category` | `electronics`, `cameras` | Slugs |
| `from`, `to` | `2026-12-12`, `2026-12-14` | Both or neither. Leaves out items booked or blocked then, and adds `quote` to each result |
| `delivery` | `true` | Only items that deliver |
| `maxPricePaise` | `80000` | 1-day rate cap |
| `near` | `23.03,72.51` | lat,lng. **P2** (FR-12); MVP uses `area` |
| `radiusKm` | `5` | With `near` |
| `sort` | `recommended` · `price` · `distance` · `rating` · `newest` | Default `recommended`. `price`: lowest 1-day rate first. `rating`: highest first, ties by more reviews. `newest`: newest first. `distance`: nearest first (P2). One `sort` value instead of `sortBy` + `sortOrder`, because each option has only one useful direction |
| `limit`, `cursor` | | Pagination (default 20, max 50) |

Response: `{ "data": [...], "nextCursor": "…" | null, "total": 42, "unavailableCount": 3 }`. **`total` and `unavailableCount` are designed, not built.** The web search page shows "42 items available" and how many more are booked on the chosen dates, which a 20-item page can't tell it:

- `total`: every item matching the filters (with dates: only the free ones), not just this page.
- `unavailableCount`: with `from`/`to`, the items that match everything except the dates; `null` without dates.

Search result item (the shape the web `ItemCard` needs):

```json
{
  "id": "…", "slug": "ps5-2-controllers-3f9a", "title": "PS5 + 2 controllers",
  "category": { "slug": "gaming", "name": "Gaming" },
  "coverPhotoUrl": "https://cdn.rentxplay.in/items/…/0.webp",
  "pricesPaise": { "oneDay": 50000, "threePlus": 40000, "sevenPlus": 30000 },
  "deliveryFeePaise": 10000, "depositPaise": 500000, "minDays": 1, "maxDays": 30,
  "owner": { "id": "…", "name": "Aarav", "verified": true },
  "area": "Satellite", "distanceKm": 2.1,
  "rating": 4.8, "reviewCount": 31, "popular": true,
  "quote": { "days": 3, "ratePaise": 40000, "rentPaise": 120000 },
  "unavailable": [{ "from": "2026-12-20", "to": "2026-12-22" }]
}
```

A card has everything a list shows, so a list needs no call per item. `unavailable` holds the booked and blocked days of the next 180 days (India time), the same ranges as `/availability`. `quote` appears only with `from`/`to`.

`GET /items/:idOrSlug` drops `unavailable` and adds: `description`, `inTheBox`, `condition`, `specs`, all photo URLs, `deliveryRadiusKm`, the full `owner` public profile (rating, rentals, reply time), `rulesNote`, and the first 5 reviews. It never returns `location` or `pickupInstructions`.

`POST /items/:id/quote`

```json
// request
{ "from": "2026-12-10", "to": "2026-12-13", "handover": "delivery", "addressId": "…" }

// 200 response
{ "days": 3, "ratePaise": 40000, "rentPaise": 120000, "serviceFeePaise": 12000,
  "deliveryFeePaise": 10000, "depositPaise": 500000, "totalPaise": 642000 }
```

Errors: `409 DATES_TAKEN`, `422 BELOW_MIN_DAYS` / `ABOVE_MAX_DAYS`, `422 OUTSIDE_DELIVERY_RADIUS`, `422 DELIVERY_NOT_OFFERED`.

### Owner's listings (built)

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/me/items` | Bearer | Your listings with `status` and `rejectionReason`, newest first. Filter `?status=live\|pending_review\|paused\|rejected` is **designed, not built** (for the owner dashboard tabs) |
| POST | `/items` | Bearer + verified email | Create a listing (starts `pending_review`) |
| PATCH | `/items/:id` | Owner | Edit; sensitive edits reset `live`/`paused`/`rejected` to `pending_review` |
| POST | `/items/:id/pause` · `/resume` | Owner | Pause a `live` listing or resume a `paused` listing |
| DELETE | `/items/:id` | Owner | Soft delete; refused with `409 HAS_ACTIVE_BOOKINGS` if any are active |
| POST | `/uploads/item-photos` | Bearer + verified email | Get pre-signed upload URLs (`image/jpeg`, `image/png`, `image/webp`, max 5 MB, scoped `items/<userId>/<uuid>.<ext>`). `contentLengths` (one per photo) is required: S3 URLs sign each size; Cloudinary stores at most 2400 px on the long side |
| PUT | `/items/:id/photos` | Owner | Set photos and order from uploaded `s3Key`s (3–8); resets `live`/`paused`/`rejected` to `pending_review` |
| GET | `/items/:id/blocks` · POST · DELETE `/:blockId` | Owner | Block or unblock dates (FR-08) |
| POST | `/items/:idOrSlug/reports` | Bearer + verified email | Report a live listing (`scam`, `wrong`, `prohibited`, `other`) |

Create request body: `title`, `categoryId`, `description`, `inTheBox[]`, `condition`, `specs` (checked against the category's `specSchema`), `pricesPaise { oneDay, threePlus, sevenPlus }`, `depositPaise`, `delivery { feePaise, radiusKm } | null`, `minDays`, `maxDays`, `area`, `location { lat, lng }`, `pickupInstructions`.

## Bookings — MVP (FR-14 to FR-17)

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| POST | `/bookings` | Verified user | Request a booking (**built**) |
| GET | `/me/bookings?role=renter&tab=upcoming` | Bearer | Renter tabs: `requested` (requested + approved), `upcoming` (paid), `active` (picked_up, returned, disputed), `past`. No `tab` = all (**built**) |
| GET | `/me/bookings?role=owner&tab=requests` | Bearer | Owner tabs: `requests`, `upcoming` (approved + paid), `active`, `past` (**built**) |
| GET | `/bookings/:id` | Renter or owner | Detail: item, other person, price snapshot, status timeline, allowed actions (**built**) |
| POST | `/bookings/:id/approve` | Owner | `requested → approved`, starts the 30-minute payment window (**built**) |
| POST | `/bookings/:id/reject` | Owner | `requested → rejected` (optional `reason`) (**built**) |
| POST | `/bookings/:id/cancel` | Renter or owner | Cancel before pickup (**built**); after payment the refund rules apply (see Payments) |
| POST | `/bookings/:id/photos/uploads` | Renter or owner | Upload URLs for pickup and return photos (see [Handover](#handover-pickup-return-complete)) (**built**) |
| POST | `/bookings/:id/photos` | Renter or owner | Record uploaded photos; the API timestamps them (**built**) |
| POST | `/bookings/:id/pickup` | Renter or owner | `paid → picked_up` from the pickup day, once a pickup photo exists (**built**) |
| POST | `/bookings/:id/return` | Owner | `picked_up → returned`, sets the late fee, releases the owner's held payout (**built**) |
| POST | `/bookings/:id/complete` | Owner | Condition OK: `returned → completed`, deposit settled. Automatic 48 h after return if nobody disputes (**built**) |
| POST | `/bookings/:id/dispute` | Renter or owner | `returned → disputed` within 48 h of return (**built**) |
| POST | `/bookings/:id/reviews` | Renter or owner | Review the other side after `completed` (see [Reviews](#reviews)) (**built**) |
| POST | `/admin/bookings/:id/dispute/resolve` | Admin | Split the deposit and complete a disputed booking (**built**) |

`POST /bookings`

```json
// request
{ "itemId": "…", "from": "2026-12-10", "to": "2026-12-13", "handover": "delivery", "addressId": "…" }

// 201 response: the same shape as GET /bookings/:id
{ "id": "…", "code": "RX-7KQ2MP", "role": "renter", "status": "requested", "from": "2026-12-10", "to": "2026-12-13",
  "days": 3, "handover": "delivery", "totalPaise": 642000, "payoutPaise": null, "expiresAt": "2026-12-02T10:00:00.000Z",
  "item": { "id": "…", "slug": "…", "title": "…", "area": "Satellite", "coverPhotoUrl": "…" },
  "otherParty": { "id": "…", "name": "Owner", "phone": null },
  "price": { "ratePaise": 40000, "rentPaise": 120000, "serviceFeePaise": 12000, "deliveryFeePaise": 10000,
             "depositPaise": 500000, "lateFeePaise": 0, "totalPaise": 642000, "commissionPaise": null, "payoutPaise": null },
  "deliveryAddress": { "label": "Home", "line1": "…", "line2": null, "area": "Bodakdev", "pincode": "380054", "lat": 23.04, "lng": 72.51 },
  "pickupInstructions": null, "reason": null, "cancelledBy": null, "allowedActions": ["cancel"],
  "timeline": [{ "from": null, "to": "requested", "by": "renter", "note": null, "at": "…" }] }
```

Server checks, in order: verified email, the item exists and is `live` (`itemId` is its id or slug), not your own item (`422 CANNOT_BOOK_OWN_ITEM`), pickup date not before today (Asia/Kolkata), dates valid and within min/max days, delivery offered and the saved address (required for delivery) within radius, not overlapping blocked or active bookings (`409 DATES_TAKEN`), at most 10 waiting requests per renter (`409 TOO_MANY_OPEN_REQUESTS`). The price is computed on the server and copied to the booking with the 5% commission; anything the client sends about price is ignored. The address is copied too.

**Repeats are safe without an `Idempotency-Key`:** asking again for the same item and dates while the first request is still waiting returns that request with `200` instead of creating a second one (a per-renter row lock makes this hold under concurrent taps). Payments will still take an `Idempotency-Key`.

**Privacy:** the other person's phone, the full delivery address (the owner sees area and pincode only) and the pickup instructions appear only once the booking is paid. `commissionPaise` and `payoutPaise` are shown to the owner only. Anyone but the renter and owner gets `404`; the renter trying an owner action gets `403`.

**Expiry:** a request expires after 24 hours or when its pickup day ends (India time), whichever is first; an approval expires if not paid within 30 minutes. A sweep runs every minute in the server, and each read or action on a booking first expires it if due, so nobody sees a stale status. Emails go to the renter; names and reasons are never put into emails (only the admin-reviewed listing title).

### Allowed actions

`GET /bookings/:id` returns `allowedActions` (for example `["approve", "reject"]`), so the app shows only buttons that will work. Every action endpoint returns the updated booking, or `409 INVALID_TRANSITION` if the status has moved on.

| Action | Who | From → to | Side effects |
| --- | --- | --- | --- |
| approve | Owner | requested → approved | Locks the item row, checks blocks; overlap → `409 DATES_TAKEN`. Other `requested` bookings that now overlap are moved to `expired` with the note "dates taken". Notifies renter; payment due in 30 min |
| reject | Owner | requested → rejected | Notifies renter |
| cancel (renter) | Renter | requested/approved → cancelled | No charge yet, nothing to refund. Owner emailed if it was approved |
| cancel (owner) | Owner | approved → cancelled | Unpaid, so no refund and no strike; renter emailed. A waiting request is declined instead (`409`) |
| cancel (renter) | Renter | paid → cancelled | Rent refund: 100% if more than 48 h before pickup, 50% for 24–48 h, 0% under 24 h. Fees follow the rent; deposit always refunded |
| cancel (owner) | Owner | paid → cancelled | Full refund to renter; owner gets a strike (with payments; until then `409 CANCEL_AFTER_PAYMENT_UNAVAILABLE`) |
| pickup | Both | paid → picked_up | From the pickup day (Asia/Kolkata) until the return day, once either side added a pickup photo |
| return | Owner | picked_up → returned | Late fee = 1.5 × the day rate per extra day or part day after 8 pm on the return day. Releases the owner's held payout |
| complete | Owner | returned → completed | Deposit settled: the owner keeps the late fee, the rest is refunded. Automatic after 48 h without a dispute |
| dispute | Both | returned → disputed | Within 48 h of return. The owner says how much of the deposit they claim |
| review | Both | stays completed | One review each, within 14 days of completion |
| add_photo | Both | — | Pickup photos while paid (from the pickup day) or picked_up; return photos while picked_up, returned (48 h) or disputed |

### Handover: pickup, return, complete

Built in `src/modules/bookings/tracking.service.ts`; the rules (due time, late fee, actions, tracker) are pure functions in `tracking-rules.ts`. Request and response examples for the website: the hand-over note in the web repo's session notes.

**1. Photos.** `POST /bookings/:id/photos/uploads` with `{ "stage": "pickup" | "return", "count", "contentTypes", "contentLengths" }` → `201` with the same shape as `/uploads/item-photos`. Keys sit under `handover/<bookingId>/<userId>/`, so a photo can't be reused on another booking or by the other person. Upload each file, then `POST /bookings/:id/photos` with `{ "stage", "keys": [...] }` (1–8 at a time, at most 12 per person and stage) → `201` with the booking. The API sets `takenAt` when it records them, so nobody can backdate a photo. Outside the stage's window → `409 PHOTOS_CLOSED`; a key that isn't yours for this booking → `400 VALIDATION_FAILED`.

**2. Pickup.** `POST /bookings/:id/pickup`, no body, either side → `200`. `409 PICKUP_NOT_OPEN` before the pickup day, `409 PICKUP_WINDOW_PASSED` after the return day, `409 PICKUP_PHOTO_REQUIRED` with no pickup photo yet.

**3. Return.** `POST /bookings/:id/return`, owner only (`403` for the renter), no body → `200`. The item is due back by **8 pm India time on the return day** (`returnDueAt` on the booking). Late fee = 1.5 × `ratePaise` for each extra day or part day, in `price.lateFeePaise`; it comes out of the deposit when it is settled (never more than the deposit). The renter's first return photo taken from the start of the return day (India time) counts as the return time if it is earlier than the owner's confirmation, so an owner who confirms late can't add days; a photo from before the return day is ignored, so a renter can't photograph the item at pickup and keep it. Then `releaseOwnerPayout` lets the owner's held Route transfer settle.

**4. Complete or dispute.** `POST /bookings/:id/complete` (owner) → `200`, `settleDeposit`. `POST /bookings/:id/dispute` with `{ "reason" (10–1,000 chars), "claimPaise" }` (the owner must claim 1 paisa up to the deposit; the renter's claim is 0) → `200`; after 48 h → `409 DISPUTE_WINDOW_CLOSED`; completing a disputed booking → `409 DISPUTE_OPEN`. With no answer and no dispute 48 h after `returnedAt`, the sweeper completes it (event by `system`). An admin decides a dispute with `POST /admin/bookings/:id/dispute/resolve` `{ "ownerKeepsPaise", "note"? }` → `{ id, status: "completed", refundPaise, claimPaise }`.

**5. Reminders** (FR-28), from the same once-a-minute sweep, each once per booking (`booking_reminders`): the day before pickup from 9 am (both sides), 24 h and 2 h before the return is due (renter), and once when overdue (both).

`GET /bookings/:id` gains `returnDueAt`, `photos: [{ id, stage, url, takenAt, by }]`, `reviews: { mine, theirs, theirsWritten }`, `dispute` and `tracker`:

```json
"tracker": {
  "current": "picked_up",
  "steps": [{ "key": "requested", "state": "done", "at": "…", "by": "renter" }, "… approved, paid, picked_up, returned, completed, reviewed"],
  "next": { "who": "both", "action": "pickup", "label": "Confirm the pickup once the item changes hands", "dueAt": "…" },
  "ended": null
}
```

`state` is `done | current | upcoming | skipped` (skipped: the booking ended early). `at` is when a done step happened, or when a current or upcoming step is planned. `next.action` is the viewer's button (one of `allowedActions`) or null while they wait. Rows of `GET /me/bookings` carry `tracker: { current, next }`.

Not built: a renter who never picks up, or an owner who never hands over (the booking stays `paid`; support handles it). Photo URLs are public media URLs with unguessable keys, not signed.

## Payments — MVP (FR-19 to FR-21) (**built**, Razorpay test mode)

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| POST | `/bookings/:id/pay` | Renter | Open (or reopen) the Razorpay order for the booking; only while `approved` and before `expiresAt` |
| POST | `/bookings/:id/pay/verify` | Renter | Checkout's handler result: check the signature and ask Razorpay whether the money was captured |
| POST | `/payments/razorpay/webhook` | Razorpay signature | Source of truth for captures, failures and refunds |

Limits: 60 pay and verify calls per renter per hour. The webhook sits outside the per-IP API limit.

**1. Pay.** `POST /bookings/:id/pay`, no body → `200 { "orderId", "amountPaise", "currency": "INR", "keyId": "rzp_test_…", "expiresAt", "bookingCode" }`. Calling it again returns the same order, so a reload never creates a second one. The amount is rent + 10% service fee + any delivery fee + the refundable deposit. Open Razorpay Checkout with `key: keyId`, `order_id: orderId` and a `timeout` that ends at `expiresAt`.

**2. Verify.** `POST /bookings/:id/pay/verify` with Checkout's handler result `{ "razorpayOrderId", "razorpayPaymentId", "razorpaySignature" }` → `200` and the booking (as `GET /bookings/:id`). The signature only proves the payment was authorised, so the API asks Razorpay for the payment first:

- captured → the booking is `paid`;
- authorised but not captured yet → the booking stays `approved` with `payment.status: "processing"`, "pay" leaves `allowedActions`, and the webhook finishes it. A booking that is still capturing gets up to 15 minutes past `expiresAt` before it expires.

**`payment` on `GET /bookings/:id`:**

```json
{ "status": "unpaid | processing | paid | refunding | refunded | refund_failed", "paidPaise": 764000,
  "refunds": [{ "kind": "booking | deposit", "amountPaise": 120000, "status": "processing | retrying | refunded | failed", "failedAttempts": 0, "note": "…" }],
  "payout": { "amountPaise": 228000, "status": "scheduled | held | releasing | released | failed | reversed" } }
```

`refunding` / `refunded`: the payment arrived after the booking expired or was cancelled, so it goes back in full; never show these as paid. `refund_failed`: that refund gave up after every retry, so ask the renter to contact support. `refunds` is shown to the renter only (`[]` for the owner); `payout` to the owner only (`null` for the renter). Show "paid" only when the API says so, whatever the browser saw.

**Errors:**

| Status | Code | When |
| --- | --- | --- |
| 403 | `FORBIDDEN` | The owner tries to pay |
| 409 | `INVALID_TRANSITION` | The booking isn't approved yet |
| 409 | `ALREADY_PAID` | Paid already |
| 409 | `PAYMENT_PROCESSING` | A payment is being captured: wait instead of paying again |
| 409 | `PAYMENT_WINDOW_CLOSED` | The 30 minutes ran out (a payment that arrives late is refunded in full) |
| 409 | `PAYMENT_UNDER_REVIEW` | The last payment didn't match the booking and is being refunded |
| 409 | `AMOUNT_MISMATCH` | Razorpay reports a different amount; it is refunded |
| 409 | `ITEM_UNAVAILABLE`, `OWNER_UNAVAILABLE` | The listing or the owner's account can't be rented any more |
| 400 | `INVALID_SIGNATURE` | Checkout's signature doesn't match |
| 502 | `PAYMENT_PROVIDER_ERROR` | Razorpay didn't answer, or answered a different amount: try again |
| 503 | `PAYMENTS_UNAVAILABLE` | The Razorpay keys aren't set on this server |

**Cancelling a paid booking** (`POST /bookings/:id/cancel`, before pickup):

- **Renter cancels:** the rent comes back in full more than 48 hours before the pickup day starts (00:00 India time), half between 24 and 48 hours, none under 24 hours. The deposit and any delivery fee always come back; the 10% service fee is kept. The owner keeps the rent that wasn't refunded, less the 5% commission.
- **Owner cancels:** the renter gets everything back, the owner gets nothing and a strike. At 3 strikes the owner's live listings are paused and admins can't approve new ones (`409 OWNER_SUSPENDED`).

**Webhook** (`/payments/razorpay/webhook`; subscribe to `payment.captured`, `order.paid`, `payment.failed`, `refund.processed`, `refund.failed`; other events are stored and ignored):

1. Check `X-Razorpay-Signature` with the webhook secret over the **raw** body (mounted before `express.json()`). A wrong signature → `400 INVALID_SIGNATURE`.
2. Store the event in `webhook_events` by `X-Razorpay-Event-Id`, without the payer's card, contact, email, VPA or bank details. A repeat delivery → `200`, nothing done twice.
3. `payment.captured` / `order.paid` mark the booking `paid`. A payment that arrives after the window closed, or a second payment for an already paid booking, is refunded from that payment. `payment.failed` reopens "pay" if the failed payment was the one being captured.

**Money movements** are rows in `payments` (charge, refund, deposit refund, deposit claim, owner transfer), each with a unique idempotency key, written in the same transaction as the booking change and sent to Razorpay after it commits. Failed sends are retried by a sweeper with growing waits (1 minute up to 2 days, 8 tries over about four days, long enough for a settlement to cover a refund larger than the balance), then shown as `failed` for support; each failure stores Razorpay's own reason. A refund Razorpay reports failed (`refund.failed`) is sent again as a new refund with its own key and receipt.

**Missed confirmations:** every 5 minutes the sweeper asks Razorpay about orders without a confirmed payment whose window is about to close or has closed (every sweep for the first hour, then hourly for two days, so a server that slept still finds them; the renter closed the page and the webhook didn't arrive). A captured payment is confirmed then: the booking is paid, or the money is refunded if it came too late. A payment that was being captured and failed reopens paying, as `payment.failed` would. Refunds carry the row id as Razorpay's `X-Refund-Idempotency` key, and a transfer is looked up by its row id before it is sent again, so a lost answer never moves money twice.

**Owner payouts** go through Razorpay Route: the rent less 5% commission, held until the return is confirmed. `RAZORPAY_ROUTE=mock` (the default) records them without calling Razorpay; `live` needs a Route linked account (`acc_…`) for every owner.

Test mode only until launch: the API refuses to start with a key that isn't `rzp_test_…`.

## Trust — MVP and P2

| Method | Path | Auth | Phase | Purpose |
| --- | --- | --- | --- | --- |
| POST | `/bookings/:id/photos/uploads` | Renter or owner | MVP | Upload URLs for pickup/return photos (see [Handover](#handover-pickup-return-complete)) |
| POST | `/bookings/:id/reviews` | Renter or owner | MVP | One review each way after `completed` (see [Reviews](#reviews)) |
| GET | `/items/:idOrSlug/reviews` · `/users/:id/reviews` | — | MVP | Paginated (see [Reviews](#reviews)) |
| POST | `/bookings/:id/dispute` | Renter or owner | P2 | `{ "reason", "claimPaise" }`, within 48 h of return; evidence goes in as return photos (**built**) |
| GET | `/me/earnings` | Owner | P2 | Rent earned, commission, payouts (FR-22) |

### Reviews

Writing is built (`tracking.service.ts`); the read endpoints below are not.

**Write.** `POST /bookings/:id/reviews`

```json
// request: text is optional, up to 1,000 characters
{ "rating": 5, "text": "Worked perfectly, owner was on time." }

// 201 response: the booking, with reviews: { mine, theirs, theirsWritten }
```

- The renter reviews the owner and the item (`subjectId` = owner, `itemId` set). The owner reviews the renter (`itemId` null).
- Only after `completed` and within 14 days of `completedAt` (else `422 REVIEW_WINDOW_CLOSED`). One each: a second try → `409 ALREADY_REVIEWED`. Anyone outside the booking → `404`. `rating` is a whole number 1–5 (else `400 VALIDATION_FAILED`).
- **Hidden until both have reviewed or the 14 days pass**, so neither side can copy or answer the other's review: `reviews.theirs` is null meanwhile and `theirsWritten` says one exists.
- No editing or deleting in MVP. Admins can hide a review in P2.
- `allowedActions` includes `review` while it can still be written.

**Read.** Newest first, visible reviews only, `limit` (default 20, max 50) and `cursor`:

- `GET /items/:idOrSlug/reviews`: renters' reviews of this item.
- `GET /users/:id/reviews`: reviews about this person, each with `about: "owner" | "renter"`.

```json
{ "data": [{ "id": "…", "rating": 5, "text": "…", "about": "owner", "createdAt": "…", "author": { "name": "Priya S." } }],
  "nextCursor": null, "total": 31, "rating": 4.8 }
```

Authors show as first name and last initial only. The item's and the person's `rating` and `reviewCount` are recomputed on every review (hidden ones included, for now).

## Chat and notifications — P2 (FR-26 to FR-28)

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/bookings/:id/messages?cursor=` | Renter or owner | Chat history |
| POST | `/bookings/:id/messages` | Renter or owner | Send a message (also emitted on the socket) |
| GET | `/me/notifications` | Bearer | In-app list |
| POST | `/me/notifications/read` | Bearer | Mark some or all as read |
| POST | `/me/push-tokens` | Bearer | Register an FCM token for the Flutter app |

**Socket.io** (`/realtime`, authenticated with the access token in the handshake):

| Event | Direction | Payload |
| --- | --- | --- |
| `booking:join` | client → server | `{ bookingId }`; only the renter and owner may join |
| `message:new` | server → client | The new message |
| `booking:updated` | server → client | `{ bookingId, status }` after any transition |
| `notification:new` | server → client | The new notification |

Redis adapter so several API instances share rooms.

## Admin — P2 (FR-09, FR-25, FR-29)

All under `/admin`, role `admin` only.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/admin/stats` | Counts of users, live listings, bookings by status, revenue |
| GET | `/admin/items?status=pending_review` | Moderation queue, oldest first (first come, first reviewed) |
| POST | `/admin/items/:id/approve` · `/reject` | `{ "reason" }` on reject. Approve answers `409 OWNER_SUSPENDED` when the owner has 3 strikes |
| GET | `/admin/kyc?status=pending` · POST `/admin/kyc/:userId/approve` · `/reject` | Mock KYC |
| GET | `/admin/disputes?status=open\|resolved&limit=&cursor=` | Built. Open disputes oldest first (default), resolved newest first: `{ data: [{ …booking list fields, lateFeePaise, dispute: { status, openedBy: renter\|owner, reason, claimPaise, ownerKeepsPaise, createdAt, resolvedAt } }], nextCursor }`. Decide with POST `/admin/bookings/:id/dispute/resolve` `{ "ownerKeepsPaise", "note" }` → booking `completed`, the rest of the deposit refunded |
| POST | `/admin/users/:id/block` · `/unblock` | Blocking pauses listings and cancels open requests. `409 CANNOT_BLOCK_SELF` for your own account, `409 CANNOT_BLOCK_ADMIN` for any admin |
| GET | `/admin/reports?reason=&limit=&cursor=` | Built. Every listing report, newest first: `{ data: [{ id, reason, details, createdAt, reporter: { id, email, name, blocked }, item: { id, slug, title, status, ownerId, deleted } }], nextCursor }` |
| GET | `/admin/items/:id/reports?reason=&limit=&cursor=` | Built. The same, for one listing (404 if it doesn't exist) |
| GET | `/admin/users?q=&status=all\|active\|blocked&role=user\|admin&limit=&cursor=` | Built. Newest accounts first; `q` (2–100 chars) matches part of the email, name or phone, any case; deleted accounts left out. `{ data: [{ id, email, name, phone, role, area, kycStatus, strikes, emailVerified, phoneVerified, googleConnected, blocked, blockedAt, createdAt, listingCount, reportsMade }], nextCursor }` |
| GET | `/admin/bookings?status=&q=&limit=&cursor=` | Built. Every booking, newest first; `status` is one booking status, `q` (2–100 chars) matches the code, item title or either party's email. Stale requests and approvals are expired first. `{ data: [{ id, code, status, from, to, days, handover, totalPaise, depositPaise, expiresAt, createdAt, item: { id, slug, title, area, coverPhotoUrl }, renter, owner, disputeStatus }], nextCursor }`, where `renter`/`owner` are `{ id, name, email, phone, blocked }` |
| GET | `/admin/bookings/:id` | Built. One booking (404 if unknown): the list fields plus `prices` (incl. `commissionPaise`, `payoutPaise`), full `deliveryAddress`, `times`, `cancellation: { by, reason }`, `dispute`, `events` (status history with actor), `payments` and `photos` (pickup and return, `{ id, stage, url, takenAt, by }`) |

## Background jobs (BullMQ on Redis)

| Job | When | Does |
| --- | --- | --- |
| `booking.expireRequest` | `requested` + 24 h | → `expired`, notify renter |
| `booking.expirePayment` | `approved` + 30 min | → `expired`, dates freed, notify both |
| `booking.returnReminder` | 24 h and 2 h before `end_date` | Push + email to renter |
| `booking.autoComplete` | `returned` + 48 h with no dispute | → `completed`, refund deposit |
| `payment.refund` | On cancel, complete, dispute resolve | Calls Razorpay refunds API with an idempotency key; retried 3 times with backoff |
| `notify.send` | Any notification | Email (Nodemailer/SES) and FCM push |

Jobs carry the booking's status at the time they were scheduled and do nothing if it has changed since, so a late job can never undo a newer action.

## Rate limits

Fixed windows (`src/middlewares/rate-limit.ts`). With `REDIS_URL` set, counters live in Redis (`src/lib/limit-store.ts`): every API instance shares one count, deploys don't reset lockouts, and each check or refund is one atomic Lua script. Without it they live in memory, which is fine for a single instance only; production logs a warning. If Redis is unreachable, the error is logged and each instance counts in its own memory until Redis answers again: a Redis outage can't take the API down, and the limits (login guessing above all) never switch off. "IP" means the client address with IPv6 grouped by its /56 network (a typical customer allocation), so rotating addresses inside it doesn't reset a limit.

| Scope | Limit | Counted by |
| --- | --- | --- |
| Every `/api/v1` route | 600 per minute | IP (high, because many people share one mobile-carrier IP; it only stops floods) |
| Routes that read an access token (`requireAuth`, `optionalAuth`) | 100 per minute | User |
| `POST /auth/signup` | Every attempt (each one sends an email): 5 per 15 minutes per IP; 5 per hour per email | IP, email |
| `POST /auth/signup/confirm` | Failed attempts only: 20 per 15 minutes; and 5 wrong passwords end the link | IP; the link |
| `POST /auth/login` | Failed attempts (4xx) only: 5 per email from one IP, 30 per email from all IPs, 50 per IP | IP + email, email, IP |
| `POST /auth/refresh` | Invalid tokens only: 30 per 15 minutes; calls with no token aren't counted | IP |
| `POST /auth/password/forgot` | Every request: 10 per 15 minutes per IP; 5 per hour per email (no inbox flooding) | IP, email |
| `POST /auth/email/verify`, `POST /auth/password/reset` | Failed attempts only: 20 per 15 minutes | IP |
| `POST /me/email/verification` | 3 per 15 minutes | User |
| `GET /items` (search) | 120 per minute | User when logged in, else IP |
| `POST /items/:id/quote` | 60 per minute | User when logged in, else IP |
| `/health`, `/health/ready` | None, for load balancers | |

"Failed attempts only" counts 4xx answers; server errors (5xx) are handed back so a database outage locks nobody out. It still holds a slot while each attempt runs and hands it back on success, so a burst of parallel guesses can't slip past. Side effect: more parallel attempts than the limit from one IP in the same instant get `429` until the others finish.

Planned with their features: OTP send and verify (5 per 15 minutes per phone and per user), uploads, bookings and payments.

`req.ip` is the real client only when `TRUST_PROXY` matches the proxies in front of the API (1 on Render alone, 2 with Cloudflare in front). Production refuses to start without it.

## Health and docs

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | Liveness (already built) |
| GET | `/health/ready` | Database and Redis reachable |
| GET | `/api/v1/docs` | Swagger UI from the OpenAPI spec generated from the Zod schemas (non-production only). **Not built yet** |

## Module layout

```
src/modules/<module>/
  <module>.routes.ts      Express router, mounts under /api/v1
  <module>.schemas.ts     Zod request and response schemas (feed OpenAPI)
  <module>.service.ts     business logic, transactions
  <module>.repository.ts  Prisma queries
src/lib/pricing.ts        rentalDays, dayRate, quote (mirrors the web repo, ADR 0003)
src/lib/booking-state.ts  allowed transitions + transitionBooking()
src/jobs/                 BullMQ queues and workers
```

## Build order

1. Prisma schema + SQL migration (constraints, PostGIS) + seed.
2. Auth and `/me` → web login and signup switch from the demo cookie to the API.
3. Categories and items (browse, detail, quote) → web search and item pages read from the API.
4. Bookings + approve/reject + expiry jobs.
5. Payments (Razorpay test) + webhook + refunds.
6. Handover photos and reviews. Then Phase 2.
