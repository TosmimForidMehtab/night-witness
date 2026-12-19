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
stryker.conf.json      mutation config (src/gate.js only, command runner)
sonar-project.properties  SonarQube Cloud sources/tests/LCOV/exclusions
.github/workflows/ci.yml  test + coverage + Sonar scan (token scoped to scan step)
examples/smoke-case.md the behavior Scout/Examiner examine
test/                  offline node:test suites
```

## License

MIT — see [LICENSE](LICENSE).
