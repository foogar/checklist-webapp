# Checklist v3 — rebuild on Kind Knight Framework

Status: **draft for review** (v3 branch)

Baseline: `v2.1.0` at `bed88bf`
Framework reviewed: `kind-knight-framework` commit `f8a0938` (package version 0.2.1)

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

## Gaps to close before cutover

These are verified absences in the framework, not assumptions:

1. **Security headers.** Implemented in framework 0.2.1: baseline headers,
   HTTPS-only HSTS, configurable CSP/report-only/nonce, COOP/CORP and a
   disable switch. Two follow-ups before the checklist port:
   - a `413` raised before the request is built bypasses all headers; construct
     the request before reading the body, or apply headers from the scope.
   - the app still owns `Cache-Control` (`no-store` for `/api/`, `no-cache` for
     the shell, long-lived for hashed assets).
2. **HTML error pages.** `App` catches every `HTTPError` and returns JSON.
   Browser navigations need the v2 HTML error page; API calls still need JSON.
   The framework needs an error-handler hook rather than a catch-all route.
3. **App migration ownership.** The framework owns `PRAGMA user_version` and
   sets it to 5. The app still needs migrations for categories, roles, reset
   scheduling, invites, blocks, activity and idempotency. Two migration owners
   cannot share `user_version`.
4. **OAuth return-to.** The framework always redirects to `/` after login. The
   checklist app needs `next` so an invite link survives sign-in.
5. **Secret validation.** The framework only rejects an empty secret. v2 also
   rejects placeholders and requires at least 32 characters. Keep that rule.
6. **Cookie name.** The framework hard-codes `__Host-kk_session`. We should make
   the name configurable so the checklist can keep its own name (and optionally
   keep existing sessions through the cutover).
7. **CSRF origin checks.** `require_csrf` verifies the token but not the
   `Origin` or `Sec-Fetch-Site` headers. v2 checks both on every write, and that
   should move into the framework (or an app wrapper) for v3.
8. **Asset versioning.** Assets can be cached forever once the shell injects
   content hashes into their URLs. The framework's static helper does not know
   about the shell, so the shell renderer stays app-side; no framework change is
   required.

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
kind-knight-framework[oauth] @ git+https://github.com/foogar/kind-knight-framework@v0.3.0
uvicorn==0.44.0
```

This adds `httpx` and its small dependency set. That is the main trade-off
against v2's "only uvicorn" rule. The alternative is to keep the v2 stdlib
OAuth flow and use only the framework core, but we would lose multi-provider
sign-in and account linking for little gain.

Before v3 ships, tag the framework (0.3.0) with the changes above and pin that
tag. Deploying from Git requires the LXC to reach GitHub during
`pip install -r requirements.txt`; if that is undesirable, build a wheel and
vendor it under `deploy/`.

## Data migration

Framework `init_db()`:

- creates `users` with nullable email and `session_epoch`
- creates `oauth_accounts` and `sessions`
- rebuilds a legacy `users` table, moving `google_sub` to
  `oauth_accounts(provider='google')` while preserving user ids
- creates the old checklist tables if absent
- sets `PRAGMA user_version=5`

App migration (new `checklist/schema.py`) runs after that, tracked in an
`app_migrations` table so it does not fight the framework's `user_version`:

1. `lists`: `version`, `updated_at`, `reset_hour`, `reset_tz`, `next_reset_at`
2. `tasks`: `category`, `completed_at`, `completed_by`, `updated_at`, `deleted_at`
3. `list_shares`: `role`, `joined_at`, `via_token_id`
4. `invite_tokens`, `list_blocks`, `activity`, `idempotency`
5. indexes

Every step must be idempotent (`_add_column` checks, `CREATE TABLE IF NOT
EXISTS`) so it works on both a fresh v3 database and a real v2 database. Add a
migration test against a real v2 database fixture.

## Auth and accounts

- Sign-in becomes `/auth/google/login`; keep `/auth/callback` as an alias that
  sets `provider="google"` and calls the framework callback, so the existing
  Google Cloud redirect URI keeps working. Add `/auth/google/callback` to the
  console only if we prefer the new URL.
- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` are already read as fallbacks by
  the framework; migrate the `.env` names to `OAUTH_GOOGLE_*` for clarity.
- Reimplement `/auth/dev-login` app-side, gated by `DEV_AUTH_ENABLED`, including
  `next` support.
- Add `next` support to the framework OAuth flow (short-lived HttpOnly cookie,
  local-path validation, cleared after callback) for invite links.
- Google's verified email auto-links to the existing user, so v2 users land on
  the same account. `google_sub` is migrated automatically.
- Preserve the v2 cookie name via a new `SESSION_COOKIE_NAME` setting and keep
  `SESSION_SECRET`, so existing signed cookies remain valid. If the cookie name
  changes, users sign in once — acceptable, but avoid it if the framework change
  is cheap.
- `/auth/logout-all` gives us "sign out everywhere" through the epoch. The
  account UI can expose it later.
- Optional: enable `sessions.install(app)` for per-device session rows and an
  active-devices list. Not required for parity; adds DB writes.
- Optional: use `/auth/providers` to show Google and GitHub buttons. Account
  linking is already handled by the framework.

## Live updates

Port the existing polling first; it is proven and works offline. The framework
adds WebSockets, which are a good v3.1 feature:

- `/api/lists/{id}/ws`, session-authenticated, list-access checked.
- Broadcast a version change after mutations; clients fetch state only when the
  version differs.
- Presence becomes connection-based (join/leave) instead of a TTL map.
- Reconnect with backoff; fall back to polling when the socket is unavailable.
- Requires one uvicorn worker; Cloudflare Tunnel supports WebSockets, but this
  needs a real-device check before relying on it.

Recommendation: do the port with polling, then decide on WebSockets with a
working baseline.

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

## Framework v0.3 changes (recommended)

Do these in the framework repo, tag 0.3.0, then pin it in v3:

1. **Security headers** — implemented in framework 0.2.1. Remaining: apply the
   baseline headers to a `413` before the request object is built, and add a
   regression test for that path.
2. `App(error_handler=...)`: let the app render HTML errors for pages and JSON
   for API paths.
3. Migration hook: either an `extra_migrations` parameter on `init_db()` or a
   documented app-owned migration table pattern.
4. OAuth `next` support.
5. `SESSION_COOKIE_NAME` setting (and preserve `__Host-` rules).
6. `Origin` / `Sec-Fetch-Site` validation alongside CSRF.
7. Secret validation: minimum length and known-placeholder rejection.
8. Optional: tag releases and publish a wheel or PyPI package for reproducible
   deploys.

## Milestones

1. **Framework 0.3** — security headers (0.2.1, minus the `413` edge),
   error hook, migrations, OAuth next, cookie name, CSRF origin checks, secret
   validation; tag and test.
2. **v3 skeleton** — app package, Settings/validation, `make_app`, shell,
   manifest, service worker, static, health, logging, security headers, HTML
   errors. Port the shell/PWA tests.
3. **Data and auth** — framework users/OAuth, app migrations, v2→v3 migration
   test, dev login, session compatibility, backup/restore CLI.
4. **Core app** — lists, tasks, categories, bulk actions, reset, export/import,
   ported API tests.
5. **Sharing and live state** — invite links, roles, blocks, members, state
   endpoint, presence, activity, polling, offline queue.
6. **Hardening and cutover** — CSP/PWA/Lighthouse, cross-device checks, docs,
   backup, deploy, rollback.

## Risks

- Security headers and HTML errors must be in place before any public cutover.
- The framework's user rebuild changes `users.email` to nullable and moves
  `google_sub`; test against a copy of the production DB before deploying.
- `httpx` is a new runtime dependency if we use framework OAuth.
- The framework's global route registry means tests must clear it between cases.
- WebSockets add connection lifecycle and reconnect complexity; do not combine
  them with the initial port.
- A framework upgrade changes both repos; pin a tag and keep the framework
  tests green.

## Open decisions

1. **OAuth dependency:** accept `httpx` via `kind-knight-framework[oauth]`
   (recommended), or keep the stdlib OAuth flow and use only framework core?
2. **Framework changes:** make the v0.3 changes upstream and tag them
   (recommended), or keep the framework untouched and work around the gaps in
   the app?
3. **Live updates:** keep polling for v3 parity (recommended) and add
   WebSockets later, or make WebSockets part of the initial v3?
4. **Session cutover:** preserve the existing cookie name/sessions, or accept one
   sign-out for a cleaner `__Host-kk_session` name?
5. **Optional features:** revive email invites, enable server-side sessions, or
   keep v3 focused on parity plus multi-provider sign-in?

## Cutover and rollback

Same shape as v2:

1. Back up the v2 database.
2. Deploy v3 against a copy first; run the migration and compare lists/tasks.
3. Switch the service, run `/health` and a smoke flow (sign-in, list, invite,
   category, bulk, offline).
4. Roll back by restoring the backup and the previous checkout; framework init
   only adds tables/columns, but the user rebuild is the one migration to test
   carefully.
