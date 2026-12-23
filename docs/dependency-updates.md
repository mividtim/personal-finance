# Dependency updates

Dependabot checks the root npm manifest and lockfile and the repository's
GitHub Actions references weekly. Routine updates become eligible three days
after release. Security updates are exempt from the cooldown and the weekly
version-update schedule. Keep dependency PRs under human review, with auto-merge
disabled and no blanket ignore rules.
[Dependabot configuration reference](https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-options-reference#cooldown)

## Critical security updates

1. Triage a critical CVE or GitHub advisory promptly. Verify that the resolved
   version is in the affected range and that the advisory applies to how the
   repository uses the dependency, including in development and CI.
2. For an applicable critical issue, expedite a dedicated PR for the minimum
   compatible version that fixes the advisory. Check that the resolved
   dependency is patched. If Dependabot cannot open the fix, prepare a manual
   PR with the same scope. If a patch is unavailable, document interim mitigation
   and track the advisory until a fix is available.
3. Record the advisory, affected and patched versions, applicability, and test
   results in the PR. Run the relevant checks with synthetic data and have an
   independent reviewer verify the exact head, the chosen fix, and the evidence
   before an ordinary protected merge. Follow the
   [functional verification gate](verification.md).

## GitHub checks

Dependabot version updates start when GitHub reads the configuration on the
default branch. Dependabot security PRs require the dependency graph,
Dependabot alerts, and Dependabot security updates to be enabled.
[Dependabot security updates](https://docs.github.com/en/code-security/concepts/supply-chain-security/dependabot-security-updates)

Dependency Review runs on PRs that change the npm manifests or lockfile,
Dependabot configuration, or GitHub Actions definitions. It fails the check for
new critical advisories reported by GitHub in any dependency scope. Use its job
summary as review evidence alongside the applicable advisory and resolved
dependency. A clean dependency diff can leave existing vulnerable dependencies
outside the check's results.
[GitHub dependency review](https://docs.github.com/en/code-security/concepts/supply-chain-security/dependency-review)
