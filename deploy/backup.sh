#!/usr/bin/env bash
# The nightly database backup, on the control plane's machine. hd-backup.timer runs it.
# It dumps the database in hd-control to /var/backups/holographic-donkey on the
# host and keeps the 14 newest dumps. The credential key is a file in
# hd-control, not in the database, so it is never in these dumps.
set -euo pipefail

dir=${HD_BACKUP_DIR:-/var/backups/holographic-donkey}
keep=${HD_BACKUP_KEEP:-14}
umask 077
install -d -m 0700 "$dir"
file=$dir/hd-$(date -u +%Y%m%dT%H%M%SZ).dump
incus exec --project hd hd-control -- \
  runuser -u postgres -- pg_dump --format=custom hd >"$file.part"
mv "$file.part" "$file"
echo "Wrote $file ($(stat -c %s "$file") bytes)"
ls -1t "$dir"/hd-*.dump | tail -n +"$((keep + 1))" | xargs -r rm --
