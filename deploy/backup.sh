#!/bin/sh
# Consistent SQLite backup, then prune copies older than 60 days.
set -eu

cd /opt/checklist

stamp="$(date +%F)"
mkdir -p /var/backups/checklist
.venv/bin/python -m checklist backup --out "/var/backups/checklist/backup-${stamp}.db"

find /var/backups/checklist -maxdepth 1 -name 'backup-*.db' -mtime +60 -delete
