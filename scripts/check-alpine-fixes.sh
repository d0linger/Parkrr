#!/bin/sh
# Run inside each Alpine release image with a read-only filesystem and no network.
# Floors apply to the affected binary packages and are set per Alpine branch:
# the web process runs on 3.25, the upstream PostgreSQL image on 3.24. On 3.25,
# libpq is built from PostgreSQL 19, which the 18.7 advisories do not affect.
set -eu
case "$(cat /etc/alpine-release)" in
  3.24.*) branch=3.24 ;;
  3.25.*) branch=3.25 ;;
  *) echo 'Reassess package floors for the changed Alpine branch' >&2; exit 1 ;;
esac
apk info --installed busybox >/dev/null
# No image ships the busybox wget applet (see .github/scan-exceptions.json): a
# scan exception for a wget flaw holds only while nothing can run it.
if command -v wget >/dev/null 2>&1; then
  echo 'busybox wget is present; the images must not ship it' >&2
  exit 1
fi
echo 'wget absent'
if [ "${1:-}" = db ]; then
  # The upstream image builds the database engine separately from apk.
  engine=$(postgres --version)
  printf '%s (required: PostgreSQL 18.7 or later in major 18)\n' "$engine"
  version=$(printf '%s\n' "$engine" | sed -n 's/^postgres (PostgreSQL) \(18\.[0-9][0-9]*\)$/\1/p')
  [ -n "$version" ] || exit 1
  result=$(apk version -t "$version" 18.7)
  case "$result" in '='|'>') ;; *) exit 1 ;; esac
fi
while read -r floor_branch name floor; do
  [ "$floor_branch" = "$branch" ] || continue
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
3.24 busybox 1.37.0-r32
3.24 busybox-binsh 1.37.0-r32
3.24 ssl_client 1.37.0-r32
3.24 libcrypto3 3.5.10-r0
3.24 libssl3 3.5.10-r0
3.24 krb5-libs 1.22.3-r0
3.24 libxml2 2.13.9-r5
3.24 libxslt 1.1.43-r4
3.24 zlib 1.4-r0
3.24 libpq 18.7-r0
3.24 postgresql18-client 18.7-r0
3.24 postgresql16-client 16.16-r0
3.25 busybox 1.38.0-r9
3.25 busybox-binsh 1.38.0-r9
3.25 ssl_client 1.38.0-r9
3.25 libcrypto3 3.5.10-r0
3.25 libssl3 3.5.10-r0
3.25 krb5-libs 1.22.3-r0
3.25 libxml2 2.13.9-r5
3.25 libxslt 1.1.43-r4
3.25 zlib 1.4-r0
3.25 libpq 19.0-r0
3.25 postgresql18-client 18.7-r0
PACKAGES
