# Fixable HIGH and CRITICAL findings of a Trivy JSON report, each marked whether
# an active entry of .github/scan-exceptions.json accepts it: same ID, same
# architecture ($arch), the package listed, and before the entry's date (UTC).
# Inputs: --arg arch, --slurpfile exceptions. The release gate passes only when
# every finding is accepted.
($exceptions[0]
  | map(select(.arch == $arch and now < ((.until + "T00:00:00Z") | fromdateiso8601)))) as $active
| [.Results[]?.Vulnerabilities[]?
   | select((.FixedVersion // "") != "" and (.Severity == "HIGH" or .Severity == "CRITICAL"))
   | {id: .VulnerabilityID, package: .PkgName, installed: .InstalledVersion, fixed: .FixedVersion,
      accepted: (. as $v | any($active[]; .id == $v.VulnerabilityID and ((.packages | index($v.PkgName)) != null)))}]
