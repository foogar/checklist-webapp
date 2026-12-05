#!/bin/sh
# Consistent SQLite backup, then prune copies older than 60 days.
set -eu

cd /opt/checklist

stamp="$(date +%F)"
mkdir -p /var/backups/checklist
python_bin="/opt/checklist/venv/bin/python"
[ -x "$python_bin" ] || python_bin="/opt/checklist/.venv/bin/python"
"$python_bin" -m checklist backup --out "/var/backups/checklist/backup-${stamp}.db"

find /var/backups/checklist -maxdepth 1 -name 'backup-*.db' -mtime +60 -delete
