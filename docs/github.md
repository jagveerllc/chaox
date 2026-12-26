---
title: Chaox and GitHub
description: "Start a simulation from a Python file on GitHub, put an Open in Chaox badge in a repository's readme, and send each push to Chaox."
---

A simulation is one Python file, so it can live in a repository like any other code. Chaox opens such a file from its link,
and `chaox push` sends it to Chaox from a workflow.

## Start from a link

1. Open the Python file on GitHub and copy its address, such as
   `https://github.com/ada/models/blob/main/flock.py`.
2. In Chaox, choose **New simulation** and then **GitHub link**, and paste it.
3. Check the name and choose **Create**.

The simulation is a private copy in your workspace. When the code reads data files, as in `cx.data("birds.csv")`, they come
along from the `data` folder next to the Python file, within the [limits for data files](data-files.md#the-files-tab).
Chaox says which ones GitHub doesn't have, and you can upload those in the **Files** tab.

The repository has to be public: your browser gets the files, and only what everyone can see on GitHub. For a private one, use
[a workflow](#send-each-push-to-chaox) or open the file from your computer. Files that the repository
keeps in Git LFS don't come along.

## Get the latest version

The simulation remembers its link. **Info** shows it, and so does the simulation's page to everyone who can open it. In the
editor, **Get the latest version** puts GitHub's code in place of yours, unsaved: Undo takes it back and **Save** keeps it.
Data files that are new are added, and you are asked before one is replaced. GitHub can take up to five minutes to hand out a
new commit.

**Info → Edit** changes the link or removes it. You can also add one to a simulation that you wrote in Chaox. The link only
says where the code comes from: Chaox never writes to GitHub and never updates a simulation by itself.

## Open in Chaox

Every public Python file on GitHub has a page in Chaox. Put your server's address and `/github` where `https://github.com` was:

```text
https://chaox.example.com/github/ada/models/blob/main/flock.py
```

Whoever opens it signs in, sees the code and presses **Run**. It runs in their browser like any other simulation, with no
access to their account. **Save a copy** puts it in their workspace. Chaox lists these pages nowhere and hasn't checked the
code, and the page says so.

**Copy badge** on the page copies a badge for the repository's readme:

```markdown
[![Open in Chaox](https://chaox.example.com/open-in-chaox.svg)](https://chaox.example.com/github/ada/models/blob/main/flock.py)
```

A link to a branch shows what is there now. For a page that never changes, use the link that GitHub gives you with
**Copy permalink**.

## Send each push to Chaox

A GitHub Actions workflow can save the file to one simulation whenever it changes. This works for private repositories too.

1. Create the simulation once, from the link or with [`chaox push`](agents.md#push-and-pull-from-the-command-line). Its ID is
   the last part of its address.
2. Make an [API key](agents.md#api-keys) with **Read** and **Write**, and add it to the repository as the secret `CHAOX_TOKEN`
   (**Settings → Secrets and variables → Actions**).
3. Add the workflow as `.github/workflows/chaox.yml`, with your server's address, the ID and the file's name:

```yaml
name: Chaox
on:
  push:
    branches: [main]
    paths: ["flock.py", "data/**"]
permissions:
  contents: read
jobs:
  push:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - run: pipx run chaox push flock.py --id "$SIMULATION_ID"
        env:
          CHAOX_URL: https://chaox.example.com
          CHAOX_TOKEN: ${{ secrets.CHAOX_TOKEN }}
          SIMULATION_ID: 00000000-0000-0000-0000-000000000000
```

The workflow saves the code and the files in `data` to the simulation's draft. The repository is what counts here: a change
that someone made in Chaox is replaced. `--new-version` keeps the draft from before as a private checkpoint, as long as the
simulation isn't public. What visitors see stays the same until a person publishes, because an API key can't.
