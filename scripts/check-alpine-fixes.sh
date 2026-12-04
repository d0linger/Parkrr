#!/bin/sh
# Run inside each Alpine release image with a read-only filesystem and no network.
# Floors apply to the affected binary packages on our Alpine 3.24 branch.
set -eu
case "$(cat /etc/alpine-release)" in 3.24.*) ;; *) echo 'Reassess package floors for the changed Alpine branch' >&2; exit 1 ;; esac
apk info --installed busybox >/dev/null
if [ "${1:-}" = db ]; then
  # The upstream image builds the database engine separately from apk.
  engine=$(postgres --version)
  printf '%s (required: PostgreSQL 18.7 or later in major 18)\n' "$engine"
  version=$(printf '%s\n' "$engine" | sed -n 's/^postgres (PostgreSQL) \(18\.[0-9][0-9]*\)$/\1/p')
  [ -n "$version" ] || exit 1
  result=$(apk version -t "$version" 18.7)
  case "$result" in '='|'>') ;; *) exit 1 ;; esac
fi
while read -r name floor; do
  # PostgreSQL and the web process have different installed package sets.
  if ! apk info --installed "$name" >/dev/null; then continue; fi
  row=$(apk list --installed "$name")
  package=${row%% *}
  version=${package#"$name"-}
  if [ -z "$version" ] || [ "$version" = "$package" ]; then
    echo "Could not determine installed version for $name" >&2
    exit 1
  fi
  printf '%s %s (minimum %s)\n' "$name" "$version" "$floor"
  result=$(apk version -t "$version" "$floor")
  case "$result" in '='|'>') ;; *) exit 1 ;; esac
done <<'PACKAGES'
busybox 1.37.0-r32
busybox-binsh 1.37.0-r32
ssl_client 1.37.0-r32
libcrypto3 3.5.10-r0
libssl3 3.5.10-r0
krb5-libs 1.22.3-r0
libxml2 2.13.9-r5
libxslt 1.1.43-r4
zlib 1.4-r0
libpq 18.7-r0
postgresql18-client 18.7-r0
postgresql16-client 16.16-r0
PACKAGES
