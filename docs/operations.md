# Operating Parkrr

Installation-level procedures moved out of the [README](../README.md): database
upgrades, the optional tax module, monitoring, reverse proxies, rootless and
hardened deployments, and prebuilt images. The German
[Betreiber-Handbuch](betreiber-handbuch.md) covers day-to-day operation: checking
and restoring backups, updates, the behaviour switches, the customer portal,
retention and troubleshooting.

- [Updating an existing database (PostgreSQL 16 → 18)](#updating-an-existing-database)
- [Tax module](#tax-module)
- [Passkeys](#passkeys-webauthn)
- [Health, readiness and metrics](#health-readiness-and-metrics)
- [Running behind a reverse proxy](#running-behind-a-reverse-proxy)
- [Rootless and hardened deployment](#rootless-and-hardened-deployment)
- [Prebuilt image from GHCR](#prebuilt-image-from-ghcr)
- [Deploy with Portainer](#deploy-with-portainer)

---

## Updating an existing database

The database runs as PostgreSQL 18 Alpine on the Compose network. The database
volume mounts at `/var/lib/postgresql` and the image stores the cluster in
`/var/lib/postgresql/18/docker`. An existing PostgreSQL 16 installation moves
over like this:

1. Stop the app and all other writers. Use PostgreSQL 18 tools to make a custom
   dump of each database and a globals dump for roles and privileges.
2. Start an isolated PostgreSQL 18 database with a new volume such as `parkrr-pg18`
   or a fresh host bind directory mounted at `/var/lib/postgresql`. Use the source
   bootstrap role name as `POSTGRES_USER` and set `POSTGRES_DB=postgres`. Keep the
   app stopped and start the restore target without custom initialization scripts.
   If the source uses custom tablespaces, prepare empty target directories
   owned by PostgreSQL's operating-system user. Mount them at the dump's
   container paths in both the isolated restore and the production database.
3. Restore globals first with `psql -X -v ON_ERROR_STOP=1`. Keep the original
   dump and omit only the one duplicate `CREATE ROLE` for the bootstrap role
   from the restore copy. Apply its attributes and password, all memberships,
   and all other globals from the dump.
4. Restore each new database with `pg_restore --exit-on-error --create -d postgres`.
   For an archive of the existing `postgres` or `template1` database, restore into
   that database without `--create`. Compare encoding, locale provider and
   collation settings first. If they differ, recreate the empty database on the
   isolated target from `template0` with the source properties. Connect to a
   separate maintenance database for that step. Clear the template flag before
   dropping `template1` and restore it when recreating the database. Match
   database-level settings, owner, and grants with the source.
5. Verify the restored data and privileges. Update the production `db` mount
   to `parkrr-pg18:/var/lib/postgresql` for the example named volume and
   declare `parkrr-pg18` with `external: true` and `name: parkrr-pg18` in the
   top-level `volumes` section. For a bind mount, use the exact host path used
   for the restore. Confirm that the production database has mounted the
   restored storage before starting the app. Keep the old storage and a copy of
   the previous Compose definition for rollback.

If a restore fails, restart from the original dumps on fresh target storage,
including any tablespace directories. Reconcile any writes made on PostgreSQL
18 before rolling back.

For routine PostgreSQL 18 patch updates, back up first, review the release notes
and reuse the existing PostgreSQL 18 volume. Plan a separate migration and
update the backup clients before switching to a later major.

Restore to the default PostgreSQL 18 server with patched `pg_restore` and `psql`
from PostgreSQL 18.6 or later in the 18 series. CLI installations using majors
14/15/17/18 need at least 14.24/15.19/17.11/18.6 respectively. Unsupported or
prerelease clients are rejected before any restore SQL runs (CVE-2025-8714,
CVE-2026-18408).

---

## Tax module

Tax-book activation is optional: set `PARKRR_TAX_WRITES_ENABLED=true` and restart
the application (recreate the container to apply changed environment variables).
Use the same setting on every app replica. Activation does not book anything,
issue invoices, import annual corrections, or recalculate agreed prices.
Returning to `false` blocks further tax changes, but preserves existing expenses,
depreciation, assignments and closed-year locks. Those locks continue protecting
ordinary payment changes; unlocking requires explicit tax-write activation.
The normal booking/payment workflow does not require using the tax module.
E1b remains a preview, not a verified tax filing. See the
[operator handbook](betreiber-handbuch.md#steuerbereich-zuerst-nur-lesen-später-aktivieren).

The optional 2025/2026 tax-review workbench compares explicitly supplied turnover
and individual income/expense year-boundary scenarios. It works in read-only
mode, never stores its input or changes ledger totals, and can download a local
JSON draft. A source/reviewer label is not professional verification. There is
no draft import or automatic adoption into the tax book.

A separate annual-value import preview accepts bounded UTF-8 JSON files for
2025/2026 with explicit object, source and reviewer labels. It validates exact
signed correction amounts and non-negative external depreciation, rejects
ambiguous/duplicate fields and IDs within the file, and shows totals separately.
It does not verify provenance or match existing entries, persist imports, change
tax totals or provide complete E1b mapping. Admin and CSRF protection still apply
in read-only mode; repeat previews are stateless. The downloadable example is
synthetic. See the handbook's import-preview section for the file contract.

Tax ZIP exports materialize all database content in one read-only snapshot,
including receipt bytes, then release the database connection before streaming.
Receipts use a private temporary file, removed on completion or failure. The
hardened deployment has a 32 MiB `/tmp`; the default 24 MiB receipt limit leaves
headroom, but concurrent exports can still exhaust it and fail without changing
data. Provision a private volume and set `TMPDIR` before increasing the limit.

Existing automatically recorded flat-rate/recurring period receipts now block
destructive reset/replacement/source deletion with HTTP 409. New individual
period payments remain possible; a full reversal/rebooking workflow is pending
a reviewed schema change. Tariff edits likewise reject unresolved legacy price
dependencies instead of silently changing existing booking amounts. See the
operator handbook before upgrading.

---

## Passkeys (WebAuthn)

Passwordless, phishing-resistant sign-in via fingerprint/face recognition. Enabled
as soon as `PARKRR_WEBAUTHN_RP_ID` is set (requires HTTPS, e.g. via your proxy —
`http://localhost` also works, as browsers treat it as a secure context):

```env
PARKRR_WEBAUTHN_RP_ID=parkrr.example.com
PARKRR_WEBAUTHN_ORIGINS=https://parkrr.example.com
```

- **Enroll:** **Settings → Passkeys → "+ Passkey hinzufügen"** (after a normal login).
- **Sign in:** the **"Mit Passkey anmelden"** button on the login screen —
  usernameless (the passkey carries your account handle).
- Password + TOTP + recovery codes remain as the fallback / recovery path.
- The server stores only **public keys** — no secret material; the private key
  never leaves the device. A passkey is itself MFA, so TOTP is **not** additionally
  requested on a passkey login.
- A clone warning (the authenticator's sign counter did not advance) is audited.
  With `PARKRR_WEBAUTHN_SUSPEND_ON_CLONE=true` the affected passkey is also
  deleted and must be enrolled again.

> **Where do I configure passkeys?** It's a server-side switch: passkeys are off
> until `PARKRR_WEBAUTHN_RP_ID` is set. Once it is, the **Passkeys** card appears
> in Settings and the passkey button appears on the login screen. Both must match
> the address you open Parkrr at: for `https://parkrr.example.com`, set
> `PARKRR_WEBAUTHN_RP_ID=parkrr.example.com` (the host name only) and
> `PARKRR_WEBAUTHN_ORIGINS=https://parkrr.example.com` (the full origin).

---

## Health, readiness and metrics

| Endpoint | Purpose | Auth |
|----------|---------|------|
| `GET /healthz` | liveness (process up, version) | open |
| `GET /readyz` | readiness (DB reachable) — `503` if not | open |
| `GET /metrics` | Prometheus (request count/latency, DB pool) | `PARKRR_METRICS_TOKEN` (Bearer), if set |

The container ships a `HEALTHCHECK` (`parkrr healthcheck`, self-probing — the
image ships no curl/wget). The **audit log is append-only** (a DB
trigger blocks UPDATE/DELETE); only the retention job
(`PARKRR_AUDIT_RETENTION_DAYS` / `PARKRR_AUDIT_RETENTION_SHORT_DAYS`) may remove
old entries. The two windows are independent: setting the long one to `0` keeps
the change trail forever but does **not** stop the short tier from ageing out
login/logout noise — set both to `0` to disable retention completely.

**Example alerts and dashboard.** `ops/prometheus-alerts.yml` ships starter rules
for Prometheus (reachability, 5xx rate, p95 latency, DB pool saturation, restart
loop), and `ops/grafana-dashboard.json` is an importable Grafana dashboard over
the same metrics. Both are cut to the `parkrr_*` metrics the app actually exports;
the thresholds are starting values to tune in operation.

---

## Running behind a reverse proxy

Parkrr uses only **relative paths** and listens on `:8080` — it runs behind a
reverse proxy (Nginx Proxy Manager, Traefik, Caddy …) on its own (sub)domain
without changes. TLS is terminated at the proxy.

**1. Adjust `.env`:**

```env
PARKRR_TRUSTED_PROXY=true                       # trust X-Forwarded-For/-Proto (behind a proxy only!)
PARKRR_TRUSTED_PROXY_CIDRS=172.16.0.0/12        # required when the above is true: the proxy's IP range(s)
PARKRR_SECURE_COOKIES=true                      # default; correct behind TLS/proxy (use false only for plain-HTTP dev)
```

With `PARKRR_TRUSTED_PROXY=true`, Parkrr uses the real client IP from
`X-Forwarded-For`/`X-Real-IP` (for logs, rate limiting, audit) and detects HTTPS
via `X-Forwarded-Proto` (→ `Secure` cookies + HSTS). `X-Forwarded-*` headers are
honoured **only** from a peer inside `PARKRR_TRUSTED_PROXY_CIDRS`, so this
allowlist is **required** whenever the trusted-proxy switch is on — the app
**refuses to start** without it (otherwise any direct client could spoof its own
IP). Set it to your proxy's address range (e.g. the Docker bridge subnet). **Without**
a proxy, keep `PARKRR_TRUSTED_PROXY=false`.

**2. Nginx Proxy Manager — Proxy Host:**

- **Scheme** `http` · **Forward Hostname** `parkrr-app` (on a shared Docker network)
  or the host IP · **Forward Port** `8080` · **Websockets** not needed
- **SSL** tab: Let's Encrypt certificate, enable *Force SSL* + *HTTP/2*.
  NPM sets `X-Forwarded-Proto`/`X-Forwarded-For` automatically.

For direct access on the Docker network, put both containers on the same network
and remove the `ports:` block of the `app` service in `docker-compose.yml`.

**3. Generic Nginx example:**

```nginx
server {
    listen 443 ssl http2;
    server_name parkrr.example.com;
    # ssl_certificate ...;  ssl_certificate_key ...;

    client_max_body_size 10m;   # photo uploads (up to 8 MB)

    location / {
        proxy_pass         http://parkrr-app:8080;
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
    }
}
```

With `PARKRR_BROWSER_RESTORE=true`, a restore uploads the backup archive through
this proxy, up to 1 GiB. Raise `client_max_body_size` to at least `1025m` (or
accept larger bodies for the restore request), or the proxy rejects bigger
archives with HTTP 413 before they reach Parkrr.

---

## Rootless and hardened deployment

Parkrr runs cleanly under a **rootless engine** (rootless Docker or Podman). It
needs no privileged features, no host networking, and no bind mounts: the app
image already runs as a **non-root** user (the `parkrr` user, uid 10001),
photos live in the database, and the DB uses a **named volume**. The published
port (`${PARKRR_HTTP_PORT:-8080}:8080`) is ≥ 1024, so no extra capability is
required to bind it.

**Rootless Docker (Ubuntu):**

```bash
sudo apt install -y uidmap dbus-user-session
dockerd-rootless-setuptool.sh install      # run as your non-root user
loginctl enable-linger "$USER"             # keep containers up after logout
export DOCKER_HOST=unix://$XDG_RUNTIME_DIR/docker.sock
docker compose up -d                        # compose file is unchanged
```

**Podman (rootless by default):** `podman compose up -d` — no daemon, no setup tool.

**Portainer:** point the endpoint at the rootless socket
(`/run/user/<uid>/docker.sock`) instead of `/var/run/docker.sock`, then deploy
Parkrr as a **Stack** (set the env vars in the Stack UI instead of `.env`).

> **Migrating existing data:** a rootless engine uses a different data root
> (`~/.local/share/docker`), so a previous rootful `parkrr-db-data` volume is not
> visible. Stop the app and all other writers first and keep them stopped until
> the new stack takes over, then migrate with `pg_dump` from the old stack and
> restore into the new one (don't copy the volume directory — the UID mapping
> differs). If the source has extra roles or tablespaces, carry the globals over
> and check ownership and grants as in
> [Updating an existing database](#updating-an-existing-database).

### Extra hardening overlay

`docker-compose.hardened.yml` adds `no-new-privileges`, capability dropping, a
read-only app rootfs and resource limits. Apply it on top of either base file
(works rootful **and** rootless):

```bash
docker compose -f docker-compose.yml      -f docker-compose.hardened.yml up -d
docker compose -f docker-compose.ghcr.yml -f docker-compose.hardened.yml up -d
```

The app is locked down hard (read-only rootfs, `cap_drop: ALL`); Postgres is
hardened more conservatively (it keeps the few capabilities its entrypoint needs).

---

## Prebuilt image from GHCR

`docker-publish.yml` publishes a multi-arch image to `ghcr.io/<owner>/parkrr` on
every push to `main` (and for `v*` tags). Start without a local build:

```bash
cp .env.example .env   # set the required values (admin password, session secret …)
docker compose -f docker-compose.ghcr.yml up -d
# pin a version instead of latest:  PARKRR_TAG=1.2 docker compose -f docker-compose.ghcr.yml up -d
# pin immutable image content (replace <digest> with the published SHA256):
# PARKRR_TAG='1.2@sha256:<digest>' docker compose -f docker-compose.ghcr.yml up -d
```

## Deploy with Portainer

Portainer's stack env vars are used for `${VAR}` **substitution** in the compose
(exactly like a `.env` file). Parkrr's `environment:` block forwards **every**
`PARKRR_*` variable, so pasting your `.env` populates the container.

1. **Stacks → Add stack →** *Web editor*.
2. Paste the contents of **`docker-compose.ghcr.yml`** (image-based — Portainer
   pulls `ghcr.io/d0linger/parkrr`, no build needed).
3. Below the editor → **Environment variables → Advanced mode** → paste your
   whole **`.env`** (based on `.env.example`; every line is a clean `KEY=value`).
   At minimum set `PARKRR_ADMIN_PASSWORD`, `PARKRR_SESSION_SECRET` (≥32 chars)
   and `PARKRR_DB_PASSWORD` — deployment fails fast if any of the three are missing.
4. **Deploy the stack**, then open `http://<host>:${PARKRR_HTTP_PORT}` (default 8080).

Notes:
- **Passkeys** need HTTPS + a matching domain — set `PARKRR_WEBAUTHN_RP_ID` to the
  host name and `PARKRR_WEBAUTHN_ORIGINS` to the full origin you reach Parkrr at
  (via your proxy); see [Passkeys](#passkeys-webauthn).
- Behind a reverse proxy, set `PARKRR_TRUSTED_PROXY=true` **and**
  `PARKRR_TRUSTED_PROXY_CIDRS` to the proxy's address range; the app refuses to
  start with the first alone (see [Running behind a reverse proxy](#running-behind-a-reverse-proxy)).
- Portainer's single-file editor can't apply the `-f` hardening overlay; to
  harden a Portainer stack, paste the `app`/`db` keys from
  `docker-compose.hardened.yml` into the corresponding services in the editor.
