---
title: Data files
description: "Give a simulation its own data: CSV, JSON, text or NumPy files in the editor's Files tab, which its code reads with cx.data and every run of it gets."
---

A simulation can have data files of its own, such as a table of cities, a road network as GeoJSON or a matrix
saved with NumPy, and its code reads them with `cx.data(name)`:

```python
import pandas as pd
import chaox as cx

cities = pd.read_csv(cx.data("cities.csv"))
```

A draft’s files can change between runs. Private checkpoints and published versions freeze their files.
Standalone server runs hold the exact bytes from acceptance through completion or cancellation. How to read each kind of file, and the rules for names, are in
[Writing simulations](simulations.md#data-files), and
[Migration between cities](examples.md#migration-between-cities-csv-data-file) is a complete example that reads a
table of cities from a CSV file.

## The Files tab

The editor's **Files** tab lists the current version's files, with each file's size and when it was uploaded.

- **Upload** with **Upload files**, or drop files on the tab. You can choose several at once, and each one shows
  its progress. Each file is checked before it is sent: a name that doesn't follow the rule (letters, digits, `.`,
  `_` and `-`, no spaces or folders) is refused with a suggestion, such as `my_data.csv` for `my data.csv`, and so is
  a file over the limits.
- **Replace** a file with **Replace…**: the file you choose takes its place under the same name. Uploading a file
  with a name that is already there replaces that one too. You're asked before anything is replaced.
- **Delete** a file with **Delete**, once you confirm. Code that still reads it fails with a `FileNotFoundError`
  that lists the files there are.
- **Preview** shows the start of a file: the first 50 rows of a CSV or TSV as a table, or the first 200 lines of a
  JSON or text file. NumPy and other binary files have no preview.
- **Copy cx.data("name")** copies the line that reads the file, ready to paste into the code. **Download** saves the
  file.
- **A missing file.** When a run or a check reads a file the version doesn't have, it says which, and
  **Upload cities.csv** opens the Files tab, where the file you choose is uploaded under that name.

**Limits.** By default a version can have 20 files of up to 25 MB each, and 100 MB in all; the tab shows the limits
of your server. Excel and Parquet files need packages that simulations can't use, so save a table as CSV.

How much a workspace's data files and saved runs may take together depends on its [plan](workspaces.md#plans). **Files** in the
workspace's settings says how much they take, and how much was downloaded this month. When there is no room left, delete runs,
sweeps, files or simulations, or upgrade. A simulation in the **Deleted** list still counts until you delete it there for good.

## Versions, sharing and forks

- **Publishing** a version locks its files with its code. The new draft starts with the same files, so changes go
  to the draft and the published version keeps what it had. The Files tab of a published version is read-only.
- **Viewers** in the workspace can preview and download files. Visitors can read only the published versions of a
  public simulation, including all their files. Review the files before publishing. An edit to a draft leaves
  previously published files in place.
- **A fork** copies the files with the code.

## Which runs get the files

- **Browser runs** get the files of the version they run: the draft's in the editor, saved or not, and the version
  shown on the simulation's page. The browser fetches them once and keeps them while the page is open.
- **Server runs and checks** of a saved simulation get the files of the selected version. Unsaved editor code
  uses the current version's files.
- **Server sweeps** capture the code, resolved parameters and exact file list at submission. This includes a
  version with no files. Even if someone replaces or deletes a draft file between runs, later runs use the
  original bytes. If files change during validation, review the new inputs before submitting again.
- **Assistants**: an API key and `chaox mcp` can read or change files with the permission for it. An assistant that you
  connected through your account can't read them. [Compare what they can do](agents.md).
  In-app Chaox AI sees filenames and text previews.
- **On your own machine**, `chaox run sim.py` reads the files in the `data/` directory next to `sim.py` (or
  `--data DIR`).

A run's recording lists the data files the run had (every file of the version, whether the code read it or not),
each with its size and sha256, and its replay shows that list. The files aren't copied into the recording: a replay
doesn't need them.

## Keeping an experiment reproducible

A retained server sweep keeps its input files available until the sweep expires or is deleted. Identical
files share storage within a simulation. Deleting one sweep leaves files used by other sweeps or versions.
A simulation that is [deleted for good](workspaces.md#deleted-simulations) takes its sweeps and data with it.

As a workspace editor, open the experiment in **Sweeps**, select **Export private inputs** and confirm
**Download ZIP**. This requires an interactive session. API keys and signed links cannot
download the archive. It includes the original `sim.py`, resolved `spec.json`, input files in
`data/` and `manifest.json` with the file sizes and SHA-256 hashes. The server checks the bytes before
returning the ZIP. Files can contain sensitive data, and downloaded copies outlive workspace deletion.
Keep the archive private and review code before running it locally. Use a case-sensitive filesystem for
inputs whose names differ only in case. For repeatable results also match the runtime and package versions
in the recording. The archive does not include a Python environment or external service responses.

## Running Chaox yourself

Data files need object storage, the same as saved runs. On a server without it, the Files tab says so and
simulations have no files. The limits are settings (`Data:*`, and what the cloudrunner gives a run), and a proxy in
front must accept uploads that large: [Configuration](configuration.md#files).
