<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-dark.svg">
    <img src="assets/readme/hero-light.svg" width="100%" alt="Parkrr: vehicle storage from the hall plan to the invoice. Beside it, the to-scale hall planner with a caravan, a motorhome, a reserved boat spot and a car; the motorhome passes the fit check under a 3.20 m door.">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/d0linger/Parkrr/actions/workflows/ci.yml"><img src="https://github.com/d0linger/Parkrr/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/d0linger/Parkrr/actions/workflows/golangci-lint.yml"><img src="https://github.com/d0linger/Parkrr/actions/workflows/golangci-lint.yml/badge.svg" alt="golangci-lint"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2FB3A8.svg" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/Go-1.26+-00ADD8?logo=go&logoColor=white" alt="Go 1.26+">
  <img src="https://img.shields.io/badge/PostgreSQL-18-336791?logo=postgresql&logoColor=white" alt="PostgreSQL 18">
  <img src="https://img.shields.io/badge/PWA-installable-0F7A73" alt="PWA, installable">
</p>

**Parkrr** runs a small vehicle-storage business: winter storage, caravan and
motorhome parking, boat storage. It keeps track of who stores which vehicle on
which spot, moves each vehicle through reservation, storage and collection,
records the handover, and turns the stay into day-accurate costs, invoices and
payments. It is a self-hosted, mobile-first PWA written in Go, backed by
PostgreSQL and shipped with Docker.

> The operator interface is German; the customer portal also speaks English.
> All frontend assets (CSS, JS, icons, fonts, charts) are served locally: no CDN,
> no tracking, no cloud.

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/season-dark.svg">
    <img src="assets/readme/season-light.svg" width="100%" alt="The vehicle status slider: reserved, stored, collected, with an arrow back to reserved for storing the same vehicle again next season.">
  </picture>
</p>

Every vehicle carries two one-tap sliders: its storage status
(*reserved · stored · collected*) and an operational paid flag (*open · paid*).
Collecting a vehicle sets its end date; **Store again** duplicates it with type,
plate, price and photos for the next season, and a **season change** does that
for every vehicle collected in the last twelve months in one go.

**Costs are prorated to the calendar.** The effective price is the vehicle's
special price, otherwise the tariff price for the chosen billing mode. Accrued
costs run from the start date to the collection date (or today), measured
against the actual length of each calendar month or year:

- a month or year that lies fully inside the range costs **exactly** the monthly
  or yearly price;
- a partial month or year costs `price × days in range / days in that month or year`.

So a full calendar year costs exactly the yearly price (500 €, not the 499.66 €
an average 365.25-day year would give), and only genuinely partial periods are
pro rata. The maths runs in **integer cents**, so summing many periods never
drifts. Monthly and yearly tariff prices can optionally be **coupled**
(year = month × 12). Open balance = accrued rent + extra charges − paid.

**Invoices cover completed periods only.** The current period is deliberately
deferred. Issued invoices are immutable (Austrian BAO); corrections are
cancellations that name the cancelled number, never silent edits.

## What's inside

**People and vehicles**

- Several vehicles per person, deep-linkable detail pages with balance, charts and one timeline of everything that happened.
- Duplicate hints on exact matches of name, e-mail, phone or plate.
- Bulk actions: mark several vehicles collected or cancel them together.
- **Short absences:** a stored vehicle can leave for a few weeks. The spot is held or released, rent and bound charges pause to the day, and nothing switches back to full rent on its own.
- Photos validated and re-encoded on upload (EXIF/GPS stripped) with a cover image, plus PDF/JPEG/PNG attachments per person and vehicle.
- Handover protocols on check-in and collection with condition photos, a damage list, a drawn signature, reusable templates and a PDF.
- Printable QR labels per vehicle and label sheets per hall.
- CSV import of people and vehicles with a template and per-row errors, and hints for data the hall will need later (dimensions, plate, power).

**Hall planner**

- A to-scale floor plan per hall, structured as garages → halls → spots. Draw walls, mark exclusion zones, and import a **DXF or image** as a calibrated underlay.
- Place and rotate each vehicle by drag or tap, with live fit checks: footprint inside the hall, height ≤ door, weight ≤ floor load. Invalid positions are never saved.
- **Suggest a spot** ranks up to four valid spots by power supply, pickup date and dense packing, starting with last season's spot. **Auto-arrange** packs the hall and checks that every vehicle can still drive out.
- Area utilisation (used m² of usable area), a measuring tool, spot occupancy history, and export as PNG, PDF, SVG or DXF.
- Default dimensions per tariff, so an unmeasured vehicle still gets a sensible first fit check.

**Billing and payments**

- Central tariffs with per-vehicle special prices, a per-person flat rate covering several vehicles, and one-off or recurring charges from a service catalogue.
- **Index-linked rents:** enter consumer-price-index values, set a base month and threshold per tariff, preview old → new per vehicle, and apply from the next period, never retroactively.
- Period invoices with PDF (embedded Unicode font) and an EPC payment QR code, an invoice list with open/overdue/paid filters, and an optional scheduled invoice run that never bills a period twice.
- Payments auto-allocated across open items, with remaining credit carried forward and reversals that reopen exactly what they covered.
- **Bank statement import** (camt.053): booked credits only, never imported twice, and a suggested match by invoice number or by amount and name. Nothing is booked until you assign it.
- **Deposits** in their own account: received and refunded deposits are not revenue until withheld.
- A dunning ladder (reminder → 1st → final notice), an open-items PDF and CSV exports, plus a mail queue with retries for invoices, automatic reminders and contract-end notices.
- **Storage contract:** a versioned template with placeholders, rendered as a PDF and accepted by the customer in the portal.

**Customer portal**

- A per-person magic link, no account needed: balance, vehicles, invoice PDFs and payment QR codes, in German or English.
- Customers submit contact changes, pickup requests, extensions and short absences. Pickups can be booked in weekly time slots. The operator accepts requests with one click, and the portal never writes to master data.
- A waitlist for prospects without a free spot, deleted after twelve months.

**Running the business**

- Dashboard with key figures, a monthly revenue chart with forecast and extra charges, contracts ending soon and today's work in the hall.
- Person and vehicle pages that show how a balance is made up (open invoices, not yet invoiced rest) and the rent per month; on wide screens the list stays beside the open record.
- A calendar of pickups, storage starts, due invoices and pickup requests, a weekly list as PDF, and a calendar subscription without names or amounts.
- Service tasks during storage (battery, tyre pressure, airing) by interval; ticking one off can book a charge. A key book records keys, remotes and cards, never codes.
- Statistics and charts (revenue per month, status distribution, paid/open, cost per person), all drawn locally as SVG.
- An installable PWA with light and dark themes and an offline-capable app shell.
- Fuzzy command-palette search across people, vehicles, invoices, garages, halls, tariffs and services, with German stemming, accent folding and typo tolerance.
- An optional, read-only-by-default **Austrian tax year**: cash-basis income, immutable expenses with receipts, depreciation, E1b previews and an adviser ZIP. See the [tax module](docs/operations.md#tax-module).
- The [operator handbook](docs/betreiber-handbuch.md) (German) is built into the app under *Help*, alongside an admin readiness checklist.

## Quick start

Requirements: Docker with Compose 2.23.1 or later.

```bash
git clone https://github.com/d0linger/Parkrr.git
cd Parkrr

# 1. Configuration
cp .env.example .env
#   set at least, in .env:
#   - PARKRR_ADMIN_PASSWORD
#   - PARKRR_SESSION_SECRET   (e.g.:  openssl rand -base64 48)
#   - PARKRR_DB_PASSWORD
#   - PARKRR_DB_OWNER_PASSWORD
#   - PARKRR_DB_BOOTSTRAP_PASSWORD

# 2. Start
docker compose up -d --build

# 3. Open:  http://localhost:8080
#    Sign in with PARKRR_ADMIN_USERNAME / PARKRR_ADMIN_PASSWORD
```

Schema migrations run automatically at startup on PostgreSQL 18 Alpine.

- **Upgrading from PostgreSQL 16?** Follow the
  [database upgrade steps](docs/operations.md#updating-an-existing-database) first.
- **Prebuilt image:** `docker compose -f docker-compose.ghcr.yml up -d` pulls the
  multi-arch image from GHCR, and you can pin a tag or digest. See
  [prebuilt image](docs/operations.md#prebuilt-image-from-ghcr) and
  [Portainer](docs/operations.md#deploy-with-portainer).
- **Demo data:** `parkrr seed-demo` fills a fresh database with recognisable demo
  records (prefixed "Demo:"). It is idempotent and refuses to run once real people exist.

## Configuration

| Required | Purpose |
| --- | --- |
| `PARKRR_ADMIN_PASSWORD` | Bootstrap admin password, 8–72 bytes; public placeholders are rejected |
| `PARKRR_SESSION_SECRET` | At least 32 bytes; public placeholders are rejected |
| `PARKRR_DB_PASSWORD` | Request role password (Compose) |
| `PARKRR_DB_OWNER_PASSWORD` | Separate migration and restore owner password (Compose) |
| `PARKRR_DB_BOOTSTRAP_PASSWORD` | Separate PostgreSQL cluster administrator password (Compose) |

The admin account is created from the environment on first start. On later
starts the environment re-applies the admin's e-mail and role but leaves a
password changed in the app alone. `PARKRR_ADMIN_PASSWORD_FORCE=true` re-applies
the environment password, signs out every session of that account and lifts a
lock on it: the documented way back in if every admin was locked out.

Because a restart always restores admin rights to `PARKRR_ADMIN_USERNAME` (and
re-creates the account if it was renamed or deleted), the app refuses to demote,
rename or delete that account. Don't hand it to someone who may later lose admin
rights: lock it in the app (a lock survives restarts). Changing
`PARKRR_ADMIN_USERNAME` alone does not remove the old account's access: it stays
an enabled admin with its sessions, only no longer protected. Demote, lock or
delete it in the app right after the restart.
After changing its password in the app, also update `PARKRR_ADMIN_PASSWORD`, so a
later `PARKRR_ADMIN_PASSWORD_FORCE=true` doesn't bring back an old password.

<details>
<summary><b>Core settings</b></summary>

| Variable | Description | Default |
| --- | --- | --- |
| `PARKRR_LISTEN_ADDR` | HTTP listen address | `:8080` |
| `PARKRR_HTTP_PORT` | published host port (compose) | `8080` |
| `PARKRR_HTTP_BIND` | host address the port is published on (compose), e.g. `127.0.0.1` behind a reverse proxy on the shared Docker network; empty = all interfaces | – |
| `PARKRR_DATABASE_URL` | full Postgres URL (overrides the discrete values) | – |
| `PARKRR_DB_HOST` / `PARKRR_DB_PORT` | DB host / port | `db` / `5432` |
| `PARKRR_DB_USER` / `PARKRR_DB_NAME` | DB user / database name | `parkrr` |
| `PARKRR_DB_PASSWORD` | **required** (compose); database password | - |
| `PARKRR_DB_SSLMODE` | `disable` for bundled internal DB; use `verify-full` and a trusted CA for an external database | `disable` |
| `PARKRR_ADMIN_USERNAME` | admin username | `admin` |
| `PARKRR_ADMIN_EMAIL` | admin email | `admin@example.com` |
| `PARKRR_ADMIN_PASSWORD` | **required**; 8-72 bytes when applied; public placeholders rejected | - |
| `PARKRR_ADMIN_PASSWORD_FORCE` | re-apply the ENV password on this start, revoke that account's sessions and lift its lock (emergency exit; set back afterwards) | `false` |
| `PARKRR_SESSION_SECRET` | **required**; at least 32 bytes; public placeholders rejected | - |
| `PARKRR_SESSION_MAX_AGE` | session lifetime / inactivity window (sec.) | `604800` (7 days) |
| `PARKRR_SESSION_SLIDING` | extend the session on activity (re-login only after inactivity) | `false` |
| `PARKRR_SESSION_ABSOLUTE_MAX_AGE` | hard cap on session lifetime (sec., when sliding) | `7776000` (90 days) |
| `PARKRR_WEBAUTHN_RP_ID` | enable passkeys: registrable domain (no scheme/port) | – (off) |
| `PARKRR_WEBAUTHN_RP_NAME` | display name shown by the authenticator | `Parkrr` |
| `PARKRR_WEBAUTHN_ORIGINS` | allowed origins, e.g. `https://parkrr.example.com` | – |
| `PARKRR_WEBAUTHN_SUSPEND_ON_CLONE` | delete a passkey whose sign counter did not advance (clone warning), forcing re-enrolment; off = audit the warning only | `false` |
| `PARKRR_SECURE_COOKIES` | `Secure` flag on cookies (secure-by-default; `false` only for plain-HTTP dev on non-`localhost`) | `true` |
| `PARKRR_TRUSTED_PROXY` | behind a reverse proxy: trust `X-Forwarded-*` | `false` |
| `PARKRR_TRUSTED_PROXY_CIDRS` | **required when `PARKRR_TRUSTED_PROXY=true`** — comma-separated proxy IP range(s); `X-Forwarded-*` is honoured only from these peers (startup fails if trusted-proxy is on and this is empty) | – |
| `PARKRR_PUBLIC_BASE_URL` | external base URL (self-service portal links, email) | – |
| `PARKRR_RATE_LIMIT_PER_MIN` | general per-IP request budget/minute (`0` = off) | `600` |
| `PARKRR_AUDIT_RETENTION_DAYS` | long window: prune audit entries older than N days (`0` = disables **this** window only). Records of account (`invoice`, `payment`, `billing`, `flatrate`, `recurring_charge`) are never pruned at any age | `2555` (7 y, BAO §132) |
| `PARKRR_AUDIT_RETENTION_SHORT_DAYS` | short window for auth/ops noise only (`login`, `logout`, `backup`, `remind`, `import`); `0` disables the short tier | `365` |
| `PARKRR_METRICS_TOKEN` | Bearer token for `/metrics`, at least 32 bytes (startup refuses a shorter one). Empty = `/metrics` is disabled — unless `PARKRR_METRICS_REQUIRE_AUTH=false`, then it is open to everyone who can reach the app | – |
| `PARKRR_METRICS_REQUIRE_AUTH` | with no token set, disable `/metrics` instead of serving it openly. Set `false` only when the app port is reachable by Prometheus alone (no published port, proxy or tunnel) | `true` |
| `PARKRR_CHECK_BREACHED_PASSWORDS` | check new passwords against the HIBP range API (fail-open) | `true` |
| `PARKRR_CHECK_BREACHED_BOOTSTRAP_PASSWORDS` | explicit opt-in for HIBP when creating or force-resetting the ENV admin password; also requires the preceding switch; sends a five-character SHA-1 prefix; ordinary restarts do no lookup | `false` |
| `PARKRR_BREACH_CHECK_FAIL_CLOSED` | reject a new password if the HIBP check itself fails (instead of the default fail-open) | `false` |
| `PARKRR_LOG_FORMAT` / `PARKRR_LOG_LEVEL` | `json`\|`text` / `debug`..`error` | `json` / `info` |

</details>

<details>
<summary><b>Backups, e-mail and optional features</b> (each stays off until its key variable is set)</summary>

| Variable | Description | Default |
| --- | --- | --- |
| `PARKRR_BACKUP_KEY` | passphrase enabling scheduled **encrypted** DB backups (AES-256-GCM); empty = backups off | – |
| `PARKRR_BACKUP_DIR` | directory for local dumps (a mounted volume). Backup, S3 and restore temp files go to its `.tmp/` subfolder; keep about 2× the archive size free there. Set it to a writable volume even for S3-only setups | `/backups` (compose) |
| `PARKRR_BROWSER_RESTORE` | opt in to coordinated browser restore; drains all replicas, restores under an exclusive DB lease, migrates, verifies, and revokes sessions | `false` |
| `PARKRR_S3_ENDPOINT` / `PARKRR_S3_REGION` | off-site target: S3-compatible endpoint / region | – |
| `PARKRR_S3_BUCKET` / `PARKRR_S3_PREFIX` | bucket and key prefix for uploaded backups | – |
| `PARKRR_S3_ACCESS_KEY` / `PARKRR_S3_SECRET_KEY` | S3 credentials | – |
| `PARKRR_S3_USE_SSL` | use TLS to the S3 endpoint | `true` |
| `PARKRR_SMTP_HOST` / `PARKRR_SMTP_PORT` | SMTP server for payment reminders & portal links; empty = email off | – / `587` |
| `PARKRR_SMTP_USERNAME` / `PARKRR_SMTP_PASSWORD` | SMTP credentials | – |
| `PARKRR_SMTP_FROM` / `PARKRR_SMTP_FROM_NAME` | envelope/display sender | – |
| `PARKRR_SMTP_TLS` | `starttls` \| `tls` \| `none` | `starttls` |
| `PARKRR_ALERT_EMAIL` | recipients for operational alerts (failed scheduled backup); comma/space separated, empty = off | – |
| `PARKRR_TIMEZONE` | business time zone (IANA name, e.g. `Europe/Vienna`) deciding what "today" and "this month" mean; empty = container zone | – |
| `PARKRR_REQUIRE_2FA` | require verified TOTP/recovery-code or passkey proof for each session; unenrolled accounts can only reach setup, and existing unverified sessions must sign in again | `false` |
| `PARKRR_PASSKEY_ONLY` | disable password login entirely (passkey sign-in only); requires `PARKRR_WEBAUTHN_RP_ID` | `false` |
| `PARKRR_AUTO_INVOICE_CRON` | 5-field cron for the automatic invoice run (e.g. `0 6 1 * *`); empty = off; uses the same path as the manual button, billed periods are never invoiced twice | – |
| `PARKRR_TAX_WRITES_ENABLED` | allow manual tax-book changes, receipt uploads, tax settings, payment tax metadata and year locking/unlocking; `false` keeps tax reports, simulations, receipts and exports read-only | `false` |
| `PARKRR_TAX_EXPORT_MAX_RECEIPT_MB` | total uncompressed receipt bytes staged per tax ZIP export, integer 1–1024; a larger value requires sufficient private `TMPDIR` capacity | `24` |

Restore needs patched PostgreSQL clients; see
[updating an existing database](docs/operations.md#updating-an-existing-database).

</details>

Mail automation (automatic reminders, invoice mails, contract-end notices) is
switched on in the app under the invoice settings, and every switch is off by
default.

## Operating Parkrr

| Task | Where |
| --- | --- |
| Back up, check and restore; install updates; daily routine | [Operator handbook](docs/betreiber-handbuch.md) (German) |
| Move an existing PostgreSQL 16 database to 18 | [Database upgrade](docs/operations.md#updating-an-existing-database) |
| Turn on passkeys | [Passkeys](docs/operations.md#passkeys-webauthn) |
| Activate the tax module | [Tax module](docs/operations.md#tax-module) |
| Put it behind Nginx Proxy Manager, Traefik or Caddy | [Reverse proxy](docs/operations.md#running-behind-a-reverse-proxy) |
| Run rootless or with the hardening overlay | [Hardened deployment](docs/operations.md#rootless-and-hardened-deployment) |
| Health endpoints, Prometheus alerts, Grafana | [Health and metrics](docs/operations.md#health-readiness-and-metrics) |

Health checks: `GET /healthz` (process up) and `GET /readyz` (database reachable,
`503` if not). The image runs as the non-root `parkrr` user (uid 10001) in a
minimal Alpine container.

## Roles and security

| Role | What it covers |
| --- | --- |
| **Admin** | everything, including users, the audit log, backups and the contract template |
| **Editor** (`editor`) | people, vehicles, charges, tariffs, services, invoices and floor plans; no user management or audit log |
| **Accounting** (`buchhaltung`) | reads everything, plus the tax area and exports; changes nothing |
| **Hall staff** (`hallendienst`) | places vehicles, handovers and photos, service tasks, the key book and returns from short absences; never sees amounts, which the server redacts |
| **Reader** (`reader`) | read only |

Permissions are checked by the server, and every route is tested for every role.
New users get the Editor role. The last admin who can still sign in cannot be
demoted, deleted or locked. Accounts are locked rather than deleted, so
authorship on invoices, payments and handovers survives.

- **Sign-in:** bcrypt passwords, session tokens stored as SHA-256 hashes, passkeys
  (WebAuthn, public keys only), TOTP with an encrypted secret and single-use
  recovery codes, and optional 2FA-required or passkey-only modes.
- **Sessions:** a password change rotates the session and signs out other
  devices, a new sign-in ends the session it replaces in that browser, optional
  sliding sessions, and per-device or everywhere sign-out. Admins can reset a
  user's 2FA on device loss. New passwords can be checked against HIBP.
- **Limits:** login lockout and a general per-IP throttle. The counters are
  in-memory and per instance, so with several replicas add a shared limit at the
  reverse proxy.
- **Requests:** double-submit CSRF tokens, role-based authorisation, and hardened
  headers (CSP, HSTS behind TLS, Permissions-Policy, COOP/CORP). Session cookies
  are `HttpOnly` and `SameSite`.
- **Uploads:** only genuine JPEG/PNG for photos, decoded and re-encoded with
  EXIF/GPS stripped. Attachments are checked by content and always downloaded.
- **Records:** an append-only audit log enforced by a database trigger, with a
  verifiable JSONL export chained with SHA-256 hashes. Structured logs carry a
  request ID and the signed-in user.
- **Privacy (GDPR):** a full data export per person (Art. 15) and anonymisation
  for people who cannot be deleted because their invoices must stay. Anonymising
  reaches signatures, portal requests, attachments and the mail log, while the
  invoices remain intact.

Please do **not** report vulnerabilities via public issues; see
[SECURITY.md](SECURITY.md).

## Architecture

```text
cmd/parkrr/          – entry point, admin bootstrap, logging, server lifecycle
internal/config/     – configuration from ENV
internal/database/   – pgx pool + embedded SQL migrations (advisory-locked)
internal/models/     – domain types + cost calculation (with tests)
internal/auth/       – bcrypt, sessions/CSRF, roles, 2FA (TOTP/AES-GCM),
                       passkeys (WebAuthn), rate limiting, HIBP
internal/backup/     – scheduled encrypted DB dumps, S3 off-site, verify/restore
internal/restorectl/ – coordinates browser-triggered restores across replicas
internal/mail/       – optional SMTP delivery for the mail queue
internal/help/       – the operator handbook embedded for in-app help
internal/handlers/   – JSON API (people, vehicles, planner, billing, payments,
                       portal, tax year, audit, backups …)
internal/server/     – routing, middleware (access log, rate limit, security
                       headers, metrics), health/readiness/metrics endpoints
web/static/          – PWA frontend (SPA, SVG charts, service worker, icons)
```

- **Backend:** Go standard library (`net/http`, method-based routing). Runtime
  dependencies are `pgx` (PostgreSQL), `golang.org/x/crypto` + `golang.org/x/sync`,
  `pquerna/otp` (TOTP), `go-webauthn` (passkeys), `go-pdf/fpdf` (PDFs),
  `boombuler/barcode` (payment and label QR codes), `minio-go` (S3 backups),
  `robfig/cron` (schedules) and the Prometheus client.
- **Frontend:** a vanilla-JS SPA with hash routing, native `<dialog>` modals, SVG
  charts and modern CSS. No framework, no build step.

## Development

Requirements: Go 1.26+ and a running PostgreSQL.

```bash
export PARKRR_DATABASE_URL="postgres://parkrr:parkrr@localhost:5432/parkrr?sslmode=disable"
export PARKRR_ADMIN_PASSWORD="dev-admin-pw"
export PARKRR_SESSION_SECRET="dev-session-secret-please-change"

go mod tidy
go run ./cmd/parkrr        # http://localhost:8080

# Optional: fill a FRESH database with recognisable demo data
# ("Demo:" prefix, idempotent; refuses once real people exist).
go run ./cmd/parkrr seed-demo
```

Quality gates:

```bash
go test ./...
go vet ./...
golangci-lint run          # linting
gosec ./...                # security
govulncheck ./...          # vulnerabilities
```

Database-backed integration tests run when `PARKRR_TEST_DATABASE_URL` is set and
skip otherwise. Optional accessibility checks live in `tests/a11y/`.

Screenshots, mockups and generated review reports stay local. They are not
distributed through Git or Docker build contexts; product icons and vehicle
artwork remain versioned. See the [local artifact policy](docs/local-artifacts.md)
for the checks and hook installation.

### CI / CD

| Workflow | Purpose |
| --- | --- |
| `ci.yml` | build, `go vet`, tests (race detector) + coverage gate, Docker build |
| `a11y.yml` | accessibility smoke tests (Playwright + axe-core) |
| `csp-guard.yml` | keeps inline styles out of the SPA so the strict CSP holds |
| `golangci-lint.yml` | static analysis / linting (golangci-lint v2) |
| `gosec.yml` | security scanner |
| `govulncheck.yml` | known vulnerabilities (also weekly) |
| `deadcode.yml` | dead / unreachable code (fails on findings) |
| `gitleaks.yml` | secret scanning of the git history (also weekly) |
| `docker-publish.yml` | multi-arch images (amd64 + arm64) to **GHCR**: scanned, signed, released after approval |
| `dependency-review.yml` | dependency review + module graph |

**Dependabot** keeps Go modules, GitHub Actions and Docker base images up to date.
The [changelog](CHANGELOG.md) (German) lists every user-visible change.

## Contributing and license

Contributions are welcome; please read [CONTRIBUTING.md](CONTRIBUTING.md). In
short: fork → branch → `go test ./... && golangci-lint run` green → pull request.

[MIT](LICENSE). Provided "as is", without warranty. For production, take care of
TLS, backups and updates yourself.
