# v3 cutover and rollback

This was dry-run locally against the 2026-12-05 production backup:

- `/health` 200, shell and PWA assets 200 with CSP
- dev login as `foogar@gmail.com`
- real lists loaded: `Shopping List` (5 tasks) and `Bread Breakout` (13 tasks)
- state endpoint returned version 253, 2 members and 20 activity rows
- task create/delete round-tripped successfully
- Google identity was present in `oauth_accounts`

## Before touching production

1. **Find the real runtime.** The unit file may not match the host; the
   `checklist` user did not exist.

   ```bash
   systemctl cat checklist | grep -E 'User|WorkingDirectory|ExecStart|Environment'
   systemctl show checklist -p User -p ExecStart -p WorkingDirectory
   command -v python
   python -V
   ```

   Use the Python from the environment the service actually uses. The service
   needs read access to `/opt/checklist`, including `.env`, and write access to
   the directory holding `DATABASE_PATH`.

2. **Confirm the database path.**

   ```bash
   cd /opt/checklist
   grep -E 'DATABASE_PATH|PUBLIC_BASE_URL|OAUTH_' .env
   ```

3. **Take a consistent v2 backup.**

   ```bash
   python main.py backup --out "/var/lib/checklist/backup-before-v3-$(date +%F-%H%M).db"
   ls -lh /var/lib/checklist/backup-before-v3-*.db
   ```

   If `/var/lib/checklist` does not exist, use `/tmp` and pull the file off the
   host before proceeding.

4. **Install the v3 branch and dependencies while v2 is still running.**

   ```bash
   cd /opt/checklist
   git status --short          # must be clean
   git fetch origin
   git checkout v3
   git pull origin v3
   python -m pip install -r requirements.txt
   python -c "import kind_knight_framework as k; print(k.__version__)"
   ```

   Expect `0.3.0a5`.

5. **Dry-run the migration on a copy.**

   ```bash
   cp "/var/lib/checklist/backup-before-v3-<stamp>.db" /tmp/v3-check.db
   DATABASE_PATH=/tmp/v3-check.db python -m checklist migrate
   ```

   Expect `6`. Check the counts against v2:

   ```bash
   sqlite3 /tmp/v3-check.db "PRAGMA integrity_check; SELECT count(*) FROM users; SELECT count(*) FROM lists; SELECT count(*) FROM tasks; SELECT count(*) FROM oauth_accounts;"
   ```

## Switch

```bash
sudo systemctl stop checklist
python main.py backup --out "/var/lib/checklist/backup-final-v2-$(date +%F-%H%M).db"
python -m checklist migrate
sudo systemctl start checklist
sudo systemctl status checklist --no-pager
```

If the installed unit still points at `main:app`, update `ExecStart` to
`checklist.main:app` and reload:

```bash
sudo systemctl edit --full checklist
sudo systemctl daemon-reload
```

## Smoke test

```bash
curl -fsS http://127.0.0.1:8000/health
curl -fsS http://127.0.0.1:8000/auth/providers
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
migrated database**. A code rollback must restore the backup first.

```bash
sudo systemctl stop checklist
git checkout main
python -m pip install -r requirements.txt
cp "/var/lib/checklist/backup-final-v2-<stamp>.db" "$DATABASE_PATH"
sudo systemctl start checklist
sudo systemctl status checklist --no-pager
```

Replace `$DATABASE_PATH` with the value from `.env`. Confirm the old site loads
and sign-in works before closing the incident.

## After the cutover

- Merge `v3` into `main` and tag `v3.0.0`.
- Pin framework `v0.3.0` once app integration is stable.
- Remove the v2 root modules and the old Google `/auth/callback` alias.
- Keep the pre-cutover backup until at least one weekly backup has rotated.
