#!/usr/bin/env bash
# Tagged copies of a whole Mormo install, on its own host, and the way back to one. deploy.sh takes
# one before every deploy and installs this as /usr/local/sbin/mormo-snapshot. Run as root:
#
#   mormo-snapshot create <tag>          copy the release, database, files and units; changes nothing
#   mormo-snapshot list
#   mormo-snapshot rollback <name>       that release back, today's data kept (the usual way back)
#   mormo-snapshot restore-db <name>     that database back too; the current one is snapshotted first
#   mormo-snapshot address               where Mormo answers on this host, for a health check
#   mormo-snapshot prune [--dry-run]     what mormo-host-update runs every day; see below
#
# They hold secrets and mail in the clear, as /var/lib/mormo does, so only root can read them, and
# none of that is kept past 14 days: older data comes from the nightly encrypted backups. Of the
# newest five snapshots the release stays however old it is, so there's always a way back from a
# bad deploy; the rest go whole. files.tar.zst is for taking
# single files out by hand: the vault syncs to other machines, so putting an old one back whole
# would undo edits there too. What the owner sent (files/ and the channels' own copies) is left
# out: a rollback never touches it, the nightly backup has it, and a file the owner deletes would
# otherwise live on here for good.
set -euo pipefail
umask 077
STORE=${MORMO_SNAPSHOTS:-/var/backups/mormo}
APP=${MORMO_APP:-/opt/mormo}
HOME_DIR=${MORMO_HOME:-/var/lib/mormo}
UNITS=${MORMO_UNITS:-/etc/systemd/system}
ENV_DIR=${MORMO_ENV:-/etc/mormo}
NODE=${MORMO_NODE:-/opt/node/bin/node}
DAYS=14 RELEASES=5
OWNER=${MORMO_USER:-mormo}

die() { echo "mormo-snapshot: $*" >&2; exit 1; }
find_one() {
  [[ "${1:-}" =~ ^[A-Za-z0-9._-]+$ && "$1" != .* ]] || die "name a snapshot from: mormo-snapshot list"
  [ -f "$STORE/$1/ok" ] || die "no complete snapshot named $1"
  (cd "$STORE/$1" && sha256sum --quiet -c SHA256SUMS) || die "$1 doesn't match its checksums; nothing was changed"
}
# The address in its config, whatever network that's on; the tailnet's if the config has none.
address() {
  local pages host port
  pages=$(awk '/^\[/ { on = /^\[pages\]/ } on' "$HOME_DIR/config.toml" 2>/dev/null || true)
  host=$(sed -n 's/^listen_host *= *"\([^"]*\)".*/\1/p' <<<"$pages" | head -1)
  port=$(sed -n 's/^listen_port *= *\([0-9]*\).*/\1/p' <<<"$pages" | head -1)
  [ -n "$host" ] || host=$(tailscale ip -4 2>/dev/null | head -1 || true)
  case "$host" in *:*) host="[$host]" ;; esac
  echo "http://${host:-127.0.0.1}:${port:-8787}"
}
healthy() { systemctl is-active -q mormo && curl -sf -m 5 "${MORMO_HEALTH_URL:-$(address)/healthz}" >/dev/null; }
# Up within two minutes, and still up a little later.
wait_healthy() { local s; s=$(date +%s); until healthy; do [ $(($(date +%s) - s)) -ge 120 ] && return 1; sleep 2; done; sleep 10; healthy; }

create() {
  [[ "${1:-}" =~ ^[A-Za-z0-9._-]{1,60}$ ]] || die "a tag is letters, digits, dots and dashes"
  local name dir work
  name="$(date -u +%Y%m%dT%H%M%SZ)-$1"; dir="$STORE/$name"
  mkdir -p "$STORE"; chmod 700 "$STORE"; mkdir "$dir"
  # SQLite's own online backup, as Mormo's user: a consistent copy while Mormo keeps writing.
  work=$(runuser -u "$OWNER" -- mktemp -d "$HOME_DIR/.snapshot-XXXXXX")
  trap "rm -rf '$work'" EXIT
  (cd / && runuser -u "$OWNER" -- "$NODE" --no-warnings -e '
    const { DatabaseSync, backup } = require("node:sqlite");
    const [from, to] = process.argv.slice(1);
    (async () => {
      await backup(new DatabaseSync(from, { readOnly: true }), to);
      const r = new DatabaseSync(to).prepare("PRAGMA integrity_check").get().integrity_check;
      if (r !== "ok") throw new Error("integrity check: " + r);
    })().catch((e) => { console.error(String(e)); process.exit(1); });
  ' "$HOME_DIR/mormo.db" "$work/mormo.db") || die "couldn't copy the database; no snapshot was made"
  zstd -q -T0 "$work/mormo.db" -o "$dir/mormo.db.zst"
  tar -C "$APP" --zstd -cf "$dir/release.tar.zst" .
  # A file being written while it is read is fine (tar's status 1); anything worse is not.
  tar -C "$HOME_DIR" --zstd --warning=no-file-changed --exclude='./mormo.db*' --exclude='./.snapshot-*' --exclude=./.npm --exclude=./.cache --exclude=./files --exclude=./signal/attachments --exclude=./imessage/attachments --exclude=./app/uploads -cf "$dir/files.tar.zst" . || [ $? -eq 1 ] || die "couldn't copy the files"
  tar -C / --zstd -cf "$dir/etc.tar.zst" "${ENV_DIR#/}" $(cd / && ls -d "${UNITS#/}"/*mormo* "${UNITS#/}"/signal-cli.service 2>/dev/null)
  cat "$APP/dist/REVISION" >"$dir/revision" 2>/dev/null || echo unknown >"$dir/revision"
  (cd "$dir" && sha256sum ./*.zst revision >SHA256SUMS)
  touch "$dir/ok"
  echo "$name"
}

put_release() {
  local tmp; tmp=$(mktemp -d "$(dirname "$APP")/.mormo-release-XXXXXX")
  tar -C "$tmp" --zstd -xpf "$STORE/$1/release.tar.zst"
  [ -f "$tmp/dist/main.js" ] || die "$1 holds no build; nothing was changed"
  chmod 755 "$tmp"
  # By content: a release built in the same second with files the same size would look unchanged.
  rsync -a --checksum --delete "$tmp/" "$APP/"
  diff -rq "$tmp" "$APP" >/dev/null || die "couldn't put $1 back whole; run it again"
  rm -rf "${tmp:?}"
  install -m 0644 "$APP"/deploy/*.service "$UNITS/"
  systemctl daemon-reload
}

prune() { # a snapshot's age is in its name, which nothing rewrites
  local dry=${1:-} cutoff d name n=0 gone=0 cut=0 private="mormo.db.zst files.tar.zst etc.tar.zst" f held left
  [ -z "$dry" ] || [ "$dry" = --dry-run ] || die "usage: prune [--dry-run]"
  cutoff=$(date -u -d "$DAYS days ago" +%Y%m%dT%H%M%SZ 2>/dev/null || date -u -v-"$DAYS"d +%Y%m%dT%H%M%SZ)
  [[ "$cutoff" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || die "couldn't work out the date; nothing was deleted"
  while read -r name; do
    [[ "$name" =~ ^[0-9]{8}T[0-9]{6}Z-[A-Za-z0-9._-]+$ ]] || continue
    d="$STORE/$name"
    # One cut off partway is no way back, and may hold the database all the same.
    [ ! -f "$d/ok" ] || n=$((n + 1))
    [[ "${name%%-*}" < "$cutoff" ]] || continue
    if [ -f "$d/ok" ] && [ "$n" -le "$RELEASES" ]; then
      held=""; for f in $private; do [ ! -e "$d/$f" ] || held=1; done
      [ -n "$held" ] || continue
      cut=$((cut + 1)); [ -z "$dry" ] || continue
      # The list of checksums first: stopped halfway, what's left still passes them.
      grep -E '(release\.tar\.zst|revision)$' "$d/SHA256SUMS" >"$d/SHA256SUMS.new" && mv "$d/SHA256SUMS.new" "$d/SHA256SUMS" || die "couldn't rewrite the checksums of $name"
      for f in $private; do rm -f "${d:?}/$f"; done
    else
      gone=$((gone + 1)); [ -z "$dry" ] || continue
      # Without "ok" first: one deleted halfway isn't offered as a way back.
      rm -f "$d/ok"; rm -rf "${d:?}"
    fi
  done < <(ls -1r "$STORE" 2>/dev/null)
  # Working copies of the database, left by a snapshot or a restore that was killed.
  while IFS= read -r left; do
    gone=$((gone + 1)); [ -n "$dry" ] || rm -rf "${left:?}"
  done < <(find "$HOME_DIR" -maxdepth 1 \( -name '.snapshot-*' -o -name '.restore-*' \) -mtime +$((DAYS - 1)) 2>/dev/null)
  echo "$([ -z "$dry" ] || echo "dry run: ")$gone deleted, $cut cut down to the app code; the rest are under $DAYS days old or already app code only"
}

# One at a time: a cleanup never meets a snapshot being made or put back.
case "${1:-}" in create | rollback | restore-db | prune)
  mkdir -p "$STORE"; chmod 700 "$STORE"
  exec 9>"$STORE/.lock"; flock -w 900 9 || die "another mormo-snapshot is still running; nothing was changed" ;;
esac

case "${1:-}" in
  prune) prune "${2:-}" ;;
  create) create "${2:-}" ;;
  address) address ;;
  list)
    for d in "$STORE"/*/; do
      [ -f "$d/ok" ] && printf '%s  %s  %s%s\n' "$(basename "$d")" "$(cut -c1-7 "$d/revision")" "$(du -sh "$d" | cut -f1)" "$([ -f "$d/mormo.db.zst" ] || echo "  app code only")" || true
    done ;;
  rollback)
    find_one "${2:-}"
    put_release "$2"; systemctl restart mormo
    wait_healthy || die "$2 is back in place but Mormo isn't healthy; see: journalctl -u mormo"
    echo "running $2; data kept as it was" ;;
  restore-db)
    find_one "${2:-}"
    [ -f "$STORE/$2/mormo.db.zst" ] || die "$2 is over $DAYS days old, so its database is gone; nothing was changed. Use a nightly backup"
    systemctl stop mormo
    kept=$(create before-restore) || { systemctl start mormo; die "couldn't save the current database first; nothing was changed"; }
    tmp=$(mktemp "$HOME_DIR/.restore-XXXXXX")
    zstd -qdf "$STORE/$2/mormo.db.zst" -o "$tmp"; chown "$OWNER:" "$tmp"; chmod 600 "$tmp"
    # The write-ahead log belongs to the database being replaced; its contents are in $kept.
    rm -f "$HOME_DIR/mormo.db-wal" "$HOME_DIR/mormo.db-shm"; mv "$tmp" "$HOME_DIR/mormo.db"
    put_release "$2"; systemctl start mormo
    wait_healthy || die "restored $2 but Mormo isn't healthy; the data before this is in $kept"
    echo "running $2 with its database; the data before this is in $kept" ;;
  *) die "usage: create <tag> | list | address | rollback <name> | restore-db <name> | prune [--dry-run]" ;;
esac
