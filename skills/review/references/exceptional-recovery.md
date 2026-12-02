# Exceptional recovery on the original task

After the third ordinary round, park the confirmed blocker with `review ledger outcome <id> parked`
and add a `blocking` entry to the decision queue. Keep the original task and finding IDs. The owner
may authorize **one** focused correction and independent validation. Record the owner's explicit
decision before the correction, including why the exception is warranted, its limits, and the
reproduction or trace that confirmed the blocker.

```bash
rsc review ledger recover <slug>/<task> --finding <id> --approved-by "<owner>" \
  --reason "<owner's rationale>" --scope "<authorized correction>" --confirmation "<blocker proof>"
```

When the task has no panel commit, authorization captures its checkout's current HEAD. For a child
checkout, pass `--repo "<reviewed checkout>"` at authorization too. Commit the correction on top
of the reviewed history and give the required fresh-context reviewer(s) its full commit SHA,
the diff from the last review, the agreed scope and the regression case. At tier 2 run the full
panel. Each reviewer must be independent of the implementer. Record any new findings and
their verified outcomes under the same task. The panel checks the corrected behavior and possible
regressions, reporting what it ran and observed on this commit.

```bash
rsc review ledger recovery-result <slug>/<task> --candidate <full-reviewed-commit-SHA> \
  --independent-reviewer "<reviewer names>" --lenses correctness,security,tests \
  --evidence "<regression check, observed result and report path>" --result passed
```

Name the actual lenses. For a child checkout, add `--repo "<reviewed checkout>"` from the
workspace root. These commands record attestations, like ordinary panels. Preserve the owner’s
decision and reviewer reports in the progress record. A passing result fixes the selected blocker.
Once all blockers for the task are resolved, the owner can close its original queue entry and the
reviewed panel counts at ship. If the correction fails, record `--result blocked`. A failed review
or another open blocker keeps the task parked and returns a nonzero exit after recording the
verdict. Replan with the owner. Both outcomes spend the single authorization.
