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

Keep this path-filtered workflow out of the always-required branch checks. On a
PR outside those paths, GitHub skips the workflow and a required check would
remain pending and block the PR. For dependency PRs, a failed or unavailable
review needs investigation before approval. A dependency comparison error
leaves advisory evaluation incomplete.
[GitHub required-check troubleshooting](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)

## Runtime and CI dependency inventory

The GitHub Actions updater follows repository references in `uses:`. Those
references and npm manifests leave the following components outside the
configured update coverage. A workflow edit can trigger Dependency Review
without adding these components to its dependency diff.
[Dependabot ecosystem support](https://docs.github.com/en/code-security/reference/supply-chain-security/supported-ecosystems-and-repositories#github-actions)

| Component | Repository references | What to review |
| --- | --- | --- |
| `postgres:16.10-bookworm` and its Debian Bookworm base | [CI service](../.github/workflows/check.yml), [CI shell command](../.github/workflows/fictional-checking-cycle.yml), [test script](../tests/monthly-checking-postgres.sh), and [test harness](../tests/linked-card-postgres.mjs) | Check PostgreSQL advisories and the Debian packages in the image. Check all direct references when reviewing a replacement. |
| `postgres:18.1-bookworm` and its Debian Bookworm base | [Restricted restore source and target services](../.github/workflows/restricted-pg18-restore.yml) | Review both services and run the restricted restore rehearsal with synthetic data after a change. |
| `postgres:18.6-bookworm` and its Debian Bookworm base | [Candidate forecast PostgreSQL workflow](../.github/workflows/candidate-forecast-read.yml) | Check PostgreSQL and image-package advisories, then run the synthetic execute-only forecast check after a change. |
| GitHub-hosted `ubuntu-24.04` runner and preinstalled tools, including Docker and the PostgreSQL client | [Core CI](../.github/workflows/check.yml) and [restricted restore CI](../.github/workflows/restricted-pg18-restore.yml) | Check the runner image release and tool versions reported by the job. The runner label selects an image family whose contents change over time. |
| Node.js 24 and its bundled npm | [Core CI's `setup-node` input](../.github/workflows/check.yml) and [local register prerequisites](../local-register/README.md) | Check Node.js security releases and record the actual `node` and `npm` versions exercised. Updating the `setup-node` action does not update the configured Node major. |
| Playwright-managed Chromium and its OS libraries | [Core CI's `npx playwright install --with-deps chromium` step](../.github/workflows/check.yml) and [local smoke checks](../README.md#run-the-synthetic-smoke-checks) | Check the Chromium build and OS packages actually installed. npm monitoring covers the Playwright package and can change the browser it selects. The browser binary and OS libraries require their own review. |
| Local PostgreSQL 16 instance and `psql` | [Local register prerequisites](../local-register/README.md) | Check versions installed in the local test environment and use the synthetic register rehearsal to verify changes. |

Review these components manually during weekly dependency triage and when an
applicable advisory appears. Record the versions or image digests actually used,
the affected range, and the relevant synthetic checks in any patch PR. Follow
the critical-update procedure above for applicable critical findings.
