# Login test plan (website + API)

Every way to get in, stay in and get out, and what has been verified. Run the open items before moving on to the next feature.

**Status key:** ✅ automated (runs in `npm test`, 135 tests) · 🧪 verified by hand or by attack scripts on 2026-12-01/02 · ⬜ still to test by hand (needs a real Google account, a real browser or a second device).

Local setup: API `npm run dev` (port 4000, main database), website `npm run dev` in GearLoop-FE (port 3000, must be 3000 for Google), both sharing `WEB_PROXY_SECRET`; Google Web client with origin `http://localhost:3000` and redirect URI `http://localhost:3000/auth/google/callback`; your Google account in **Audience → Test users**.

## 1. Sign up with email and password

| # | Case | Expected | Status |
|---|---|---|---|
| 1.1 | New email, valid password | Logged in, account page shows the email, `emailVerified: false` | ✅ 🧪 |
| 1.2 | Same email again, any capitals/spaces/Unicode look-alikes | "Already an account with this email" (409), still one account | ✅ |
| 1.3 | 5 sign-ups at the same moment with one email | Exactly one account | ✅ |
| 1.4 | Weak password (no number / under 8 / over 72 bytes) | The form's own message | ✅ |
| 1.5 | Over 254-character or crafted email (`a@....@`) | 400 at once, server not slowed | ✅ 🧪 |
| 1.6 | `role: "admin"` sent in the body | Ignored, normal user | 🧪 |
| 1.7 | 6th sign-up from one IP within 15 min | 429 with Retry-After | ✅ |

## 2. Log in with email and password

| # | Case | Expected | Status |
|---|---|---|---|
| 2.1 | Right password | Logged in, sent back to the page they came from (`next`) | ✅ 🧪 |
| 2.2 | Wrong password / unknown email | Same message and same timing for both | ✅ 🧪 |
| 2.3 | Google-only account, any password (incl. the old dummy text) | "Email and password don't match" + hint "Signed up with Google? Use Continue with Google" | ✅ ⬜ (hint on website) |
| 2.4 | Blocked account, right password | "This account is blocked" | ✅ |
| 2.5 | 5 wrong passwords from one IP, then the right one | Blocked for 15 min (429), even with the right password | ✅ 🧪 |
| 2.6 | Strangers on other IPs send 5 wrong passwords for your email | You can still log in from your IP | ✅ 🧪 |
| 2.7 | 50 guesses at once (parallel) | At most 5 checked | ✅ 🧪 |
| 2.8 | 2,000 people log in at once | Everyone gets in or gets "busy, retry" within seconds; browsing stays fast | 🧪 |
| 2.9 | `next=//evil.com`, `https://evil.com`, `/\evil.com` | Lands on our site only | 🧪 |

## 3. Continue with Google (website, redirect sign-in)

| # | Case | Expected | Status |
|---|---|---|---|
| 3.1 | **Brand-new Google user (never signed up)** | Account created, logged in, "Signed in with Google", `emailVerified: true`, name from Google, no password | ✅ 🧪 (your Workspace account) |
| 3.2 | Same Google user again | Logged in to the same account | ✅ ⬜ (on the website) |
| 3.3 | **Gmail** address that already has an email+password account | Linked automatically, notice "Your account now signs in with Google", old password stops working | ✅ ⬜ |
| 3.4 | **Workspace** address (e.g. @yudiz.com) with an existing password account | Same as 3.3 | ✅ ⬜ |
| 3.5 | **Other** address (e.g. @outlook.com Google account) with an existing password account | Not linked: "Log in with your password, then connect Google"; the password still works | ✅ ⬜ |
| 3.6 | Cancel at Google's account chooser | Back to where they were, no error | 🧪 |
| 3.7 | Google account not in Test users (while in Testing mode) | Google's "Access blocked" page; nothing reaches our API | ⬜ |
| 3.8 | Forged `state`, no flow cookie, reused flow cookie | "Try again", not logged in | 🧪 |
| 3.9 | Stolen code without the PKCE verifier / wrong redirect URI | Rejected by Google, "Try again" | 🧪 |
| 3.10 | Google sign-in not configured / wrong client secret | Button hidden for an hour, "use your email" | 🧪 |
| 3.11 | The button never shows a name or email ("Continue as …") | Our own button only | ⬜ (look on the page, logged in to Google) |
| 3.12 | Account page → **Connect Google** (password account, same email) | Connected; afterwards Google sign-in works and the password still works | ✅ ⬜ |
| 3.13 | Connect a Google account with a different email / one used by someone else | Clear message, nothing linked | ✅ ⬜ |
| 3.14 | Blocked account tries Google | "This account is blocked" | ✅ |

## 4. Staying logged in (sessions)

| # | Case | Expected | Status |
|---|---|---|---|
| 4.1 | Page reload, browser restart within 30 days | Still logged in | ⬜ |
| 4.2 | Leave a tab open 20+ minutes, then click around | Silently refreshed, no logout | ⬜ |
| 4.3 | Two tabs open, both refresh at once | Both stay logged in | ✅ |
| 4.4 | Same refresh token replayed later (stolen) | Every session of that user ends | ✅ |
| 4.5 | Log in on an 11th device | The oldest device is signed out | ✅ |
| 4.6 | Block the account while it's logged in | Next request refused immediately | ✅ |
| 4.7 | Tokens never visible to browser JavaScript or in DevTools responses | Only httpOnly cookies | 🧪 ⬜ (check once in Chrome: Application → Cookies, Network) |

## 5. Logging out

| # | Case | Expected | Status |
|---|---|---|---|
| 5.1 | Log out | Back to logged-out pages; the API session is revoked | ✅ 🧪 |
| 5.2 | An access token copied before logout | Stops working at once (TOKEN_EXPIRED) | ✅ |
| 5.3 | After logout, "Continue with Google" | Asks to choose the account again (no silent sign-in) | ⬜ |
| 5.4 | Log out on one device | Other devices stay logged in | ⬜ |

## 6. Different browsers and devices

| # | Case | Expected | Status |
|---|---|---|---|
| 6.1 | Chrome, Safari, Firefox (desktop) | All flows in sections 2–5 work | ⬜ |
| 6.2 | Phone browsers (Android Chrome, iPhone Safari) | Same; Google page opens and returns | ⬜ |
| 6.3 | In-app browsers (Instagram/WhatsApp link) | Google blocks sign-in in embedded web views; email login still works | ⬜ |
| 6.4 | Incognito / third-party cookies blocked | Google sign-in works (it's a full-page redirect, no third-party cookies) | ⬜ |

## 6b. Email verification and forgotten password

API side ✅ (`src/modules/auth/email-links.test.ts`, 14 tests) and 🧪 against the running API on 2026-12-02. The website pages (`/verify-email`, `/forgot-password`, `/reset-password`) are still to build and test by hand.

| # | Case | Expected | Status |
| --- | --- | --- | --- |
| 6b.1 | Sign up with email and password | A "Confirm your email" email arrives (locally: printed in the API console) | ✅ 🧪 |
| 6b.2 | Open the link | "Email confirmed"; account page shows the email as verified | ✅ (API) 🧪 · ⬜ website |
| 6b.3 | Open the same link again, or one older than 24 hours | "This link has expired or was already used" | ✅ |
| 6b.4 | "Resend email" on the account page | New email; the previous link stops working; 4th try in 15 minutes is refused | ✅ · ⬜ website |
| 6b.5 | Forgot password with an unknown email | Same "check your email" screen, nothing sent | ✅ |
| 6b.6 | Forgot password, open the link, set a new password | Old password refused, new one works, logged out on every other device, "password changed" email | ✅ 🧪 · ⬜ website |
| 6b.7 | Weak new password on the reset page | Field error; the link still works afterwards | ✅ |
| 6b.8 | Use the reset link twice, after 30 minutes, or after asking for a newer one | "This link has expired or was already used" | ✅ |
| 6b.9 | Google-only account uses "Forgot password" | "Set a password" email; afterwards both Google and the password work | ✅ |
| 6b.10 | Ask for a reset 6 times in an hour for one email | 6th refused (inbox flooding) | ✅ |
| 6b.11 | Real inbox (Resend on staging): Gmail, Outlook; not in spam | Arrives within a minute, link opens the staging site | ⬜ |

## 7. Before launch (production only)

| # | Item | Status |
|---|---|---|
| 7.1 | `https://<site>/auth/google/callback` added to the Web client; production origins added | ⬜ |
| 7.2 | Google brand verification done (privacy policy, terms, home page, domain in Search Console); app **In production** | ⬜ |
| 7.3 | Old client secret (…IAPI) disabled; production `GOOGLE_CLIENT_SECRET`, `WEB_PROXY_SECRET`, `JWT_ACCESS_SECRET`, `TRUST_PROXY`, `REDIS_URL`, `UV_THREADPOOL_SIZE` set | ⬜ |
| 7.4 | Repeat 2.8 (login rush) on staging with the real server size | ⬜ |
| 7.5 | Sending domain verified in Resend (SPF, DKIM, DMARC records in Cloudflare DNS); `RESEND_API_KEY`, `EMAIL_FROM`, `WEB_APP_URL` set | ⬜ |

## Not built yet (known gaps)

- **Phone OTP** (next in the build order).
