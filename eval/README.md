# Chaox AI eval

Measures how reliably AI models write simulations that **run** and **behave** with plain Python and the `chaox`
API (`runtime/`), in one arm, **new**: the guide (`chaox guide`) is the system prompt, with one added line asking
for the whole file in one python code block; `chaox check` and `chaox run` check and run the code, and their
errors are fed back.

Each of the 20 tasks is a request as a user would write it, from a bouncing ball to an M/M/c queue with
balking, plus a **behaviour check**: code that reads the run's metrics (and, where the prompt asks for a
picture, its frames) and tests what a correct model does, such as conservation, positivity, known values,
how fast things spread or how the model responds to its parameters. The prompt names the metrics to emit, so
the check finds them. The harness stays in the repository for tuning the guide.

## Setup

```bash
cd eval
uv sync                      # Python 3.14 with chaox (from ../runtime) and the packages.json versions
uv run pytest                # the whole pipeline with the stub provider; no keys needed
```

## Running

From `eval/`, try it with the stub provider.

```bash
uv run chaox-eval --list-tasks
uv run chaox-eval --show-prompt new
uv run chaox-eval --references --seeds 5
uv run chaox-eval
```

A real provider uses your account's quota. For example, with a key in the macOS keychain, run

```bash
uv run chaox-eval \
  --provider gemini --model gemini-3.8-flash --tasks all --repeats 3 \
  --key-command "security find-generic-password -s chaox-eval-gemini -w"
```

The settings below belong to the evaluation harness. Chaox itself leaves the
temperature to the model.

| Option | Default | |
|---|---|---|
| `--arms` | `new` | the only arm |
| `--provider` | `stub` | `anthropic`, `openai` (any OpenAI-compatible server), `gemini`, `stub` |
| `--model` | per provider | `claude-opus-5-5`, `gemini-3.8-flash`; OpenAI has no default |
| `--key-command CMD` | | a command that prints the API key (run without a shell); see "Keys" |
| `--tasks` | `all` | `easy`, `medium`, `hard` or task ids, comma-separated |
| `--repeats` | 1 | trials per task and arm |
| `--retries` | 3 | repairs after the first attempt |
| `--temperature` | 0.4 | use `none` to leave it to the provider |
| `--max-tokens` | 32768 | output limit per call with the model's thinking, matching the app's default `Ai:Agent:MaxOutputTokens` |
| `--effort` | | how much the model thinks: Anthropic `output_config.effort`, OpenAI-compatible `reasoning_effort` |
| `--jobs` | 4 | trials in parallel |
| `--max-quota-errors` | 3 | stop after this many quota errors in a row (see "Quota"); 0 never stops |
| `--new-run-timeout` | 120 | seconds a run may take |
| `--slow-after` | 60 | a run that takes longer is reported as **too slow** |
| `--guide FILE` | `chaox guide` | the system prompt, for tuning |
| `--stub-script FILE` | | canned replies for the stub provider (see `providers/stub.py`) |
| `--no-os-sandbox` | | skip `sandbox-exec`/`unshare` (subprocesses with limits remain) |
| `--allow-unisolated` | | run a real provider even where there is no OS isolation (see "Sandbox") |

Providers read their settings from the environment: `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`,
`OPENAI_MAX_TOKENS_FIELD`, `GEMINI_BASE_URL`, and default models from `CHAOX_EVAL_<PROVIDER>_MODEL`.
`CHAOX_EVAL_CHAOX` sets the `chaox` command (default: the one in this environment).

A temperature isn't sent where the API refuses one: the Anthropic Messages API (since API version
2026-10-21) and OpenAI's reasoning models; any other server that answers 400 about the temperature gets the
request again without it. `config.json` records the temperature asked for, what was sent and why.

Ctrl-C stops paying for more: no new model calls start, running commands are killed, and a partial report is
written (and written again once the calls already in flight return). A second Ctrl-C quits at once.

### Quota

Rate limits (requests or tokens per minute) are retried with backoff, waiting as long as the provider asks
(`Retry-After`, or Gemini's `retryDelay`, up to two minutes). An error that says the quota or credit is used up isn't
retried, since waiting won't help: OpenAI's `insufficient_quota`, a Gemini quota per day or of zero ("You exceeded your
current quota" for anything but a per-minute limit), Anthropic's "credit balance is too low" and spend limits, and HTTP
402. After `--max-quota-errors` (3) of them in a row, with no reply between, the eval stops: no new model calls start,
trials in progress end at their next call (unscored), trials that haven't started aren't run, and `chaox-eval` says
why and exits 3. The report says so at the top, with the last error, and `config.json` has
`stopped: {reason: "quota", quota_errors, message, trials_not_run}`. Add quota or credit (or wait for a daily quota to
reset) and run it again.

### Keys

`--key-command` runs a command that prints the key and keeps it only in the harness's memory: in no process's
environment. `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) work too, but a
key exported in the shell is part of the starting environment of every process that shell starts, which other
processes of the same user can read (see "Sandbox"). Keys are never written to results or logs, never passed to
generated code, and redacted from everything the harness stores or sends back to a model.

## How a trial runs

1. The model gets the arm's system prompt and the task's prompt.
2. The reply's code blocks (`python`, `py` or untagged) are tried in order; the first that passes
   `chaox check`, after refusing unguarded imports of modules Chaox doesn't have, is used.
3. The code runs for the task's steps and `dt` (every parameter set the task lists), then the behaviour check
   reads the outputs.
4. Errors go back to the model, at most `--retries` times: check problems with their tracebacks, and run
   errors. Behaviour checks are never fed back.

## Scoring

- **Runs**: the final code ran every requested step, of every run the task asks for, without an error and
  within the arm's timeout. A run that `done()` stops early hasn't run every step (no task allows stopping
  early; a task can say otherwise with `early_stop=True`).
- **Behaves**: it runs and its behaviour check passed.
- **Too slow**: a run timed out, or finished but took longer than `--slow-after` (60 s). A slow run that
  finished still has its behaviour checked; *behaves within the budget* counts only the ones that weren't
  slow. The report also gives each run's simulation time and steps per second, since speed matters to users.
- **@1**: the same for the first attempt alone (no repairs).
- **Parameters**: when a task runs the code with parameter values the code doesn't declare, the run goes ahead
  on the code's own values and the trial fails its behaviour check saying which parameters are missing: runs,
  doesn't behave.
- **Cut short**: an attempt the provider, the harness or Ctrl-C cut short isn't scored. A trial whose repair
  hit a provider error still counts at @1 if its first attempt got a reply.

Every rate comes with a Wilson 95% interval. Given two arms (such as a second guide), the report also pairs them
by task: each task's rate in one arm minus the other, with the mean difference, a 95% t-interval over tasks and a
sign test.

## Sandbox

Generated code, and the `chaox` commands that read it, only run in subprocesses, never in
the harness process. They don't start from the harness either: a **sandbox host**, a process the harness starts
with an environment built from nothing (no keys), starts them, so the harness doesn't parent the sandboxes.
Each command runs:

- in its own temporary directory, which is also its `HOME` and `TMPDIR`, with a minimal environment;
- under a wall-clock timeout; whenever it ends its whole process group is killed, and so is any process that
  left the group (`setsid`, `setpgid`) but still carries the command's marker variable in its environment;
- with CPU-time, file-size and core-dump limits, and an address-space limit on Linux;
- on macOS, under `sandbox-exec`: no network, no writes outside its directory, and no reading files under the
  user's home directory except the eval, the runtime and their Pythons;
- on Linux where unprivileged user namespaces are allowed, under `unshare`: its own network namespace (no
  network) and its own PID namespace with its own `/proc`, so it sees no other process.

What remains:

- On macOS a process can read the **starting environment** of any process of the same user
  (`sysctl KERN_PROCARGS2`); `sandbox-exec` can't deny it. A key exported in the shell that starts the eval is
  therefore readable by generated code; it has no network to send it on, and everything the harness keeps or
  feeds back is redacted. `--key-command` avoids the exposure.
- On Linux the sandbox doesn't restrict reading files.
- A process that leaves the command's process group *and* starts a program with a fresh environment loses the
  marker and can outlive the command, except under `unshare`, where the PID namespace ends with the command.
- Where there's no OS isolation (Linux without user namespaces, as on GitHub's runners, or
  `--no-os-sandbox`), generated code can read other processes' environments and reach the network. The CLI
  refuses a real provider there unless `--allow-unisolated` is given: use a throwaway VM or container.
- None of this is a boundary against deliberately hostile code; it keeps a model's mistakes contained.

## Results

`results/<UTC time>-<provider>-<model>/` (ignored by git):

| File | |
|---|---|
| `report.md` | summary, paired comparison, by difficulty, by task, the trials that didn't behave (with links), settings |
| `summary.json` | the same numbers, for comparing runs |
| `config.json` | provider, model, temperature (asked for and sent), max tokens, timeouts, arm versions and prompt hashes, sandbox; `interrupted` (Ctrl-C) or `stopped` (quota) |
| `prompts/<arm>.txt` | the exact system prompts |
| `attempts.jsonl` | one line per model call: tokens, time, temperature, stop reason, stage reached, errors, run times, check result |
| `trials.jsonl` | one line per trial: runs, behaves, too slow, @1, attempts, tokens, times, steps per second, why it failed |
| `trials/<task>/<arm>-r<n>/` | `transcript.md`, each attempt's code, the metrics of the runs that were checked |

The transcripts and code are there for the third score in the design, *looks right*: a quick human pass.

## Tasks

| Task | Difficulty | The check expects |
|---|---|---|
| `bouncing_ball` | easy | height ≥ 0, falling first (velocity < 0), 2 bounces in 5 s, no energy gained, ~41% left after two bounces |
| `random_walk` | easy | mean position near 0, mean squared displacement ≈ steps, the 2,000 walkers shown |
| `lotka_volterra` | easy | positive populations, the invariant conserved, the trajectory within 0.01% of the exact solution |
| `game_of_life` | easy | the glider keeps 5 cells and, 4k steps later, is the same board moved k cells diagonally across the wrapped edges |
| `boltzmann_wealth` | easy | wealth conserved, never negative, Gini settles near 0.5 |
| `heat_diffusion` | easy | heat conserved, max only falls, min only rises, the hot corner cools and the far corner warms as the scheme says (insulated, not periodic, edges) |
| `forest_fire` | medium | trees + burning + ash conserved, the fire starts in one column, spreads at the 4-neighbour speed without wrapping, crosses and dies out |
| `traffic` | medium | cars conserved, no overlaps, starts stopped, mean speed ≈ 1.7 (the rules in Nagel–Schreckenberg order), flow = density × speed |
| `schelling` | medium | agents conserved, segregation rises above 0.7, unhappy agents settle |
| `boids` | medium | speeds in [0.5, 2], polarization ≥ 0.65, birds neither collapse nor stay apart, positions in the world, nearest distances measured across the edges |
| `opinion_dynamics` | medium | mean opinion conserved, spread and range only shrink, opinions converge, and only along the network's links |
| `sandpile` | medium | grains = added − lost, heights ≤ 3, critical density ~2.1, large avalanches |
| `kuramoto` | medium | mean frequency conserved, order parameter settles at 0.93–0.985 (K = 4) |
| `double_pendulum` | medium | starts at rest at the given angles, energy (recomputed from the state) conserved by RK4, the emitted energy matches |
| `epidemic_params` | medium | three runs with different `beta`: S+I+R conserved, final sizes as SIR theory says |
| `predator_prey` | hard | whole, non-negative counts, no revival or more than doubling, deaths happen, grass is eaten and regrows |
| `sir_network` | hard | S+I+R+V = 1000, exactly 300 vaccinated and never infected, an outbreak that ends |
| `mmc_queue` | hard | customers conserved, line ≤ 10, short line below capacity, full line and ~40% balking above |
| `ising` | hard | the starting state has E/N = −2 exactly (periodic), magnetized at T = 1.5, disordered at T = 4, energies in calibrated ranges |
| `ant_foraging` | hard | food conserved, pheromone bounded and evaporating 5% per step, food reaches the nest |

Where the prompt asks to show something without naming it, the check looks for a channel of that kind and
size (2D scatter, heatmap, network), whatever its name. The agent-based tasks (`predator_prey`, `schelling`,
`ant_foraging`) check invariants and emergent behaviour, not every rate in the prompt.

**References.** Each task has a reference solution in the new API (`references/<task>.py`) and at least one
broken variant that still runs: a plausible modelling bug (`references/broken/<task>.py`) and, for nine tasks,
a requirement of the prompt a model might miss (`references/broken/<task>-<what>.py`: periodic edges, the
wrong rule order, people meeting off the network...). The tests run them through `chaox` and require every
reference to pass and every broken variant to fail, for seeds 1–5 on stochastic tasks; thresholds were
calibrated over 20 or more seeds (the comments in each task say what was measured).

**Adding a task**: a module in `src/chaox_eval/tasks/` that defines `TASK` (prompt, steps, `dt`, metric names,
optional parameter runs, check), its id in `TASK_IDS`, a reference and broken variants. Run
`uv run chaox-eval --references --seeds 20 --tasks <id>`, then `uv run pytest`.

## Development

```bash
uv run pytest
uv run ruff check src tests && uv run ruff format --check src tests
uv run mypy
```

License: AGPL-3.0-only, like the rest of the repository.
