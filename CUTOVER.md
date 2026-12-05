# v3 cutover and rollback

Status: cut over on 2026-12-05. This file is kept as the record of how the
switch was made and as the procedure for a rollback.

The plan was dry-run locally against the 2026-12-05 production backup:

- `/health` 200, shell and PWA assets 200 with CSP
- dev login as `foogar@gmail.com`
- real lists loaded: `Shopping List` (5 tasks) and `Bread Breakout` (13 tasks)
- state endpoint returned version 253, 2 members and 20 activity rows
- task create/delete round-tripped successfully
- Google identity was present in `oauth_accounts`

The pre-switch commands below ran while the checkout was still v2, which is why
they use `venv/bin/python main.py`. That file no longer exists on `main`; a
rollback checks out the `v2.1.0` tag first.

## Before touching production

1. **Confirm the runtime and paths.** The live host uses:

   ```text
   checkout:  /opt/checklist
   venv:      /opt/checklist/venv
   service:   root
   unit:      /etc/systemd/system/checklist.service
   database:  read DATABASE_PATH from .env
   ```

   Verify rather than assume:

   ```bash
   cd /opt/checklist
   systemctl cat checklist
   systemctl show checklist -p User -p ExecStart -p WorkingDirectory -p FragmentPath
   /opt/checklist/venv/bin/python -V
   grep -E 'DATABASE_PATH|PUBLIC_BASE_URL|OAUTH_' .env
   ls -lh "$(grep -E '^DATABASE_PATH=' .env | cut -d= -f2-)"
   ```

   `DATABASE_PATH` is now set explicitly; v3 reads the same value. The service
   runs as root, so it can write the database and `/var/backups`.

2. **Do not run `git clean` in this checkout.** The live database is inside it;
   `git clean -xdf` would delete the database and its WAL files.

3. **Take a consistent v2 backup.**

   ```bash
   sudo install -d -m 0755 /var/backups/checklist
   venv/bin/python main.py backup --out "/var/backups/checklist/backup-before-v3-$(date +%F-%H%M).db"
   ls -lh /var/backups/checklist/backup-before-v3-*.db
   ```

   If `/var/backups` is unavailable, use `/tmp` and pull the file off the host
   before proceeding.

4. **Install the v3 branch and dependencies while v2 is still running.**

   ```bash
   cd /opt/checklist
   git status --short          # must be clean
   git fetch origin
   git checkout v3
   git pull origin v3
   venv/bin/python -m pip install -r requirements.txt
   venv/bin/python -c "import kind_knight_framework as k; print(k.__version__)"
   ```

   Expect `0.3.0`.

5. **Dry-run the migration on a copy.**

   ```bash
   cp "/var/backups/checklist/backup-before-v3-<stamp>.db" /tmp/v3-check.db
   DATABASE_PATH=/tmp/v3-check.db venv/bin/python -m checklist migrate
   ```

   Expect `6`. Check the counts against v2:

   ```bash
   sqlite3 /tmp/v3-check.db "PRAGMA integrity_check; SELECT count(*) FROM users; SELECT count(*) FROM lists; SELECT count(*) FROM tasks; SELECT count(*) FROM oauth_accounts;"
   ```

## Switch

```bash
sudo systemctl stop checklist
venv/bin/python main.py backup --out "/var/backups/checklist/backup-final-v2-$(date +%F-%H%M).db"
venv/bin/python -m checklist migrate
sudo systemctl start checklist
sudo systemctl status checklist --no-pager
```

The installed unit still runs `main:app`. Update only that executable target,
keeping the existing arguments:

```bash
sudo sed -i 's#venv/bin/uvicorn main:app#venv/bin/uvicorn checklist.main:app#' \
  /etc/systemd/system/checklist.service
sudo systemctl daemon-reload
sudo systemctl restart checklist
```

Then verify:

```bash
systemctl show checklist -p ExecStart
curl -fsS http://127.0.0.1:8000/health
```

## Smoke test

`curl` is not installed on the host, so use Python:

```bash
venv/bin/python - <<'PY'
import urllib.request
for path in ("/health", "/auth/providers"):
    print(path, urllib.request.urlopen("http://127.0.0.1:8000" + path).read().decode())
PY
```

Then in a private browser window:

1. Sign in with Google; confirm the old lists are present.
2. Add and delete a throwaway item.
3. Open a second account with an invite link; confirm editor/viewer behaviour.
4. Test GitHub sign-in, then link/unlink from **Account**.
5. Use **Sign out everywhere**, then sign in again.
6. Check the service worker and offline reload.

Everyone signs in once because the session cookie name changed.

## Rollback

v3 migration removes `users.google_sub`, so **v2 code cannot run against the
migrated database**. A rollback must restore the backup first. `main` now
contains v3, so check out the `v2.1.0` tag rather than `main`.

```bash
cd /opt/checklist
systemctl stop checklist

# Restore the pre-v3 database and drop the v3 WAL sidecars.
DB="$(grep -E '^DATABASE_PATH=' .env | cut -d= -f2-)"
cp "/var/backups/checklist/backup-final-v2-<stamp>.db" "$DB"
rm -f "$DB-wal" "$DB-shm"

# v2 has no framework dependency; it only needs uvicorn.
git checkout v2.1.0
venv/bin/python -m pip install -r requirements.txt

sed -i 's#venv/bin/uvicorn checklist.main:app#venv/bin/uvicorn main:app#' \
  /etc/systemd/system/checklist.service
systemctl daemon-reload
systemctl start checklist
systemctl status checklist --no-pager
```

If `.env` was moved to the `OAUTH_GOOGLE_*` names, add the v2
`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` back for the rollback. v2 also
expects the old `PUBLIC_BASE_URL/auth/callback` redirect URI, so re-add that in
the Google console until v3 is restored. Everyone signs in once because the
cookie name changes back.

Confirm the old site loads and sign-in works before closing the incident.

## After the cutover

- Merged `v3` into `main`; `v3.0.2` is the current release and pins the
  framework.
- Pinned framework `v0.3.0` (done; the app depends on the stable tag).
- Removed the v2 root modules, the skipped v2 test suite and the old Google
  `/auth/callback` alias.
- Keep the pre-cutover backup until at least one weekly backup has rotated.
