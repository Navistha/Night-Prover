# Property states

Every property JSON (`contracts/property.schema.json`) has a `state`. Each change of state appends `{state, at, note}` to `history`. A stage only picks up properties that are in its input state, so running a stage twice on the same input does nothing the second time.

```
PROPOSED -> ATTACKING(round) -> HELD | BROKEN | INCONCLUSIVE
HELD | INCONCLUSIVE -> VACUITY_CHECKED -> SHIPPED | REJECTED
BROKEN -> triage -> REAL_BUG (stays BROKEN, GitHub issue)
                 -> PROPOSED (rewrites + 1; when rewrites would pass 2 -> REJECTED)
```

| State | Moved on by | Saved | Allowed next |
|---|---|---|---|
| PROPOSED | attack stage (Hypothesis, CrossHair) picks it up | full property; `round`, `rewrites`; history note "written by spec_writer" or "rewritten by triage: ..." | ATTACKING |
| ATTACKING | attack stage when the round finishes | `round` (starts at 1); history note says which tools ran | HELD, BROKEN, INCONCLUSIVE |
| HELD | vacuity stage (mutmut) | the wording below, e.g. "no counterexample in N inputs" or "proven (CrossHair exhaustive)" | VACUITY_CHECKED, REJECTED |
| INCONCLUSIVE | vacuity stage (mutmut) | why it was inconclusive (timeout, CrossHair could not decide, ...) | VACUITY_CHECKED, REJECTED |
| BROKEN | triage | counterexample input and error; after triage, the verdict. REAL_BUG: explanation and GitHub issue URL in history, and the property stays BROKEN (end state) | PROPOSED (rewrite), REJECTED (rewrite limit) |
| VACUITY_CHECKED | ship stage (pytest test, Tirion PR, SonarQube gate) | mutants killed / total | SHIPPED, REJECTED |
| SHIPPED | none (end state) | PR URL and quality gate result | none |
| REJECTED | none (end state) | reason at the start of the history note, see below | none |

Vacuity rejections start their note with a reason code, `<code>: <detail>` (also the `reason` field in `events.jsonl`):

- `vacuous`: the property killed no mutant.
- `flaky`: it failed at least one of 5 reruns on the unmutated code.
- `vacuity_unsupported`: the function is decorated, and mutmut cannot mutate decorated functions. Not retried.
- `vacuity_error`: the check failed twice for another reason (crash, timeout).

Nothing unchecked ships, so the last two are rejected too. Other rejections: `rewrite limit` (more than 2 rewrites), `sonar gate failed`, or the shipper's reason for not opening a PR.

Rewrites: triage's WRONG_PROPERTY verdict sends the corrected property back to PROPOSED with `rewrites + 1`. A property that is BROKEN again after 2 rewrites goes to REJECTED instead of a third rewrite.

Wording: say "proven" only for a CrossHair exhaustive result; otherwise say "no counterexample in N inputs".
