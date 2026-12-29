# Operating Parkrr

Installation-level procedures moved out of the [README](../README.md): database
upgrades, the optional tax module, monitoring, reverse proxies, rootless and
hardened deployments, and prebuilt images. The German
[Betreiber-Handbuch](betreiber-handbuch.md) covers day-to-day operation: checking
and restoring backups, updates, the behaviour switches, the customer portal,
retention and troubleshooting.

- [Splitting database roles in place](#splitting-database-roles-in-place)
- [Updating an existing database (PostgreSQL 16 → 18)](#updating-an-existing-database)
- [Tax module](#tax-module)
- [Passkeys](#passkeys-webauthn)
- [Health, readiness and metrics](#health-readiness-and-metrics)
- [Running behind a reverse proxy](#running-behind-a-reverse-proxy)
- [Rootless and hardened deployment](#rootless-and-hardened-deployment)
- [Prebuilt image from GHCR](#prebuilt-image-from-ghcr)
- [Deploy with Portainer](#deploy-with-portainer)

---

## Database roles and upgrades

The bundled PostgreSQL 18 deployment requires Docker Compose 2.23.1 or later
for an inline initialization config. On a fresh volume, the database entrypoint
creates three roles with different passwords. `postgres` bootstraps the cluster,
`parkrr_owner` owns the Parkrr database and performs migrations and restores,
and `PARKRR_DB_USER` handles requests, background jobs and read-only dumps.
The request role receives schema usage, row DML and sequence access. These
grants apply to new objects created by the owner after migrations and restores.
The app receives the request and database-owner passwords. Only the database
container receives `PARKRR_DB_BOOTSTRAP_PASSWORD`. Restrict access to both containers.

Generate and store independent values for `PARKRR_DB_PASSWORD`,
`PARKRR_DB_OWNER_PASSWORD` and `PARKRR_DB_BOOTSTRAP_PASSWORD`. Retain the
existing session and backup secrets. The request role must differ from
`postgres` and `parkrr_owner`. For an external database, provision the roles
and equivalent grants there, set the request connection URI and configure the
maintenance login on the same database. Outside Compose, set
`PARKRR_REQUIRE_RESTRICTED_DB_ROLE=true` to enforce the same startup check.

**Existing volumes.** PostgreSQL runs the initialization SQL only for an empty
data directory. Recreating the old container alone cannot change database roles.
For a dedicated legacy installation, stage a separate target on an isolated
host with a fresh volume, matching encoding/locale and the new role configuration.
Start only its database. Freeze writes on the source for the final copy. Take a
verified logical dump of the application database, preserve the old volume,
Compose file and credentials, and restore the logical dump on the new target as
`parkrr_owner` with `pg_restore --exit-on-error --no-owner --no-acl`. A source
dump with cluster roles or ownership commands needs the separate major-version
procedure below. Do not replay old cluster grants into the newly split database.
Initialize extensions required by your installation before restore if necessary.
If the installation stays on the same host and PostgreSQL major version and runs
PostgreSQL 17 or later, [splitting the roles in place](#splitting-database-roles-in-place) needs no new
volume or container.

Start the app against the staged target. Confirm readiness, customer and invoice
counts, a synthetic billing flow and backup/restore on the rehearsal copy.
Check the request login with `SELECT current_user, rolsuper, rolcreatedb,
rolcreaterole FROM pg_roles WHERE rolname=current_user`, and verify it lacks
CREATE on public with `SELECT has_schema_privilege('public','CREATE')`.
All four privilege booleans should be false. It must also own no table or
function: `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON
n.oid=c.relnamespace WHERE n.nspname IN ('public','parkrr_control') AND
pg_has_role(current_user, c.relowner, 'MEMBER')` and `SELECT p.proname FROM
pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN
('public','parkrr_control') AND pg_has_role(current_user, p.proowner, 'MEMBER')`
both return no rows. The startup
check refuses an owning request role when `PARKRR_REQUIRE_RESTRICTED_DB_ROLE=true`,
and logs a warning when separate roles are configured without that flag. Move traffic only after validation.
Before users write to the new target, rollback means starting the retained old
deployment with its original volume and credentials. After new writes, keep
the new data and reconcile those transactions before any reversal.

**Image promotion.** A push to `main`, or a `v*` tag on `main`, builds both
images as candidates under tags no host follows. One job per image and
architecture scans the pushed digest and keeps its evidence for 30 days: the
package report, the Alpine version checks and, for the app, the binary
advisory report. A fixable HIGH or CRITICAL finding stops the run, unless an
entry in `.github/scan-exceptions.json` accepts exactly that advisory, package
and architecture until its date; accepted findings are logged and kept with the
evidence (`*-accepted.json`). Such an entry is a reviewed change with a reason
and an end date, for a fix that is not published yet for one architecture; once
the date passes the finding stops the run again, and promotion refuses to move
any tag of a run that relied on it (checked once before the first tag
moves, with an hour to spare). A malformed entry fails the scan. Promotion
reads the scan records of exactly the digests it moves from the run's
artifacts, which GitHub keeps for 30 days; re-running only the promotion
cannot recreate them, so after that re-run the scan jobs or start a new run.
If a promotion stops after the database tags moved but before the app tags,
retry it before the exception's date; afterwards renew the entry in a reviewed
change or release a new commit, and deploy a matching digest pair meanwhile.
It then signs the build provenance of the image and attests a
CycloneDX SBOM to each platform image. Tags move only after you approve the job
*Promote the verified digests* in the `release` environment (Actions → the run →
*Review deployments*). Until then `latest`, `main` and `db18-latest` stay on the
previous release. The job also waits for every other check on the commit.
Approve the newest run: a branch run reads `main` before it moves any tag, and
every run reads it again before it moves `latest` and `main` of both images. A
branch run whose commit is no longer the head of `main` stops at the first
check and moves nothing. If `main` moves on between the two checks, the run has
already published its `sha-` tags, which only name that commit, and stops
before `latest`. A `v*` tag run always publishes its version tags, but moves
`latest` only if the second check passes. The check is not atomic: if `main`
moves on just after it, the run still moves `latest` to its own commit, and the
newer run moves it forward once you approve that one. If an older run is still
waiting for review, reject it; the newest run's request follows. If the newest
run's promotion shows *cancelled*, an older run took its place in the queue:
start the workflow again on `main` (Actions → *Docker (GHCR multi-arch image)*
→ *Run workflow*). The app and database tags move in two registry operations.
If the job fails between them, re-run it after fixing the cause: it moves both
again. If `main` has moved on since, a re-run no longer moves `latest`;
approve the newest run on `main` instead, or start the workflow there, and it
moves both.
Database tags in the same repository use a `db18-` prefix. The run summary
lists `PARKRR_TAG` and `PARKRR_DB_TAG` with tag and digest from the same release.
Pin both. Check the provenance with
`gh attestation verify oci://ghcr.io/d0linger/parkrr@sha256:DIGEST --repo d0linger/Parkrr`.
For an SBOM, add `--predicate-type https://cyclonedx.org/bom` and use the
platform digest that `docker buildx imagetools inspect` lists. For local builds refresh the base packages
with `docker compose build --pull --no-cache app db`. On the Compose host run
`bash scripts/check-deployed-image.sh parkrr-app APP_REPO@sha256:DIGEST parkrr-db DB_REPO@sha256:DIGEST GIT_SHA`
with Docker and jq available. This compares both running digests and revisions,
then checks health and database readiness. Schedule a PostgreSQL major upgrade
separately. Changing a container image does not migrate a PostgreSQL data directory.

## Splitting database roles in place

Older installations created the database with `POSTGRES_USER` set to
`PARKRR_DB_USER`, so requests run as the cluster's bootstrap superuser. This
procedure moves such a dedicated installation to separate roles without a new
volume, container or host. It copies the database into a new database owned by
`parkrr_owner` in the same cluster, verifies the copy and swaps the names. The old
database stays as a reference copy until cleanup. Parkrr is offline for one dump
and restore, about a minute for a small database. The procedure needs PostgreSQL
17 or later. Move older clusters with the fresh-target route above or the
[major-version upgrade](#updating-an-existing-database) below.

The examples use `parkrr` for the existing bootstrap superuser, `parkrr_app` for the
new request login and `parkrr-db` for the database container. The request login
needs a new name, because the old one stays the superuser. Run the SQL as the
superuser with `docker exec -it -u postgres parkrr-db psql -U parkrr -d <database>`.
Connections over the container's local socket need no password. Update Parkrr
to the current release first and let it start once: it creates the control
tables and functions the later steps revoke rights on. Then take a current
backup.

1. **Create the logins** while Parkrr keeps running. Give each a new random
   password that differs from the superuser's. `\password` keeps the passwords out of
   command lines and shell history:

   ```sql
   -- database postgres
   CREATE ROLE parkrr_app LOGIN;
   CREATE ROLE parkrr_owner LOGIN;
   \password parkrr_app
   \password parkrr_owner
   ```

2. **Stop the app**, for example with `docker stop parkrr-app`. Then
   `SELECT count(*) FROM pg_stat_activity WHERE datname = 'parkrr'` must return 0.

3. **Dump the database** with
   `docker exec -u postgres parkrr-db sh -c 'rm -f /var/lib/postgresql/split-src.dump && umask 077 && pg_dump -U parkrr -d parkrr -Fc -f /var/lib/postgresql/split-src.dump'`.
   Unlike Parkrr's own backups, this dump includes the `parkrr_control` schema with the
   erasure ledger. It is not encrypted and holds every customer record, password
   hash and two-factor secret. `umask 077` makes it readable only by the database
   user. Without it, the file is world-readable, and on a bind mount any account on
   the host could read it. The `rm -f` removes a leftover dump first, because
   `pg_dump` would keep an existing file's permissions.

4. **Create the new database** with the source's encoding and locale. Read them
   with `SELECT datname, pg_encoding_to_char(encoding), datlocprovider, datcollate,
   datctype, datlocale, daticurules FROM pg_database WHERE datname LIKE 'parkrr%'`.
   The example
   below is for the libc provider (`datlocprovider` = `c`), the PostgreSQL image's
   default. For ICU (`i`), replace `LOCALE_PROVIDER libc` with `LOCALE_PROVIDER icu
   ICU_LOCALE '<datlocale>'` and, if set, add `ICU_RULES '<daticurules>'`. For the
   builtin provider (`b`), replace it with
   `LOCALE_PROVIDER builtin BUILTIN_LOCALE '<datlocale>'`. Run
   the query again after the `CREATE DATABASE`: apart from the name, the
   `parkrr_split` row must match the `parkrr` row. Then set the request login's
   default privileges in the new database:

   ```sql
   -- database postgres
   CREATE DATABASE parkrr_split OWNER parkrr_owner TEMPLATE template0
     ENCODING 'UTF8' LOCALE_PROVIDER libc LC_COLLATE 'en_US.utf8' LC_CTYPE 'en_US.utf8';
   -- database parkrr_split
   ALTER DEFAULT PRIVILEGES FOR ROLE parkrr_owner GRANT USAGE ON SCHEMAS TO parkrr_app;
   ALTER DEFAULT PRIVILEGES FOR ROLE parkrr_owner GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO parkrr_app;
   ALTER DEFAULT PRIVILEGES FOR ROLE parkrr_owner GRANT USAGE, SELECT ON SEQUENCES TO parkrr_app;
   GRANT USAGE ON SCHEMA public TO parkrr_app;
   ```

   Settings made with `ALTER DATABASE parkrr SET`, `ALTER ROLE … IN DATABASE
   parkrr SET` or `ALTER ROLE parkrr SET` are not part of the dump. Parkrr sets
   none, but list them in case someone added one, such as a custom `search_path`:

   ```sql
   -- database postgres
   SELECT coalesce(d.datname, '(all databases)'),
          CASE s.setrole WHEN 0 THEN '(all roles)' ELSE s.setrole::regrole::text END,
          s.setconfig
     FROM pg_db_role_setting s LEFT JOIN pg_database d ON d.oid = s.setdatabase
    WHERE d.datname LIKE 'parkrr%'
       OR (s.setdatabase = 0 AND s.setrole IN ('parkrr'::regrole, 'parkrr_app'::regrole))
    ORDER BY 1, 2;
   ```

   Apply each `parkrr` row to `parkrr_split` with `ALTER DATABASE parkrr_split SET …`
   or `ALTER ROLE … IN DATABASE parkrr_split SET …`. Settings for the login
   `parkrr`, for one database or all, usually belong to `parkrr_app` from now on:
   apply them with `ALTER ROLE parkrr_app SET …` or
   `ALTER ROLE parkrr_app IN DATABASE parkrr_split SET …`. Run the query again and
   check that every setting you need has its counterpart.

5. **Restore as the owner**, so that every object belongs to `parkrr_owner` and the
   default privileges apply:
   `docker exec -u postgres parkrr-db pg_restore -U parkrr_owner -d parkrr_split --no-owner --no-acl --exit-on-error --single-transaction /var/lib/postgresql/split-src.dump`.
   Parkrr repeats the following revocations at every start. Apply them now so the
   request login never holds these rights:

   ```sql
   -- database parkrr_split
   REVOKE ALL ON parkrr_control.restore_repairs FROM parkrr_app;
   REVOKE UPDATE, DELETE, TRUNCATE, TRIGGER ON parkrr_control.erasures FROM parkrr_app;
   REVOKE INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER ON public.schema_migrations FROM parkrr_app;
   REVOKE UPDATE, DELETE, TRUNCATE, TRIGGER ON public.audit_log FROM parkrr_app;
   REVOKE EXECUTE ON FUNCTION public.parkrr_prune_audit_batch(timestamptz, boolean) FROM PUBLIC;
   ```

6. **Verify the copy.** Run this in both `parkrr` and `parkrr_split`, for example with
   `psql -At -f`, and compare the outputs. They must be identical: one line per table
   with its row count and a content checksum, then the sequence positions.

   ```sql
   SELECT format('SELECT %L || ''|'' || count(*) || ''|'' || coalesce(md5(string_agg(md5(t::text), '''' ORDER BY md5(t::text))), ''-'') FROM %I.%I t',
                 n.nspname || '.' || c.relname, n.nspname, c.relname)
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r' AND n.nspname IN ('public', 'parkrr_control') ORDER BY 1
   \gexec
   SELECT sequencename || '|' || coalesce(last_value::text, 'null')
     FROM pg_sequences WHERE schemaname IN ('public', 'parkrr_control') ORDER BY 1;
   ```

   In `parkrr_split`, every table, function, type and the `parkrr_control` schema
   must belong to `parkrr_owner`, so this query must return 0. The member functions
   of trusted extensions such as `pg_trgm` and `unaccent` are the one exception and
   are left out. PostgreSQL creates them as the bootstrap superuser even when the
   owner installs the extension, and a fresh installation looks the same.

   ```sql
   SELECT count(*) FROM (
     SELECT relowner AS o FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public', 'parkrr_control')
     UNION ALL SELECT proowner FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname IN ('public', 'parkrr_control') AND NOT EXISTS (SELECT 1 FROM pg_depend d
            WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
     UNION ALL SELECT typowner FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname IN ('public', 'parkrr_control') AND NOT EXISTS (SELECT 1 FROM pg_depend d
            WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
     UNION ALL SELECT nspowner FROM pg_namespace WHERE nspname = 'parkrr_control'
     UNION ALL SELECT extowner FROM pg_extension WHERE extname <> 'plpgsql'
   ) x WHERE o <> 'parkrr_owner'::regrole;
   ```

   If either check fails, stop here: drop `parkrr_split`, delete `split-src.dump`
   and start the app again. Nothing has changed in `parkrr` yet.

7. **Swap the names.** Close every other session on either database first,
   including the verification sessions from step 6. Then rename both in one
   transaction from database `postgres`, so that a failure leaves both names
   unchanged. The `\set` line keeps a `.psqlrc` with `ON_ERROR_ROLLBACK` from
   committing the first rename when the second fails:

   ```sql
   -- database postgres
   \set ON_ERROR_ROLLBACK off
   BEGIN;
   ALTER DATABASE parkrr RENAME TO parkrr_presplit;
   ALTER DATABASE parkrr_split RENAME TO parkrr;
   COMMIT;
   ```

   If PostgreSQL reports that a database is being accessed by other users, the
   whole transaction rolls back. Find the session with
   `SELECT pid, datname, usename, application_name FROM pg_stat_activity WHERE
   datname IN ('parkrr', 'parkrr_split')`, close it and run the block again.

8. **Point the app at the new logins.** The app must receive `parkrr_app` as
   `PARKRR_DB_USER` with its password, `parkrr_owner` as `PARKRR_DB_OWNER_USER` with
   its password, and `PARKRR_REQUIRE_RESTRICTED_DB_ROLE=true`. Leave the database
   service on the bootstrap login: an existing volume ignores `POSTGRES_USER`, and
   its healthcheck still connects as that login. In the usual older Compose files
   both services read `PARKRR_DB_USER` and `PARKRR_DB_PASSWORD`, so give the app its
   own variables. Then only the database service receives the superuser password.
   With the mapping below, set `PARKRR_DB_REQUEST_USER=parkrr_app`,
   `PARKRR_DB_REQUEST_PASSWORD`, `PARKRR_DB_OWNER_USER=parkrr_owner` and
   `PARKRR_DB_OWNER_PASSWORD` in the environment file, and keep `PARKRR_DB_USER`
   and `PARKRR_DB_PASSWORD` for the database service:

   ```yaml
   app:
     environment:
       PARKRR_DB_USER: ${PARKRR_DB_REQUEST_USER:?set the request login}
       PARKRR_DB_PASSWORD: ${PARKRR_DB_REQUEST_PASSWORD:?set the request login password}
       PARKRR_DB_OWNER_USER: ${PARKRR_DB_OWNER_USER:?set the owner login}
       PARKRR_DB_OWNER_PASSWORD: ${PARKRR_DB_OWNER_PASSWORD:?set the owner login password}
       PARKRR_REQUIRE_RESTRICTED_DB_ROLE: "true"
   ```

   `PARKRR_DATABASE_URL` overrides `PARKRR_DB_USER` and `PARKRR_DB_PASSWORD`. If
   your installation sets it, put the request login and its password in that URL
   instead, or unset it and use the variables above. Otherwise the app keeps
   connecting as the superuser and the strict check stops it.

   Recreate the app container so it picks up the new environment, for example with
   `docker compose up -d app` or Portainer's *Update the stack*. `docker start`
   would bring back the stopped container with its old environment. The app
   refuses to start if the request login owns objects or has administrative
   rights. Run the two ownership queries from
   [Database roles and upgrades](#database-roles-and-upgrades) as `parkrr_app`, then
   create a backup in the Backup tab: backups run as the request login.

**Rollback.** If the app does not start or misbehaves with the new logins, put
the previous environment back and recreate the app container with it. The app
then connects as the superuser again, to the new database with all data written
since the switch. The superuser bypasses every permission, so nothing has to be
undone. If you already changed the superuser password as described below, put
the new password into that environment, in `PARKRR_DB_PASSWORD` or in
`PARKRR_DATABASE_URL` if that is set.

Do not swap the databases back. Step 6 proves the copy matches before the
switch. From step 8 on, the app and its background jobs write only to the new
database, so `parkrr_presplit` lacks those changes and still holds customers
erased since then. If data in the new database later turns out to be wrong,
handle it like any other data problem and restore a Parkrr backup. A restore
replaces everything written after that backup: write down what changed since
then and enter it again afterwards. Parkrr's restore re-applies erasures and
revokes sessions and outdated portal links, but it does not bring back ordinary
changes.

**Cleanup.** Once the new setup has proven itself and a regular Parkrr backup
has succeeded, drop `parkrr_presplit` and delete `split-src.dump`. These copies
hold personal data and secrets outside Parkrr's encrypted backups.

**Change the superuser password.** In these older installations the superuser's
password was the app's own `PARKRR_DB_PASSWORD`, sat in the app container's
environment and may still be the default `parkrr`. Until it changes, anyone who
compromises the app can still log in as superuser over the network and undo the
split. After the switch, set a new random password with `\password parkrr` and
store it only where the database service reads it. An existing volume ignores
`POSTGRES_PASSWORD`, so the stored value only keeps your records consistent.

## Updating an existing database

The database runs as PostgreSQL 18 Alpine on the Compose network. The database
volume mounts at `/var/lib/postgresql` and the image stores the cluster in
`/var/lib/postgresql/18/docker`. For a dedicated Parkrr database, follow the
[fresh-target role upgrade](#database-roles-and-upgrades) above using PostgreSQL
18 dump and restore tools. The new volume gets both the PostgreSQL 18 layout
and the restricted request role in one migration.

If the source cluster has other databases, custom roles or tablespaces to
preserve, migrate the whole cluster on an isolated host first.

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
5. Verify the restored cluster's data and privileges. This copy still has the
   source role memberships and object ownership. Before switching Parkrr to the
   new Compose configuration, move its application database to a separate
   [fresh target with the split roles](#database-roles-and-upgrades). For a
   shared cluster that must also host Parkrr, have its administrator provision
   a database with equivalent ownership and grants and restore the Parkrr dump
   there as the maintenance owner. Verify the request login, run billing and
   rehearse backup and restore on that target.
6. Point production at the verified Parkrr database. For a bundled database,
   mount its tested data volume at `/var/lib/postgresql` and declare the exact
   volume name with `external: true`, or use the tested bind-mount path. For a
   shared cluster, set the external connection URI and maintenance credentials.
   Keep the old storage and Compose definition for rollback.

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

### Customer records on upgraded installations

Customer exports and automated erasure use the recorded owner of each delivery or
vehicle event. Older mail logs can lack a delivery owner, and migration 076
assigned existing vehicle handovers and attachments to the vehicle's holder on
upgrade day. A later transfer can make that historical assignment unreliable.

When fulfilling a request that covers these dates, review the original delivery
or handover records privately. Establish who owned the item at the time before
releasing or erasing it. A shared email address or the vehicle's current holder
alone is insufficient evidence. Automatic customer workflows exclude ambiguous
material. For vehicle-linked handovers and attachments the cutoff is the recorded
time of migration 077, including the interval between migrations 076 and 077.
Attachments assigned directly to a person keep their recorded owner.

Anonymizing or deleting a customer removes their linked converted waitlist entries.
Reopening or cancelling a converted entry detaches it from that customer. That edit
must carry the entry's current version, so a form opened before the conversion gets
HTTP 409 instead of undoing it. Converting the reopened request creates a new customer.
Migration 093 permanently deletes unchanged converted entries linked to already
anonymized customers; back up the database before upgrading. It only detaches legacy
links on reopened requests and on entries edited after conversion, since their
applicant may have changed.
Operators can list their IDs with `SELECT id FROM waitlist WHERE ownership_review_required`
and verify the original conversion and subsequent edits before taking action. These
requests retain their existing twelve-month expiry. A shared email is insufficient
to establish ownership.

One customer ZIP export can run per app process. The archive is staged privately
on the configured backup volume (or in the system temp directory when no backup
directory is configured). Allow up to 512 MiB of free staging space. An export
can include up to 16,384 entries and 512 MiB of content. HTTP 429 means another
export is running. HTTP 507 means storage or an archive limit was reached.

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
PARKRR_TRUSTED_PROXY_CIDRS=172.18.0.5/32        # required when the above is true: the proxy's own address
PARKRR_HTTP_BIND=127.0.0.1                      # proxy on the shared Docker network: host port only on loopback
PARKRR_SECURE_COOKIES=true                      # default; correct behind TLS/proxy (use false only for plain-HTTP dev)
```

With `PARKRR_TRUSTED_PROXY=true`, Parkrr uses the real client IP from
`X-Forwarded-For`/`X-Real-IP` (for logs, rate limiting, audit) and detects HTTPS
via `X-Forwarded-Proto` (→ `Secure` cookies + HSTS). `X-Forwarded-*` headers are
honoured **only** from a peer inside `PARKRR_TRUSTED_PROXY_CIDRS`, so this
allowlist is **required** whenever the trusted-proxy switch is on — the app
**refuses to start** without it (otherwise any direct client could spoof its own
IP). Set it to your proxy's own address, as narrow as possible. A whole Docker
subnet also covers the Docker gateway, and a client that connects to the
published port directly can appear with that address: it could then forge
`X-Forwarded-For` and bypass every IP throttle. Docker assigns container
addresses dynamically, so give the proxy a fixed address on the shared network
(Compose: `networks: { <network>: { ipv4_address: 172.18.0.5 } }` on the proxy
service, with a subnet declared for that network). If the proxy's address ever
changes, update `PARKRR_TRUSTED_PROXY_CIDRS` to match and restart Parkrr: until
then forwarded client addresses are ignored (every user shares the proxy's
throttle), and a container that receives the old address is trusted instead.
When the proxy reaches Parkrr over the shared Docker network
(`parkrr-app:8080`), also set `PARKRR_HTTP_BIND=127.0.0.1`: the published host
port then listens on loopback only, so other machines cannot reach the
plain-HTTP port. It does not isolate the app on the host itself: local
processes can still use the loopback port, and every container on the shared
Docker network can still connect to `parkrr-app:8080` directly. Keep that
network to the proxy and Parkrr. Keep the default (all interfaces) only if the
proxy forwards to the host IP or clients use the app directly. **Without** a proxy, keep
`PARKRR_TRUSTED_PROXY=false`.

**2. Nginx Proxy Manager — Proxy Host:**

- **Scheme** `http` · **Forward Hostname** `parkrr-app` (on a shared Docker network)
  or the host IP · **Forward Port** `8080` · **Websockets** not needed
- **SSL** tab: Let's Encrypt certificate, enable *Force SSL* + *HTTP/2*.
  NPM sets `X-Forwarded-Proto`/`X-Forwarded-For` automatically.
- **Cache Assets** stays off. With it on, the proxy keeps scripts, styles and
  images for about half an hour under their address and ignores what Parkrr says
  about caching, errors included: one stored while an update swaps the container
  can keep a file the app needs away for that long. Parkrr sets its own cache
  headers, and the app keeps its files itself.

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

For workstation development over HTTP, set `PARKRR_HTTP_BIND=127.0.0.1`,
`PARKRR_HTTP_PORT=8099` and `PARKRR_SECURE_COOKIES=false` in the local Compose
environment. Check `docker compose port app 8080` after startup. It should report
`127.0.0.1:8099`. Use the hardened overlay below. An existing environment with the
older combined form `PARKRR_HTTP_PORT=127.0.0.1:8099` keeps working as long as
`PARKRR_HTTP_BIND` stays unset; set both variables only in the split form above
(both together would render `127.0.0.1:127.0.0.1:8099`, which Compose rejects).
For shared access, serve HTTPS through the trusted proxy and enable Secure cookies.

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

`docker-publish.yml` publishes a multi-arch image to `ghcr.io/<owner>/parkrr` for
every push to `main` (and for `v*` tags) once the release is approved, see
[image promotion](#database-roles-and-upgrades). A stack that follows `latest`
changes only after that approval. Start without a local build:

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
   and separate values for `PARKRR_DB_PASSWORD`, `PARKRR_DB_OWNER_PASSWORD`
   and `PARKRR_DB_BOOTSTRAP_PASSWORD`.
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
  `app` already has an `environment:` block: add the `GOMEMLIMIT` line to it. A
  second `environment:` key in the same service is not valid.
