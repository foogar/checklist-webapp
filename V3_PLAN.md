# Checklist v3 — rebuild on Kind Knight Framework

Status: **v3.0.0 shipped** (merged to `main`)

Baseline: live v2.1.0 behaviour at `f6cbadb` (the `v2.1.0` tag is `bed88bf`;
the newer commits are formatting and README only)
Framework reviewed: `kind-knight-framework` commit `3e120a7` (tag `v0.3.0a5`)

## Goal

Rebuild the checklist app on top of Kind Knight Framework so the generic
infrastructure lives in the framework and the app contains only checklist
behaviour. Behaviour and data from v2.1.0 must carry over, including the PWA
and offline queue.

The rebuild is not a feature freeze. The framework makes a few things cheaper
(multi-provider sign-in, account linking, logout-everywhere, WebSockets), so
those are candidates for v3 once parity is reached.

## What the framework already gives us

| Area | Framework | v2 equivalent |
|---|---|---|
| ASGI pipeline | `make_app()`: body limit, sessions, rate limiting, static, health, errors, CORS, logging | `main.py` pipeline |
| Router | `@route(method, regex)`, path params, 405, HEAD | local `route`/`ROUTES` |
| Request/response | `Request`, `Response`, `json_response`, cookies, forms | `web.py` |
| Sessions | Signed cookie with `uid`, `csrf`, `iat`, `exp`, `epoch` | `auth.py` session functions |
| CSRF | Header, form field, or JSON field; constant-time compare | header-only CSRF |
| OAuth | Google, GitHub, Facebook, Azure; PKCE; account linking; verified-email rules | Google only, urllib, no linking |
| Revocation | `session_epoch`, `/auth/logout-all` | none |
| Optional server-side sessions | `sessions.install(app)` with per-device rows | none |
| SQLite | connection/transaction helpers, WAL, pragmas, user + OAuth tables | `database.py` |
| Static files | ETag, in-memory cache, content types | `main.py` |
| Rate limit | Sliding window, auth-specific tier | `ratelimit.py` |
| Health | `/health`, optional DB check | `/health` |
| Logging | Request id, method, path, status, duration; plain/JSON | uvicorn default |
| Optional extras | CORS, Jinja2 templates, response cache, WebSockets | none / hand-rolled |

The framework's database also contains the original `lists`, `list_shares`,
`list_invites`, and `tasks` tables, and migrates an old `users.google_sub`
column into `oauth_accounts`. That makes the v2 → v3 data path much easier.

## What stays in the app

- List, task, category, bulk-action, reset and export/import logic.
- Sharing: invite links, roles, sticky blocks, member management.
- Presence and activity.
- PWA shell, service worker, offline queue, manifest and icons.
- Backup/restore CLI.
- Checklist-specific HTML error page and asset-versioned shell.

## Framework coverage

The generic framework gaps have been implemented in `v0.3.0a5`:

1. **Security headers** — baseline headers, HTTPS-only HSTS, configurable CSP,
   COOP/CORP, nonce/report-only, and body-read errors (`413`).
2. **HTML error pages** — `make_app(error_handler=...)`, including unhandled 500s
   and a JSON fallback if the handler fails.
3. **App migrations** — `make_app(migrations={...})` / `init_db(extra_migrations=...)`
   above the framework schema; the version never moves backwards.
4. **OAuth return-to** — signed, short-lived `next` cookie with local-path
   validation.
5. **Secret validation** — production secrets must be 32+ characters and cannot
   be known placeholders; dev mode remains permissive.
6. **Cookie name** — `SESSION_COOKIE_NAME`, with `__Host-` and delimiter checks.
7. **CSRF origin checks** — `Origin` / `Sec-Fetch-Site` in `require_csrf`, with
   `allowed_origins` for credentialed CORS clients.
8. **Asset versioning and `Cache-Control`** — stay app-side: the shell injects
   hashes, and the app sets `no-store` for `/api/`, `no-cache` for the shell, and
   long-lived caching for hashed assets.

### Checklist security configuration

Use an explicit `SecurityConfig` rather than the framework's default CSP, so
the policy matches v2 exactly:

```python
CHECKLIST_SECURITY = SecurityConfig(
    hsts_include_subdomains=True,
    extra={"X-DNS-Prefetch-Control": "off"},
    csp=CspConfig(
        default_src=("'self'",),
        script_src=("'self'",),
        style_src=("'self'",),
        img_src=("'self'", "data:"),
        font_src=("'self'",),
        connect_src=("'self'",),
        manifest_src=("'self'",),
        worker_src=("'self'",),
        object_src=("'none'",),
        base_uri=("'none'",),
        form_action=("'self'",),
        frame_ancestors=("'none'",),
        extra={"require-trusted-types-for": ("'script'",)},
    ),
)
```

`CSP_ENABLED` defaults to off in the framework; passing this object enables the
CSP without relying on the environment. Do not enable report-only mode in
production. `Cache-Control` remains an app-level concern.

## Proposed architecture

```
checklist/
  __init__.py
  main.py            # creates Settings + App, installs OAuth/security/errors
  app.py             # app routes: shell, manifest, service worker, robots
  auth.py            # require_user, dev login, invite return-to helpers
  lists_api.py       # lists, tasks, categories, bulk, sharing, state
  schema.py          # app-owned migrations, run after framework init_db()
  presence.py        # in-memory presence (single uvicorn worker)
  util.py
static/
  index.html, app.css, app.js, sw.js, offline.html, icons
tests/
deploy/
requirements.txt
```

`lists_api.register(route)` already expects a decorator factory, and the
framework's `route` is one. The existing handlers should port with mostly
mechanical changes from the local `Request` to the framework's `Request`
(`query_one`, `request.params`, `request.session`).

`checklist/main.py` becomes roughly:

```python
settings = Settings.from_env(APP_DIR)
settings = validate_checklist_settings(settings)

app = make_app(
    settings,
    health=Health(check_db=True),
    request_logger=RequestLogger(),
)
install_oauth(app)
register_checklist_routes()
app = SecurityHeaders(app, settings)
```

## Dependency and deployment strategy

Recommendation: install the framework from a pinned Git tag, with the OAuth
extra:

```
kind-knight-framework[oauth] @ git+https://github.com/foogar/kind-knight-framework@v0.3.0a5
uvicorn==0.44.0
```

`v0.3.0a5` is the current pre-release; pin the final `v0.3.0` once app
integration is verified.

This adds `httpx` and its small dependency set. That is the main trade-off
against v2's "only uvicorn" rule. The alternative is to keep the v2 stdlib
OAuth flow and use only the framework core, but we would lose multi-provider
sign-in and account linking for little gain.

Deploy from the pinned Git tag; the LXC pulls both repositories during
`pip install -r requirements.txt`. Pin the final `v0.3.0` once app integration is
verified. If the server later loses GitHub access, build a wheel as a fallback,
but that is not the default.

## Testing

Move the app suite to **pytest** and `pytest-asyncio`. Keep the existing ASGI
test client as a fixture, port the 85 v2 checks, and add:

- v2→v3 migration against a real database fixture
- framework integration: security headers, error pages, OAuth `next`, CSRF
  origin checks
- multi-provider sign-in and logout-all
- PWA/service worker and offline queue behavior

Runtime dependencies stay separate from the dev-only pytest packages.

## Data migration

Framework `init_db()`:

- creates `users` with nullable email and `session_epoch`
- creates `oauth_accounts` and `sessions`
- rebuilds a legacy `users` table, moving `google_sub` to
  `oauth_accounts(provider='google')` while preserving user ids
- creates the old checklist tables if absent
- sets `PRAGMA user_version=5`

App migrations (`checklist/schema.py`) run immediately after the framework
creates its base schema, using the same `PRAGMA user_version` counter at key `6`.
They must not use their own migration table; the framework already runs each
key exactly once and never moves the version backwards.

1. `lists`: `version`, `updated_at`, `reset_hour`, `reset_tz`, `next_reset_at`
2. `tasks`: `category`, `completed_at`, `completed_by`, `updated_at`, `deleted_at`
3. `list_shares`: `role`, `joined_at`, `via_token_id`
4. `invite_tokens`, `list_blocks`, `activity`, `idempotency`
5. indexes and position/updated_at backfills

Every step must be idempotent (`_add_column` checks, `CREATE TABLE IF NOT
EXISTS`) so it works on both a fresh v3 database and a real v2 database. The
synthetic v2 fixture and an optional real-backup test both pass; the production
copy migrated with users, lists and tasks preserved and all Google identities
moved to `oauth_accounts`.

## Auth and accounts

- Add `https://checklist.foogar.com/auth/google/callback` to the Google Cloud
  console and use the framework's `/auth/google/callback` directly. Keep
  `/auth/callback` as a short-lived alias if we want in-flight or bookmarked
  logins to survive the cutover; remove it after the first release.
- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` are already read as fallbacks by
  the framework; migrate the `.env` names to `OAUTH_GOOGLE_*` for clarity.
- Reimplement `/auth/dev-login` app-side, gated by `DEV_AUTH_ENABLED`, including
  `next` support.
- `next` is implemented in the framework for invite links (`/join/<token>`).
- Google's verified email auto-links to the existing user, so v2 users land on
  the same account. `google_sub` is migrated automatically. GitHub is configured
  with `OAUTH_GITHUB_TRUST_EMAIL=1` for the same behaviour with its verified
  primary email.
- Accept one sign-out at cutover and use a clean session cookie name; test the
  migration and the sign-in flow against a production DB copy first.
- **Multi-provider sign-in is in v3.0:** Google, GitHub and Facebook, rendered
  from `/auth/providers`, with account linking and a linked-accounts section.
  Facebook support ships in the code but stays **disabled** until both
  `OAUTH_FACEBOOK_CLIENT_ID` and `OAUTH_FACEBOOK_CLIENT_SECRET` are set: the
  framework omits unconfigured providers from `/auth/providers`, so no button
  renders, and `/auth/facebook/login` returns 404. Enabling it later needs only
  the credentials and `https://checklist.foogar.com/auth/facebook/callback` in
  the Meta app, plus `OAUTH_FACEBOOK_TRUST_EMAIL=1` if its email should
  auto-link. Facebook may still omit an email; in that case it creates a
  separate account and can be linked later.
- **Sign out everywhere is in v3.0:** expose `/auth/logout-all` in the account
  UI.
- Defer server-side sessions/active-devices and email invites; link invites
  already cover sharing.

## Live updates

**v3.0 keeps the existing polling.** It is proven, works with the offline queue,
and avoids a second connection lifecycle on phones and through Cloudflare
Tunnel. The framework's WebSockets are a good v3.1 experiment once parity is
stable and we can compare battery/latency on real devices.

If we add WebSockets later:

- `/api/lists/{id}/ws`, session-authenticated, list-access checked.
- Broadcast a version change after mutations; clients fetch state only when the
  version differs.
- Presence becomes connection-based (join/leave) instead of a TTL map.
- Reconnect with backoff; fall back to polling when the socket is unavailable.
- Requires one uvicorn worker; test on a real phone before relying on it.

## Suggested v3 features that use the framework

1. **Multi-provider sign-in and linking** — Google plus GitHub, linked to one
   account via `oauth_accounts`; useful for a household with mixed accounts.
2. **Sign out everywhere** — epoch-based `/auth/logout-all`; no new tables.
3. **Account settings** — show linked providers and linked emails from
   `/auth/me`; link/unlink endpoints already exist.
4. **Invite return-to** — `next` support so `/join/<token>` survives the OAuth
   round trip.
5. **Pending email invites** — the framework's `pending_invites` helper can
   auto-join lists by verified email if we want to revive email invites; optional
   because links already work.
6. **WebSocket live sync** — later, replacing polling for active shared lists.
7. **Request logging and health DB check** — operational improvements for free.
8. **Server-side sessions** — later, if we want an active-devices list.

## Framework changes — completed in `v0.3.0a5`

1. **Security headers** — baseline headers, HTTPS-only HSTS, configurable CSP,
   COOP/CORP, nonce/report-only, and body-read errors (`413`).
2. `App(error_handler=...)` — HTML/API error rendering, including 500s.
3. `make_app(migrations={...})` / `init_db(extra_migrations=...)` — app-owned
   numbered migrations above the framework schema.
4. OAuth `next` — signed, short-lived, local-path-only return-to.
5. `SESSION_COOKIE_NAME` — configurable, with `__Host-` and delimiter checks.
6. `Origin` / `Sec-Fetch-Site` validation in `require_csrf`, with
   `allowed_origins` for credentialed CORS.
7. Production `SESSION_SECRET` — 32+ characters, known placeholders rejected.
8. Facebook Graph API version - endpoints are built from a supported version
   (`v27.0` by default), overridable with `OAUTH_FACEBOOK_API_VERSION`;
   `v19.0` was removed by Meta on 21 May 2026.
9. Facebook email trust - `OAUTH_FACEBOOK_TRUST_EMAIL=1` now marks the email
   verified for linking; off by default.
10. Release tags - `v0.3.0a5`; cut the final `v0.3.0` after app integration.

## Pre-flight checklist

Skeleton work can start now. These items are needed before the marked
milestones and can be prepared in parallel:

- **Production DB copy** (milestone 3): take it with the v2 backup CLI and keep
  it out of the repo. A local v2 database at schema 4 can act as the first
  migration fixture, but the cutover test must use the copy.
- **OAuth applications** (milestone 3):
  - Google: add `https://checklist.foogar.com/auth/google/callback`.
  - GitHub: create an OAuth app with
    `https://checklist.foogar.com/auth/github/callback` and set
    `OAUTH_GITHUB_TRUST_EMAIL=1`, so a verified GitHub email auto-links to the
    existing account.
  - Facebook: optional and **deferred**. Create the app and add
    `https://checklist.foogar.com/auth/facebook/callback` when convenient;
    leaving `OAUTH_FACEBOOK_CLIENT_ID` / `OAUTH_FACEBOOK_CLIENT_SECRET` unset
    keeps it disabled, with no code change or deploy needed later. Going Live
    may need a privacy-policy URL and business verification.
- **Production secret** (cutover): confirm `SESSION_SECRET` is at least 32
  characters. Rotating it at cutover is harmless because the cookie name
  changes and everyone signs in once.
- **Server** (milestone 6): Python 3.11+, `git` available to the deploy user's
  pip, and `WorkingDirectory=/opt/checklist` so the `.env` reader works before
  the framework builds its settings.
- **Baseline tidy** (optional): fast-forward local `main` to `origin/main` and
  tag `v2.1.1` there, so the live baseline is unambiguous. v3 is unaffected.

## Milestones

1. **Framework 0.3** — done at `v0.3.0a5`; 61 framework tests pass.
2. **v3 skeleton** — done. Package, pytest scaffolding, `make_app`, app
   migration `6`, shell/PWA routes, health, logging, security headers, HTML
   errors, v2 auth aliases and the first shell/PWA tests are in place.
3. **Data and auth** — done. Framework users/OAuth and app migration 6 pass
   against a synthetic v2 database and the production backup. Google + GitHub
   sign-in, provider buttons, account linking, disconnect and sign-out-everywhere
   are wired; Facebook stays disabled until configured.
4. **Core app** — done. Lists, tasks, categories, bulk actions, reset,
   reorder, export/import and idempotency are ported and covered by pytest.
5. **Sharing and live state** — done. Invite links, roles, blocks, members,
   activity, state/ETag, presence, polling and the offline queue are ported.
6. **Hardening and cutover** — done. The README covers v3 setup, providers,
   deployment, backups, migration and layout; the edge-case suite covers
   validation, invite limits, role changes, blocks and scheduled reset. The
   production database migrated from schema 4 to 6, and v3 is serving
   `checklist.foogar.com` with Google and GitHub sign-in.
   backup, deploy, rollback.

## Risks

- The app-level cache headers and asset-versioned shell must still be ported.
- Add the new Google redirect URI before the cutover.
- One sign-out at cutover is accepted because the session cookie name changes;
  test the migration and sign-in flow against a production DB copy.
- The framework's user rebuild changes `users.email` to nullable and moves
  `google_sub`; test against a copy of the production DB before deploying.
- `httpx` is an accepted new runtime dependency through the OAuth extra.
- The framework's global route registry means tests must clear it between cases.
- WebSockets are deferred; do not combine them with the initial port.
- A framework upgrade changes both repos; pin a tag and keep the framework
  tests green.

## Decisions

- **OAuth dependency** — `kind-knight-framework[oauth]` (`httpx`).
- **Framework changes** — landed at `v0.3.0a5`.
- **Google redirect URI** — add
  `https://checklist.foogar.com/auth/google/callback` and use the framework
  callback; keep the old alias only during cutover.
- **Session cutover** — accept one sign-out with the new cookie name; test the
  migration and sign-in flow on a production DB copy before cutover.
- **Live updates** — polling for v3.0; WebSockets are a post-parity experiment.
- **Tests** — pytest + pytest-asyncio.
- **Deployment** — pull both the app and the pinned framework tag from GitHub.
- **Optional features** — Google + GitHub sign-in is live in v3.0; Facebook is
  implemented but stays disabled until its app credentials are configured.
  Account linking and sign-out-everywhere are in v3.0; server-side sessions,
  active devices and email invites are deferred.

## Cutover and rollback

See `CUTOVER.md` for the runbook. Same shape as v2:

1. Back up the v2 database.
2. Deploy v3 against a copy first; run the migration and compare lists/tasks.
3. Switch the service, run `/health` and a smoke flow (sign-in, list, invite,
   category, bulk, offline).
4. Roll back by restoring the backup and the previous checkout; framework init
   only adds tables/columns, but the user rebuild is the one migration to test
   carefully.
