# Collaborative Checklists

A self-hosted checklist app for a household. Lists are shared, changes appear
live, and the app still opens when the connection is down.

The app runs on [Kind Knight Framework](https://github.com/foogar/kind-knight-framework).
The framework supplies routing, sessions, OAuth, rate limiting, static files,
security headers and SQLite helpers; this repository contains only checklist
behaviour and the hand-written frontend.

## Features

- **Shared lists** with live sync, presence ("Also here: Sam"), and an activity
  feed showing who changed what.
- **Invite links** with a role, an expiry, and a use limit. No email is sent;
  send the link however you like.
- **Roles** — editors can change the list, viewers can only read. Enforced on
  every request, not just hidden in the UI.
- **Removal is sticky** — a removed person is blocked, so a link still
  circulating cannot be used to get back in.
- **Daily reset** — a Reset button for daily lists, or a scheduled reset at a
  chosen hour in a chosen time zone.
- **Categories** — a free-text category per item (Dairy, Tesco, …), with the
  list grouped into sections and autocomplete from categories already in use.
- **Bulk actions** — select several items to set a category, complete, reopen,
  or delete them together, with one undo for a batch delete.
- **Offline** — the shell is cached, changes queue in the browser, and replay
  exactly once when the connection returns.
- **Undo** for deleted items, singly or as a batch.
- **Export and import** as JSON.
- **Multiple sign-in providers** — Google and GitHub today, Facebook when its
  credentials are enabled. Linked providers share one account.
- **Sign out everywhere**, dark mode, installable PWA with the existing icon.

## Setup

Requires Python 3.11 or newer.

```bash
python -m venv .venv
.venv/bin/pip install -r requirements.txt      # Windows: .venv\Scripts\pip
cp .env.example .env
```

Fill in `.env`:

1. **`PUBLIC_BASE_URL`** — the URL you actually visit, with no trailing slash.
   This builds the OAuth redirect URIs, so it must match the provider console.
2. **Google** — create a Web application client in the Google Cloud console and
   add `PUBLIC_BASE_URL/auth/google/callback`. Set
   `OAUTH_GOOGLE_CLIENT_ID` and `OAUTH_GOOGLE_CLIENT_SECRET`.
3. **GitHub** — create an OAuth App with
   `PUBLIC_BASE_URL/auth/github/callback`. Set `OAUTH_GITHUB_CLIENT_ID`,
   `OAUTH_GITHUB_CLIENT_SECRET` and `OAUTH_GITHUB_TRUST_EMAIL=1`.
4. **`SESSION_SECRET`** — generate one:
   ```bash
   python -c "import secrets; print(secrets.token_urlsafe(48))"
   ```
   The app refuses to start without a real one.

Run it:

```bash
python -m checklist
# or: uvicorn checklist.main:app --host 127.0.0.1 --port 8000
```

Then visit `http://127.0.0.1:8000`.

### Facebook

The Facebook provider is implemented but disabled until both
`OAUTH_FACEBOOK_CLIENT_ID` and `OAUTH_FACEBOOK_CLIENT_SECRET` are set. Add
`PUBLIC_BASE_URL/auth/facebook/callback` to the Meta app and restart.

Facebook exposes no email-verification flag, so the framework never treats a
Facebook email as verified and stores linked identities with
`email_verified=0`. Keep `OAUTH_FACEBOOK_TRUST_EMAIL` and
`OAUTH_FACEBOOK_ALLOW_UNVERIFIED_EMAIL_LINKING` off (both default off) and let
people link Facebook explicitly from **Account** while signed in. Turning
either switch on enables account linking by unverified email and logs a
warning — only do that if you accept that an unverified address can attach a
Facebook identity to an existing account. `OAUTH_FACEBOOK_API_VERSION`
overrides the Graph API version when Meta retires the current default.

### Testing without a provider

Set `DEV_AUTH_ENABLED=1` and open:

```
http://127.0.0.1:8000/auth/dev-login?email=you@example.com
```

That signs you in as any address with no password. It also accepts
`&next=/join/<token>` so the invite flow can be walked end to end. The route is
a 404 while the flag is off. **Never enable it on a deployment other people can
reach.**

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PUBLIC_BASE_URL` | — | Public URL, used for OAuth and invite links |
| `OAUTH_GOOGLE_CLIENT_ID` / `_SECRET` | — | Google credentials |
| `OAUTH_GITHUB_CLIENT_ID` / `_SECRET` | — | GitHub credentials |
| `OAUTH_GITHUB_TRUST_EMAIL` | `0` | Auto-link GitHub's verified email |
| `OAUTH_FACEBOOK_CLIENT_ID` / `_SECRET` | — | Enables Facebook when both are set |
| `OAUTH_FACEBOOK_TRUST_EMAIL` | `0` | Legacy switch; enabling it opts into unverified-email linking (logs a warning). Leave off |
| `OAUTH_FACEBOOK_ALLOW_UNVERIFIED_EMAIL_LINKING` | `0` | Explicit unverified-email linking. Leave off; link from Account instead |
| `SESSION_SECRET` | — | Required, at least 32 characters |
| `SESSION_SECRET_PREVIOUS` | — | Comma-separated old secrets accepted while rotating `SESSION_SECRET`; new cookies always sign with the current secret |
| `SESSION_COOKIE_SECURE` | `0` | Set to `1` behind HTTPS; also enables HSTS |
| `SESSION_COOKIE_NAME` | `__Host-kk_session` when secure | Override the cookie name |
| `SESSION_EPOCH_CACHE_SECONDS` | `5` | Seconds other processes may cache a sign-out-everywhere revocation; `0` disables |
| `TRUSTED_PROXIES` | — | Comma-separated proxy IPs/CIDRs whose forwarded headers are honoured, e.g. `127.0.0.1,::1` behind a loopback tunnel |
| `DEV_AUTH_ENABLED` | `0` | Enables `/auth/dev-login` |
| `DATABASE_PATH` | `checklist.db` beside the code | SQLite file |
| `RATE_LIMIT_ENABLED` | `1` | Master switch |
| `RATE_LIMIT_BACKEND` | `memory` | `sqlite` shares counters across workers; use it with `--workers > 1` |
| `GZIP_ENABLED` / `GZIP_MIN_BYTES` | `0` / `1024` | Opt-in gzip compression; unnecessary behind Cloudflare, which compresses at the edge |
| `RATE_LIMIT_REQUESTS` / `RATE_LIMIT_WINDOW` | `600` / `60` | General limit |
| `RATE_LIMIT_AUTH_REQUESTS` / `RATE_LIMIT_AUTH_WINDOW` | `20` / `60` | `/auth/*` limit |
| `HOST` / `PORT` | `127.0.0.1` / `8000` | Bind address for `python -m checklist` |

## Deployment

The example target is a small Linux host behind a reverse proxy or tunnel.
Bind uvicorn to loopback and let the proxy terminate TLS.

`deploy/checklist.service` assumes:

- checkout `/opt/checklist`
- virtualenv `/opt/checklist/venv`
- database at the `DATABASE_PATH` from `.env` (for example
  `/opt/checklist/checklist.db`)
- service runs as `root`; change `User=` after creating a dedicated account
- backups go to `/var/backups/checklist`

Adjust the paths in the unit and `deploy/backup.sh` if your layout differs.

```bash
sudo install -d -m 0755 /var/backups/checklist
sudo cp deploy/checklist.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now checklist
```

For a hardened deployment, create a dedicated `checklist` user, give it write
access to the database and `.env`, and change `User=` in the unit.

The database lives inside the checkout in this example, so never run
`git clean -xdf` there; it would delete the live database and its WAL files.

Updating is one command, because migrations run at startup:

```bash
git pull origin main && sudo systemctl restart checklist
```

`--proxy-headers` is set explicitly so the rate limiter sees real client
addresses rather than the proxy's.

The default topology is one uvicorn worker with local SQLite. If you run
`--workers > 1` on one host, set `RATE_LIMIT_BACKEND=sqlite` in `.env` so the
effective limit is the configured one rather than per-process, and keep the
same `SESSION_SECRET` and database across workers.

### Backups

```bash
.venv/bin/python -m checklist backup --out "/var/backups/checklist/backup-$(date +%F).db"
```

Uses SQLite's online backup API, so it is consistent while the app is running.
`deploy/checklist-backup.service` and `.timer` run it weekly.

Restore with the app stopped:

```bash
.venv/bin/python -m checklist restore --from /var/backups/checklist/backup-YYYY-MM-DD.db
```

## How it works

```
browser ── HTTP ── uvicorn ── checklist.main:app
                              ├─ kind_knight_framework  pipeline, sessions, OAuth
                              ├─ checklist/pages.py     shell, PWA, health
                              ├─ checklist/auth.py      current user, dev login
                              ├─ checklist/lists_api.py lists, tasks, sharing, sync
                              ├─ checklist/schema.py    app migrations above the framework
                              └─ checklist/presence.py  in-memory "who is viewing"
```

- **Sessions** are a signed cookie (HMAC-SHA256) with a user id, CSRF token and
  a session epoch. `POST /auth/logout-all` bumps the epoch, revoking every
  device.
- **OAuth** supports Google, GitHub and Facebook with PKCE where available.
  Provider identities live in `oauth_accounts`; verified emails can link a new
  provider to an existing account.
- **Sync** is a version integer per list. `GET /api/lists/{id}/state?since=N`
  returns `304` when nothing changed. Polling runs only for shared lists, only
  while the tab is visible, and backs off when idle.
- **Offline writes** queue in `localStorage`. `POST` carries an
  `Idempotency-Key`; the server stores the response and replays it, so a lost
  reply cannot create a duplicate.
- **Invite links** store only a SHA-256 hash of the token. Expiry, use count
  and role are checked at claim time.
- **PWA / offline scope** — `/sw.js` is served from the root (scope `/`) with
  `Service-Worker-Allowed: /`. The worker caches the shell, manifest and
  `/static/` assets only; `/api/`, `/auth/` and `/health` are never cached or
  served from cache. Offline writes are the app's outbox: mutations queue in
  `localStorage` with an `Idempotency-Key` and replay exactly once on
  reconnect. There is no Background Sync; replay happens when the tab is open
  and online.

## Security

- Content-Security-Policy with no `unsafe-inline`, no `unsafe-eval`, and no
  nonce. The page has no inline scripts or styles.
- CSRF token **and** `Origin` / `Sec-Fetch-Site` checks on every write.
- Rate limiting per user, falling back to client IP.
- Every access decision is made server-side from the database.
- Invite tokens are hashed at rest and single-use by default.
- The app sets HSTS (when secure), `X-Frame-Options: DENY`, `nosniff`, a
  referrer policy, and `Cache-Control: no-store` on API responses.
- Error pages escape their detail text; OAuth errors carry provider text.

## Tests

```bash
.venv/bin/python -m pytest -q
```

The pytest suite runs against a temporary database and covers the shell,
security headers, sessions, provider discovery, account linking, lists, tasks,
categories, bulk actions, reorder, reset, sharing, invites, blocks, state/ETag,
presence, validation and migrations.

## Project layout

```
checklist/            the application package
  main.py             make_app wiring, security, errors, cache policy
  pages.py            shell, manifest, service worker, health
  auth.py             current user, login entry point, dev login
  lists_api.py        lists, tasks, sharing, sync, export/import
  schema.py           app-owned migrations above the framework
  presence.py         in-memory "who is viewing"
static/               shell, CSS, JS, service worker, icons
tests/                pytest suite
deploy/               systemd units and backup script
```

## Licence

MIT. See `LICENSE`.
