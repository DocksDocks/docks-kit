# Phase 3 — Synthesis

Produce the final report by challenging, verifying, and consolidating every finding from Phases 2a–2c. This pass is what keeps the false-positive rate low.

<constraint>
Per-finding verification is mandatory, scoped to defensive static evidence and benign isolated regression checks (never live or destructive exploit reproduction). For each surviving finding: (1) re-search for the vulnerability *pattern itself* (not just the file path) and confirm it still appears at the cited `file:line`; (2) read 5+ lines of context and confirm the data-flow narrative holds; (3) for Critical/High, trace taint upward to a real input source (route handler / form / URL param / external API) and verify reachability statically or with a benign isolated regression check. DROP anything whose evidence or taint path cannot be verified, and log it under `#### Dropped (unverified)` inside this phase's subheading, with a reason.
</constraint>

<constraint>
Verify any remediation library API (helmet, cors, csrf-csrf, bcrypt, argon2, passport, …) against current docs before recommending it. A fix with a wrong API is worse than no fix.
</constraint>

## Passes (in order)

1. **Challenge** — is each finding actually exploitable here? Are there mitigations (middleware, validation, framework defaults) the scanners missed? Is the severity right? Reject findings without `file:line` evidence.
2. **Correctness** — read the file at the cited line; reject if the code doesn't exist or doesn't match.
3. **Completeness** — walk OWASP Top 10; mark each "issues found" / "reviewed — clean" / "not examined". Flag gaps explicitly.
4. **Priority** — for Critical/High, confirm input reachability; downgrade where mitigations exist. Order by Exploitability > Impact > Ease of fix.
5. **Consolidate** — accept survivors, group related issues, dedupe across the three phase-2 lenses.

## Report (deliver privately; tracker anchor `## Research` -> `### Phase 3: Security Audit Report`)

Deliver the substantive report privately to its authorized audience using these sections: `#### Executive Summary` (Critical/High/Medium/Low counts + most-affected areas + action-required) · `#### Critical` · `#### High` · `#### Medium` · `#### Low` · `#### Logic Flaws & Edge Cases` · `#### OWASP Top 10 Coverage` (per-category verdict table A01 to A10) · `#### Recommendations` (immediate / short-term / long-term) · `#### Files Requiring Review` · `#### Dropped (unverified)`. In an authorized tracked audit, post only an approved sanitized progress summary under `## Research` -> `### Phase 3: Security Audit Report` (using `####` subheadings if needed, never `##` headings, and never raw evidence or the substantive report).

Per finding: Title · Location `file:line` · Severity (Critical/High/Medium/Low) · CWE · Description · Trigger path and verification (defensive static evidence and benign isolated regression check where applicable) · Remediation (with verified code) · References.

| | Example |
|---|---|
| BAD | "The application has some security issues with user input handling." |
| GOOD | "`src/api/users.ts:87`, CWE-89 SQL Injection: `db.query(\`SELECT * FROM users WHERE id = ${req.params.id}\`)` interpolates untrusted `req.params.id` directly into SQL. Fix: `db.query('SELECT ... WHERE id = $1', [req.params.id])` and add a benign isolated unit test asserting parameterized binding." |

## Output discipline

Report the false-positive rate (dropped ÷ total phase-2 findings). Every Critical/High has verified static taint and reachability evidence (plus a benign isolated regression check where applicable). Zero findings without `file:line` and verified code-level preconditions. Redact raw secret values (tokens, API keys, passwords, credentials) even in private reports: cite the `file:line` location and a sanitized identifier only. Deliver the substantive report privately to its authorized audience, require approved audience and disclosure preflight before any external publication, and post only approved sanitized progress summaries and resume anchors to shared trackers.

## Gotcha

| Gotcha | Fix |
|---|---|
| Trusting a scanner finding because it "looks right" | Re-grep the pattern and read context; the scanners optimize for recall, synthesis optimizes for precision |
