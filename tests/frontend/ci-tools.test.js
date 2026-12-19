'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('CI and publishing download and verify the same pinned Trivy archive', () => {
  const workflows = path.join(__dirname, '../../.github/workflows');
  const ci = fs.readFileSync(path.join(workflows, 'ci.yml'), 'utf8');
  const publish = fs.readFileSync(path.join(workflows, 'docker-publish.yml'), 'utf8');
  const version = ci.match(/TRIVY_VERSION=(\d+\.\d+\.\d+)/)?.[1];
  const checksum = ci.match(/TRIVY_SHA256=([a-f0-9]{64})/)?.[1];
  assert.ok(version, 'CI must pin a Trivy version');
  assert.ok(checksum, 'CI must pin the archive checksum');
  const url = `https://github.com/aquasecurity/trivy/releases/download/v${version}/trivy_${version}_Linux-64bit.tar.gz`;
  assert.ok(publish.includes(url), 'publishing must download the CI-pinned Trivy archive');
  assert.ok(publish.includes(`'${checksum}'`), 'publishing must verify the same archive checksum');
});

// The release gate (scripts/scan-gate.jq) accepts a fixable HIGH/CRITICAL finding
// only through an active entry of .github/scan-exceptions.json: same ID, same
// architecture, the package listed, before its date. Anything else fails it.
test('release scan exceptions are narrow, dated and applied only where they match', (t) => {
  const { execFileSync } = require('node:child_process');
  const os = require('node:os');
  const root = path.join(__dirname, '../..');
  const exceptions = JSON.parse(fs.readFileSync(path.join(root, '.github/scan-exceptions.json'), 'utf8'));
  assert.ok(Array.isArray(exceptions));
  for (const e of exceptions) {
    assert.match(e.id, /^(CVE|GHSA)-/, 'an exception names one advisory');
    assert.ok(['amd64', 'arm64'].includes(e.arch), 'an exception names one architecture');
    assert.ok(Array.isArray(e.packages) && e.packages.length > 0 && e.packages.every((p) => typeof p === 'string' && p));
    assert.match(e.until, /^\d{4}-\d{2}-\d{2}$/, 'an exception ends on a date');
    assert.ok(typeof e.reason === 'string' && e.reason.length > 40, 'an exception says why');
  }
  try { execFileSync('jq', ['--version']); } catch { t.skip('jq not installed'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-gate-'));
  const vuln = (id, pkg, severity = 'HIGH', fixed = '2') => ({ VulnerabilityID: id, PkgName: pkg, InstalledVersion: '1', FixedVersion: fixed, Severity: severity });
  const report = path.join(dir, 'report.json');
  fs.writeFileSync(report, JSON.stringify({ Results: [{ Vulnerabilities: [
    vuln('CVE-2026-0001', 'busybox'), vuln('CVE-2026-0001', 'ssl_client'), vuln('CVE-2026-0002', 'zlib', 'MEDIUM'), vuln('CVE-2026-0003', 'musl', 'CRITICAL', '')] }] }));
  const run = (arch, entries) => {
    const file = path.join(dir, 'exceptions.json');
    fs.writeFileSync(file, JSON.stringify(entries));
    return JSON.parse(execFileSync('jq', ['--arg', 'arch', arch, '--slurpfile', 'exceptions', file, '-f', path.join(root, 'scripts/scan-gate.jq'), report], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  };
  const gate = (arch, entries) => run(arch, entries).map((f) => f.package + ':' + f.accepted);
  const entry = { id: 'CVE-2026-0001', arch: 'arm64', packages: ['busybox', 'ssl_client'], until: '2999-01-01', reason: 'not published for this architecture yet' };
  // MEDIUM and unfixed findings are not gated; both HIGH ones are, and accepted.
  assert.deepEqual(gate('arm64', [entry]), ['busybox:true', 'ssl_client:true']);
  assert.deepEqual(gate('amd64', [entry]), ['busybox:false', 'ssl_client:false'], 'another architecture');
  assert.deepEqual(gate('arm64', [{ ...entry, packages: ['busybox'] }]), ['busybox:true', 'ssl_client:false'], 'a package not listed');
  assert.deepEqual(gate('arm64', [{ ...entry, id: 'CVE-2026-0009' }]), ['busybox:false', 'ssl_client:false'], 'another advisory');
  assert.deepEqual(gate('arm64', [{ ...entry, until: '2000-01-01' }]), ['busybox:false', 'ssl_client:false'], 'an expired entry');
  assert.deepEqual(gate('arm64', []), ['busybox:false', 'ssl_client:false']);
  // An accepted finding carries the date promotion enforces again.
  assert.deepEqual(run('arm64', [entry]).map((f) => f.until), ['2999-01-01', '2999-01-01']);
  // A malformed file is an error, never an acceptance: jq exits non-zero.
  for (const [why, bad] of [['an impossible date', { ...entry, until: '2999-02-31' }], ['packages as text', { ...entry, packages: 'busybox-binsh' }],
    ['no packages', { ...entry, packages: [] }], ['a blank package name', { ...entry, packages: [' '] }],
    ['an incomplete advisory ID', { ...entry, id: 'CVE-' }], ['an ID with a final newline', { ...entry, id: 'CVE-2026-0001\n' }],
    ['a package with a final newline', { ...entry, packages: ['busybox\n'] }], ['a date with a final newline', { ...entry, until: '2999-01-01\n' }], ['a GHSA ID of the wrong shape', { ...entry, id: 'GHSA-1' }], ['no reason', { ...entry, reason: undefined }], ['another architecture name', { ...entry, arch: 'x86_64' }]]) {
    assert.throws(() => run('arm64', [bad]), /malformed entry/, why);
  }
  assert.throws(() => run('arm64', entry), /one JSON array/, 'an object instead of a list');
});
