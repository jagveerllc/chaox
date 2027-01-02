# Changelog

Changes for people using Chaox, agents and self-hosters.

## 0.45.4 (2027-01-02)

- Text fields and lists have an edge that is easy to see on both themes, with at least 3:1 against what is around them (WCAG 1.4.11). So do those of the player and of the code editor's search.
- `marked`, CodeMirror's view and `httpx2` are updated.
- The shared packages are 0.1.11.

## 0.45.3 (2026-12-30)

- Sweeps leave one server run free for people wherever the plan allows two or more at once, also when the plan changes during a sweep. A plan without server
  runs refuses a sweep, and one that was waiting ends with the reason instead of waiting forever.
- Closing or discarding an editor in one tab keeps the newer unsaved code of another tab.
- The picture no longer moves while a recording plays: the player's toolbar, the comparison of two runs and the details of a selected object keep
  their size.
- The shared packages are 0.1.10.

## 0.45.2 (2026-12-30)

- The account menu has one link to Accounts, **Account**. Billing and usage are in the menu of the page it opens.
- What offers a larger plan leads to the page in Accounts where plans are compared. This needs Accounts 0.43.0: update it first.
- The cloudrunner and objstore images are built on Debian 13, because Google no longer updates the base image from Debian 12.
- The shared packages are 0.1.9.

## 0.45.1 (2026-12-29)

- The footer ends with Terms, Privacy, Support and Preferences, in that order. Preferences was "Analytics preferences".
- A visitor who reports a copy of their work is led to the installation's support page when its support link is one.
- The shared packages are 0.1.8.

## 0.45.0 (2026-12-29)

- Use the shared 0.1.7 backend, worker and browser packages together. The
  [optional Support integration](docs/self-hosting.md#reports) for reports and decisions is off by default.
- Moderation decisions invalidate cached gallery and sitemap answers across replicas. Reports recheck the
  visibility of comments and omit run and sweep IDs from their context.

## 0.44.0 (2026-12-29)

- **An installation with a website of its own can count a few actions with Google Analytics**, for people who accepted it there. It is off
  by default, and then nothing goes to Google. The actions are a new simulation, a completed run and a published version. The app never
  loads a script of Google's, and API keys and assistants never count ([the settings](docs/shared-settings.md#google-analytics)).
- Search engines leave the app's own pages out. Public simulations stay. A link to the app has a clearer description. There are icons in 48
  and 96 pixels too.
- The shared packages are 0.1.6.

## 0.43.0 (2026-12-28)

- **A workspace without a download limit can be protected from a single visitor.** `RateLimits:VisitorDownloadsMb` (chart
  `config.rateLimits.visitorDownloadsMb`) is what one visitor may download at once of such a workspace, and again over 15 days. It is off by
  default, and the same in every app that keeps files ([the settings](docs/shared-settings.md)).
- A large file has the time to be sent to an S3-compatible store: 30 seconds, and more for its size. It was stopped after 30 seconds.
- Profile pictures load faster: the server keeps them in memory for ten minutes.

## 0.42.0 (2026-12-28)

- **Checks wait less when many people test their code at once.** One person now holds at most two of the places for server checks, however
  many there are. Before, it was half of them, so two people could fill them all.
- **The assistant's test runs keep to what is left of their AI budget.** Each run may use at most what the earlier ones of the same answer
  left, also while one of them is still going. Before, the last one could use as much as a whole run.
- The gallery holds more visitors: those without an account share a page for 30 seconds. For them, a simulation that was just published
  or withdrawn shows or goes that much later.
- For self-hosters: raise `cloudrunner.checks.maxConcurrent` when more than two people check code at once. The default of 4 is enough for two,
  and 16 for eight ([the settings](docs/configuration.md)). The update adds a column.

## 0.41.0 (2026-12-27)

- **A run ends with everything it started.** Programs that a simulation leaves running are stopped before its results are stored, so nothing
  goes on after the time that counts as usage.
- A run always gets its end. Before, a run whose error could not be read stayed "running" until its time was up.
- **The assistant's test runs share one budget for AI.** When your code calls `cx.llm()`, all test runs of one answer together stop once they
  have used as much as a single run may. Sweeps, which you approve, and your own runs are as before.
- Very long names, values and log messages of a run are cut when the assistant, the CSV and the Parquet files read them.
- The files that Chaox makes from a run when you ask for them have a limit of 30 a minute for each person, two at a time.
- Signing out stops the assistant's answer and the runs that it started.
- The form for reporting a bug can be sent and closed with the keyboard, and settings go on being saved after one time that didn't work.
- For self-hosters:
  - A large file of a run on a slow connection is no longer sent again because its answer came too late.
  - The run worker doesn't start a simulation when it can't keep its own memory closed to it.

## 0.40.1 (2026-12-27)

- **Connecting Gemini starts on its new page**, Customize → Connectors. The Connect page and the guide have the steps, and the
  button opens that page.

## 0.40.0 (2026-12-27)

- No cell of a run's metrics as CSV can start a formula in a spreadsheet, whatever the code of the simulation wrote as its time or value.
- For self-hosters:
  - **Docker Compose needs two secrets of your own**: put `CALLBACK_SECRET` and `APP_SIGNING_SECRET` in `.env`, each from
    `openssl rand -hex 32`. Before, every stack that didn't set them had the same ones, which anyone can read in the repository. If yours had, links
    that work without signing in need to be made again.
  - The API answers 404 to what a proxy passes on to the two addresses that only the cloudrunner calls, also behind an Ingress or a Gateway.
    Let the cloudrunner reach the API without a proxy that adds `X-Forwarded-For`.
  - With network policies, name the bucket's addresses too when you name the Kubernetes API's. The chart's notes and
    [Self-hosting](docs/self-hosting.md) say why.
- The page of the Python package on PyPI links to its source, its guides and its changelog.

## 0.39.0 (2026-12-27)

- **One person can no longer keep everybody else's code checks waiting.** The places for checks are shared: a person gets at most half of
  them at a time, and a free place goes to whoever has the fewest checks running. The checks that run code add up to at most 10 minutes an hour
  for each person. After that a check answers `429 check-time-used` and says when to try again. Saving and starting runs go on as before.
- The files of a sweep (`inputs.zip`) count as a download, like the same files one by one. Uploads and these exports have a limit of how many a
  person can have at the same time.
- A CSV file of a run or a sweep can no longer start a formula when a spreadsheet opens it, also from `chaox mcp` on your own computer.
- A recording that somebody stops watching no longer holds up the server while it is still being read from storage.
- For self-hosters:
  - `cloudrunner.checks.minutesPerHour` is the time for checks (`CHECK_MINUTES_PER_HOUR`). `0` takes the limit away. Update the API and the
    cloudrunner together, as the chart does: until both are new, everybody shares the places of one person.
  - `Features:execution=false` really turns off everything that asks an AI model, as the settings always said.
  - The longest answer of the assistant is `Ai:Agent:MaxOutputTokens`. The file that comes with the app had it in the wrong place, where nothing
    read it.
  - The chart's notes say when the cloudrunner may reach any address on the ports of the Kubernetes API, and
    [Self-hosting](docs/self-hosting.md) says how to close that.
  - Files that the API sets aside while it works can be read by its own user only.
  - The web server's log has no queries and no referrers any more, so no sign-in code or signed link either. `/health/` isn't public: probes
    and monitors ask the API's own port.
  - The web server answers 404 where runs send their results and ask the model. Only pods inside the cluster use those addresses.
  - The chart's network policies keep pods away from the metadata servers of more clouds, also over IPv6. Without an Ingress or HTTPRoute,
    only the web app and the release itself reach the API: name anything else in `networkPolicy.ingressFrom`.
  - `backend.tmpSizeLimit` in the chart limits what `/tmp` holds, 1 GiB unless you change it.
  - The settings page says what a chart makes up by itself, and what that means for Argo CD.
  - Only a token that says it is an access token signs anyone in (`typ` is `Bearer` or `at+jwt`), as Keycloak's do.

## 0.38.0 (2026-12-26)

- **Source code** in the footer leads to the source of exactly the release that runs. If you host Chaox with changed code, set
  `Links:source` to yours ([settings](docs/shared-settings.md)).
- [TRADEMARKS.md](TRADEMARKS.md) says how the names and logos may be used.
- Anyone can build this release from its source. What the apps share comes from npmjs.com and nuget.org, so a build needs no login.

## 0.37.1 (2026-12-26)

- The notice says who the authors are, and the links in this changelog work without the old tags.
- Twelve tests that need a database are skipped when there is none.

## 0.37.0 (2026-12-26)

- What an export or a recording may use is checked before it is read or stored.
- A bug report says which page it is about, and leaves private links, keys and what an object holds out of the browser's log.
- **Settings → Files** shows sizes in MiB and GiB, as the plans do.
- For self-hosters: **the chart runs simulations in gVisor by default** (`cloudrunner.jobs.runtimeClassName: gvisor`). A cluster without it needs its own
  runtime class, or `cloudrunner.jobs.allowUnsandboxed: true` where everyone who runs code is trusted.
- Shared packages 0.1.0-rc.37. Update Accounts to 0.30.0 first.

## 0.36.0 (2026-12-26)

- **Report a bug** in the account menu writes to the people who run the instance, with a screenshot and the browser's logs unless you leave
  them out. What a simulation draws stays blank in the picture.
- For self-hosters: it appears once Accounts 0.29.0 has an address for the reports (`config.bugReports.email`). Without one nothing changes.

## 0.35.0 (2026-12-26)

- **How much a workspace can store depends on its plan** (`storage_mb`), instead of 2 GB for everybody. A sweep that fills it keeps the
  results it has, as before.
- **What is downloaded of data files and recordings in a month has a limit too** (`monthly_delivery_mb`), the same as in the other apps.
  When it is used up, visitors can't load these files until the next month. Members go on to twice as much.
- **Settings → Files** shows both to everyone in the workspace. The Simulations page no longer says what is stored.
- For self-hosters: give each plan both limits in Accounts' catalog before you update. A plan without `storage_mb` has no storage, and a
  plan without `monthly_delivery_mb` has no download limit. The setting `Storage:MaxWorkspaceBytes`
  (`config.storage.maxWorkspaceBytes`) is gone, and the chart refuses it.
- For the API: `GET /api/workspaces/{slug}/files/usage` replaces `/storage`. A full workspace is `402` `limit-reached` with
  `limit` `storage_mb` instead of `409` `storage-full`. Shared packages 0.1.0-rc.35.

## 0.34.1 (2026-12-25)

- **A connected assistant can read a sweep's results.** `list_runs` names the newest sweeps with their `sweep_id` and how many of
  their runs are done. With a `sweep_id` it lists that sweep's runs, each with its parameters and the numbers of its summary.
- For assistants: `get_run` and `compare_runs` say with which parameters a run ran, and what changed while it ran.
- For assistants: `create_simulation` and `update_simulation` say when the saved code can't run, for example because of a syntax error,
  and on which line. Chaox reads the code for that and runs none of it.
- For assistants: `propose_run` refuses a parameter that the simulation doesn't have, a value out of its range, and a change of a
  parameter that isn't live. You used to approve a run that then failed at once.
- For assistants: `/mcp` says which icon Chaox has, so an assistant that shows one has the right one. An instance with its own name or
  `Branding:Favicon` shows those.
- In Python, `cx.check(source, static=True)` reads a simulation without running it.

## 0.34.0 (2026-12-25)

- **Chaox goes on the home screen of your phone**, where it opens full screen under its own icon. Choose "Add to home screen" in the menu with
  your name or in the settings: an Android phone asks you to confirm, and on an iPhone or iPad Chaox shows which buttons to press
  ([how it works](docs/getting-started.md#on-your-phone)). Chaox suggests it once, on your second day.
- An assistant works from the moment you connect it, also when you have never opened Chaox. It used to answer that you had to
  sign in here first.
- For assistants: the tools that take a run no longer name a tool that a connected assistant doesn't have.
- "Powered by Jagveer" in the footer is a link.
- For self-hosters: the manifest has icons for the home screen. An instance with its own `Branding:Favicon` has that one there, so choose a
  picture of 512 pixels or an SVG. Shared packages 0.1.0-rc.31.

## 0.33.0 (2026-12-25)

- The Apps menu, which led to the other apps, is gone from the bar. Your account has one, under **Account** in the menu with your name.
- **Connect an assistant** has the steps for Gemini.
- For self-hosters: update Accounts first. The setting `Navigation:ShowAppSwitcher` (`config.navigation.showAppSwitcher`) is gone, and
  the app doesn't start with it. `CSP_CONNECT_SRC` no longer needs the address of Accounts, only that of its sign-in.
  Shared packages 0.1.0-rc.29.

## 0.32.0 (2026-12-24)

- **Settings are in one place, the same as in every app.** "Settings" in the account menu has your pages and the workspace's: theme, dates,
  shortcuts and the AI model under General, then Notifications, Your comments, API keys and Connect an assistant. What you choose is kept
  with your account, so it is the same in every browser.
- `cx.llm` sets aside the whole possible cost of a batch of calls before it starts, reasoning included, so a run can't pass its limit.
  Only the tokens used are charged. `Ai:Llm:Model` must be `Ai:Model` or one of `Ai:Models`.
- After an approval, the person who gave it can still read what came of it when the assistant's connection was ended since.
- Copies of a class's simulation, imports from GitHub and links that set up an assistant are checked more strictly.
- A draft, run or sweep has one secret link. For self-hosters: the migration stops if there are two for the same one, see
  [Self-hosting](docs/self-hosting.md#before-upgrading-an-existing-database).
- For self-hosters: in a service mesh, `cloudrunner.meshMtls` encrypts what the API and the cloudrunner send each other. It is off
  by default.
- For self-hosters: update Accounts first.
- For self-hosters: update to 0.31.0 before this version. The table of API keys from before 0.31.0 is gone.

## 0.31.0 (2026-12-23)

- **Make your API keys again.** They work as in every app here now, and the ones from before are gone. **Settings → API keys** also
  shows the Owners and Admins of a Team whose keys there are, and lets them revoke any. Scripts that make keys use
  `/api/workspaces/{slug}/api-keys`.
- When a run in the browser that took 30 seconds or more ends, the editor offers to save it.
- A click beside a dialog no longer closes it, so what you typed stays. Escape closes the one on top.
- A server run whose model takes no `temperature` answers without it too, and its log says so.
- For API clients: a list's `limit` above 100 gives 100 items in place of an error.
- For self-hosters: the Helm chart is now built from the parts that every app here has. Before you upgrade:
  - The chart asks for an encrypted connection to a database of your own. Set `externalDatabase.sslMode` if yours has none.
  - Use `externalDatabase.*` in place of `secrets.databaseConnectionString` and its key `database-connection-string`.
  - The migration Job gets the database's settings alone, and never a cloud identity. Remove
    `database.migrationJob.serviceAccount.annotations` and `serviceAccount.automountServiceAccountToken` from your values.
  - An update adds a new pod of the API or the web app before it stops an old one.
- For self-hosters: `Ai:Temperature` is gone, and `Ai:MaxOutputTokens` is now `Ai:Agent:MaxOutputTokens`. The other AI settings
  keep their names and are described in [Shared settings](docs/shared-settings.md#ai).

## 0.30.0 (2026-12-23)

- **Server runs keep what they computed.** One that reaches its time limit or loses its machine still shows the numbers it had, and
  a machine that stops says so in its own words. Maintenance of the cluster no longer interrupts runs.
- The player and the code editor follow the light theme.
- A public simulation has a richer preview where its link is shared, and search engines find the gallery through a sitemap.
- A copy of a simulation keeps its readme. When two people edit one readme, nobody's text is lost: saving says that the other one
  was first.
- What a team or a person had at a former address leads to the new one.
- Tabs and choices follow the arrow keys. Where something couldn't be loaded, **Try again** loads it. A failure shows up once.
- `chaox view` and assistants repeat a run with everything it had: its step size, its changes while it ran and its data files.
- `cx.llm` works with models that take no temperature. The run's log says that it was left out.
- An invitation to a class no longer switches the workspace you work in, and a class's name stays out of the notes of the version
  that everyone can read.
- Assistants keep working on a server whose runs are switched off. Odd input is answered with `400` and a reason.
- For self-hosters: the chart has the limits of runs and data files once, for the API and the cloudrunner alike
  (`cloudrunner.jobs.limits`, `maxDataFiles` and `maxDataBytes`). `helm test` works again.
- For self-hosters: the web app's nginx gets a page's preview from the API. `PREVIEW_UPSTREAM` is now `PAGE_HEAD_UPSTREAM`.
  Remove `frontend.linkPreviews` and `config.xygnal` with its secret from your values. Neither does anything any more.
- For self-hosters: a stopping web server or API goes on answering for 60 seconds, since a load balancer can still send it requests.

## 0.29.0 (2026-12-23)

- Charts show a total that never changes, very small and very large numbers, and many bars with names. A parameter keeps exactly the
  value you type, also between the slider's steps.
- A replay on a bad connection waits for the rest and goes on. It shows its first picture before it has read all metrics.
- A simulation with many versions opens faster and takes less memory on the server. It can have 500 versions, and one person can
  save 60 times a minute.
- Code and a readme that you haven't saved survive a closed tab, a crash and an ended session: the editor offers them when you come
  back. When someone saved other code meanwhile, saving shows both, and you keep one.
- A workspace's data files and saved runs may take 2 GB together. The **Simulations** page says how much they take, and a refusal
  says how to make room. Files are downloaded at most 120 times a minute, a recording's at most 2,400 times.
- When a moderator hides a simulation that a class was given, its author can't open the copies any more. A link to a copy offers
  sign-in.
- For self-hosters: `Storage:MaxWorkspaceBytes` changes the 2 GB (`config.storage.maxWorkspaceBytes` in the chart; `0` for no
  limit). Recordings made before this version don't count.

## 0.28.0 (2026-12-23)

- The first guide takes ten minutes in a browser: compare three days at a bank, run an example, keep the result. Writing a model
  line by line, server runs and the `chaox` command are in [Write a model in Python](docs/model-walkthrough.md).
- An empty workspace tells Viewers who can create the first simulation and shows them the public ones.
- A server run that finds every machine busy says **Waiting for a machine**, and its time limit starts when it has one. Before, the
  wait counted, and a run could end before it began.
- For self-hosters: the logs are one JSON object per line, with a `severity`. What a server tries again by itself is a warning, and
  an error once it has failed for ten minutes. Event 7001 marks usage that a person has to correct. Change alerts that look for the
  text of a line.
- For self-hosters: `secrets.previousSigningSecrets` in the chart keeps links working after a change of the signing secret.

## 0.27.0 (2026-12-23)

Classes.

- **Hand a simulation out to a class.** **Share → Make a class link** gives you one link. Everyone who opens it takes a copy of
  their own, private in their Personal workspace.
- The class lists who has a copy and when it was last saved. Open one to run it, to see what was changed in it, and to comment.
- Before anyone takes a copy, the page says who will see it: the people who can edit the original, until the owner leaves the
  class or deletes the copy. Nobody else can open it with the link that they use.
- You can stop new copies, take one out, or delete the class. The copies stay with their owners. [How it
  works](docs/workspaces.md#classes).
- **Run** counts when you press it while a simulation's files still load. Until now nothing happened.
- While a new version of Chaox comes out, a page loads itself again in place of staying blank.
- For scripts: new routes for [classes](docs/CONTRACTS.md#classes). API keys and assistants can't use them.
- For self-hosters: the database gets a new table. The setting `Ai:Agent:MaxConcurrentTurns` (`maxConcurrentTurns` in the
  chart) is gone: one person can have two answers of Chaox AI in progress. Remove it from your values.

## 0.26.0 (2026-12-23)

Comments.

- **Comment on a draft, a run or a sweep**, with your workspace and with whoever has its secret link. Reading needs no account,
  writing does. A comment on a run can point to a step, and a click on it goes there.
- Next to the text box it says who sees a comment. You can delete yours at any time, also after a link was switched off
  (**Your comments** in the user menu). Whoever can edit the simulation can delete any, and **Report** sends one to the
  moderators.
- **Notifications** says who commented on what you made or on what you commented too. What you don't see within ten minutes
  comes in one email, which you can turn off in Accounts.
- For scripts: new routes for [comments and notifications](docs/CONTRACTS.md#comments). API keys and assistants can't use them.
- For self-hosters: the database gets two new tables.

## 0.25.0 (2026-12-23)

One profile for all apps.

- Who made a simulation is now a link to their page, `/u/` and their handle, with everything they made public. It is the same
  handle and profile as in every other app that uses the same Accounts.
- **Follow** people and Teams on their page. **Following** in the gallery shows only what they made.
- **Block** someone, in every app at once: neither of you finds, opens or copies the other's public simulations.
- **Report** is under **Info** on a public simulation, on what a secret link opens, and on people's pages. Moderators decide in
  Accounts. What they hide is there only for its workspace, which is told so and can appeal.
- Publishing for everyone and making a secret link need a handle. Whoever has none is asked to choose one.
- For scripts: a simulation's `author` is `{id, kind, handle, name, picture}`, and the gallery's `author` filter takes its `id`
  instead of a workspace's address. New are the filter `following=true`, `hidden`, and the routes under `/api/profiles` and
  `/api/reports` ([API](docs/CONTRACTS.md#profiles-and-reports)).
- For self-hosters: needs Accounts 0.19.1. The database gets new tables. Update to 0.24.0 first, and let it start once, before
  you update to this version.

## 0.24.0 (2026-12-23)

Chaox and GitHub.

- **New simulation → GitHub link** starts from a Python file in a public repository, with the data files that it reads. The
  simulation remembers its link, and **Get the latest version** puts GitHub's newest code in the editor.
- **Open in Chaox**: every public Python file on GitHub has a page here that shows its code and runs it after you sign in and
  press Run. The page has a badge for the repository's readme.
- A new guide, [Chaox and GitHub](docs/github.md), also has a GitHub Actions workflow that sends each push to Chaox.
- For self-hosters: the database gets one new column, and browsers get those files from `raw.githubusercontent.com`, which the
  frontend's content security policy now allows.

## 0.23.0 (2026-12-22)

Change things while a simulation runs.

- **`live=True`** on a parameter, as in `cx.number(0.4, min=0, max=1, live=True)`, lets you move its slider while the simulation
  goes on. The next step has the new value, without a restart. The form says which parameters are live, and the charts
  mark where something changed, with the old and the new value. Flocking, forest fire and the epidemic on a network have some.
- The changes are part of the run. Saved runs, secret links and guides play them, a server run repeats them, and comparing runs
  shows them. The same code, seed and changes give the same result.
- `chaox run --change 120:density=0.6` changes a value at a step, and so do `changes` in the API and in the assistants'
  `run_simulation`. When a connected assistant proposes a run with changes, you see them before you approve it.
- For self-hosters: the database gets one new column.

## 0.22.0 (2026-12-22)

More ways to draw.

- **`cx.shapes(name, shapes)`** draws lines, arrows, rectangles, circles and polygons in the picture's coordinates, or a map
  from a GeoJSON file with a color and a label for each area. Points can lie on a map, and shapes on every other picture.
- **`cx.points(..., x_label=, y_label=)`** draws a scatter plot of two quantities: axes with numbers, and a scale for each.
- Recordings keep what doesn't change once instead of in every frame, so maps and fixed networks take little room.
- **`cx.bars(name, values)`** draws one bar per number, with names or over ranges of numbers.
- **`cx.histogram(name, values)`** counts how often values occur and draws that. Its bins are round numbers that seldom move,
  or a range that you fix. Point at a bar, tap it or use the arrow keys to read it.

## 0.21.0 (2026-12-22)

Fit a simulation to real numbers.

- **`cx.measured(name, times, values)`** gives the real numbers of a metric. Its chart draws them as rings over the line, and
  the result has `<name> error`, how far the line is from them on average (the root mean square).
- **Search**, a third kind of sweep next to grid and random: you give ranges, a number to bring as low, as high or as near to a
  value as possible, and how many settings it may try. It runs them in rounds, and each round learns from the ones before.
  Fitting a model is a search for the lowest error. Two parameters need about 60 tries, four about 250.
- A search's page has the best settings so far, a chart of how they were found, **Use these settings**, which runs them in the
  player, and **Refine around it**, which searches a narrower range. Its table has the best try first.
- `chaox sweep` searches with `--samples N` and `--lowest NAME`, `--highest NAME` or `--near NAME=X`. Chaox AI and connected
  assistants can propose searches too, and nothing runs before you approve it.
- The line chart of a random sweep over several parameters shows points, without a line that connects unrelated ones.
- **Explore** has only simulations that people published. The three built-in example pages (`/explore/flock`, `queue` and
  `forest`) are gone. The boids, bank queue and forest fire demos are guides now, with the same questions, runs to play side by
  side and a sweep. Self-hosters: `scripts/seed-demos.py` makes them ([Demo simulations](docs/self-hosting.md#demo-simulations)).
- For scripts: `POST /api/simulations/{id}/sweeps` and the `sweep` tool take `mode: "search"` with `goal: {metric, aim}`. The
  results of a search have the best points first, with their `goal`. A sweep can now end as `partial` with the error `no-goal`.

## 0.20.0 (2026-12-22)

Secret links, to show a draft, a run or a sweep to someone without publishing it, readmes that play runs and draw sweeps,
30 days to restore a deleted simulation, and an email when a run ends. An existing installation needs one step in its
database before the update.

- **Secret link** on a run or a sweep copies a link that opens only that, for anyone who has it, without an account.
  **Share → Make a link to the draft** does the same for the draft. The page shows the code, and the files to download, and
  changes nothing.
- **Share** lists the simulation's secret links and switches them off, for good.
- **Guides**: **Insert a run or sweep** in the readme puts saved runs next to each other on one clock, or a sweep's chart,
  between your paragraphs. A simulation with such a readme opens on it instead of on the player. The editor has a preview
  of the readme.
- **Deleted simulations** can be restored for 30 days, with their versions, files, runs and links. Deleting offers **Undo**.
  After that they are under **Simulations → Deleted simulations**, which also deletes them for good. A running server run no
  longer stops you from deleting.
- **Email me when it ends** on a server run or a sweep that is going sends you one email when it has ended, wherever you are by
  then. It replaces the browser notifications of **Notify me when runs I start here end**, which needed the tab to stay open.
  Nothing carries over: tick it on each run you want to hear about. Your account's **Email** page turns these emails off.
- For self-hosters: `App:SigningSecret` (`APP_SIGNING_SECRET`, `secrets.signingSecret`) signs these links and the 15-minute
  links to files. The chart makes one for itself. With your own Secret, add the key `signing-secret`, 32 or more random
  characters.
- For self-hosters: run 0.15.0 or a later version first. The database now has one starting migration per part instead of 44
  in all, and an existing database is told so once, before the update: add the row for `Initial` to each
  `__EFMigrationsHistory_…` table. Without it the migration Job stops at the first table and the old version keeps running.
- For scripts: `GET`, `POST` and `DELETE /api/simulations/{id}/links` are new, for people, as are `PUT` and
  `DELETE /api/runs/{id}/end-notice` and `/api/sweeps/{id}/end-notice`. `DELETE /api/simulations/{id}` moves the simulation to
  the Deleted list, and `?permanent=true` deletes it for good. The problem `simulation-has-active-runs` is gone.

## 0.19.0 (2026-12-22)

Publishing in one place, and pictures that you choose.

- **Publish** asks who can open the simulation: only the workspace, or everyone. When it opens to everyone, it also asks
  about the versions published before and about the picture. Visibility is no longer in **Edit details**.
- **Share** in the editor says who can open the simulation and has its link, its embed code and its picture. It opens by
  itself when you publish to everyone for the first time.
- **Hide** takes a published version back.
- The picture is the frame you like: stop a replay there and choose **Use as picture**. Public simulations show theirs
  in the gallery and in link previews. **Share** removes it.
- For self-hosters: until now only the workspace saw a simulation's picture. After this upgrade everyone who can open the
  simulation sees it. If a public simulation's picture shows a draft, change or remove it before you upgrade.
- For scripts: `POST /api/simulations/{id}/versions` takes `isPublic`, `hideEarlier` and `thumbnail`. A request that opens a
  simulation to everyone names the picture's `sha256` in `thumbnail`, or the picture is removed.
  `POST …/versions/{versionId}/hide` and `DELETE …/thumbnail` are new.

## 0.18.0 (2026-12-22)

- **Chaox AI** is a tab next to **Code** in the editor instead of a dialog over it, so the player stays in view while it
  works. The answer, the code with its changes and the button that applies it are in one place, and **Watch its run** opens
  the run it tried. It is the assistant that every app has.
- Answers are formatted: lists, tables and code.
- Readmes are drawn by the same component as in the other apps. HTML in one shows as text, every image is a link, and a
  hostile one can no longer keep the page busy for half a minute.
- `GET /api/ai/config` and the form it was for are gone. Describe the simulation in the message instead.

## 0.17.0 (2026-12-22)

The first visit and the editor.

- Visitors land on **Explore** instead of the sign-in page.
- **New simulation** offers three ways to start: describe it to Chaox AI, which begins writing as soon as the editor
  opens, start from an example, or open a Python file. The name comes from what you chose.
- The editor helps while you write: it suggests Chaox's functions, a call's arguments, your parameters and the packages,
  explains the call you are writing, and explains a function under the pointer. **Functions and packages** below the code
  lists everything a simulation can use.
- The warning before leaving unsaved code or an unsaved readme offers **Save and leave**.
- **Play view** in the editor hides the code, so the picture fills the window with the parameters and charts beside it. The
  public page of a simulation uses a wide window the same way.
- The rows above the player are fewer: the step is said once, and the number of steps, `dt` and the seed are behind
  **Run settings**, which says how many you changed.
- `cx.points` and `cx.network` take `states={"Healthy": "#4c78a8", "Sick": "#e45756"}` like `cx.grid`: a key under the
  picture says what each color means, and exported pictures and videos show it too.
- Opening a simulation with many data files reads far less from the database.
- For self-hosters: `Ai:ThinkingLevel`, and `ThinkingLevel` on an entry of `Ai:Models`, say how much a model thinks before
  Chaox AI answers. With `medium`, Gemini Helium wrote better simulations in half the time.
- The **API keys** page shows how to use a key with Claude Code, Codex, other MCP clients and curl.
- For scripts: what this server doesn't have (server runs, saved runs, data files, AI, API keys) answers `404`
  `feature-disabled`, as in every app. It was `503`, which clients retry.
- For code that hosts the player page: a `layout` message lets the player fill the height of its iframe.

## 0.16.0 (2026-12-22)

Less code for the same Chaox, and lists that all work the same way.

- The run lists (`GET /api/simulations/{id}/runs`, `GET /api/workspaces/{slug}/runs`) answer `{items, nextCursor}` and take
  `cursor` and `limit`, like the simulation and sweep lists. `page` and `pageSize` are gone.
- **Load more** in the run and sweep lists adds the next page without reading the earlier ones again, keeps the
  keyboard's place and says how many came. Agent sweeps past the newest 50 can be reached.
- Sweeps and recordings made by versions before 0.4 no longer have a special case. A sweep whose runs don't say how far
  they got shows no averages (`horizon` is `unknown`, no longer `legacy`), and a replay doesn't count failed model calls
  from `llm.jsonl`.
- Chaox AI writes longer simulations without being cut off: `Ai:MaxOutputTokens` is 32,768 (it was 8,192), because a
  model's thinking counts against it. An answer that still reaches the limit says so.
- `cx.llm` with Gemini, on a server and with `CHAOX_LLM_PROVIDER=gemini`, no longer returns an empty answer for a small
  `max_tokens`: Gemini thinks less and has room for it.
- Charts use the shared design's colors, and their labels are readable in the light theme.

## 0.15.0 (2026-12-22)

Chaox now always runs next to Accounts, which keeps people, Teams, plans and usage for every app. Everything that existed
to run without it is gone, and what every app has (sign-in, menus, settings, API keys, problems, limits) comes from the
shared packages.

### For everyone

- The header, account menu, workspace menu and settings are the same as in the other apps. **Connect an assistant** and
  **API keys** are in the account menu. Members, invitations, Team settings and usage are in the account center, one click
  away.
- An AI answer that fails, times out or is stopped before it starts costs nothing.
- A conversation with Chaox AI stays on your device for a week and is gone when you sign out.
- HTML in a simulation's readme can no longer use the app's own styles, so a public simulation can't draw over the page.
- A page that asks for an account says so and returns you to it after you sign in.

### For assistants and scripts

- `/mcp` takes API keys and assistants connected in Accounts. OAuth straight to an identity provider is gone, and so are the
  web app's own tokens there.
- A key goes when its person leaves the workspace. While Accounts doesn't answer, a key gets `503`
  `accounts-unavailable`.
- Every problem has a stable `code`, also in `type`, all in the same style: `run-not-stopped` was `RunNotStopped`,
  `checks-busy` was `ChecksBusy`, and so on. A full data file list is `data-files-limit` (it was `limit-reached`).
  [CONTRACTS.md](docs/CONTRACTS.md#refusals) lists them.
- `GET /api/config` has the shape of the other apps. The profile, invitation, member and usage routes are gone. The gallery
  takes `author`, a workspace's address.

### For self-hosters

An installation that already used Accounts keeps its data. One without it starts fresh. Read
[Self-hosting](docs/self-hosting.md), now a third of its old length, and start from the new `values.yaml` or `.env.example`.

- `Accounts:Url`, `ApiUrl`, `Issuer` and `ClientSecret` are required (`config.accounts`, and the Secret key
  `accounts-client-secret`). Chaox's clients are `chaox` and `chaox-service`.
- Gone: `Auth`, `Workspaces`, `Entitlements`, `Usage`, `Connectors`, `Mcp`, `Cors`, `AllowedHosts`, `Analytics`,
  `Instance:Admission` and the account links in `App:Links`. The chart refuses values it doesn't know. Links are `Links:*`,
  request limits `RateLimits:*`, campaign measurement `Xygnal:*`: see [Shared settings](docs/shared-settings.md).
- `.env` has only what most people set. Anything else goes into a `compose.override.yaml`. `compose.oidc.yaml` is gone.
- The guides for upgrading from 0.6 and older are gone with the code they needed.

## 0.14.1 (2026-12-22)

- The web app is on Angular 22 and the shared packages 0.1.0-rc.3. Links and buttons in Chaox's violet are readable on
  the light theme, and a session that can't be renewed ends at once instead of after most of a minute.

## 0.14.0 (2026-12-22)

Fixes across the editor, runs, sweeps and assistants, and the first `chaox` package made for PyPI. Community profiles
are gone.

Before upgrading:

- Community profiles are removed with their data. The chart refuses `config.features.community` and `config.operator`:
  delete them from your values. `Operator:Subjects` is no longer read. An installation closed to new people
  (`Instance:Admission=closed`) admits nobody new.
- API: `GET /api/simulations`, `GET /api/workspaces/{slug}/simulations` and the lists of sweeps answer
  `{items, nextCursor}` and take `cursor` and `limit`. `page`, `pageSize` and the bare array are gone.
- The API's pods are now replaced one at a time, so an upgrade no longer interrupts the API. It needs room for one more
  pod and its database connections (`backend.strategy`). Steps for installations from 0.6 and older moved to
  their own page.

Editor and player:

- Editing the code no longer puts the sliders back to their defaults, and Run after an edit runs the new code.
- When a step never finishes, the player says so and offers **Stop**.
- **Save run** right after a run finished no longer fails while its thumbnail is being made.
- An import Chaox doesn't have names the packages that work, with the closest match.
- Browser tabs carry the simulation's name. A wrong or private link says so instead of loading forever.
- The workspace's simulations and a simulation's sweeps no longer stop at 50. At the plan's limit, New simulation says
  what to do instead of opening a form that is refused.
- Saving one profile field keeps the other, and the readme's buttons work from the keyboard.

Runs and sweeps:

- A server run's time and charge start when it starts, not while it waits for a machine. Slow uploads and progress
  reports no longer hold a run past its time limit.
- A finished run shows the values it really used, also when the code rounds or limits one.
- Comparing runs that ended at different steps says so.
- Deleting a big sweep answers at once. Its files are erased in the background.
- A run refused because all server slots are busy names the sweep that uses them (`sweepId`).
- The sweep form keeps metrics whose names begin alike.

Assistants and the command line:

- A connected assistant keeps working when the plans on offer change but the workspace's own plan doesn't.
- `chaox push` remembers what it already sent and refuses to overwrite data files someone else changed.
  `chaox view --watch` prunes only its own recordings.
- Summaries over 64 KB are left out with a warning, and a frame too large to read back fails its step.
- `Ai:Location` defaults to `global`.

Chart: `config.usage.strictReservationResponses` sets `Usage:StrictReservationResponses`.

## 0.13.1 (2026-12-22)

- Building from source now gets the shared packages (0.1.0-rc.2) from a private registry instead of archives in the
  repository. Run `python3 -I cloudbuild/packages.py` before `npm ci`, a .NET restore or an image build
  (CONTRIBUTING.md). The published images and chart work as before.

## 0.13.0 (2026-12-22)

Chaox now builds on versioned shared packages, with a few fixes to sign-in and consent. There are no changes to
settings, the API, the chart or the database schema.

- The design tokens, shared controls and shared app code (sign-in, footer, settings, community pages, workspace
  home) now come from two versioned packages, `@jagveerllc/design` and `@jagveerllc/platform`, and the shared backend code
  from the `Jagveer.Platform` .NET packages. The repository carries the exact archives (`spa/chaox/vendor/`,
  `backend/vendor/`), so building from source needs no extra registry or token.
- Sign-in state is kept per identity provider and client, so installations that share an origin no longer disturb
  each other's sign-in. A sign-in that is under way during the upgrade still completes.
- A 401 ends the session only when it comes from the app's own API. Before, a 401 from any address did.
- Permission to measure a campaign belongs to the person who gave it. Someone else signing in on the same tab is
  asked again, and permission saved by an earlier version is dropped.
- With `Workspaces:Source=token`, a claim that lists more than 50 workspaces is refused as a whole, like any other
  malformed claim.
- Builds install exactly the locked .NET dependencies (`packages.lock.json`, restored with `--locked-mode`). After
  changing a dependency, run `dotnet restore` and commit the lock files.

## 0.12.0 (2026-12-22)

Chaox gets optional community profiles and a light theme, and self-hosters can brand an installation and switch
features off.

- Community profiles: people who sign in through OIDC can choose a handle, a display name, a short bio and links under
  **Community profile** in the footer. A profile is private until its owner makes it public, and then only other
  signed-in members see it. People can follow, block and report each other, export their community data and withdraw
  the profile. Operators (`Operator:Subjects`) review the reports, so set at least one before you rely on them.
  `Features:community=false` turns it off and still lets people export or delete what they had.
- People can choose the System, Light or Dark theme in the footer. Dark stays the default. `Branding:Theme` changes
  the default and `Branding:AllowUserTheme=false` hides the choice.
- Operators can set the logo, favicon, social image, tagline, accent color and font (`Branding:*`), order or hide menu
  entries, add links and hide the app switcher or the "Powered by" line (`Navigation:*`, `Links:*`). In Helm these are
  `config.branding`, `config.navigation` and `config.links`. An invalid value stops startup and names the key.
- Feature switches (`Features:*`, all on by default): `community`, `apiKeys`, `teamCreation`, `connectors` and
  `execution`. A switched-off feature answers 404 or refuses its credentials, and existing keys can still be listed
  and revoked.
- One control plane can serve several Chaox installations. Each has its own `Instance:Id`, database, browser client
  and service client. Leave `Instance:Id` unset on an existing installation. The database records the ID with the
  identity provider at startup and refuses a different one later.
- With `Features:execution=false` nobody can start a server run, a check or a sweep, and the MCP tools for them aren't
  offered. Runs that already started still finish, settle their usage and can be cancelled.
- The chart's images can be pinned by digest.

## 0.11.0 (2026-12-21)

Self-hosters can control who joins and what each workspace gets, and the database is tied to one identity provider.

- Before upgrading, check that `Auth:Oidc:Authority` still names your existing issuer. The first OIDC start after the upgrade records
  it in the database (`IdentityAuthority`), and later starts refuse a different issuer before they serve requests or
  run jobs, because the same subject at another issuer can be another person ([self-hosting.md](docs/self-hosting.md)).
- Operators can restrict who may join. `Instance:Admission` is `open` (the default), `invite`, `approval` or `closed`,
  with exact OIDC subjects in `Instance:InvitedSubjects`, `Instance:ApprovedSubjects` and `Operator:Subjects`. People who
  already have an account keep it, and the workspace screen explains a refused sign-in and lets people try again.
- In local mode, `Entitlements:Grants` gives one workspace its own tier, features and limits, with a reason and an
  optional end date, instead of the installation's default.
- With a control plane, the in-app agent can require a separate purchase (`Commerce:Resources:Assistant`). It is off unless you set it.
  A refused check answers 402 `purchase-required` with a link to buy, and nothing is spent.
- The control plane's account and team sync and assistant connections work without usage metering
  (`Usage:ControlPlane:Enabled` with `Usage:Meter=none`). `Usage:Meter=http` works as before.
- Switching from local workspaces to a control plane never drops a team's members. A person in a local team that isn't
  linked yet gets 409 `workspace-migration-required`, and nothing changes until an operator links the team
  ([workspaces.md](docs/workspaces.md)). `deploy/migration-inventory.sql` lists users, workspaces and memberships to compare
  before the switch.
- Workspace claims with an end date stop giving access when it passes, in workers too. Claims with duplicate entries are
  refused, and so are version 2 claims that leave out a limit.

## 0.10.2 (2026-12-21)

MCP saves respect the run permission, oEmbed embeds the exact published version, and the chart no longer delays the
API's shutdown.

- MCP saves made with a key that lacks the run permission now save the draft without executing a server check.
- oEmbed checks the requested version directly, so published versions after a private checkpoint can be embedded
  and private checkpoints stay unavailable.
- Helm chart: the API no longer waits before it stops by default (`backend.shutdownDelaySeconds` 0). It is replaced
  with the Recreate strategy, so the wait only made each upgrade's gap 20 s longer. The frontend keeps its wait.

## 0.10.1 (2026-12-21)

Pages no longer fail or sign people out when a session ends, and rolling updates no longer drop requests.

- A request made while the app starts goes out as whoever is signed in once startup ends. Before, when the stored
  session turned out to be over, the request failed with "The signed-in account changed" before it reached the server,
  and the page showed an error instead of loading. When a session can't be renewed for the moment (the identity
  provider unreachable, a laptop waking up), requests fail as network errors and the session is kept, instead of going
  out without a token, answering 401 and signing the person out.
- Helm chart: a stopping API or frontend pod keeps serving for `shutdownDelaySeconds` (20 s, a preStop sleep, on
  Kubernetes 1.30 and later) while the load balancer or ingress stops sending it requests, then gets SIGTERM;
  `terminationGracePeriodSeconds` (API 50, frontend 30) covers the wait and the shutdown after it. The chart refuses a
  grace period that doesn't outlast the wait, and 0 turns the wait off.
  A new pod also has to stay ready for
  `minReadySeconds` (30) before an old one stops, so the load balancer is already sending it requests (a zone the
  Service had no pods in can take that long to join).

## 0.10.0 (2026-12-19)

Choose the model that answers in Chaox AI and in your simulations' `cx.llm` calls, and count each kind of token at
its own weight.

- When the server offers more than one model, Chaox AI has a **Model** menu next to its message box. Your browser
  remembers the choice, and the menu marks models that count more usage, for example "(2x usage)".
- `cx.llm(..., model="...")` and `cx.llm_batch(..., model="...")` pick one of the server's models in server runs (and
  any model of your provider locally). Without `model` nothing changes.
- Self-hosters list the models in [`Ai:Models`](docs/configuration.md#choosing-a-model) (Helm `config.ai.models`),
  each with a name and a usage multiplier: its tokens count that many times as `ai_tokens`, in usage records and in
  the per-run `Ai:Llm:MaxTokensPerRun` cap. `/api/config` lists them as `ai.models`. The migration
  `RunLlmChargedTokens` adds the counted tokens to each run's model-call usage.
- Each model may weigh its tokens by kind, as providers price them: `OutputMultiplier` (output, thinking included)
  and `CachedInputMultiplier` (input read from the provider's cache) next to `UsageMultiplier` (other input), each
  above 0 and at most 1000; both default to the `UsageMultiplier`, so nothing changes unless you set them
  ([Charging by kind of token](docs/configuration.md#charging-by-kind-of-token), Helm
  `config.ai.models[].outputMultiplier` and `cachedInputMultiplier`). The usage multiplier may now be below 1, and
  the menu shows it with at most two decimals.
- Gemini's thinking tokens now count as output tokens in usage, as Gemini bills them (they weren't counted before),
  and its tool-use prompt tokens as input.

## 0.9.1 (2026-12-19)

Clearer refusals for assistants, and optional campaign measurement for self-hosters who use it.

- When an assistant connection or MCP client calls a tool with missing or invalid arguments, the
  refusal names the argument to fix instead of a generic message.
- Optional campaign measurement records a
  consented visitor's first successful server run of their own model. It stays off unless every
  `Xygnal__*` setting is supplied, and it sends no account or content data.

## 0.9.0 (2026-12-19)

Manage API keys for scripts and MCP clients in **Settings → API keys**.

- Each key works in one workspace and defaults to read-only access for 90 days. You can add **Run**
  and **Write** where your role allows. **Write** applies to MCP tools only.
- **Before upgrading**, replace any all-workspace token with a key for each workspace it needs.
  The `ScopeApiKeysToWorkspace` migration permanently deletes tokens without a workspace.
  Existing workspace keys keep working.
- With sign-in disabled, anyone who can reach Chaox can manage the shared local user's keys.

## 0.8.1 (2026-12-18)

Dependency updates.

- Browser runs use Pyodide 314.0.8; Mesa 3.5.4 in the browser, on the server and in `pip install chaox`. NumPy,
  SciPy, pandas and NetworkX stay at the versions Pyodide distributes.
- AWSSDK.S3 4.1.100, Google.Apis.Auth 1.80.0, newer Google Cloud Go libraries in the cloudrunner and refreshed
  .NET 10 SDK and ASP.NET base images. The chart's bundled curl is 8.24.0, and the bundled MinIO pin is refreshed.

## 0.8.0 (2026-12-17)

Delete your account from your profile, and one configuration shape across the products.

- **Profile** has **Delete account** (with sign-in and local workspaces). When the API says an account was deleted,
  the web app signs out.
- Assistant setup names your account provider from `Connectors:DisplayName` (Helm `config.connectors.displayName`,
  default the issuer's host); Helm `config.connectors.issuer` sets `Connectors:Issuer`.
- `/api/config`: `features.mcp` replaces `mcp.enabled`, `mcp` is `{url, auth}` or `null` when off, and `connectors`
  is `{enabled, issuer, resource, name}` with nulls when off.
- Bearer tokens: `typ` may also be `at+jwt`, and a token with an ID token's `at_hash` or `c_hash` is refused.
  `Auth:Oidc:AuthorizedParties` (Helm `config.auth.oidc.authorizedParties`) limits `/api` to those clients' tokens.
- Every enum in the API is a name (usage history's `usageType` is `Ai` or `Cloud`).
- Assistant compute review refusals are problems with stable types.
- A run's reserved AI tokens go back whenever its save fails.

### Self-hosting

- The chart has no default image registry: set `global.imageRegistry` (and `image.repositoryPrefix` if your
  registry has one). `compose.release.yaml` needs `CHAOX_REGISTRY` and `CHAOX_VERSION`.
- The bundled PostgreSQL and MinIO images are pinned by digest (Compose: `POSTGRES_IMAGE`, `MINIO_IMAGE`).
- Removed: `Storage:PresignedUrlExpiryMinutes`, `Storage:S3:PublicEndpoint`, Helm `frontend.csp.storage` and
  Compose's `MINIO_PUBLIC_URL` (browsers never reach the store), and `GET`/`PUT /api/users/{sub}`. The chart no
  longer sets `App:Role`.
- The 0.2 and 0.3 upgrade guides are on their own page, Upgrading from 0.1 and 0.2.

## 0.7.0 (2026-12-16)

Private assistant checkpoints, galleries that keep your place and clearer sharing.

- Returning from a simulation restores your filters and place in the gallery. Switching workspaces clears pending searches.
- Run and sweep links show who can open them. A blocked clipboard leaves the link available for manual copying.
- [Recorded examples](docs/explore.md) can open multiple scenes at a specific step.
- Assistant edits now save private checkpoints. Existing public releases stay public. Review the
  upgrade procedure
  before applying the checkpoint migration. Drain active jobs first. Old API binaries cannot serve the new schema.
- Standalone runs retain accepted files through completion. Approved compute links track the job that was saved.
- Sweep results distinguish metric names, summary paths and CSV columns, including a parameter named `n`.
  Means preserve small values when large terms cancel.
- The setup link retains your selected client. Account provider verification outages ask clients to retry.
  Set `Usage:StrictReservationResponses` for a control plane with the strict usage contract.

## 0.6.0 (2026-12-14)

Connect ChatGPT, Claude, Codex or Claude Code to one Chaox workspace.

- Open **Connect an agent** to copy the server URL or terminal command.
  Sign in with your account provider to find simulations, inspect metrics and compare runs.
  Compatible clients can replay recordings in the conversation.
- Choose separately whether to share source code, allow private simulation
  edits or accept run proposals. Assistants can't download raw input files.
- Review each proposed run or sweep in Chaox before it starts. Check the
  code, settings, run count and resource limits. Approved compute counts
  toward workspace usage.
- Apply the additive `ConnectorComputeReviews` migration before starting the
  new API. It stores short-lived proposals and limits for approved sweeps.
  Assistant connections
  are optional and off by default. Existing developer tokens keep working.

## 0.5.2 (2026-12-14)

More room for simulations and playback on phones.

- The editor keeps Run and all six tabs in view. Open Settings in the Player tab to change
  the number of steps, time step or random seed. Publish is under Versions in the Info tab.
- Search stays visible when browsing simulations. On phones, open Sort & filter beside
  the search field to narrow the list.
- When comparing recordings on a phone, the playback controls appear above the
  simulations so you can start and pause without scrolling past them.

## 0.5.1 (2026-12-13)

Workspace switching, team deletion, usage settlement and cloudrunner deadline fixes.

- Switching workspaces keeps the Members, Usage or Settings page when available. It clears query strings,
  fragments and resource paths. Dialogs keep toast feedback accessible while the rest of the page is inert.
- Deleting a local team makes public simulations private. The confirmation explains this, and a failed run
  cancellation no longer reports a failed deletion. The API retries active runs in the background.
- Usage settlement retries rate limits, timeouts, repeated authentication failures and missing charge receipts
  with the original reservation or record key. A missing account no longer blocks a held AI charge.
  Model calls keep their original billing attribution on retry. If a canceled request interrupts a run save,
  the API still attempts to release the hold.
- Cloudrunner request deadlines also cover stalled response bodies.

## 0.5.0 (2026-12-13)

Workspaces remembered per account, resumable cleanup and AI charges that retry after an outage. Apply two additive migrations before the new API.

- The web app remembers the selected workspace separately for each account, keeps sign-in retries on the
  requested page and supports keyboard navigation in the account and app menus.
- Usage and member lists follow workspace changes and offer a retry on failure. Personal workspaces
  hide team actions, and hosted invitations open through the account center.
- External account deletion belongs to the account center. Local deletion removes personal content and
  access tokens, and an interrupted cleanup resumes automatically. Team changes protect the last Owner.
- The cloudrunner retries transient recording lookups after failover. The worker stops the simulation's process
  group before upload. The Python reader checks recording paths and bounds frame decompression.
- The web app drops stale player logs, reports Python startup failures, handles Escape inside a replay and
  refreshes public profiles on navigation. Public READMEs block automatic remote media requests.
- Apply two additive migrations before running the new API. `TeamErasureCompletion` tracks interrupted
  cleanup. `PendingAgentSettlement` lets new AI charges retry after a control-plane outage. Existing usage
  stays unchanged. Keep API and cloudrunner clocks within one minute of one another.

## 0.4.1 (2026-12-13)

A patch release: server checks no longer fail while Kubernetes is still finding room for them, and minor dependency
updates.
Upgrade the API and the cloudrunner together. No new migrations.

### Fixes

- **A check's time starts when the check does.** On Kubernetes, a check's pod can wait a minute or more for a node
  (GKE Autopilot adds one for sandboxed pods when none is free). That wait counted toward the 20-second check limit,
  so the first checks after a quiet spell failed with "The check took too long… Look for an endless loop", and
  Chaox AI rewrote code that was fine. Now the cloudrunner gives a check up to `JOB_START_ALLOWANCE_SECONDS`
  (Helm `cloudrunner.jobs.startAllowanceSeconds`, 120 by default, and never less than `CHECK_TIMEOUT_SECONDS`) to
  start, and `CHECK_TIMEOUT_SECONDS` counts from its start. When a check can't start in that time, the API answers
  503 with `code` `CheckNotStarted` ("the code didn't run"), never a verdict on the code. The API waits for a check
  as long as `CloudRunner:CheckTimeoutSeconds` (180 by default; the chart sets it from the cloudrunner's two
  settings), and every other cloudrunner request still within `CloudRunner:TimeoutSeconds`.

## 0.4.0 (2026-12-13)

Nine new migrations include `RunLlmCapped` and `DeleteOrphanedRunLlmUsages` in Usage,
`DeletedAccounts` and `WidenAccountSubjects` in Users and `GalleryIndexes`, `HideDeletedTeamsSimulations`, `RunNamesAndListIndexes`,
`VersionNotes` and `PinSweepInputsAndVerifyPublishedRuns` in Simulations.
Plan for a brief API interruption. The 0.4 chart recreates the API Deployment to avoid overlapping
schedulers with different input retention and publication rules. Drain existing sweeps and see the
upgrade procedure.
Upgrade the API and the cloudrunner together. The API now checks the timestamped signature on callbacks,
so a 0.3 cloudrunner's callbacks are refused while both
versions run, and the API's status poller picks those runs up instead (their results arrive up to 30 seconds later).

In token mode with HTTP metering, the account-deletion feed
now supports subjects up to 255 UTF-16 code units. Chaox rejects a malformed page before recording
any events from it. A later event for the same subject advances the cursor without restarting erasure.

### Exploring and verifying experiments

- **Public access changes.** Visitors see only published versions of public simulations and their files.
  Saved drafts, sweep experiments and uploaded recordings stay in the workspace. Public run replays require
  a verified server run of published inputs on a public simulation. Older recordings remain available to
  workspace members. Links that previously exposed unpublished content may stop working for visitors.
  Anyone holding a signed download link can still retrieve that individual file until the link expires.
- **Drafts.** The editor checks the saved revision on save and publish. It checks data files when
  saving a computed schema and checks files and visibility before publication. If another
  editor has changed them, review the changes before retrying. A check can also require the files
  and saved revision it was requested against.
- **Explore and replay.** Try recorded scenarios before sign-in. Inspect individual objects and toggle
  scene layers in supported models. Choose **Link replays** in Compare to follow multiple recordings at
  the same simulation time and seek from the metric charts.
- **Verified inputs and results.** Server sweeps retain their original source and data files through
  edits. Workspace editors can confirm a private download of the [verified inputs](docs/data-files.md#keeping-an-experiment-reproducible).
  Results show which runs completed at comparable horizons and how many seeds contributed.
  A single observation has no sample standard deviation.
- **Recordings and downloads.** A metrics file requires its row count in the manifest. Nonempty
  metrics also need the completed step count. A failed download stream is aborted. Discard any
  partial file and retry.
- **Agents.** Use `inspect_metric` to check exact observations, extrema and threshold crossings in a
  step range. The hosted tool links back to replay evidence. In the editor, Chaox AI proposes a sweep
  and shows its run count for approval. Confirming authorizes that specific batch once.

### The gallery

- **Search and sort.** The gallery and a workspace's **Simulations** have a search box (names and descriptions,
  every word) and **Newest**, **Recently updated** and **Most forked** orders, kept in the page's link. The list
  routes take `q` and `sort` ([Gallery filters](docs/CONTRACTS.md#gallery-filters)).
- **Authors and forks.** Cards show the simulation's description, who it is by (linked to their profile) and how
  many forks it has; a simulation's page shows its description, author, the simulation it was forked from (when you
  may open it) and its forks. `SimulationSummary` gains `description`, `forkCount`, `updatedAtUtc` and `author`,
  `SimulationDetail` gains `author`, `forkCount` and `forkedFrom`.
- **A poster on phones.** Where Python waits to be asked for (phones, Save-Data), a simulation's page shows its
  thumbnail and description behind **Run simulation** instead of a bare button.
- **Link previews and oEmbed.** A link to a public simulation unfurls on other sites into its name, description,
  thumbnail and author (Open Graph and X card tags, which the frontend's nginx puts in the page from the API's new
  `GET /api/simulations/{id}/preview`), and `GET /api/oembed` lets Notion, WordPress, Ghost, Discourse and others
  embed it. The frontend container gains `PREVIEW_UPSTREAM` and the chart `frontend.linkPreviews` (on by default)
  ([Link previews](docs/self-hosting.md#search-engines-and-link-previews)).
- **Copy.** The app's page description and sign-in page say what Chaox is now: simulations in plain Python, run in
  the browser or on a server.
- **Headings.** A simulation's name is its page's `h1`, and gallery cards' titles are `h2`s under the page's.
- **Profiles load less.** A public profile reads its simulations' descriptions with the list instead of loading
  every simulation with all its versions' code.

### Runs and the player

- **Name a run and keep a note on it.** Members, Admins and Owners choose **Name** on a run (in a simulation's
  **Runs** and on **Agent runs**) to give it a name and a note: what it tried, what came of it. The name shows on run
  lists, in the replay's title and in Compare's legend, and anyone who can see the run sees both
  ([Naming runs](docs/runs.md#naming-runs); API `PATCH /api/runs/{id}`, runs gain `name` and `note`).
- **Told when a run ends.** Tick **Notify me when runs I start here end** in the editor's Runs tab (or its sweeps
  twin in Sweeps): each server run and sweep started from that tab then shows a browser notification when it ends,
  with its status, while the tab is open and in the background. The browser is asked only on that click
  ([Server runs](docs/runs.md#server-runs)).
- **Filter the runs.** A simulation's **Runs** and **Agent runs** filter by status (running, finished, failed,
  canceled), where runs come from (browser, server, the AI assistant, agents over MCP) and a search of names and
  notes, on the server before paging, so the run you're after is found past the first 50
  ([Finding runs](docs/runs.md#finding-runs); run lists take `status`, `kind`, `origin` and `q`).
- **A "capped" badge for model calls.** A run whose `cx.llm` calls reached a cap (`Ai:Llm:*`, or the workspace's
  `ai_tokens`) says so on run lists, a sweep's points and the run page, also when the refused call was its first. The
  API's run `llm` gains `capped` ([CONTRACTS.md](docs/CONTRACTS.md)).
- **Compare runs.** Tick two to six ended runs in a simulation's **Runs** and choose **Compare**: the parameters
  that differ and each run's seed, every metric's final value per run, and each metric of every run overlaid on
  one chart over time, in the Sweeps tab's plain-SVG charts ([Comparing runs](docs/runs.md#comparing-runs)).
- **Values in the link.** `?p.<name>=<value>&seed=<n>` on a simulation's link presets the player's form and seed
  (values the simulation doesn't take are left out, with a warning), and **Copy link** in the player copies a link
  with the values that differ from the defaults ([Browser runs](docs/runs.md#browser-runs)).
- **Model calls that got no answer are counted in the recording.** run.json's `llm` gains `errors`, the calls that
  got no answer by their error code (`{"cap": 123}`, `{}` when all were answered), so the run page shows "past the
  run's cap", "refused" and "failed" without downloading the run's `llm.jsonl` (up to 4 MiB). Older recordings are
  still counted from that file.
- **`cx.llm(schema=)` asks for structured output.** With an object schema whose objects list their properties, the
  model is asked to answer in that shape where the provider supports it: OpenAI's JSON schema response format,
  Anthropic's structured outputs and Gemini's response schema, from a server run and from `chaox run` alike. Answers
  are still checked against the whole schema (bounds a provider doesn't enforce included), so retries and
  `invalid-json` get rare rather than impossible. A model or server that refuses the format is asked again without
  it. Recordings and replays are unchanged ([CONTRACTS.md](docs/CONTRACTS.md), C18 gains an optional `schema`).
- **Embeds.** **Embed** on a public simulation's page copies an `<iframe>` of `/embed/{id}`: the latest published
  version in the browser player behind a poster (no Python until Run), its parameters and the link's values, and a
  link back. The page reads and never writes. nginx lets other sites frame `/embed/` only, from
  `CSP_EMBED_FRAME_ANCESTORS` (Helm `frontend.csp.embedFrameAncestors`, default any site); every other page keeps
  `frame-ancestors 'self'` ([Embedding simulations](docs/self-hosting.md#embedding-simulations-on-other-sites)).
- **A live run's form shows the values it runs with.** `RunMeta.values` gives the player's parameter form the
  run's values, and Defaults goes back to the schema's.

- **A lighter first visit.** Pyodide's core and the player page's scripts come with Brotli siblings, which the web
  app's nginx serves to browsers that accept them: a first visit downloads 0.9 MB less (Pyodide's WebAssembly is
  2.7 MB instead of 3.6 MB).

### Versions

- **Notes on versions.** **Publish** asks what changed (optional plain text, up to 2,000 characters) and keeps it
  on the version it locks; the editor's **Info** tab and a public simulation's page list the versions newest first
  with their notes, as a changelog. The publish route takes `{notes?}`, and versions gain `notes`
  ([CONTRACTS.md](docs/CONTRACTS.md#version-notes)).
- **Changes between versions.** Publish shows the changes since the last published version, and **Changes** on
  any version compares two versions, or a version with the code in the editor, line by line, with the data files
  that differ ([Sharing and versions](docs/features.md#sharing-and-versions)).
- **Open an old version in the editor.** Its code goes into the editor unsaved, as Chaox AI's Apply does: Undo
  takes it back, Save keeps it. The draft keeps its own data files.
- **Private drafts.** Saving a draft keeps the current work in the workspace. Publishing a version of a public
  model makes that version's code and data files available to visitors.
- **Notes from agents.** `save_simulation` with `new_version` takes `notes` for the version it locks, and
  `get_simulation` gives each version's notes, on the hosted `/mcp` and in `chaox mcp`
  ([shared/mcp/README.md](shared/mcp/README.md)).

### Chaox AI

- **The conversation stays with the simulation.** Reloading the page or coming back to the editor brings back Chaox
  AI's conversation, with its latest code and test run. It is kept in the browser's storage only (20 simulations, 30
  messages each), never on the server; **Start over** forgets it, and signing out forgets all of them.
- **Prompt caching with Anthropic.** With `Ai:Provider=anthropic`, requests mark cache breakpoints after the system
  prompt and tool definitions and, for the agent, after the conversation so far, so a turn's later calls (and the next
  turn within five minutes) read most of their input from Anthropic's prompt cache instead of paying for the guide
  again on every call. Cached tokens still count as `ai_tokens`. The other providers already cache repeated prefixes
  on their own.

### Accounts

- **Deleted accounts are erased.** With `Usage:Meter=http`, Chaox reads the control plane's account-deletion feed
  every minute and erases each deleted person: their Personal workspace's simulations (with runs, recordings, data
  files and sweeps), their memberships, invitations and access tokens, and the user. Teams keep their content, and the
  Usage page lists their usage under "Former member". A token issued before the deletion is refused with 403
  `account-deleted`. Runs and sweeps made in the Personal
  workspace without saving a simulation are erased too. The person is refused, their Personal workspace hidden and
  their access tokens deleted as soon as the deletion is recorded, before the rest is erased.
- **A deleted run's model-call usage goes with it.** Deleting a run (by hand, by the retention sweeper, with its
  simulation or its workspace) left its `RunLlmUsages` row; it is deleted now, and the `DeleteOrphanedRunLlmUsages`
  migration deletes those left by runs deleted before.
- **Deleted teams are hidden, and erased in token mode.** A deleted team's public simulations stayed public, in the
  gallery and on their links; deleting a team now makes them private, and the `HideDeletedTeamsSimulations` migration
  does it for teams deleted before. In token mode a claim only stops listing a deleted team, so every 5 minutes Chaox
  asks the control plane's workspace service API (`POST /v1/workspaces/state`) about its teams, hides each one it
  deleted at once and erases its simulations, runs, sweeps, recordings, memberships, description, invitations and the
  access tokens limited to it. The service client needs the control plane's `workspaces:read` role.

### Agents

- **`compare_runs`.** A new MCP tool, on the hosted `/mcp` and in `chaox mcp`: two to six runs side by side, with the
  parameters that differ and those they share, each run's seed and status, and each metric's last, minimum,
  maximum and mean per run with a few points over time, so an agent compares runs without reading each one
  (MCP, contract in [shared/mcp/README.md](shared/mcp/README.md)). It counts towards
  `Mcp:RateLimit:RunsPerMinute`.
- **Runs' names reach agents.** On the hosted `/mcp`, `run_simulation`, `get_run` and `compare_runs` include a run's
  `name` when its workspace named it, and the text result quotes it.

### Security

- **The player page on an origin of its own.** `App:PlayerOrigin` (Helm `config.playerOrigin`, compose
  `PLAYER_ORIGIN`) serves the page where simulations run in the browser from a host of its own, so a flaw in a
  browser's sandbox would land on a site with none of the app's cookies or storage. The web app and the MCP inline
  player load it from there (`/api/config` `player.url`), the frontend serves only `/player/` on that host and not
  on the app's, and the chart routes it. Unset, nothing changes
  ([The player page on its own origin](docs/self-hosting.md#the-player-page-on-its-own-origin)).

- **Callbacks can't be replayed.** The cloudrunner signs its run callbacks like its other requests to the API: the
  method, the path, a timestamp and the body (`X-Chaox-Timestamp`, `X-Chaox-Signature`). The API refuses one more
  than five minutes old or signed for another run before reading its body; the body-only `X-Callback-Signature`,
  which a captured callback could be replayed with forever, no longer authenticates.
- **Writes from sibling subdomains need an allowed origin.** A state-changing request with `Sec-Fetch-Site:
  same-site` used to go through as if it were the app's own; now its `Origin` must be the API's or an allowed one, as
  for browsers without fetch metadata. Before, with `Auth:Mode=none`, any page on another subdomain of the same site
  could make changes.
- **User routes compare subjects exactly.** `/api/users/{sub}` compared the identity provider's subject without
  regard to case and then acted on the route's; it now compares exactly and acts on the caller's own.
- **Readme images from other sites don't load on their own.** A simulation's readme shows an image from another site
  as a link to it, so a public readme can't tell another site who read it. Images from the app's own origin and
  `data:` images show as before.
- **ID tokens aren't access tokens.** The API refused nothing about a token's type, so the web app's ID token (which
  names the same client as its audience, and which the sign-out URL carries as `id_token_hint`) worked as a bearer
  token. A token whose `typ` claim is anything but `Bearer` (Keycloak's ID, refresh and logout tokens) is now refused
  on `/api` and `/mcp`; tokens without the claim, as most providers issue, are unaffected, and
  `Auth:Oidc:UseIdToken=true` keeps taking ID tokens.
- **No more Google Fonts.** The app and the embed page loaded Inter, Space Grotesk and JetBrains Mono from
  `fonts.googleapis.com`, so every reader of a page that embeds a simulation told Google which page they read. The
  fonts now come from the app itself (`/fonts/`, from pinned `@fontsource-variable` packages, with their licenses),
  and the Content-Security-Policy allows no font or style origin but the app's own.
- **A patched `Microsoft.Bcl.Cryptography`.** The API's JWT validation pulled version 10.0.2, which has a published
  advisory (GHSA-jhxf-6qff-p2jg); the API now references 10.0.16.

### Sweeps

- **Choose an objective.** Start in **Compare only**, then select a lowest or highest mean or a numeric target.
  Review seed coverage and incomplete runs before choosing a point. Refining around a point opens a new sweep's
  form with each swept number narrowed to the values next to that point's (a step past an
  end), each swept choice fixed at its value, and the seeds, steps and the rest as they were
  ([Sweeps](docs/runs.md#sweeps)).
- **Which parameters matter.** A sweep over two or more parameters gets a sensitivity chart: a bar per parameter
  from the chosen metric's mean at its lowest-scoring value to its highest (averaged over the other parameters),
  largest first, with each one's share of the spread. Click a bar to chart the metric against it
  ([Sweeps](docs/runs.md#sweeps)).
- **Large results stream.** `GET .../sweeps/{id}/results` writes its JSON and CSV a row at a time as the response
  goes, and the stored `results.csv` and `points.csv` are written through a temporary file, so a sweep of many
  thousands of runs is never held whole as one document.

### The chaox command

- **`chaox sweep`.** Sweeps on your own machine: `chaox sweep sim.py -p rate=0.1:0.5:5 -p mode=a,b --seeds 3` runs
  every combination (or `--samples N` random points, repeatable with `--sample-seed`), each run in a process of its
  own, `--jobs` at once, and prints each point's mean ± std. It writes `sweep.json`, `results.csv`, `points.csv` and
  every run's recording to `.chaox/sweeps/`, with the spec, rules and limits of `chaox mcp`'s `sweep` tool (the
  code is shared), and names the runs that ended without a result and why. Ctrl-C stops the runs and keeps what had
  ended ([Sweeps on your machine](docs/runs.md#sweeps-on-your-machine)).
- **`chaox compare`.** Compares 2 to 6 local recordings as the `compare_runs` tool does: the parameters that differ,
  the seeds, errors and each metric's last value, or `--json` with min, max, mean and points over time
  ([Comparing runs](docs/runs.md#comparing-runs)).
- **`chaox view --watch sim.py`.** Runs the file and replays the run in your browser, then runs it again on each
  save (of the file or its data files) with the same seed: the open page goes to the newest run by itself, a save
  stops the run still going, and a save that can't run says why on the page. Still read-only on 127.0.0.1 behind a
  token ([Running a file on each save](docs/runs.md#running-a-file-on-each-save)).
- **`chaox push` and `chaox pull`.** A simulation file and the data files next to it, to and from a Chaox server
  through its `/mcp` endpoint (standard library HTTP): `CHAOX_URL` and a personal access token in `CHAOX_TOKEN`,
  never an option. A push creates a private simulation, then updates it (or `--new-version`), puts only the data
  files that changed and refuses to replace code changed on the server since; a pull refuses to replace local
  changes. The token goes only to the server's `/mcp` over HTTPS, never across a redirect, and large data files come
  from their signed links without it. Publishing stays in the web app.
- [Write a model in Python](docs/model-walkthrough.md#the-chaox-command) lists every command, and the command's exit codes
  include 130 for Ctrl-C.

### Self-hosting

- **The demos come with thumbnails.** `scripts/seed-demos.py` gives each demo its picture from
  `scripts/demo-thumbnails/` (the last frame of a run of the example, drawn by `scripts/demo-thumbnails.mjs` with the
  player, as the web app draws thumbnails), so a new install's gallery shows the simulations instead of
  placeholders. It is set when the simulation's differs, and a server without object storage keeps none; with your
  own `--examples`, `--thumbnails DIR` gives theirs ([Demo simulations](docs/self-hosting.md#demo-simulations)).
- **Leave retention to Chaox.** The object storage notes now say what each prefix holds and that a bucket lifecycle
  rule deleting under `runs/`, `simulations/` or `sweeps/` leaves runs and versions whose files answer 404: shorten
  `run_retention_days` instead ([Object storage](docs/self-hosting.md#object-storage)).

### Fixes

- **Usage holds are released in more cases.** A run whose workspace no longer exists releases its usage reservation
  instead of leaving it to expire, as its model calls already did.
- **The `members` limit holds under concurrent acceptances.** Accepting an invitation counts the team's members and
  adds the new one under the workspace's lock, as creating simulations and starting server runs do, so two
  acceptances at once can't both pass the limit (local mode).
- **Re-storing a lost thumbnail can't delete it.** Uploading the thumbnail a simulation already names, when storage
  had lost its object, stores it again without a save that could fail and then delete it.
- **Page numbers past the end.** A list asked for a page so far on (`?page=50000000` on the gallery, runs or sweeps)
  answered 500, its offset having overflowed; it now answers an empty page.
- **Run lists of simulations with big sweeps stay fast.** A simulation's and a workspace's runs list skips sweep
  runs through partial indexes of the runs outside sweeps, instead of reading past every sweep run newer than the
  page (8 index pages instead of 829 with 20,000 sweep runs in PostgreSQL's plan), and one sweep's runs have an
  index of their own (`RunNamesAndListIndexes`).
- **Settings are checked before migrations.** A refused setting stops startup before `Database:Migrate` touches the
  database (`only` included), naming its key as before. This also ends a race that sometimes made the startup tests
  report a disposed host instead of the setting.

### Accessibility

- **The code editor has a name and a way out.** Screen readers announce it as "Simulation code" (the AI panel's as
  "Proposed code"), and tell you that Tab indents and that Escape, then Tab, moves on; read-only code lets Tab
  through. Its line numbers read at 5:1 against the editor (3.1:1 before).
- **Everything that scrolls can be reached with Tab**: the code, and the player's panel when the player is taller
  than it.
- **Headings and landmarks.** The editor's and the embed's heading is the simulation's name (a missing one in the
  editor says "Not found" instead of "Loading…" forever), the Info sections are second-level headings under it, and
  the player page names its own main landmark, so the page that frames it no longer has two unnamed ones.
- **Readable hovers.** A hovered primary button's white text was 4.2:1 against Chaox's lighter violet; the hover
  color is a shade darker (4.7:1).
- The account menu is named by what it shows ("Account menu: <your name>"), loading spinners say "Loading" in ways
  screen readers accept, and the links back from a simulation's page and editor are tall enough to tap on a phone.

### For contributors

- The compose CI job pushes and pulls a simulation through `/mcp` with the runtime's command
  (`scripts/push-pull-smoke.sh`), signed data file links included.
- `notes/eval-results/` keeps the AI eval's scored run (its report and scores) and no raw transcripts: 5 MB less in
  every checkout. The four runs of 5 November, cut short by the Gemini API's quota before any trial was scored, are
  gone, and the README says what was measured.
- The player page's Pyodide core ships CPython's license (`PYTHON-LICENSE`, from `sandbox/licenses/`) next to the
  bundled standard library.
- `sandbox/test/view.spec.ts` takes `chaox view`'s port from `SANDBOX_VIEW_PORT` (two below `SANDBOX_TEST_PORT` by
  default) instead of a fixed 17713.
- CI runs the workspace e2e scripts (`test/e2e/local-mode.mjs`, `token-mode.mjs`): Keycloak sign-in, teams, roles and
  limits, then token mode against the stub control plane.
- Every base image is pinned by tag and digest, and Dependabot bumps them together; the runtime's Python moved to
  the current `python:3.14-slim` ([docker/README.md](docker/README.md#base-images)).
- An accessibility check in both e2e jobs: `spa/chaox/e2e/a11y.spec.ts` runs axe on every page (signed in, and
  signed out with Keycloak) and fails on serious or critical violations, and walks Run, a saved run's replay and
  Compare with the keyboard alone.
- A `security` CI job: gitleaks over every commit (`.gitleaks.toml` lists the checked findings), `govulncheck` with
  the images' Go, `npm audit` of what the SPA, the player and the player page ship (high and critical), and
  `dotnet list package --vulnerable`.

## 0.3.1

A patch release: one sign-in fix and dependency updates. Nothing to change when you upgrade from 0.3.0, and no new
migrations.

### Fixes

- **A signed-out start-up no longer leaves the page blank.** With sign-in (`Auth:Mode=oidc`), opening the app with a
  session the identity provider no longer accepted (for example after its realm was reset) showed an empty page
  instead of the sign-in page: the app tried to send you to sign in while it was still starting, and the start-up
  and the page's guards waited for each other. Now the guards send you to sign in, with the page you asked for kept
  for after sign-in.

### Dependencies

- .NET 10.0.16 (ASP.NET Core, Entity Framework Core and the Microsoft.Extensions packages), the MCP C# SDK 2.4.1,
  AWSSDK.S3 4.1.4.1 and Google.Apis.Auth 1.79.0.
- Angular 21.2.27 (CLI and build 21.2.32) and the web app's other minor updates.
- `golang.org/x/sys` 0.51.0 in the cloudrunner and the shared Go module.

## 0.3.0

Chaox 0.3 replaces the DSL and its Rust engine with plain Python. A simulation is one Python file with a
`setup(sim)` and a `step(sim, dt)`, written with numpy, scipy, pandas, networkx, SimPy or Mesa and the small `chaox`
package, and the same file runs in the browser (Pyodide), on a Chaox server (CPython) and on your own machine
(`pip install chaox`). Agents use Chaox through MCP. This is a breaking release: the DSL, builds, plugins and GPU runs
are gone, and 0.2 simulations have to be rewritten in Python ([Upgrading from 0.2](#upgrading-from-02)).

### Simulations and runs

- **The `chaox` package** (Apache-2.0, Python 3.11 or later, depends on numpy only): parameters (`cx.params`) that
  become sliders, form fields and command-line options; settings; a seeded `sim.rng`; and channels that the player
  draws and every run records: metrics, points, networks, grids, values (cards and tables) and a log. Its command
  line has `chaox check`, `chaox run`, `chaox params`, `chaox view` (replays recordings in your browser),
  `chaox guide`, `chaox version` and `chaox mcp`.
- **Browser runs** in a sandboxed player page: Pyodide 314.0.7 (Python 3.14) in a Web Worker, inside an
  `<iframe sandbox="allow-scripts">` with an opaque origin and its own Content-Security-Policy. The frontend image
  serves Pyodide and the packages' wheels itself; nothing is loaded from a CDN. **Save run** keeps a browser run.
- **Server runs**: a check (load, `setup` and one step), a quick run (up to a minute) or a batch run (up to an hour;
  by default at most 4 cores and 8 GB). With the Helm chart each one is its own Kubernetes Job. Runs are listed with
  their status, summary and resources, and can be replayed, linked to, canceled and deleted.
- **Recordings.** Every run, wherever it ran, is a directory of plain files (`run.json`, `sim.py`, `metrics.csv`,
  `logs.jsonl` and frame chunks) that records the code's hash, the parameter values, the seed and the versions.
  `cx.read_run` opens one in Python.
- **Exports**: a run as a WebM or MP4 video or an animated GIF (with a choice of size, panels and title), its metrics
  as CSV or Parquet, or its whole recording as a zip.
- **Sweeps**: a grid or a random sample of parameter values, each with several seeds, run as ordinary server runs,
  with the mean, standard deviation, minimum and maximum per point. In the editor's **Sweeps** tab, through the API,
  and as the `sweep` tool for agents.
- **Data files**: a simulation version's own CSV, JSON, text or NumPy files (the editor's **Files** tab), read with
  `cx.data(name)`. Browser runs, server runs, checks and sweeps get the files of the version they run. By default a
  version may have 20 files of up to 25 MiB, 100 MiB in all.
- **Language models inside simulations**: `cx.llm()` and `cx.llm_batch()` let a simulation's agents decide with a
  model. On a server they are off until the operator turns them on (`Ai:Llm:Enabled`), capped per run and metered as
  `ai_tokens`; on your machine they use `CHAOX_LLM_PROVIDER` (OpenAI, Anthropic, Gemini, or any OpenAI-compatible
  server). Every call is recorded in `llm.jsonl`, and `chaox run --llm-replay` repeats a run without calling a model.
- **Gallery**: thumbnails drawn from a run's last frame, filters by the packages a simulation imports and by whether
  it has data files, and **Fork** and **Connect an agent** on every card, public profiles included.

### Agents

- **MCP.** The local `chaox mcp` (stdio: `uvx --from 'chaox[mcp]' chaox mcp`) and a Chaox server's `/mcp`
  (Streamable HTTP) serve the same 15 tools from one contract (`shared/mcp/tools.json`): the guide, the examples,
  check, run, run data, saved simulations, data files and sweeps. Clients with MCP Apps show runs in an inline
  player. The tools that read code or data (`search_examples`, `get_simulation`, `get_run_data`, `get_data_file`)
  put it in their text content as well as their structured content, for clients that pass only text to the model.
- **Access for agents**: personal access tokens (`chx_…`, scopes `read`, `run` and `write`, for one workspace or all
  of yours; with `Auth:Mode=oidc`), and OAuth Protected Resource Metadata for clients that sign in through your
  identity provider. The web app's **Connect an agent** page has the setup for Claude Code, Codex, VS Code, Claude
  Desktop and Claude.ai.
- **Chaox AI** is now an agent over the same tools: it writes the code, checks and runs it on the server, reads the
  metrics, sweeps parameters, fixes what it finds and hands the code to the editor (it never saves). Providers:
  Gemini, Vertex AI, Anthropic (new in 0.3) and any OpenAI-compatible API with tool calling. Without server runs it
  can't verify its code, and says so.
- **The agent's sweeps** keep running when its turn finishes, and the panel says where to find each one (the
  simulation's Sweeps tab, or Agent runs); **Stop**, a closed connection, the turn's time budget or an error cancel
  them with the turn's runs. One turn's sweeps start at most `Ai:Agent:MaxSweepRuns` runs in all (50 by default),
  besides the workspace's `max_sweep_runs` per sweep.

### Self-hosting

- **Images**: `chaox-backend`, `chaox-frontend`, `chaox-objstore`, `chaox-cloudrunner`, `chaox-runtime` (the image
  every check and run uses) and `chaox-cloudrunner-standalone` (docker compose). `chaox-compiler`, `chaox-builder`,
  `chaox-build-job`, `chaox-builder-standalone` and `chaox-run-job` are no longer published. The first
  `docker compose up --build` no longer compiles a Rust toolchain: the Python packages are prebuilt wheels.
- **Run isolation in the chart.** Run pods get no credentials, no service-account token and no storage access (the
  cloudrunner uploads for them), only a one-time token for their own run. A default-deny NetworkPolicy in the run
  namespace, on by default (`networkPolicy.runJobs.enabled`), lets them reach only the cloudrunner's worker port.
  `cloudrunner.jobs.runtimeClassName` runs them under gVisor, and `cloudrunner.jobs.namespace` puts them in a
  namespace of their own.
- **Signed requests both ways.** The API signs its requests to the cloudrunner and the cloudrunner signs its
  callbacks, with the callback secret. The API also polls, so a lost callback only delays a result. The API reads a
  callback's body only up to 4 MiB + 64 KiB and checks its signature on those bytes before it parses them, and the
  route for runs' model calls checks its signature headers before it reads a body, so an unsigned request can't make
  the API hold much memory. Creating a simulation and saving its code take at most 1 MiB. The bundled nginx logs
  signed links (run files, data files, sweep results) without their query string.
- **What a server run is charged.** Its CPU time (`cloud_cpu_seconds`) is charged when it completes, fails, reaches a
  limit or is canceled after it started, and whenever its own code ended it: once the code has started, an exit with
  any code (3, the runtime failing under it, included), a signal or a missing recording is the code's doing (an
  `error` with phase `code`), and the code can't stop its run's worker from inside the pod. A failure before the code
  started (a broken runtime image, the worker's setup) and infrastructure that lost the run aren't charged
  ([workspaces.md](docs/workspaces.md)).
- **Demo simulations.** `scripts/seed-demos.py` publishes the runtime's examples as public simulations through the
  API, into your personal workspace unless `--workspace` names a team, and brings them up to date when run again.
- **Host names.** The API answers only the names it is served under (`AllowedHosts`, by default `App:PublicUrl`'s
  host, `localhost` and IP addresses; the chart lists its ingress and HTTPRoute hosts), against DNS rebinding.
- **New settings** for the agent (`Ai:Agent:*`), model calls from runs (`Ai:Llm:*`), MCP (`Mcp:*`), runs and sweeps
  (`Runs:*`), data files (`Data:*`) and the cloudrunner's limits per kind of run (`CHECK_*`, `QUICK_*`, `BATCH_*`).
  Every one is in [configuration.md](docs/configuration.md).

### Breaking changes

- The DSL, its compiler and IR, the Rust engine (native and WebAssembly), the builder, per-simulation builds, plugins
  (Rust, ONNX, Candle) and GPU runs are removed. There is no automatic conversion from the DSL to Python.
- The API's plugin, build, cloud-run and WebAssembly/IR routes are gone. `GET /api/config` reports
  `features.serverRuns` instead of `features.cloudRuns`.
- The entitlement features `gpu` and `plugins` are gone (ignored if still listed); `cloud` still means server runs.
- Settings the API no longer reads: `CompilerService:*`, `BuilderService:*`, `BuilderIntegration:CallbackBaseUrl`,
  `PluginDependencies:ConfigPath`, `Simulations:RustPlugins:PluginManifestPath`, `ConnectionStrings:PluginsDatabase`
  and `Ai:MaxSelfHealingRetries`. It logs one warning at startup that names any still set (never their values) and
  ignores them.
- Cloudrunner variables it no longer reads: `JOB_TIMEOUT_SECONDS`, `JOB_DEFAULT_MEMORY_MB`, `JOB_CPU_REQUEST`,
  `JOB_MEMORY_REQUEST`, `JOB_EPHEMERAL_STORAGE_MB`, `JOB_EPHEMERAL_STORAGE_REQUEST`, `JOB_GPU_NODE_LABEL`,
  `JOB_GPU_NODE_SELECTOR` and `JOB_NATIVE_ARCH`; run limits are now `CHECK_*`, `QUICK_*` and `BATCH_*`. A set
  `JOB_ENV_SECRET` stops it at startup, because run pods get no storage credentials. The compose variables
  `BUILDER_MAX_CONCURRENCY` and `BUILDER_PREBUILT_ON_STARTUP` are gone with the builder.
- The chart's values schema refuses the removed values (listed below).
- The Python package is `chaox`; 0.2's `chaox-compiler` is gone.

### Upgrading from 0.2

Read Upgrading to 0.3
before you upgrade. In short:

- **Database.** The migrations run as usual. Simulations, versions, workspaces, members and usage records stay. A
  version's DSL source is kept but doesn't run in 0.3: rewrite the simulations you want to keep in Python (the
  [examples](docs/examples.md) include the 0.2 examples, rewritten).
  Builds, plugins (with `_v01_TeamPlugins`) and 0.2's cloud runs are dropped, and rolling the migrations back doesn't
  restore them.
- **Object storage.** 0.3 no longer reads or deletes `builds/`, `prebuilt/` or the 0.2 cloud runs'
  `runs/{runId}/events.json`, `logs.txt` and `meta.json`. Delete them once you no longer need them.
- **Helm values.** Remove `compiler.*`, `builder.*`, `jobs.nativeArch`,
  `cloudrunner.jobs.{timeoutSeconds,defaultMemoryMb,defaultCpuCores,ephemeralStorageMb,gpu}`,
  `cloudrunner.jobs.serviceAccount.annotations`, `config.storage.jobEnvSecret`, `jobNamespaces.resourceQuota.builds`,
  `networkPolicy.jobs`, `networkPolicy.buildJobs` and `networkPolicy.runJobs.{allowInternet,allowMetadataServer}`.
  Run limits are `cloudrunner.jobs.limits.{check,quick,batch}`.
- **Run pods lose their storage access.** Delete the MinIO user `chaox-jobs`, any Job storage Secret you made, and
  the run Jobs' cloud identity (for GCS, its workload identity binding and bucket role). The build namespace is no
  longer used.
- **Network policy.** The run namespace's NetworkPolicy is on by default: check that your CNI enforces
  NetworkPolicies. Set `cloudrunner.jobs.runtimeClassName` (gVisor) before you open server runs to untrusted users.

### Known limitations

- **docker compose runs server runs without a sandbox.** Its process executor runs them as subprocesses of the
  cloudrunner container. Use it for yourself or a trusted team, and the Helm chart with gVisor for anyone else. The
  same goes for `chaox run` and `chaox mcp` on your machine: they run the code as your user.
- **gVisor is opt-in.** `cloudrunner.jobs.runtimeClassName` is empty by default, so run pods share the node's kernel
  until you set a sandboxed runtime class; the chart's install notes warn while it is empty.
- **The player page shares the app's origin.** It is served under `/player/`, sandboxed with an opaque origin and its
  own Content-Security-Policy; it can't yet be moved to a separate user-content domain.
- **Browser start-up.** The first run in a session loads Python and the packages the code imports: a few seconds
  for numpy, longer for scipy and networkx. A first visit downloads more than 10 MB of runtime and packages.
- **Video export needs WebCodecs**, which browsers offer only on https pages and localhost, so an install served
  over plain http exports GIFs only. Some browsers' encoders refuse 1080p MP4 after accepting 720p.
- **Same results need the same platform.** A run repeats bit for bit with the same versions on the same platform.
  Between Pyodide and native CPython, `sin`, `exp`, `log`, powers and matrix products can differ in the last bit,
  which chaotic models amplify.
- `run.json`'s `data` lists every data file the run had, not only the ones its code read.
- `cx.llm(schema=...)` asks for JSON in the prompt and checks the answer against the schema; providers' native
  structured output isn't used yet.
- Large sweep results aren't streamed. The in-app agent's conversation isn't kept with the simulation. Rate limits
  are counted per API process.
- **Packages.** `@chaox/player` is attached to this release as an npm tarball and not published to npm. If the
  Packages line below says the Python package wasn't published to PyPI, `pip install chaox` and
  `uvx --from 'chaox[mcp]'` in the docs don't work yet: install the wheel attached to this release instead
  (`pip install chaox-0.3.0-py3-none-any.whl`, or `'chaox[mcp] @ file:///path/to/chaox-0.3.0-py3-none-any.whl'`).
