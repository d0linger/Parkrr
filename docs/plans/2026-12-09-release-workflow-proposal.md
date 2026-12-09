# Proposal: an approved, attested release of the production images (as in Bonfire)

Status: **approved as proposed and implemented on `dev`** (2026-12-09). The `release`
environment is set up. Reference: Bonfire `main` @ `5331a2d`,
`.github/workflows/release-candidate.yml` and `bonfire-deploy/`.

Where the implementation differs from the YAML below, `.github/workflows/docker-publish.yml`
is authoritative:

- QEMU is set up only in the arm64 scan jobs.
- The check gate waits up to 15 minutes for checks still running. A check counts as finished once it has a conclusion: on `b2e1c84` GitHub left the finished, successful "Frontend unit tests" at status `in_progress`, which would have blocked the promotion.
- `latest`/`main` of both images move after one shared main check, so a newer commit on `main` cannot split the pair. The two images still move in separate registry operations. If the job fails between them, re-running it moves both again.
- A `v*` tag run also gets `latest` from `docker/metadata-action` (stable versions). It moves `latest` only if `main` still points at the tagged commit when the job checks; its version tags move either way. The check is not atomic: if `main` moves on just after it, the newer run moves `latest` forward once approved.
- The check gate collects every page and counts only the newest check run per app and name. `filter=latest` deduplicates only within one workflow run.

## What changes for you

Today every green commit on `main` moves `latest`, `main` and `sha-<commit>` straight away.
`docker-compose.ghcr.yml` defaults to `PARKRR_TAG=latest`. **If** production follows that
default (Portainer stack, not confirmed), a merge is effectively a production release.

After this change:

1. A merge into `main` builds, scans and **signs** both images as before. Nothing that a host follows moves yet.
2. The run stops at **Promote the verified digests** and waits for you: *Actions → run → Review deployments → `release` → Approve and deploy*.
3. Only after approval do `latest`, `main` and `db18-latest` move to exactly the scanned digests, with no rebuild. The run summary then gives the values to pin and the verify commands.
4. If a newer commit has landed on `main` in the meantime, an older run refuses to promote. You approve the newest run instead.
5. **Only you approve.** Claude never approves a pending deployment (no `gh api …/pending_deployments`, no clicking *Approve*). The usual "until merged to `main`" flow then ends at "waiting for your approval", not at "images published". The memory note describing that flow gets updated when this lands.

## Parkrr today vs. Bonfire

| Aspect | Parkrr today | Bonfire | Proposal |
| --- | --- | --- | --- |
| Gate before publishing | `gates` job (vet, race tests, restore test, govulncheck) | CI orchestrator's "required checks" job calls the release | Keep `gates`; additionally require **every other check on the commit** green at promotion |
| Candidate before tags | yes (`candidate-<run>`, `db18-candidate-<run>`) | yes | unchanged |
| Pinned scanner on the pushed digest | yes, Trivy 0.76.2 + checksum, both arches, Alpine floors, binary govulncheck | yes, one arch | unchanged, but split per component × arch |
| **Human approval** | no, promotes automatically | `environment: release` with required reviewer | **add** |
| **Signed provenance + SBOM** | unsigned BuildKit SBOM in the index | `actions/attest` provenance + CycloneDX SBOM, pushed to GHCR | **add** (provenance per index, SBOM per platform) |
| **"main still points here"** before moving `latest`/`main` | no; the run is cancelled by a newer push, even mid-promotion | yes, re-read before each move | **add** |
| Concurrency | per ref, cancel in progress | main: per commit, never cancelled; promotion serialized | **adopt** |
| Index media-type check + tag readback | no | yes | **add** |
| Digests in run summary | no (artifact only) | yes | **add** |
| Multi-arch, Alpine floor check, revision label check | yes | no | keep (Parkrr is stricter here) |
| Deploy kit (`init/update/rollback` with restore point) | docs + `check-deployed-image.sh` | `bonfire.sh` | **phase 2, separate decision** |

## Workflow changes (`.github/workflows/docker-publish.yml`)

`validate` (PRs) and `gates` stay as they are. The current `publish` job is split into three jobs with their own permissions.

```yaml
# main: every commit runs to the end, so no run is cancelled mid-promotion or while
# it waits for approval. Branches, tags and PRs: a newer push cancels the older run.
concurrency:
  group: ${{ github.workflow }}-${{ github.ref == 'refs/heads/main' && github.sha || github.ref }}
  cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}

jobs:
  # validate, gates: unchanged

  build:
    name: Build release candidates
    if: github.event_name != 'pull_request' && (github.ref_type == 'tag' || github.ref_name == github.event.repository.default_branch)
    needs: gates
    runs-on: ubuntu-latest
    timeout-minutes: 45
    permissions:
      contents: read
      packages: write
    outputs:
      image: ${{ steps.image.outputs.name }}
      app: ${{ steps.candidate.outputs.digest }}
      db: ${{ steps.database.outputs.digest }}
      metadata: ${{ steps.meta.outputs.json }}
    steps:
      # Unchanged from today's publish job: tag-on-default-branch check, checkout,
      # image-name normalization, minify, QEMU, Buildx, GHCR login, metadata,
      # "Build candidate (no release tags)" and "Build patched database candidate".

  scan:
    name: Scan and attest (${{ matrix.component }}, ${{ matrix.arch }})
    needs: build
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions:
      contents: read        # scripts/check-alpine-fixes.sh, govulncheck tool module
      packages: write       # pushes the attestations next to the image
      id-token: write       # Sigstore signing identity
      attestations: write
    strategy:
      fail-fast: false
      matrix:
        component: [app, db]
        arch: [amd64, arm64]
    env:
      REPOSITORY: ghcr.io/${{ needs.build.outputs.image }}
      DIGEST: ${{ matrix.component == 'app' && needs.build.outputs.app || needs.build.outputs.db }}
      ARCH: ${{ matrix.arch }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7
        with:
          persist-credentials: false
      # The Alpine floor check runs the arm64 image itself (docker run), which needs
      # emulation on an amd64 runner. Alternative for a public repo: native arm64
      # runners via runs-on: ${{ matrix.arch == 'arm64' && 'ubuntu-24.04-arm' || 'ubuntu-latest' }}.
      - uses: docker/setup-qemu-action@99012661954931238ded8c8b007157a8430204e1 # v4
      - uses: docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550 # v4
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}
      - name: Install pinned Trivy            # unchanged (v0.76.2 + sha256)
      - name: Gate the candidate and write its SBOM
        id: platform
        run: |
          set -euo pipefail
          [[ $DIGEST =~ ^sha256:[0-9a-f]{64}$ ]]
          platform_digest=$(docker buildx imagetools inspect --raw "$REPOSITORY@$DIGEST" |
            jq -er --arg arch "$ARCH" '.manifests[] | select(.platform.os == "linux" and .platform.architecture == $arch) | .digest')
          echo "digest=$platform_digest" >> "$GITHUB_OUTPUT"
          out="$RUNNER_TEMP/parkrr-release"; mkdir -p "$out"
          # today's checks, one component and one arch per job:
          "$RUNNER_TEMP/parkrr-trivy/trivy" image --image-src remote --platform "linux/$ARCH" \
            --scanners vuln --list-all-pkgs --format json --output "$out/packages.json" "$REPOSITORY@$DIGEST"
          jq -e '[.Results[]?.Vulnerabilities[]? | select((.FixedVersion // "") != "" and
            (.Severity == "HIGH" or .Severity == "CRITICAL"))] | length == 0' "$out/packages.json" >/dev/null
          docker run --rm --interactive --platform "linux/$ARCH" --read-only --network none \
            --entrypoint /bin/sh "$REPOSITORY@$DIGEST" -s -- "${{ matrix.component }}" \
            < scripts/check-alpine-fixes.sh | tee "$out/version-checks.txt"
          "$RUNNER_TEMP/parkrr-trivy/trivy" image --image-src remote --platform "linux/$ARCH" \
            --format cyclonedx --output "$out/sbom.cdx.json" "$REPOSITORY@$DIGEST"
      - name: Verify the shipped Go binary and OCI revision   # today's step, for one arch
        if: matrix.component == 'app'
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        if: always()
        with:
          name: release-verification-${{ matrix.component }}-${{ matrix.arch }}-${{ github.sha }}-${{ github.run_attempt }}
          path: ${{ runner.temp }}/parkrr-release/
          if-no-files-found: error
          retention-days: 30
      # Both attestations name the pushed digest, never a rebuild.
      - name: Sign build provenance for the image index
        if: matrix.arch == 'amd64'
        uses: actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6 # v4.2.2
        with:
          subject-name: ${{ env.REPOSITORY }}
          subject-digest: ${{ env.DIGEST }}
          push-to-registry: true
          create-storage-record: false
      - name: Attest the SBOM of this platform image
        uses: actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6 # v4.2.2
        with:
          subject-name: ${{ env.REPOSITORY }}
          subject-digest: ${{ steps.platform.outputs.digest }}
          sbom-path: ${{ runner.temp }}/parkrr-release/sbom.cdx.json
          push-to-registry: true
          create-storage-record: false

  promote:
    name: Promote the verified digests
    needs: [build, scan]
    runs-on: ubuntu-latest
    timeout-minutes: 10
    environment: release                  # waits for the required reviewer
    concurrency:                          # one promotion at a time, never cancelled
      group: parkrr-release-promotion
      cancel-in-progress: false
    permissions:
      contents: read
      packages: write
      checks: read
    steps:
      - uses: docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069 # v4
        with:
          cache-binary: false
      - uses: docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550 # v4
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}
      # The other workflows (CI, a11y, lint, CodeQL …) have long finished by the
      # time someone approves. A red or still-running check blocks the promotion.
      # Dependabot's update jobs are not checks of this commit: they attach to the
      # head of main whenever they run (schedule, config change) and are excluded.
      - name: Require every other check on this commit to have passed
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          set -euo pipefail
          open=$(gh api --paginate "repos/$GITHUB_REPOSITORY/commits/$GITHUB_SHA/check-runs?filter=latest&per_page=100" \
            --jq '.check_runs[] | select(.name != "Promote the verified digests" and .name != "Dependabot")
                  | select(.status != "completed" or ((.conclusion == "success" or .conclusion == "skipped" or .conclusion == "neutral") | not))
                  | "\(.name): \(.status) \(.conclusion // "")"')
          if [[ -n $open ]]; then
            printf '::error::Not promoted, these checks are not green:\n%s\nRe-run this job once they pass.\n' "$open"
            exit 1
          fi
      - name: Promote only what main still points at
        env:
          GH_TOKEN: ${{ github.token }}
          IMAGE: ghcr.io/${{ needs.build.outputs.image }}
          APP_DIGEST: ${{ needs.build.outputs.app }}
          DB_DIGEST: ${{ needs.build.outputs.db }}
          METADATA_JSON: ${{ needs.build.outputs.metadata }}
        run: |
          set -euo pipefail
          # A slow or late-approved run must not move latest/main back over a newer
          # commit. Release tags (v*) name their own commit and skip this check.
          require_main() {
            [[ $GITHUB_REF_TYPE == tag ]] && return 0
            local current
            current=$(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/main" --jq .object.sha)
            if [[ $current != "$GITHUB_SHA" ]]; then
              echo "::error::main has moved on to $current; nothing moved. Approve that commit's run, or run this workflow on main."
              exit 1
            fi
          }
          # A retag keeps an index digest (and its attestations) only for an index.
          index='^application/vnd\.(oci\.image\.index\.v1|docker\.distribution\.manifest\.list\.v2)\+json$'
          for digest in "$APP_DIGEST" "$DB_DIGEST"; do
            [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]]
            [[ $(docker buildx imagetools inspect "$IMAGE@$digest" --format '{{.Manifest.MediaType}}') =~ $index ]]
          done
          fixed=(); moving=()
          while IFS= read -r tag; do
            name=${tag##*:}
            case $name in latest|main) moving+=("$name") ;; *) fixed+=("$name") ;; esac
          done < <(jq -r '.tags[]' <<< "$METADATA_JSON")
          retag() {   # prefix digest names...
            local prefix=$1 digest=$2; shift 2
            (($# > 0)) || return 0
            local args=() name
            for name in "$@"; do args+=(--tag "$IMAGE:$prefix$name"); done
            docker buildx imagetools create "${args[@]}" "$IMAGE@$digest"
            for name in "$@"; do
              [[ $(docker buildx imagetools inspect "$IMAGE:$prefix$name" --format '{{.Manifest.Digest}}') == "$digest" ]]
            done
          }
          require_main
          retag db18- "$DB_DIGEST" "${fixed[@]}"     # sha-<commit>, semver: name their commit
          retag ""    "$APP_DIGEST" "${fixed[@]}"
          require_main                                # re-read right before the moving tags
          retag db18- "$DB_DIGEST" "${moving[@]}"
          retag ""    "$APP_DIGEST" "${moving[@]}"
          {
            echo "### Released \`${GITHUB_SHA::7}\`"
            echo '```'
            echo "PARKRR_TAG=sha-$GITHUB_SHA@$APP_DIGEST"
            echo "PARKRR_DB_TAG=db18-sha-$GITHUB_SHA@$DB_DIGEST"
            echo '```'
            echo "Verify: \`gh attestation verify oci://$IMAGE@$APP_DIGEST --repo $GITHUB_REPOSITORY\`"
            echo "Check the host: \`bash scripts/check-deployed-image.sh parkrr-app $IMAGE@$APP_DIGEST parkrr-db $IMAGE@$DB_DIGEST $GITHUB_SHA\`"
          } >> "$GITHUB_STEP_SUMMARY"
      - name: Sign out of the container registry
        if: always()
        run: docker logout ghcr.io
```

Notes on the YAML:

- The `--tag` names come from today's `docker/metadata-action` config, so the tag set stays the same: `main`, `latest`, `sha-<full commit>`, and for `v*` tags `X.Y.Z`/`X.Y`. Database tags keep the `db18-` prefix.
- `actions/attest` is pinned to the same SHA as Bonfire's (v4.2.2), so the "Actions pinned to SHA" check passes.
- Promotion happens **once per approval**, not per architecture: the index covers both architectures.
- **Gate query tested** on today's release commit `b2e1c84`. It listed only the old publish job, still running then, and two failed **Dependabot** update jobs. Without the exclusion above those two would have blocked the promotion. Neither is a check of the release:
  - `docker_compose` has failed since 7 December: Dependabot looks up the local image name `parkrr-postgres` on Docker Hub.
  - `go_modules` has failed since #268 added `/.github/tools/govulncheck` to `dependabot.yml`: *dependency_file_not_supported* while opening its PR. It runs as one group across three directories, so it currently blocks all Go updates. Both are separate follow-ups, not part of this change.
  - Later on 2026-12-09: with separate entries the application's update went through (#278), but both scanner entries were refused again. The scanner modules moved from `.github/tools/` to `tools/`.

## Repository settings (needed before the workflow lands)

Create the `release` environment **before** the workflow reaches `main`. A job that names
an environment that doesn't exist creates it **without protection** and would promote
without asking. These settings mirror Bonfire's:

- Required reviewer: `d0linger`. Self-review allowed (solo project), no wait timer.
- Deployment branches and tags: branch `main`, tag pattern `v*`.

Done on 2026-12-09 with `gh api`, before the workflow reached `main`.

## Documentation

`docs/operations.md`, section *Image promotion* and *Prebuilt image from GHCR*:

- Publishing now waits for approval.
- How to approve, and what a refused promotion means ("main moved on", "checks not green").
- Pin with the values from the run summary.
- Verify with `gh attestation verify` (provenance) and `--predicate-type https://cyclonedx.org/bom` (SBOM, platform digest).
- Portainer stacks that follow `latest` change only after approval.

## Rollout and testing

1. Settings first (above).
2. Implement on `dev`. Run `actionlint` locally if available. The PR runs the pin check and `validate`. `build`/`scan`/`promote` run only on `main`, so the merge commit's run is the first real test.
3. That first run is safe: the scan jobs show whether attestation works, and **you can reject the approval** if anything looks wrong. A rejection moves no tag.
4. After approval, check the summary digests against GHCR and `gh attestation verify`.

Effort: about half a day including docs, plus one release cycle (PR, CodeRabbit, CI, approval).

## Decisions

Taken with "implement as proposed" (2026-12-09):

1. **Approval on every release from `main`**, as in Bonfire. Without a click, no host that follows `latest` gets the commit.
2. **Build cache for release builds: kept.** Bonfire takes nothing from earlier runs. Parkrr reuses the GitHub Actions cache from `main` and always rebuilds the runtime stage (fresh Alpine packages). PR runs cannot write to `main`'s cache scope, and dropping the cache makes the multi-arch build noticeably slower.
3. **"All other checks green" at promotion.** It replaces Bonfire's CI orchestrator without merging Parkrr's ten workflow files into one.

Still open:

4. **Phase 2: deploy kit like `bonfire-deploy/bonfire.sh`.** `init`/`update`/`rollback`/`status` with digest pinning and a database restore point before every update. It fits a plain Compose host. The docs describe a Portainer stack, but how production actually runs is not confirmed. This needs its own short design: which host, Portainer or a script, and the backup location.
5. **Candidate tag cleanup** (optional): `candidate-*` and `db18-candidate-*` versions pile up in GHCR, as in Bonfire. A scheduled cleanup of untagged and candidate versions older than 30 days could come later.
6. **Confirm how production pulls**: `latest` via a Portainer stack (an auto-update, or only a manual "pull and redeploy"?), or a pinned `PARKRR_TAG`. This decides whether the approval click is the production release itself or only makes it available.
