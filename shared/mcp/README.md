# Chaox MCP tools (`shared/mcp/`)

The one contract for Chaox's MCP servers: the hosted `/mcp` endpoint (in `backend/`) and the local `chaox mcp`
(in [`runtime/`](../../runtime/)) serve exactly the tools in [`tools.json`](tools.json). It is contract C12 in
the Chaox contracts. The local server ships a copy as package data; the hosted one embeds it.

Licensed under the [Apache License 2.0](LICENSE), like the `chaox` package that ships it.

## Layout

```text
tools.json          the contract: instructions, guide topics, resources, tools, $defs
validate.py         checks tools.json and the fixtures (--write regenerates each tool's $defs)
fixtures/<tool>.json  sample inputs (valid and invalid) and outputs (results and errors) for each tool
test/contract.py    drives a server (stdio or Streamable HTTP) through the contract's scenarios
pyproject.toml      the checks' dependencies (jsonschema, the MCP Python SDK); uv.lock pins them
```

## `tools.json`

| Key | What it is |
|---|---|
| `version` | The contract's version (1). |
| `instructions` | The server instructions both servers return from `initialize`. |
| `guide.topics` | `get_guide` topic → the `##` heading of `runtime/src/chaox/guide.md` it returns. `overview` is the whole guide. |
| `resources` | The resources both servers list: the player (`ui://chaox/player`, MCP Apps) and the guide (`chaox://guide`, `chaox://guide/<topic>`, Markdown). |
| `tools` | Every tool as `tools/list` returns it: `name`, `title`, `description`, `inputSchema`, `outputSchema`, `annotations` and, for `run_simulation` and `get_run`, `_meta.ui.resourceUri`. |
| `$defs` | The shapes results are made of: `RunResult`, `ToolError`, `CheckResult`, `ParamJSON`, `ChannelIndex`, `LogEntry`, `RunError` and the rest. |

**Schemas.** They are JSON Schema 2020-12, written in the subset that draft-07 reads the same way, because
clients validate with either (the TypeScript SDK's Ajv defaults to draft-07, the Python SDK uses 2020-12): no
`$schema`, no `prefixItems`, no `$ref` with sibling keywords, no `format`. They also pass Ajv's strict mode: a
`type` list is only ever `[T, "null"]` (several types are an `anyOf`), and every `required` name is among the
same schema's `properties`. Every root is `"type": "object"`.
Input schemas have no `$ref` (models read them) and `additionalProperties: false`.

**Output schemas accept errors too.** Each `outputSchema` is `{"type": "object", "anyOf": [<the result>,
ToolError]}`. A tool error is a result with `isError: true` and `structuredContent: {"error": {...}}`, and the
TypeScript SDK validates `structuredContent` against `outputSchema` even for error results: without the
`ToolError` branch, every tool error would reach the model as a validation failure instead of the message.

**Each tool carries its own `$defs`.** Clients see one tool's schema at a time, so a tool's `outputSchema` holds
copies of the top-level `$defs` it uses. Edit the top-level `$defs`, then run `validate.py --write` to copy them
in; the check fails when a copy differs.

## What a server must do

- With full permissions, `tools/list` returns `tools` exactly (the contract test compares them as JSON).
  The hosted server filters this list to match API key permissions and workspace role. `initialize` returns
  `instructions`. `resources/list` includes `resources`; reading `ui://chaox/player` gives
  `text/html;profile=mcp-app` (C14).
- A tool result has `structuredContent` that validates against the tool's `outputSchema`, and a text `content`
  block for clients that don't read structured content: a short summary and, for the tools whose payload is the
  point, the payload too (MCP: a tool with structured content SHOULD also return it as text). `search_examples`: each
  example's title, description and code (in a fence longer than any run of backticks in it) and its data files with
  their `text`; `get_simulation`: the code, README and data files with the start of their previews; `get_run_data`:
  the inline `data` as it is after the summary line (CSV text, or the JSON rows); `get_data_file`: the `text` read,
  after the summary line. The text never contains recordings, signed links or base64.
- A run that failed on a data file it doesn't have (`error.data_file`) says in `error.message` how to give it one:
  code alone runs without data files (save it, `put_data_file` the file, run it with `simulation_id`), and a saved
  simulation takes the file with `put_data_file`.
- An argument missing that has an `enum` gets an `invalid-input` message that lists the values (`what` is required:
  metrics or logs).
- **Errors** are results with `isError: true`, `structuredContent: {"error": {"code", "message", "detail"?,
  "links"?}}` and the message as text, never JSON-RPC errors. Arguments that don't match `inputSchema` (checked
  by the server) are `invalid-input`, and the message says what is wrong and where; so is `run_simulation` without `code` or
  `simulation_id`. An unknown run or simulation is `not-found`; code over 256 KB (UTF-8) is `too-large`.
- A run that fails (the simulation raised) is a normal `RunResult` with `status: failed` and `error`, not a
  tool error.
- `get_guide`: the topic's text runs from its `## ` heading to the next `## ` heading.
- `search_examples` searches `runtime/examples/*.py`: `id` is the file name without `.py`, `title` and
  `description` are the docstring's first line and the rest, `packages` the supported packages it imports.
  `data_files` are the files it reads with a literal `cx.data("name")` that `runtime/examples/data/` has, in the order
  it names them: `{name, size}` with the content as `text` (UTF-8 without NUL bytes) or `base64`, up to 256 KB a file
  (a larger one has neither), what `put_data_file` takes. How results are ranked is up to the server.
- `RunResult.metrics[name].points` keeps at most 100 `[step, value]` pairs of every recorded value: all of
  them up to 100, else the rows at indices `round(i * (n - 1) / 99)` for `i` in 0..99. `last`, `min`, `max` and
  `mean` cover every recorded value (nulls skipped; `last` is the last row's value).
- `RunResult.recording` is set once a run has ended with a recording: signed URLs for every file the run's
  manifest lists (hosted), or the files as base64 (local, up to 5 MB in all, and only for clients that
  negotiated MCP Apps); else `null`. `params_schema` (the declared parameters, for the player's form) and `path`
  (local: the run directory) are optional.
- `wait_seconds` is at most 25 s on both servers: a TypeScript SDK client's requests time out after 60 s by
  default. `workspace` is ignored by the local server.
- `check_simulation` and `run_simulation` run code, so their annotations are `readOnlyHint: false` and
  `openWorldHint: true`, with `destructiveHint` left to its default (true): clients approve read-only tools
  without asking. The other tools are read-only, except `save_simulation`, the two that replace or delete a data
  file, `put_data_file` and `delete_data_file`, and `cancel_sweep`, which stops a sweep (these three are
  `destructiveHint: true`, `idempotentHint: true`). Both servers use the same ones.
- `run_simulation` and `get_run` carry `_meta.ui.resourceUri` and the flat `_meta["ui/resourceUri"]` that older
  MCP Apps hosts read.
- **Version notes**: `save_simulation`'s `notes` go only with `simulation_id` and `new_version` (else
  `invalid-input`), on the version `new_version` locks. Keep them as plain text: `\r\n` and `\r` become `\n`, control
  characters other than `\n` and `\t` are dropped, the ends are trimmed, and blank notes are `null`; more than 2,000
  characters after that is `invalid-input`. `get_simulation`'s `versions` give each version's `notes`, `null` on the
  current, unlocked one, and its text lists them newest first.
- **Data files** (C16): `put_data_file`, `get_data_file`, `delete_data_file` and `get_simulation`'s `data_files`.
  - Names match `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$` and don't end in `.`. Check them exactly: a regex `$` also
    matches before a final newline in Python and .NET.
  - `put_data_file` takes exactly one of `text` (stored as UTF-8) or `base64` (standard, padded). Neither, both, or
    base64 that doesn't decode is `invalid-input`; more than 5 MB (5,242,880 bytes) decoded is `too-large`; a
    version over the server's file count or total (by default 20 files, 100 MB) is `limit-reached`.
  - Files belong to versions. `put_data_file` and `delete_data_file` change the current version, the one
    `save_simulation` writes code to. A new version (`new_version`) starts with the current version's files, and
    locked versions keep theirs.
  - Lists of files are sorted by name. An unknown simulation, version or file is `not-found`, and a missing file's
    message names the files there are.
  - Text: a file's start is text when it decodes as UTF-8 (a character cut at the end is dropped) and holds no NUL
    byte. `get_simulation` gives such a file a `preview`: its first 20 lines, line ends kept, at most 2 KB.
    `get_data_file` gives the first `max_bytes` as `text` by the same rule, and `truncated` is `size > max_bytes`.
    Lines end at `\n`.
  - A check problem or a run error that a missing data file causes carries `data_file`, the file's name: the
    check's warning "sim.py reads data file 'x.csv', which this simulation doesn't have" (phase `load`), and the
    error from `cx.data`'s `FileNotFoundError` (whatever its phase). A server whose `save_simulation` checks the code
    doesn't refuse an error that has `data_file`, since files can be put only once a simulation is saved.
  - `check_simulation` with `simulation_id` (and `version`) checks the code with that version's files.
    `run_simulation` and `sweep` with `simulation_id` run with the files of the version they run; `code` alone has
    none.
- `sweep` (C15) takes a spec (`axes`, `mode`, `samples`, `sample_seed`, `goal`, `seeds`, `params`, `steps`, `dt`, `kind`,
  `metrics`) and code or a simulation, and expands it as the hosted server's `SweepSpec` does: grid points with the
  first axis varying slowest, ranges rounded to 12 significant digits (integers half away from zero, repeats dropped),
  random points from SplitMix64 seeded with `sample_seed`, and run `i` at point `i % points` with seed
  `seeds[i / points]`. A search ([Searches](../../docs/CONTRACTS.md#searches)) runs point `i / seeds` with seed
  `seeds[i % seeds]`, in rounds. Both servers' tests assert the same random points and the same tries of a search. Values that don't fit a parameter's
  declaration, or a sweep over the server's run cap (`limit-reached`), are tool errors.
- `SweepResult.points` (at most 200) gives per point `n` (eligible complete runs) and, per
  value column (`summary.key` for summary numbers, then the metrics' last values), the mean, the sample standard
  deviation (null below two values), min and max of those runs' finite values. A search's points come best first, each
  with `goal`: its number, or null when a run of it didn't give one. `sweep` runs code, so its annotations are
  `run_simulation`'s; `get_sweep` is read-only.
- `inspect_metric` checks one named metric over an inclusive recorded step range. The first 0–50 points are
  returned (default 10), and the earliest min, max and optional threshold match are computed across the entire
  range, skipping empty values. Count missing observations separately. Hosted results link to the authorized
  replay at a step. Local observations have null URLs.
- `compare_runs` takes two to six `run_ids` (each once: a run given twice is `invalid-input`; one the caller can't
  read is `not-found`) and answers them in the order given, each with `RunResult`'s fields but `metrics`,
  `channels`, `logs_tail`, `recording`, `params_schema` and `path`. `params` holds the parameters whose values differ
  (a run without one has `null` there) and `same_params` those every run has with the same value, both sorted by name;
  values compare as JSON (1 and 1.0 are equal, `true` and 1 are not). `metrics` keeps the names asked for, in that
  order, that some run recorded (else the first 32 in the order the runs recorded them, run by run), and
  `metrics_total` counts every name recorded. Each metric's `last`, `min`, `max` and `mean` are `RunResult`'s per run
  (`null` where a run lacks it), and `points[run]` is at most `points` (default 20) of that run's `RunResult` points:
  all of them up to that many, else index `round(i * (m - 1) / (points - 1))` (half to even) for `i` in
  0..points-1, or only the last when `points` is 1. The text is a table of each run's status, seed, differing
  parameters and the first eight metrics' last values. It is read-only, and the hosted server counts it with the
  running tools (it reads up to six recordings).
- `cancel_sweep` starts no more of a sweep's runs and cancels those still going (status `canceled`; the runs that
  ended keep their results), and answers its `SweepResult` at once. A sweep that has ended keeps its status: cancelling
  it again is not an error. An unknown sweep, or one the caller can't read, is `not-found`.
- `list_simulations` takes `packages` (supported names: simulations whose code imports all of them) and
  `has_data_files`, as a gallery filters: both read the version a gallery shows, the latest locked version or else the
  current one. Every entry has `thumbnail_url`: the hosted server's absolute
  `{public URL}/api/simulations/{id}/thumbnail?v=...` when the simulation has a thumbnail, else `null`. The local
  server has no thumbnails (always `null`), applies the filters to its own saved simulations, and has no public
  gallery (`scope: public` lists nothing).

## Checks

```bash
uv run --project shared/mcp python shared/mcp/validate.py            # the schemas, $defs copies and fixtures
uv run --project shared/mcp python shared/mcp/validate.py --write    # after editing $defs: copy and reformat
```

`runtime/scripts/sync-mcp.py` copies `tools.json` into the `chaox` package (`runtime/src/chaox/mcp/tools.json`);
`--check` fails when the copy differs, and CI runs it.

### Contract tests

`test/contract.py` connects to a server and checks `tools/list` against `tools.json`, then runs the scenarios: guide
topics, an examples search, the example that reads a data file (saved with it and run), a check with a syntax error (a
problem with a line), a quick run of an example (a `RunResult` with at most 100 points per metric and a recording),
`get_run`, `get_run_data` as CSV, `compare_runs` (a second run of the example, its errors), save, list and get, data files (put as text and base64, previews, reads, a check and
runs that read them, delete, a new version that keeps them) and their errors, the payload in the text content of
`search_examples`, `get_simulation`, `get_run_data` and `get_data_file`, the example that reads a data file run as code
alone (its error says what to do), a small sweep (2 points × 2 seeds, its per-point stats checked) and its errors,
cancelling a sweep (a slow one, again, and one that has ended), the list filters, and the `not-found` and
`invalid-input` errors. Every result must validate against its tool's `outputSchema`.

```bash
# Local (stdio): the command that starts the server, after --
uv run --project shared/mcp python shared/mcp/test/contract.py -- uv run --project "$PWD/runtime" chaox mcp

# Hosted (Streamable HTTP with an API key)
CHAOX_MCP_URL=http://localhost:8080/mcp CHAOX_MCP_TOKEN=chx_... \
  uv run --project shared/mcp python shared/mcp/test/contract.py
```

The local mode starts the server in a fresh temporary directory (so its runs and simulations go there, and paths in the
command must be absolute). The API key needs the `read`, `run` and `write` scopes; for the test stack
`test/e2e/credentials.sh key USERNAME` makes one. The scenarios save private simulations named "Contract test ..." in the
key's workspace, which stay (an API key can't delete them), and run checks, quick runs (two of the boids example, and
three reading data files, one of them run without its file), a sweep of four quick runs and a sweep of slow runs that it
cancels. `-k WORD` picks scenarios, `--mode auto` negotiates the 2026-07-28 protocol where the server has it, and `-v`
prints every result. The scenarios make more runs and checks than a server allows a person in a minute (30 by default),
so a call answered `unavailable` with `retry_after_seconds` is asked again after that wait, as an agent would (twice at
most). The client advertises MCP Apps, so the local server returns inline recordings.

## Changing the contract

The tools are what models read and what both servers implement, so a change is a contract change: describe it
under **Contract changes** in the PR, update both servers (or say which follows), and run the checks above. Keep
descriptions short and written for models: what the tool does, when to use it, what to do next.
