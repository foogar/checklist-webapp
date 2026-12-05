# v3 cutover and rollback

This was dry-run locally against the 2026-12-05 production backup:

- `/health` 200, shell and PWA assets 200 with CSP
- dev login as `foogar@gmail.com`
- real lists loaded: `Shopping List` (5 tasks) and `Bread Breakout` (13 tasks)
- state endpoint returned version 253, 2 members and 20 activity rows
- task create/delete round-tripped successfully
- Google identity was present in `oauth_accounts`

## Before touching production

1. **Find the real runtime.** The live checkout is `/opt/checklist` and the
   database sits beside it. If the `checklist` user does not exist, either
   create it for the unit or change `User=` to the account the service already
   uses.

   ```bash
   cd /opt/checklist
   systemctl cat checklist | grep -E 'User|WorkingDirectory|ExecStart|Environment'
   systemctl show checklist -p User -p ExecStart -p WorkingDirectory
   command -v python
   python -V
   ```

   The service needs read access to `/opt/checklist`, including `.env`, and
   write access to `/opt/checklist` for `checklist.db` and its WAL files. The
   database now defaults to `/opt/checklist/checklist.db` when `DATABASE_PATH`
   is empty. Setting it explicitly is recommended.

   ```bash
   grep -E 'DATABASE_PATH|PUBLIC_BASE_URL|OAUTH_' .env
   ```

2. **Confirm the database path.** With `DATABASE_PATH` unset or empty v3 uses
   `/opt/checklist/checklist.db`, matching v2. Do not run `git clean` in this
   checkout; it would delete the live database.

3. **Take a consistent v2 backup.**

   ```bash
   sudo install -d -o root -g root /var/backups/checklist
   python main.py backup --out "/var/backups/checklist/backup-before-v3-$(date +%F-%H%M).db"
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
   python -m pip install -r requirements.txt
   python -c "import kind_knight_framework as k; print(k.__version__)"
   ```

   Expect `0.3.0a5`.

5. **Dry-run the migration on a copy.**

   ```bash
   cp "/var/backups/checklist/backup-before-v3-<stamp>.db" /tmp/v3-check.db
   DATABASE_PATH=/tmp/v3-check.db python -m checklist migrate
   ```

   Expect `6`. Check the counts against v2:

   ```bash
   sqlite3 /tmp/v3-check.db "PRAGMA integrity_check; SELECT count(*) FROM users; SELECT count(*) FROM lists; SELECT count(*) FROM tasks; SELECT count(*) FROM oauth_accounts;"
   ```

## Switch

```bash
sudo systemctl stop checklist
python main.py backup --out "/var/backups/checklist/backup-final-v2-$(date +%F-%H%M).db"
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
cp "/var/backups/checklist/backup-final-v2-<stamp>.db" /opt/checklist/checklist.db
sudo systemctl start checklist
sudo systemctl status checklist --no-pager
```

Replace `/opt/checklist/checklist.db` with `$DATABASE_PATH` if it is set
explicitly. Confirm the old site loads and sign-in works before closing the
incident.

## After the cutover

- Merge `v3` into `main` and tag `v3.0.0`.
- Pin framework `v0.3.0` once app integration is stable.
- Remove the v2 root modules and the old Google `/auth/callback` alias.
- Keep the pre-cutover backup until at least one weekly backup has rotated.
