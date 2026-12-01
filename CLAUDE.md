# trustydr-main-site — session instructions

This repository is the public TrustyDr website (trustydr.com). The central TrustyDr governance records live in the
doctor_functions repository, `docs/governance/` on `origin/master`; read them there and never copy them here.

- **Workflow:** work on a feature branch and open a PR to `main`; the code owner reviews every change (CODEOWNERS).
  Production Hosting deploys always name the project explicitly (`firebase.json` has no default project).
- **Security:** for anything security-relevant, read `SECURITY_MASTER_REGISTER.md` (the only security register).
- **Security remediation (mandatory):** before any security assessment, fix or containment, read and follow
  `SECURITY_REMEDIATION_STANDARD.md` (Dependency and Impact Assessment Standard: startup, 70-question assessment,
  cross-system impact matrix, Gates 1–10). Approval to assess is not approval to implement.
