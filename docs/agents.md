---
title: Assistants and API keys
description: "Let ChatGPT, Claude, Gemini, Codex, Claude Code or VS Code find, write, run and compare Chaox simulations, on your machine or in one of your workspaces."
---

Assistants use Chaox through [MCP](https://modelcontextprotocol.io), the Model Context Protocol. There are three ways:

- **[Connected through your account](#connect-an-assistant)**: ChatGPT, Claude or Gemini works in one workspace and proposes
  runs that you approve.
- **[With an API key](#api-keys)**: a coding agent works in one workspace with the developer tools.
- **[On your machine](#the-local-server)**: `chaox mcp` runs simulations as local Python. It needs no account.

Clients that support MCP Apps show each run in a player inside the conversation.

## Connect an assistant

Open **Settings**, then **Connect an assistant** (`/connect`), choose your client and follow the steps. You sign in to Accounts and
choose **one** workspace and what the assistant may do there. [Set up your assistant](connect.md) has the steps for each client, how to
end a connection, and what to do when one doesn't work.

Try "Show my recent simulations, then compare the last two runs of my model."

| Permission | What the assistant can do | Tools |
|---|---|---|
| Read (always) | Find simulations and runs, read results and metrics, replay and compare runs, and read the guide and the examples | `list_simulations`, `get_simulation`, `list_runs`, `get_run`, `compare_runs`, `inspect_metric`, `get_guide`, `search_examples` |
| Read source | Read the Python code of the current version | `get_source` |
| Edit | Create private simulations, or save a new version of one. The code and files before it are kept | `create_simulation`, `update_simulation` |
| Propose runs | Prepare a run or a sweep of a saved simulation for you to approve in Chaox | `propose_run`, `propose_sweep` |

When an assistant saves a simulation, Chaox reads the code without running it and tells the assistant about mistakes that would stop
a run, such as a syntax error. It refuses a proposal with a parameter that the code doesn't have. After you approve a sweep, the
assistant finds it with `list_runs`, with the parameters and results of its runs.

Viewers can grant only Read. An assistant can't download input files, read logs, publish, or
run code by itself. A simulation can still show its data in its results, so read the code before you approve a run,
above all after an assistant changed it.

A proposal shows the workspace, version, settings, number of runs and resources. Approve or decline it in Chaox within
15 minutes. When the version, a file or a limit changed in the meantime, the assistant has to propose it again.
Approved runs count towards the workspace's usage, with the model calls they make. They go on when you end the connection.

## API keys

Open **Settings → API keys**, choose the workspace, name the key and pick its permissions. A key lasts 1 to 365 days (90
unless you change it) and is shown once, so put it into your client's secret store right away. Use one key per client and
revoke it on the same page. A key never has more access than you do: a Viewer's keys only read, and a key stops when you
leave the Team. Owners and Admins of a Team see everyone's keys there and can revoke them.

| Permission | Tools |
|---|---|
| Read (always) | `get_guide`, `search_examples`, `get_run`, `get_run_data`, `inspect_metric`, `compare_runs`, `list_simulations`, `get_simulation`, `get_sweep`, `get_data_file` |
| Run | `check_simulation`, `run_simulation`, `sweep`, `cancel_sweep` |
| Write | `save_simulation`, `put_data_file`, `delete_data_file` |

**Read** includes code, data files and recordings. **Run** spends the workspace's usage. Without it, saving a draft
doesn't load the code or read its parameters. The same key works on the
[HTTP API](CONTRACTS.md#authentication-and-access), where it can read and start checks, runs and sweeps:

```bash
curl -H "Authorization: Bearer $CHAOX_TOKEN" "$CHAOX_URL/api/workspaces"
```

A key does what you may do now: Chaox asks Accounts for your role and plan again at most every ten minutes. It goes when you
leave the workspace.

### Claude Code

```bash
claude mcp add --transport http chaox https://chaox.example.com/mcp --header "Authorization: Bearer chx_..."
```

### Codex

In `~/.codex/config.toml`, with the key in the environment variable it names:

```toml
[mcp_servers.chaox]
url = "https://chaox.example.com/mcp"
bearer_token_env_var = "CHAOX_TOKEN"
```

### VS Code

In `.vscode/mcp.json`. VS Code asks for the key once and keeps it in its secret storage:

```json
{
  "inputs": [
    { "type": "promptString", "id": "chaox-key", "description": "Chaox API key", "password": true }
  ],
  "servers": {
    "chaox": {
      "type": "http",
      "url": "https://chaox.example.com/mcp",
      "headers": { "Authorization": "Bearer ${input:chaox-key}" }
    }
  }
}
```

### Limits

- `run_simulation` waits up to 25 seconds. A longer run goes on, and the agent follows it with `get_run`. A quick run
  stops after a minute. `kind: "batch"` is for longer ones.
- An agent can start 30 checks, runs, sweeps and saves, or read that many results, in a minute. Requests may carry 8 MiB,
  enough for a data file of 5 MB.
- A sweep's runs are ordinary server runs: they count towards the usage and the plan's limits. A sweep that runs out of
  usage ends early as `partial` and keeps its results.
- New simulations are private, and only a person can publish. A new version of a private simulation first locks the
  code and files before it.
- A key can't download a sweep's original inputs. [Export them](data-files.md#keeping-an-experiment-reproducible) in the
  app.

### Push and pull from the command line

`chaox push` and `chaox pull` move a simulation and its data files between your machine and a Chaox server, with the
same tools. They need only `pip install chaox`.

```bash
export CHAOX_URL=https://chaox.example.com
# Set CHAOX_TOKEN to an API key through your secret manager: Read to pull, Read and Write to push.

chaox push epidemic.py                      # a new private simulation, with the files in data/ next to it
chaox push epidemic.py                      # after an edit: the same simulation, only what changed
chaox push epidemic.py --new-version        # lock the current version and save this as the next
chaox pull "$SIMULATION_ID"                 # or a simulation's address
chaox pull "$CHAOX_URL/simulations/$SIMULATION_ID" --out sim.py --version 2
```

- The key is read from `CHAOX_TOKEN` only, so it stays out of your shell history. It goes to the server's `/mcp` over
  HTTPS and never follows a redirect.
- `.chaox/remote.json` next to the file remembers which simulation it belongs to on each server. `--create` makes a new
  one, and `--id ID` pushes to another. `--name` and `--description` change those.
- Neither side loses work. A push refuses to replace code or a file that changed on the server since your last push or
  pull, and a pull refuses to replace changes of yours. `--force` replaces them. A push never deletes a file that is only
  on the server, but it names it.
- Data files may have 5 MB each. Upload larger ones in the app.
- A GitHub Actions workflow can [push on every commit](github.md#send-each-push-to-chaox).
- `--json` prints what was done. The command exits with 1 when the server refused and 2 for a wrong address or option.

## The local server

`chaox mcp` is part of the `chaox` Python package and needs Python 3.11 or later. The client starts it and stops it at the
end of the session.

```bash
claude mcp add chaox -- uvx --from 'chaox[mcp]' chaox mcp     # Claude Code
codex mcp add chaox -- uvx --from 'chaox[mcp]' chaox mcp      # Codex
```

`uvx` downloads and caches the package. To choose the environment yourself, run `pip install 'chaox[mcp]'` and use
`chaox mcp` as the command. The `mcp` extra adds the packages that simulations can use.

In VS Code, put this in `.vscode/mcp.json`:

```json
{
  "servers": {
    "chaox": {
      "type": "stdio",
      "command": "uvx",
      "args": ["--from", "chaox[mcp]", "chaox", "mcp"]
    }
  }
}
```

In Claude Desktop, edit the configuration file (Settings, Developer, Edit Config). It starts servers outside your
projects, so name a folder. If it can't find `uvx`, give its full path (`which uvx` prints it).

```json
{
  "mcpServers": {
    "chaox": {
      "command": "uvx",
      "args": ["--from", "chaox[mcp]", "chaox", "mcp", "--dir", "/Users/you/chaox"]
    }
  }
}
```

| Option | Default | What it sets |
|---|---|---|
| `--dir DIR` | `./.chaox` | Where runs and saved simulations go |
| `--quick-seconds S` | 60 | A quick run's time limit |
| `--batch-seconds S` | 3600 | A batch run's time limit |
| `--max-runs N` | 4 | How many runs go at once |
| `--jobs N` | half the CPUs | How many runs of sweeps go at once, besides those |
| `--max-sweep-runs N` | 200 | The most runs (points × seeds) of one sweep |

A run stops between steps when its time is up, with status `time_limit`, and keeps what it has. A step that never returns
is stopped a little later, and the run ends as `error`. A check gets 30 seconds.

Everything is kept as files:

```text
.chaox/runs/<run id>/          the recording: run.json, sim.py, metrics.csv, logs.jsonl, frames/
.chaox/sweeps/<sweep id>/      sweep.json, results.csv, points.csv
.chaox/simulations/<id>/       meta.json, sim.py, README.md, data/, and each locked version under versions/<n>/
```

`chaox run` writes to the same folder, so an agent can read the runs you start yourself. Add `.chaox/` to `.gitignore`. To
watch the agent's runs in your browser, run `chaox view .chaox`
([Watching runs on your machine](runs.md#watching-runs-on-your-machine)).

## What the tools do

The local server and API keys have the same tools. An assistant that you connected through your account has
[a smaller set of its own](#connect-an-assistant).

| Tool | Does |
|---|---|
| `get_guide` | The guide to [writing simulations](simulations.md), whole or one topic |
| `search_examples` | The [examples](examples.md) with their code and data files, matched against a query |
| `check_simulation` | Loads the code and runs `setup()` and one `step()`: problems with their line numbers, parameters, channels and how long a step takes |
| `run_simulation` | Runs code or a saved simulation with parameters, [changes while it runs](runs.md#changing-things-while-a-simulation-runs), steps, `dt` and a seed: status, summary, each metric in short, the end of the log, and the error with its line |
| `get_run` | A run's result again, or that of a run that was still going |
| `get_run_data` | Every metric value or log entry of a run, as CSV or JSON |
| `inspect_metric` | Exact values, extremes and the first time one metric crossed a threshold |
| `compare_runs` | Two to six runs side by side: which parameters differ, and each metric per run |
| `save_simulation` | Saves a simulation, or a new version of one with notes on the version it locks |
| `list_simulations`, `get_simulation` | Find and read saved simulations, in your workspace or the public gallery |
| `put_data_file`, `get_data_file`, `delete_data_file` | The [data files](simulations.md#data-files) that a simulation reads with `cx.data(name)`, up to 5 MB each |
| `sweep` | Runs a simulation over a grid or a random sample of parameters, or searches for the best ones, each with several seeds ([Sweeps](runs.md#sweeps)) |
| `get_sweep`, `cancel_sweep` | A sweep's result so far, or stop it and keep what ended |

Usually an agent reads the guide once, writes `sim.py`, checks it, runs a few hundred steps, reads the metrics ("the
population died out at t = 40"), fixes the model and saves it. A simulation that raises isn't a tool error: the run comes
back as `failed` with the error, so the agent can fix it.

A run that you named in the app ([Naming runs](runs.md#naming-runs)) has that name in the results, so "the baseline run"
means the same to the agent as to you. Members read a simulation's draft. Everyone else reads published versions only.

### Verify a finding

An agent can check a claim against the exact values. This finds the first recorded step where a flock reached a
polarisation of 0.9:

```json
{"run_id":"<run id>","metric":"polarisation","from_step":0,"threshold":0.9,"relation":"at_least","max_points":3}
```

`inspect_metric` looks at every recorded value from `from_step` to `to_step`, also when `max_points` shortens the list it
returns. A match says when the condition first held, not for how long. Ask the agent to cite the run, metric, step, time and
value: on a server, the answer links to the replay. When it compares runs, check that they have the same version, duration
and seeds. The same seed doesn't promise the same random events once parameters differ.

## The inline player

In clients with MCP Apps, such as Claude Desktop and VS Code, a result shows the Chaox player with the run's frames, charts
and log. Its form runs the simulation again with other values, through the client, which may ask you first. The local
server sends the recording along, up to 5 MB, and the player loads nothing from the network. On a server it loads the
files through links that work for 15 minutes. Other clients get a text summary.

## Security

- **The local server runs the code on your machine, as you.** Each run is a process of its own with a time limit, which
  stops one that hangs. It is not a sandbox: the code can read your files and use the network. Read what the agent is
  about to run.
- Clients differ in when they ask before a tool call. Tools that run code are marked as not read-only, and the ones that
  stop or delete something as destructive, so a client that allows read-only tools still asks for these. Have your client
  ask before `sweep`, which can start many runs.
- On a server, simulations run in the server's sandbox when its operator set one up
  ([Executors and sandboxing](self-hosting.md#executors-and-sandboxing)).
- Give each agent its own key with only the permissions it needs. The app shows when each was last used.
- Treat what other people wrote in a public simulation as untrusted, also when an agent quotes it.
