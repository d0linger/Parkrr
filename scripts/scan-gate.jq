# Fixable HIGH and CRITICAL findings of a Trivy JSON report, each marked whether
# an active entry of .github/scan-exceptions.json accepts it: same ID, same
# architecture ($arch), the package listed, and before the entry's date (UTC).
# An accepted finding carries that date (until) so promotion can enforce it too.
# Inputs: --arg arch, --slurpfile exceptions. The release gate passes only when
# every finding is accepted. A malformed exceptions file is an error, never an
# acceptance: jq exits non-zero and the gate fails.
def valid_entry:
  type == "object"
  and (.id | type == "string" and test("\\A(CVE-[0-9]{4}-[0-9]{4,}|GHSA(-[23456789cfghjmpqrvwx]{4}){3})\\z"))
  and (.arch == "amd64" or .arch == "arm64")
  # Package names as Alpine and Trivy write them: no blanks, nothing empty.
  # \A and \z anchor the whole string: $ alone would let a final newline through.
  and (.packages | type == "array" and length > 0 and all(.[]; type == "string" and test("\\A[A-Za-z0-9][A-Za-z0-9._+-]*\\z")))
  and (.until | type == "string" and test("\\A[0-9]{4}-[0-9]{2}-[0-9]{2}\\z"))
  # A real calendar date: 2027-02-31 would otherwise roll over into March.
  and ((.until + "T00:00:00Z" | fromdateiso8601 | strftime("%Y-%m-%d")) == .until)
  and (.reason | type == "string" and length > 0);
($exceptions | if length == 1 and (.[0] | type == "array") then .[0] else error("scan exceptions: the file must hold one JSON array") end) as $all
| (if all($all[]; valid_entry) then . else error("scan exceptions: malformed entry in .github/scan-exceptions.json") end)
| ($all | map(select(.arch == $arch and now < ((.until + "T00:00:00Z") | fromdateiso8601)))) as $active
| [.Results[]?.Vulnerabilities[]?
   | select((.FixedVersion // "") != "" and (.Severity == "HIGH" or .Severity == "CRITICAL"))
   | . as $v
   | ([$active[] | select(.id == $v.VulnerabilityID and (.packages | index([$v.PkgName])) != null) | .until] | min) as $until
   | {id: $v.VulnerabilityID, package: $v.PkgName, installed: $v.InstalledVersion, fixed: $v.FixedVersion,
      accepted: ($until != null), until: $until}]
