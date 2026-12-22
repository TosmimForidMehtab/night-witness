# Night Witness

**Your tests passed. Would they catch a broken release decision?**

Night Witness looks for changes your tests miss, starting with its own release
decision. Stryker alters the logic in a disposable copy. A change that slips
through the tests is a *surviving mutant*. Two live [Future AGI Omega](https://github.com/future-agi/omega)
agents review the evidence. **Scout** describes the behavior the highest-ranked
survivor would break. **Examiner** checks that claim before a headless
**Tirion** worker can write a regression test. The runner then checks the
test on both versions and repeats the mutation scan. A human reviews the
local patch and decides whether to publish it.

Built for **WeMakeDevs Night Shift 2026**, aiming at genuine combined use of
Tirion (primary builder + overnight worker), Omega (agent runtime, handoffs,
checkpoints), and SonarQube Cloud (coverage evidence and quality gate).

## Run one live case

After setup, use a clean checkout with a local `main` branch matching the
public GitHub repository and its latest SonarQube Cloud analysis. Run
`npm run once -- --id trial-01` from the repository root. Use a fresh ID
each time. This calls the configured models and may incur charges.

The runner checks the gate for the exact analysis, reads coverage and
complexity for the allowlisted file `src/gate.js`, and exports the pinned
`main` commit into a temporary directory using Git and tar. It installs the
locked dependencies and runs the suite and Stryker there. A green gate and
100% line coverage can still leave observable behavior untested.

For an accepted case, Tirion can write one new witness test in a separate
directory. The runner validates the imports, test shape and JSON inputs.
It runs that test alone on the original and the exact mutant, requires an
assertion failure on the mutant, runs the augmented clean suite twice,
and checks the same mutation fingerprint in a fresh Stryker report.
It allows one retry with feedback. A **PROVED** result produces a local
patch for human review. **HOLD** means the case needs attention.

Inspect `.state/trial-01/` for the timestamped `events.jsonl`, selected
`evidence.json`, agent `handoff.json`, `before.json`, `after-*.json`,
`assertion.tap` and `witness.patch` as each stage completes. Use
`git apply --check .state/trial-01/witness.patch` to check applicability
before review. Keep private run data out of Git. Recovery is documented
under Commands; overnight scheduling is an upcoming milestone.

## The two agents

- **Scout** reviews the top-ranked Stryker survivor, SonarQube measures,
  source and baseline tests to propose a distinguishing input and expected result.
- **Examiner** (Omega agent) — receives Scout's claim plus the same source,
  checks it against the actual code, and returns `ACCEPT` with a reason or
  `HOLD` with the reason. Deterministic checks (below) can veto either agent.

Executable proof outranks agent opinion: a case only counts when the original
suite passes on clean code, the mutant survives the original suite, the
augmented suite passes on clean code, and the same mutant is then killed
(Milestones B–C).

## Commands

```powershell
npm ci            # install exact pinned dependencies
npm test          # offline unit tests (node:test) — no model calls, no network
npm run doctor    # verify environment incl. ONE real provider ping (metered) when a key is present
npm run doctor -- --live   # doctor + live two-agent handoff + Tirion child probe
npm run smoke     # live Scout -> Examiner handoff over src/gate.js
npm run tirion:smoke      # live headless Tirion worker in a scratch dir
npm run scan              # Stryker on src/gate.js + parsed/ranked survivor summary
npm run coverage          # c8 coverage -> coverage/lcov.info (for SonarQube)
npm run once -- --id demo-01   # live single case, use a fresh ID each time
npm run resume -- --id demo-01 # resume an interrupted once run (see Recovery)
npm run report -- --id demo-01 # offline morning report -> .state/demo-01/morning.md
npm run export -- --id demo-01 # public-safe evidence export -> runs/demo-01/
```

### Recovery

If a `once` run is interrupted (crash/kill), resume it with the same run id:

```powershell
npm run resume -- --id trial-01
```

Resume reloads the persisted recovery state (source SHA, runner revision,
baseline count, selected mutation, evidence), verifies the source and
runner revisions are unchanged, reconstructs the snapshot from the pinned
commit, reuses valid baseline evidence and completed Tirion authoring
receipts, and continues the Omega workflow from its saved checkpoint —
completed Scout/Examiner/authoring work is not repeated. Resuming a
completed run returns its original decision with no new model calls,
worker runs, scans, or duplicate artifacts. Recovery events are appended
to the run's `events.jsonl` (`resume-started`, `checkpoint-restored`,
`baseline-reused`/`evidence-reused`/`authoring-reused`, `resume-completed`);
history is never overwritten. Missing, corrupt, or incompatible recovery
state, a changed source/runner revision, or an uncertain interrupted
authoring attempt results in a recorded HOLD instead of repeated work.

While a run is active, an exclusive lock row in `.state/run-locks.db`
(SQLite via Node's built-in `node:sqlite`; owner pid, token, hostname,
timestamp) is held for its run id. Every acquire, stale reclaim, and
release runs inside a single `BEGIN IMMEDIATE` transaction with a
compare-and-swap on the owner token, so at most one process owns a run
at any moment — a live lock is never temporarily renamed away or
exposed, and a non-owner release cannot disturb it. Concurrent
`once`/`resume` commands for the same run id are rejected before any
model, worker, or scan call; different run ids are unaffected. Locks
are released when the runner exits, including on failure. If a process
is killed, its stale row is reclaimed only when the owner pid is
verifiably dead on this host (the reclaim is the same token-guarded
transaction, so competing resumes cannot both win); corrupt,
foreign-host, future-dated, or still-alive locks are never removed
automatically — inspect the lock row (or a legacy
`.state/<runId>.lock.json` file, which is rejected rather than ignored)
and clean up manually only once you are sure no runner for that id is
active. There is no locking between different machines sharing
`.state/`.

### Morning report

Generate the private morning handoff for a run, entirely offline from its
persisted evidence:

```powershell
npm run report -- --id trial-01
```

This writes `.state/trial-01/morning.md` (and prints the decision and
mutation-score movement) without invoking models, Tirion, SonarQube,
GitHub, Stryker, or tests, and without modifying the evidence it reads.
`PROVED` is reported only when the persisted evidence is fully
consistent (well-formed ACCEPT handoff, the selected mutation Survived
before and Killed after, matching completed receipt, patch + TAP
artifacts, augmented suite at baseline + 1); a recorded HOLD stays HOLD,
legacy runs without durable receipts are capped at `INCOMPLETE` (their
recorded decision is shown separately from the report's verified
status), and anything missing or contradictory is `INCOMPLETE` with the specific
gaps listed — metrics are shown as `Unavailable` rather than invented.
The report is decision-first: a GitHub alert states the verified outcome,
followed by a compact before/after impact table, a plain-English
explanation of what the tests missed, an evidence-backed agent-contribution
table, a verification checklist (`✅ Passed` / `❌ Failed` /
`⚠️ Requires attention` / `— Unavailable`), recovery facts, your next
action, and an evidence index. The public export mirrors this layout and
links only to intentionally exported artifacts. To preview, open the
generated Markdown file in GitHub or a VS Code Markdown preview; synthetic
previews during development use temporary directories only.
Elapsed time is wall-clock between the first and last recorded events;
it does not by itself prove uninterrupted unattended execution.
Repeated generation from unchanged evidence is byte-identical. The
report stays private in `.state/` for now; a public-safe evidence
export is implemented below as the public-safe evidence export.

### Public evidence export

Publish a sanitized, GitHub-ready copy of a run's evidence:

```powershell
npm run export -- --id trial-01
```

This writes `runs/trial-01/events.jsonl`, `runs/trial-01/summary.json`,
and `runs/trial-01/morning.md` (the last is a fresh public rendering, not
a copy of the private report). Generation is fully offline — no models,
workers, scans, or APIs — runs under the per-run lock, and publishes the three files as one bundle via staging-directory
swap: the previous bundle is renamed aside to a unique backup, the
complete new bundle is renamed into place, then the backup is deleted.
A failed export rolls the backup back (or restores it on the next
invocation), so a previous valid export survives byte-for-byte; a
failed first export leaves no bundle. If deleting the backup fails
after a successful swap, publication still succeeds with cleanup
pending and the next invocation retries it. Replacement is refused
when the existing bundle contains anything beyond the three managed
files — move such files aside manually first. The swap is two renames,
not one atomic visibility switch: a crash between them can leave the
destination briefly absent until the next invocation restores the
backup. Repeated exports of unchanged evidence are byte-identical.

Privacy guarantees: events are rebuilt through a typed per-action
allowlist (timestamps, run/source/runner ids, gate/coverage, test and
mutation counts, structured reason codes in place of raw errors), the
summary carries only validated metrics, and a final forbidden-pattern
scan fails closed. Credentials, environment values, absolute paths,
raw prompts/responses, checkpoints, provider metadata, source/test
contents, and patches are never exported; malformed or unknown event
lines are excluded and counted in `summary.json`. The morning report
preserves the private verdict (PROVED only with fully consistent
evidence, HOLD, or INCOMPLETE) and never upgrades it; elapsed
wall-clock time alone does not prove unattended execution.

Human review process: inspect `git status --short runs/<runId>/` and
view each new file's contents (for example
`git diff --no-index /dev/null runs/<runId>/summary.json` — plain
`git diff` shows nothing for untracked files), confirm no private
paths or secrets slipped through, and only then stage
`runs/<runId>/`. `.state/` stays gitignored; `runs/` is the
intentionally publishable record. Limitations: single-run exports only
(no overnight scheduling yet; see the work queue below), scores/metrics are only
as good as the persisted evidence, and runs predating durable receipts
are capped at `INCOMPLETE` while still showing their recorded decision.

### Overnight work queue (Milestone E1)

`src/shift/queue.js` provides deterministic, duplicate-free work
selection for the overnight scheduler (`src/shift/scheduler.js`,
Milestone E2). A shift pins one
source commit and runner revision; eligible survivors (`src/gate.js`
only, status `Survived`) enter `.state/shifts/<shiftId>/queue.json`
in the existing ranking order, deduplicated, each identified by
`<sourceSha>:<full mutation fingerprint>` (never numeric Stryker
ids). Queue state is private and gitignored, written atomically under
a per-shift lock. `claimNextWork` persists the claim and a stable
deterministic child run ID *before* the caller starts anything; a
restart surfaces the interrupted item as `recovery-required`,
classified from validated persisted evidence (`no-child` → start the
same child; `resumable` → `resumeOnce` reuses receipts/checkpoints;
`finished` → read the child's decision; `incomplete`/`corrupt` →
scheduler/human policy, never an automatic reset or fresh worker). `completeWork`
finalizes items as `proved`/`held`; they never re-enter, and an
exhausted queue returns an explicit `no-work` result. Corrupt state,
incompatible schema versions, and source/runner mismatches are always
refused explicitly. The single-case runner accepts an optional
`targetWork` contract `{ fingerprint, sourceSha, runnerRevision }`
to process exactly one requested mutation at the pinned revisions
(fail-closed on pin drift or missing/duplicate/unsupported matches
across the whole fresh report, never silently falling back);
untargeted `once` behavior is unchanged.

Limitations: the queue holds one in-progress item at a time by design;
items are snapshotted at queue creation from the pinned source (new
survivors found later need a new shift).

### Overnight scheduler (Milestones E2–E3)

`src/shift/scheduler.js` runs a real, persistent, unattended shift:
initialization verifies a clean tree, pins local `main`/runner `HEAD`,
verifies GitHub/SonarQube for that revision, prepares an isolated
snapshot, runs the baseline suite and a genuine Stryker scan, and
initializes the E1 queue from the result. Cycles then run on the
original wall-clock timeline (first cycle immediately, subsequent
cycles at `start + k*interval`; overruns skip missed slots instead of
bursting catch-up jobs, and an active child always finishes safely).
Each cycle refreshes Sonar evidence, re-verifies the pins, claims the
next distinct survivor, persists the claim, and invokes the existing
`runOnce` with a `targetWork` pin contract; the child's actual
terminal decision finalizes the item as `proved`/`held` — but only
after the scheduler independently re-verifies the child's exit code,
run identity, pins, fingerprint, and the morning-report verifier's
own `PROVED` ruling (completed receipt, patch, replay, clean runs,
killed mutation); mismatched or failed evidence is always `held`.
After the queue is exhausted (or execution limits are reached) cycles perform
genuine monitoring instead: source/Sonar refresh with change
detection and combined re-verification of previously proved witness
tests in fresh snapshots. Nothing is ever applied, committed, or
pushed automatically.

Run it directly with Node (PowerShell `npm` argument forwarding is
unreliable):

```powershell
# Rehearsal (30 minutes, cycle every 10 minutes)
node src/cli.js shift --id rehearsal-01 --minutes 30 --interval-minutes 10
# Overnight shift (7 hours, cycle every 30 minutes)
node src/cli.js shift --id night-01 --hours 7 --interval-minutes 30
# Optional E3 budgets (defaults: 12 Omega requests; no monetary cap)
node src/cli.js shift --id night-01 --hours 7 --max-omega-requests 12 --max-cost-usd 5
# Resume an interrupted shift (original timeline preserved)
node src/cli.js shift-resume --id night-01
# Read-only status (never starts work or takes the scheduler lock)
node src/cli.js shift-status --id night-01
# Consolidated offline morning report for persisted shift/child evidence
node src/cli.js shift-report --id night-01
# Public submission bundle (sanitized, staged/atomic) for a terminal shift
node src/cli.js shift-export --id night-01
```

Equivalent npm scripts: `npm run shift -- --id night-01 --hours 7`,
`npm run shift:resume`, `npm run shift:status`.

Persistence lives under `.state/shifts/<shiftId>/` (`shift.json`
validated/atomic state, `queue.json` E1 queue, append-only
`events.jsonl` history with sequence numbers and real UTC timestamps).
A dedicated scheduler ownership lock (`shift-<shiftId>-scheduler`)
prevents two drivers for one shift, distinct from the queue and child
run locks. Recovery: `shift-resume` reconciles the interrupted child
first — `no-child` starts the same stable child, `resumable`/
`finished` go through `resumeOnce` (receipt reuse, no duplicate
Tirion work), `incomplete`/`corrupt` are held explicitly and never
blindly relaunched, and unresolved claimed work is reconciled at the
deadline before any terminal status is recorded. Resuming never
restarts the countdown; downtime and interruptions are recorded
honestly and do not count toward any uninterrupted-execution
requirement. Terminal statuses distinguish `completed`,
`completed-degraded` (some cycles failed or the final health check
failed), and `failed` (including a shift with zero successful
cycles). Execution limits (persisted across restarts): at most 3
proved witnesses, 6 actual Tirion authoring attempts, and by default
12 Omega model requests per shift (`--max-omega-requests` at creation).
Tirion attempts retain their 180-second invocation timeout. Both
budgets are reserved durably immediately before every actual
invocation — including provider retries and SDK physical attempts —
so restarts cannot reset them; Tirion receipt reuse consumes no
attempt and finished-checkpoint reuse consumes no model request.

Provider failures are classified into structured reason codes
(rate limiting, timeouts, temporary network/server errors,
authentication, quota, and local budget exhaustion). Transient
failures retry at most twice per operation with exponential backoff,
only while request budget and the shift deadline remain; auth, quota,
unknown, and local-budget failures are never retried. Raw provider
errors are never persisted in shift state or events. When paid work
is unavailable — budget exhaustion or an unretried/exhausted provider
failure — the shift persistently enters **monitoring-only mode**: no
further model or worker calls are made, unresolved queue work is
preserved honestly, and cycles continue Sonar/source checks plus
combined re-verification of previously proved witnesses. A shift
that reaches its planned end in monitoring-only mode completes as
`completed-degraded` (or `failed` with zero successful cycles).
`shift-status` shows Omega/Tirion consumption and remaining budget,
retry count, execution mode, provider status/reason, and reported
usage. Costs and token counts are shown only when the provider
actually reports them; otherwise they remain `Unavailable` and are
never fabricated. `--max-cost-usd` is enforced before a request only
when a reliable per-request cost estimate is available to the running
integration (reported actuals are always checked between requests);
Omega and Tirion may bill separately, so the monetary cap covers
reported Omega provider usage, not Tirion's separate billing. A
previously initialized queue that disappears is a recovery-required
failure, never silently recreated. `shift-report` writes a
deterministic consolidated `.state/shifts/<shiftId>/morning.md` from
persisted shift, queue, event, and child evidence only: it
independently re-verifies every claimed `PROVED` child with the
single-case report verifier before counting it, distinguishes
verified/held/pending/unresolved work, shows resource/provider usage
with unavailable values left honest, validates the event history, and
includes a chronological timeline. Generation is atomic and
repeatable for unchanged evidence and never modifies existing
evidence. Elapsed wall-clock time in the report does not by itself
prove uninterrupted execution. `shift-export` publishes a sanitized
public bundle to `runs/<shiftId>/` (`morning.md` for judges,
`events.jsonl` merged sanitized shift/child milestones, and
`summary.json` schemaVersion 1) only for terminal shifts with valid
essential evidence; degraded/failed terminal shifts export honestly
with explicit limitations. Publication is staged and atomic, repeated
export is deterministic, and a failed export preserves any previous
bundle. Private patches, checkpoints, raw prompts/responses,
credentials, and absolute local paths are never exported.

Limitations: one active child/cycle at a time; queue contents are
snapshotted at initialization from the pinned source; monetary
budgeting is only as reliable as the provider usage/pricing the
running integration actually receives. The offline tests use
injected fake clocks and scripted providers in temporary
directories — they never produce submission evidence and never
represent an actual unattended run.

## Setup

Requirements: Node `^22.18.0 || >=24.11.0` (see `engines` in `package.json`;
CI uses Node 26, matching local development on Node 26.15.1), npm, Git, tar,
plus: the intersection of the installed dependencies' engine ranges —
Omega ≥22.18, Stryker ≥22, c8 ^22.12/≥23, and Stryker's transitive Babel
^22.18/≥24.11. Older Node 24.x releases below 24.11 run everything above
with `EBADENGINE` warnings from that transitive Babel range; `doctor`
reports that as a WARN, not a pass.

The live snapshot uses the standard Git for Windows installation under
`%ProgramFiles%\Git\cmd` and Windows' `System32\tar.exe`. On Linux and macOS,
it expects `/usr/bin/git` and `/usr/bin/tar`.

- **Omega** — `npm install --global @future-agi/omega@1.5.0`, then
  `omega setup` to connect a model provider. Night Witness itself installs
  `@future-agi/omega-core` and `@future-agi/omega-sdk` (exact pins, see
  `package.json`) and builds providers from `OMEGA_MODEL`.
- **Tirion** — install the CLI and sign in (`tirion auth login`). Its
  credentials stay with Tirion; Night Witness never handles them.
  If a Windows terminal cannot find the CLI, set
  `$env:TIRION_BIN = "$env:LOCALAPPDATA\Programs\tirion\tirion.exe"`
  for that session if it matches your installation path.
- **SonarQube Cloud** — configure CI to import LCOV and check the gate.
  `doctor` checks local settings. `once` checks the live analysis.

```powershell
Copy-Item .env.example .env   # then edit locally; .env is gitignored
```

| Variable | Meaning |
| --- | --- |
| `OMEGA_MODEL` | Live model as `<vendor>:<model-id>` (model-id may contain slashes), e.g. `nvidia:nvidia/nemotron-3-ultra-550b-a55b` |
| `NVIDIA_API_KEY` | **Required for library runs** (change the variable name with your vendor: `<VENDOR>_API_KEY`). `createProviderFromModel` always reads the vendor key from the environment (`apiKey` option, else `<VENDOR>_API_KEY`); credentials stored by `omega setup`/`omega auth login` in `~/.omega` are used by the Omega CLI, **not** by the SDK, so the same key must also be in your local `.env`. Doctor names the missing variable; it never prints values. |
| `SONAR_HOST_URL`, `SONAR_PROJECT_KEY`, `SONAR_ORG`, `SONAR_TOKEN` | SonarQube Cloud host, public project key, organization and read token |
| `GITHUB_REPOSITORY` | Public GitHub `owner/repo` slug |

Local-only state (`.env`, `.omega/`, `.state/`) is gitignored. Checkpoints are
saved atomically under `.state/<run-id>/` before the next step runs.

## Development notes / honesty rules

- Tirion is the primary builder for this codebase: the implementation was
  written and iteratively refined in Tirion sessions, and Tirion is the
  supervised worker agent. **Codex assisted with research, planning, review,
  and Milestone C integration and verification.** Omega model calls (Scout/Examiner at runtime) are produced
  by the configured provider, not by Codex or Tirion.
- No secrets in git, ever. `npm test` must pass offline. Live calls:
  `npm run doctor` makes **one real provider ping** (a tiny metered model
  call) whenever `OMEGA_MODEL` and its key are present — it is skipped,
  with a recorded FAIL, when the key is absent; `doctor --live` adds the
  full Scout → Examiner handoff (two or more model calls) and a headless
  Tirion probe (billed by Tirion's provider). `smoke` and `tirion:smoke`
  are likewise live. `once` contacts GitHub and SonarQube Cloud, sends
  the gate source, baseline tests and evidence to Scout and Examiner,
  and may run up to two Tirion authoring attempts.
- Nothing in `runs/` or any report is written by hand: logs come from real
  runs or they do not exist.

## Layout

```
src/gate.js            pure decision function under watch (stale-SHA guard)
src/config.js          env loading (no secret logging)
src/cli.js             doctor | smoke | tirion-smoke | scan | once | resume
src/once.js            single-case orchestration, checkpoint resume, and local patch export
src/sonar.js           GitHub revision and SonarQube evidence
src/omega/case.js      live Scout → Examiner → generation tool
src/tirion/witness.js  isolated test author and output validation
src/mutation/proof.js  snapshot, clean suite, mutation replay and verification
src/doctor.js          environment checks
src/omega/provider.js  createProviderFromModel -> ProviderRegistry
src/omega/tools.js     deterministic read_case tool (path-confined)
src/omega/scout.js     Scout agent spec
src/omega/examiner.js  Examiner agent spec
src/omega/workflow.js  input -> read_case -> Scout -> Examiner -> output
src/omega/checkpoints.js  atomic checkpoint saver/loader (recipe 39)
src/omega/receipts.js  durable Tirion authoring receipts under .state/<runId>/ (intent/completed/failed, hash-verified reuse)
src/tirion/worker.js   headless Tirion via CommandSubagentRunner (recipe 52)
src/mutation/parse.js  Stryker JSON parser (survivors separated from holds)
src/mutation/rank.js   deterministic survivor ranking by mutator severity
src/shift/queue.js     durable deterministic overnight work queue (E1; scheduling is a future milestone)
src/shift/state.js     persistent shift state + append-only event log (E2)
src/shift/scheduler.js overnight scheduler loop, monitoring, and recovery (E2)
src/shift/provider.js  durable Omega request budgets, failure classification, bounded retries (E3)
src/shift/report.js    consolidated overnight shift morning report (E4.1)
src/shift/export.js    sanitized public overnight shift evidence export (E4.2)
stryker.conf.json      mutation config (src/gate.js only, command runner)
sonar-project.properties  SonarQube Cloud sources/tests/LCOV/exclusions
.github/workflows/ci.yml  test + coverage + Sonar scan (token scoped to scan step)
examples/smoke-case.md the behavior Scout/Examiner examine
test/                  offline node:test suites
```

## License

MIT — see [LICENSE](LICENSE).
