# Night Witness

**Your tests passed. Would they catch a broken release decision?**

Night Witness spends the night looking for changes your tests miss — starting
with its own decision logic. Stryker mutates a small piece of logic in a
disposable copy; a change that slips through the existing tests is a
*surviving mutant*. Two live [Future AGI Omega](https://github.com/future-agi/omega)
agents review the evidence: **Scout** picks the surviving change in one
allowlisted pure function and states the behavior it would break, **Examiner**
independently checks that claim, and a headless **Tirion** worker may then be
asked to write one regression test. The same mutation is re-run before and
after: only a test that fails on the altered copy and passes on the original
counts as proof. A human reviews and merges — Night Witness never publishes
or merges on its own. A well-evidenced "held for review" is a valid result.

Built for **WeMakeDevs Night Shift 2026**, aiming at genuine combined use of
Tirion (primary builder + overnight worker), Omega (agent runtime, handoffs,
checkpoints, resume), and SonarQube Cloud (evidence ranking + quality gate).

> Status: **Milestone B.** Milestone A is verified live (`doctor --live`
> 11 pass / 1 warn / 0 fail, Scout → Examiner `VERDICT: ACCEPT`, headless
> Tirion worker). Milestone B adds strict verdict parsing (malformed
> Examiner output defaults to HOLD), a genuine Stryker scan of
> `src/gate.js` (**40 mutants: 38 killed, 2 survived, 95.00% mutation
> score** — survivors parsed and ranked by `src/mutation/`), LCOV
> coverage via c8 `--all` (**98.16% lines over all of `src/`; `src/gate.js`
> 100%**) for SonarQube, and locally prepared SonarQube/CI
> configuration (not pushed; Sonar project/token setup pending).
> Sonar-backed selection, crash/resume rehearsal, and the overnight
> shift are later milestones and are not claimed here until they have
> actually run.

## The two agents

- **Scout** (Omega agent) — reads typed tool output (today: the case file and
  the subject function via a deterministic `read_case` tool step; later:
  SonarQube measures + Stryker reports) and returns one claim: file, behavior
  to protect, and a concrete suggested input.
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
```

## Setup

Requirements: Node `^22.18.0 || >=24.11.0` (see `engines` in `package.json`;
CI uses Node 26, matching local development on Node 26.15.1), npm, Git,
plus: the intersection of the installed dependencies' engine ranges —
Omega ≥22.18, Stryker ≥22, c8 ^22.12/≥23, and Stryker's transitive Babel
^22.18/≥24.11. Older Node 24.x releases below 24.11 run everything above
with `EBADENGINE` warnings from that transitive Babel range; `doctor`
reports that as a WARN, not a pass.

- **Omega** — `npm install --global @future-agi/omega@1.5.0`, then
  `omega setup` to connect a model provider. Night Witness itself installs
  `@future-agi/omega-core` and `@future-agi/omega-sdk` (exact pins, see
  `package.json`) and builds providers from `OMEGA_MODEL`.
- **Tirion** — install the CLI and sign in (`tirion auth login`). Its
  credentials stay with Tirion; Night Witness never handles them.
- **SonarQube Cloud** — later milestones. `doctor` reports Sonar as
  "not configured" until the variables below exist; it never fabricates a pass.

```powershell
Copy-Item .env.example .env   # then edit locally; .env is gitignored
```

| Variable | Meaning |
| --- | --- |
| `OMEGA_MODEL` | Live model as `<vendor>:<model-id>` (model-id may contain slashes), e.g. `nvidia:nvidia/nemotron-3-ultra-550b-a55b` |
| `NVIDIA_API_KEY` | **Required for library runs** (change the variable name with your vendor: `<VENDOR>_API_KEY`). `createProviderFromModel` always reads the vendor key from the environment (`apiKey` option, else `<VENDOR>_API_KEY`); credentials stored by `omega setup`/`omega auth login` in `~/.omega` are used by the Omega CLI, **not** by the SDK, so the same key must also be in your local `.env`. Doctor names the missing variable; it never prints values. |
| `SONAR_HOST_URL`, `SONAR_PROJECT_KEY`, `SONAR_ORG`, `SONAR_TOKEN` | SonarQube Cloud read access (later milestones) |
| `GITHUB_REPOSITORY` | `owner/repo` slug (later milestones) |

Local-only state (`.env`, `.omega/`, `.state/`) is gitignored. Checkpoints are
saved atomically under `.state/<run-id>/` before the next step runs, so a
killed process can resume without replaying completed steps (Milestone D
proves this live; fixtures in `test/` are labelled as such and are never used
for the live demonstration).

## Development notes / honesty rules

- Tirion is the primary builder for this codebase: the implementation was
  written and iteratively refined in Tirion sessions, and Tirion is the
  supervised worker agent. **Codex assisted with research, planning, and
  code review.** Omega model calls (Scout/Examiner at runtime) are produced
  by the configured provider, not by Codex or Tirion.
- No secrets in git, ever. `npm test` must pass offline. Live calls:
  `npm run doctor` makes **one real provider ping** (a tiny metered model
  call) whenever `OMEGA_MODEL` and its key are present — it is skipped,
  with a recorded FAIL, when the key is absent; `doctor --live` adds the
  full Scout → Examiner handoff (two or more model calls) and a headless
  Tirion probe (billed by Tirion's provider). `smoke` and `tirion:smoke`
  are likewise live. Doctor is therefore neither free nor offline.
- Nothing in `runs/` or any report is written by hand: logs come from real
  runs or they do not exist.

## Layout

```
src/gate.js            pure decision function under watch (stale-SHA guard)
src/config.js          env loading (no secret logging)
src/cli.js             doctor | smoke | tirion-smoke commands
src/doctor.js          environment checks
src/omega/provider.js  createProviderFromModel -> ProviderRegistry
src/omega/tools.js     deterministic read_case tool (path-confined)
src/omega/scout.js     Scout agent spec
src/omega/examiner.js  Examiner agent spec
src/omega/workflow.js  input -> read_case -> Scout -> Examiner -> output
src/omega/checkpoints.js  atomic checkpoint saver/loader (recipe 39)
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
