# Parkrr monitoring (Prometheus + Grafana)

Parkrr already exports Prometheus metrics at `/metrics`. This folder adds a
drop-in monitoring stack: Prometheus to scrape them and Grafana with a
pre-provisioned datasource and the **Parkrr — Service Overview** dashboard.

## Metrics exposed by the app

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `parkrr_http_requests_total` | counter | `route`, `method`, `status` | requests, by matched route pattern (path IDs collapsed to `{id}`) |
| `parkrr_http_request_duration_seconds` | histogram | `route`, `method` | request latency (`_bucket`/`_sum`/`_count`) |
| `parkrr_db_pool_acquired_conns` | gauge | – | currently acquired DB connections |

## Run it

Before upgrading Grafana, stop it and back up its `grafana-data` volume so its
SQLite database is copied consistently. Grafana applies database migrations on
startup; restore that backup if a rollback is needed. See the
[Grafana backup guidance](https://grafana.com/docs/grafana/latest/administration/back-up-grafana/).

From the repository root, layer the monitoring compose file on top of the main one:

```sh
docker compose -f docker-compose.yml \
               -f deploy/monitoring/docker-compose.monitoring.yml up -d
```

- Grafana: http://localhost:3000 (new database: `GRAFANA_ADMIN_USER`, default
  `admin`, and the required `GRAFANA_ADMIN_PASSWORD`).
  The dashboard is under the **Parkrr** folder.
- Prometheus: http://localhost:9090

Both services join the app's `parkrr-net` network, so Prometheus scrapes the app
at `app:8080/metrics` — no host port required.

Override any of these before `up` if the defaults clash:
`PARKRR_GRAFANA_PORT` (3000), `PARKRR_PROMETHEUS_PORT` (9090),
`GRAFANA_ADMIN_USER`, `GRAFANA_ADMIN_PASSWORD`.

The Grafana admin settings initialize a new database only. With an existing
`grafana-data` volume, use its stored credentials; changing these environment
variables does not rename the account or rotate its password. Change a known
password in Grafana's user preferences. If the admin password is lost, follow the
[Grafana CLI reset procedure](https://grafana.com/docs/grafana/latest/administration/cli/#reset-admin-password)
against that existing database.

## Upgrading Prometheus 2.55 to 3

Stop Prometheus and back up its `prometheus-data` volume before upgrading.
Prometheus 3 can open the existing 2.55.1 data directory; no export or reset is
needed. Keep the backup if you need to roll back. Prometheus 3 data can only be
opened by Prometheus 2.55 or newer, so never downgrade the volume to an older
2.x release.

The supplied configuration uses no removed flags or experimental PromQL
functions. Parkrr's `/metrics` handler supplies a supported Content-Type, which
Prometheus 3 now requires. For additional scrape targets, verify their response
headers before upgrading rather than adding a global fallback protocol.

See the [upstream migration guide](https://prometheus.io/docs/prometheus/latest/migration/).

## Securing /metrics

By default `/metrics` is not registered until a token is set (the app fails
closed). To scrape it:

1. Set `PARKRR_METRICS_TOKEN=<secret>` on the app (see `docker-compose.yml`).
2. Write the same secret to a private file outside the checkout, readable by
   Prometheus, and set `PARKRR_METRICS_TOKEN_FILE` to its absolute path.
3. Uncomment the `authorization:` block in `prometheus.yml` and the matching
   volume mount in `docker-compose.monitoring.yml`, then recreate the stack.

Skipping the token (`PARKRR_METRICS_REQUIRE_AUTH=false`) serves `/metrics`
without authentication on the app's normal HTTP port. An isolated monitoring
network does not protect it: anyone who can reach the app — through its
published port, a reverse proxy or a tunnel — can read the metrics too. Only do
this when the app port itself is reachable by Prometheus alone (no published
port, no proxy); otherwise keep the token.

## Importing the dashboard manually

If you run Grafana elsewhere, import
`grafana/dashboards/parkrr-overview.json` via **Dashboards → New → Import** and
pick your Prometheus datasource when prompted.
