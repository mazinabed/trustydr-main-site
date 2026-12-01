# Branch lifecycle checks (#70 correction, GOV70C)

These files are identical in every TrustyDr repository; only `gate-config.json` differs between repositories. Policy: doctor_functions `docs/governance/TRUSTYDR_GIT_DEPLOYMENT_GOVERNANCE.md` §3a. Procedure: `OPERATIONS_PROCEDURES.md` §9.

- `master-gate.mjs` is the required check for every PR into `master`. It passes only three kinds of PR:
  - **class R:** release records;
  - **class S:** base syncs from `main`;
  - **class C:** candidates with the owner's approval on the exact head commit and the trailers `Candidate:`, `Class:` and `Promotion:`.
- `branch-parity.mjs` covers:
  - master/main divergence and candidate age;
  - release-record branches, production records on `main`, and unreleased runtime content;
  - `verify-closure` (§7.8), when run with input `release_id`.
- `lifecycle.mjs` is the shared library; `lifecycle.test.mjs` holds the offline tests (`node --test .github/governance/lifecycle.test.mjs`).
- `gate-config.json` holds this repository's allow-lists for the `non-runtime` and `tooling` classes, plus owner-approved, expiring exceptions.

The workflow `.github/workflows/branch-lifecycle.yml` runs these files from the base branch. Only the owner changes it.
