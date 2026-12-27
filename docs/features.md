---
title: Features
description: "Chaox AI (the agent in the editor), sharing and versions, workspaces and teams with roles, and usage."
---

## Chaox AI

**Chaox AI**, the tab next to **Code** in the editor, is an agent that builds the simulation with you. Describe a model, or what to change in
the one in the editor, and it writes the code, checks it, runs it for a few steps on the server, reads what the run
did, fixes errors and behaviour that looks wrong, and then gives you the code:

```text
A flock of 300 boids on a square that wraps around, coloured by heading
Add predators that the boids flee from
The prey die out after 40 days. Why, and can you fix it?
```

As it works, you see each step ("checked ✓", "ran 600 steps: prey 300 → 0 at t = 40"). **Watch its run** under the answer
replays its latest test run. It sees the code in the editor (saved or not), the player's
parameter values and settings, and how your last run went, so "fix the error" and "why does it stop?" work.

When it's done, the answer shows the code: what it changes compared with the editor, and whether it was checked and ran.
**Apply to editor** replaces the editor's code without saving (undo with ⌘Z / Ctrl+Z); run it, then save. **Stop**
ends a turn at any time, and the runs and sweeps it started that are still going are canceled. The agent can't save or publish anything itself.
Its test runs may use the AI model when your code calls `cx.llm()`. All test runs of one answer together stop once they
have used as much as a single run may.

The conversation stays with the simulation: reload the page or come back later and it's there, with the latest code
and test run. It is kept in your browser only (the 20 simulations you talked about most recently, the newest 30
messages of each), never on the server, so another browser starts empty. **New conversation** forgets it; signing out
forgets all of them. Closing the page while the agent works stops that turn, as **Stop** does.

- **Its test runs** are quick runs of your simulation's draft, of at most 2,000 steps by default, listed with its
  runs as "via AI". They count as server runs (`cloud_cpu_seconds`).
- **Sweeps.** Ask how an outcome depends on the parameters ("how does the peak depend on the infection rate?") and
  it proposes a [sweep](runs.md#sweeps). Ask which settings fit your measured numbers, or give the highest or lowest
  outcome, and it proposes a search. Review its Python, parameters, run count and step limit. Choose **Approve**
  to authorize this batch once. Each follow-up batch needs its own approval. A chat message alone cannot
  approve a sweep.
  The files in the draft at submission become the experiment's inputs. Leaving the conversation clears the
  pending action when it reloads. The batch uses quick runs of the same length as
  its test runs, listed in the simulation's **Sweeps** tab as "via AI" (on **Agent runs** while it isn't saved). Each
  run counts like a test run, your plan's `max_sweep_runs` applies, and its sweeps start at most 50 runs per message by
  default. It reads each point's mean and spread over the seeds, and can stop a sweep that isn't
  worth finishing. A sweep still going when the agent finishes keeps running, and the agent says where to find it; one
  still going when you press **Stop**, or when the turn runs out of time, is canceled.
- **Investigating results.** The assistant can compare runs you can read and look up a metric at an exact step.
  The sources under an answer link verified observations to their replay. The player identifies the actual saved frame
  when the nearest available frame differs from the metric step. A linked observation verifies a value in the
  recording. The model's explanation still needs your judgment.
- **Without server runs** (a server without a cloudrunner, or a plan without them) it writes code it can't run, and
  says so. Run the code in the editor to try it.
- **Choosing a model.** When the server offers more than one model, a **Model** menu next to the message box picks
  the one that answers your next messages (the server's default comes first). Your choice is kept with your account, and you
  can also change it in **Settings → General**. Some models count more usage than others: the menu says so, for example "(2x usage)" for a model whose tokens count
  twice, and each finished message shows the model it used.
- **Limits.** One message gets at most 12 model calls, 24 tool calls and 5 minutes by default; at the limit you get
  the last code it tried, and can ask it to continue. Its checks and runs count towards the same per-minute budget
  as your agents' over MCP, and you can have two turns going at once.

The tab is there when the server has an AI provider (Gemini, Vertex AI, Anthropic, or any OpenAI-compatible API
with tool calling, including local models; see [Configuration](configuration.md#ai)) and the workspace's plan
includes AI. Its tokens are metered as `ai_tokens`, weighed by the chosen model (input, cached input and output,
thinking included, may each count differently).

## Sharing and versions

- **Versions.** **Save** keeps the code as the simulation's current draft. On a phone, find **Publish** in the
  **Info** tab under **Versions**. **Publish** locks the draft and
  starts the next version from it, so a published version never changes. It asks **who can open it** (only this
  workspace, or everyone) and what changed (optional, plain text up to 2,000 characters), and shows the code, the
  files and the changes since the last published version. When it opens the simulation to everyone, you also choose
  whether the versions published before open too, and whether its picture goes with it. If someone saves, changes a
  file or changes the audience while you review, publishing stops so that you can look again. If someone saved other
  code while you were editing, saving shows both, and you keep yours or take theirs. Each version keeps its parameter schema, the `chaox` version that last ran it, its
  [data files](data-files.md) and its notes.
- **Unsaved work.** Your browser keeps code and a readme that you haven't saved for a week. After a closed tab, a crash
  or an ended session the editor offers them when you open the simulation again.
- **Version history.** The editor's **Info** tab lists the versions newest first with their notes, as a changelog;
  a public simulation's page lists its published ones. **Changes** compares any two versions, or a version with
  the code in the editor, line by line, and says which data files differ. **Open in editor** on an old version
  puts its code in the editor, unsaved: Undo takes it back and **Save** keeps it as the draft's code. Its data
  files aren't restored; the draft keeps its own.
- **Private checkpoints.** An assistant edit saves the prior code and attachments in version history.
  Making a simulation public keeps those checkpoints private. In **Info → Versions**, review a checkpoint’s
  code and files, then choose **Publish** on that version to share it. Publishing leaves your draft untouched.
  **Hide** takes a published version back: it becomes a private checkpoint, and its links, embeds and public replays
  stop working. Copies that people made stay theirs. You can publish it again.
- **Share.** **Share** in the editor says who can open the simulation and changes it. Once everyone can, it has the link,
  the code that embeds it in another site, and the picture. It opens by itself when you publish to everyone for the first time.
- **Secret links.** Show one thing to someone without making the simulation public: your draft (**Share → Make a link to the
  draft**), a run or a sweep (**Secret link** on it). Whoever has the link needs no account. They can run the draft in
  their browser, replay the run or read the sweep's results, and see the code and download the files, but change nothing
  and open nothing else. A link to the draft also shows what you save later. **Share** lists the links and switches them off,
  for good.
- **Comments.** Talk about a draft (the **Comments** tab), a run or a sweep (below it) with your workspace and with whoever has
  its secret link and signs in. A comment on a run can point to a step, and a click on it goes there.
  [Who sees and deletes them](workspaces.md#comments).
- **Classes.** Hand a simulation out with one link (**Share → Make a class link**): everyone who opens it takes a copy of their
  own. You see who has one, open each copy, look at what was changed in it and comment on it, until its owner leaves the class.
  [How classes work](workspaces.md#classes).
- **Public simulations.** A simulation must be open to everyone and have a published version before anyone
  outside the workspace can open it, or find it in the gallery.
  Anyone can then run all published versions, read their code and notes, and download their data files. The
  default is the latest published version. **Save** keeps draft code and draft files inside the workspace.
  Changes to the name, description and readme are immediately public once there is a public release.
  Making a simulation private removes public access to its versions and runs. An existing
  [signed link](CONTRACTS.md#signed-file-links) still permits its specific download until expiry.
- **[Explore](explore.md).** Try the public simulations or follow a link pinned to a published version and its parameters.
- **The gallery.** Each card shows the simulation's description and who made it, with a link to their page, the packages its code imports (NumPy, SciPy, pandas, NetworkX, SimPy, Mesa), whether it
  has data files and how many times it was forked. On phones, open **Sort & filter** beside the search field.
  Search by name and description, sort by **Newest**, **Recently
  updated** or **Most forked**, and filter by packages, data files and the people and Teams you follow. The page link includes your search,
  sort order and filters. Back or the simulation’s breadcrumb returns to your place in the list.
  A workspace's **Simulations** have the same cards, search, order
  and filters (by the latest published version, or the draft of one never published; there, a draft's saves count
  as updates). Public cards offer **Fork** and **Connect an assistant**, which opens the steps for each assistant with a
  first prompt that opens that simulation.
- **Profiles.** Everyone and every Team has a page with their public simulations at `/u/` and their handle. Follow them there,
  block or report them ([Handles and profiles](workspaces.md#handles-and-profiles)).
- **Who made it, and where it came from.** A simulation's page shows its description under its name, who it is by,
  the simulation it was forked from (when you may open that one) and how many forks it has. Forks of private
  simulations are counted, never named. On a phone, where Python waits until you ask for it, the player shows the
  simulation’s description behind **Run simulation**.
- **Picture.** A simulation's picture is on its card and in link previews. It is one frame of a run, drawn in your
  browser. To choose it, replay a saved run, stop at the frame you like and pick **Use as picture**. While only the
  workspace can open the simulation, the first run that completes sets one by itself. Everyone who can open the
  simulation sees its picture, so publishing to everyone shows it to you first, and you can leave it out. **Share**
  removes it later. Pictures need the server's object storage, as saved runs do.
- **Readme.** Each simulation has a description and a Markdown readme, shown on its page. Images
  show as links to the image rather than loading for every reader, so a readme can't tell another site who read it. HTML
  shows as text.
- **Guides.** A readme can show saved runs and sweeps between its paragraphs: **Info → Readme → Edit → Insert a run or
  sweep**. Up to six runs play side by side on one clock over a chart of one metric, and a sweep shows as its chart.
  A simulation with such a readme opens on it, in a tab of its own before the player. Each run or sweep is a
  secret link on a line of its own: everyone who can read the readme sees it with the code that ran, also when the simulation
  is public and the run isn't. Links to other simulations' runs and sweeps work too. Switch the link off under **Share**,
  or delete the run, to take it off the page. It also goes when the run reaches the end of
  [how long runs are kept](runs.md#how-long-runs-are-kept).
- **[GitHub](github.md).** Start a simulation from the link to a Python file in a public repository, get its latest version
  later, and put an **Open in Chaox** badge in the repository's readme.
- **Forks.** Anyone signed in can fork a published version of a public simulation into a workspace where they
  can edit. The new copy starts private with that version's code and files. A private simulation or one without
  a published version can be copied only within its own workspace.
- **Deleted simulations.** Deleting offers Undo at once. After that, the simulation can be restored from the workspace's
  [Deleted list](workspaces.md#deleted-simulations) for 30 days.
- **Run links.** Share a [replay](runs.md#sharing-a-replay). Only verified server runs of a public release can
  have a public replay. For a browser recording, a draft's run or a sweep, use a secret link.
- **Email when it ends.** Ask for one on a server run or a sweep that is still going, and close the page:
  [Server runs](runs.md#server-runs).
- **Copy run settings** shares the current model version, parameters, seed, number of steps and time step.
  See [Browser runs](runs.md#browser-runs) for the link format.
- **Sweeps.** A simulation over a grid or a random sample of parameter values with several seeds each: the best
  point for a metric, with **Refine around it** for a finer sweep there, a table per point, a chart, a heatmap and a
  sensitivity chart that ranks the parameters by how far each moves a metric: [Sweeps](runs.md#sweeps).
- **Fit to data.** Give a metric real numbers with `cx.measured`: the player draws them as rings over its line and the
  result says how far off it is ([Measured numbers](channels.md#measured-numbers)). A sweep in **Search** mode then finds
  the settings that come closest, or the ones with the highest or lowest outcome:
  [Searching for the best settings](runs.md#searching-for-the-best-settings).
- **Embeds.** **Embed** on a public simulation's page copies an `<iframe>` for another site: the simulation in the
  browser player with its parameters, Run and a link back, and the values the player runs. The embed page loads no
  Python until Run, and offers nothing that changes anything: no saving, forking or editing
  ([Embedding simulations](self-hosting.md#embedding-simulations-on-other-sites) for which sites may embed).
- **Link previews.** A link to a public simulation unfurls in chat apps, social networks and forums into its name,
  description, author and picture, and sites that speak oEmbed (Notion, WordPress, Ghost, Discourse) embed the
  simulation itself ([Search engines and link previews](self-hosting.md#search-engines-and-link-previews)).
- **Comparing runs.** Two to six saved runs side by side, with their differing parameters, final values and each
  metric overlaid on one chart. Use [**Link replays**](runs.md#comparing-runs) to follow them
  at the same simulation time.
- **Exports.** A saved run exports as a video (WebM or MP4), an animated GIF, its metrics as CSV or Parquet, or its
  recording as a zip for Python; videos and GIFs in the size, with the panels and the title you choose:
  [Exporting runs](runs.md#exporting-runs).

## Workspaces

Everything you make lives in a workspace: your Personal one, or a Team whose members share it. Switch between them with
the workspace switcher at the top left. [Workspaces, roles and plans](workspaces.md) says who can do what, what a plan
limits and what counts as usage.
