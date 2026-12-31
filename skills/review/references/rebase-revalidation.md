# Revalidate a clean panel after rebase

A rebase replaces the reviewed commit. If three ordinary rounds are complete and the last panel
was clean, run three new independent reviewers on the full current HEAD. Save one JSON report per
lens with `lens` (`correctness`, `security`, `tests`), the full `sha`, a distinct `reviewer`, and
`findings: []`. If a lens finds a defect, record it and park the task for a new plan; do not claim
a clean revalidation. From the ledger
root, run:

```bash
rsc review ledger revalidate <slug>/<task> --candidate <full-current-HEAD-SHA> \
  --review-files correctness.json,security.json,tests.json
```

Add `--repo "<reviewed checkout>"` when the ledger is in a supervising workspace. The command
checks the three files and current checkout, then records their hashes and the new SHA. It spends
no correction round. It refuses open or parked findings, and any fixed in the last round, and does
not replace the owner-authorized [blocker recovery](exceptional-recovery.md). A later code commit voids the attestation;
another rebase needs three new reviews and a new revalidation.
