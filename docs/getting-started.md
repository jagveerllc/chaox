---
title: Getting started
description: "Compare three recorded days at a bank, run your first simulation in the browser, and keep what it shows."
---

Chaox is a place to write a simulation in plain Python, run it for real, check what it did, and share it. This page takes
about ten minutes in a browser. You don't need to install or write anything.

## Compare a bank queue

You can do this without an account.

1. Open **Explore** and choose the bank queue. It opens on its guide, with three recorded days side by side: three, four
   and five tellers.
2. Press **Play**. The chart counts the people in the line. Three tellers can serve everyone, but the line still grows long
   whenever a few people come at once.
3. Open **Player** and set *arrival_rate* to 3.2, a busy Friday. This runs the model itself, in your browser. How many
   tellers do you need now?

**View Python** shows the code behind it. If Explore is empty, because your Chaox is new, go on with the next part.

## Run your first simulation

1. Sign in, open **Simulations** in your workspace and choose **New simulation** (**New** on phones).
2. Choose **Example**, pick one of the pictures and choose **Create simulation**. It is private until you make it public.
3. Press **Run** (Ctrl+Enter, or ⌘↵ on a Mac). The first run loads Python, which takes a few seconds.
4. Change a value in the parameters beside the picture. The run starts again with it.

No **New simulation**? You are a Viewer in this workspace. You can still open its simulations and run them in the browser.
Choose your Personal workspace to make your own, or ask an Owner or Admin of the Team for [another role](workspaces.md#roles).

## Keep what it shows

- **Save** keeps the code as a draft for your workspace. It doesn't keep the run.
- **Save run** uploads the recording of a browser run. It is under **Runs** from then on, to replay, [compare](runs.md#comparing-runs)
  or [export](runs.md#exporting-runs).
- **Publish** locks a version. When the simulation is public, everyone can open its published versions and download
  their files, so [check the files of every version](data-files.md#versions-sharing-and-forks) before you make it public.

## On your phone

Open Chaox in your phone's browser and choose **Add to home screen** in the menu with your name, or in the menu at the top if you aren't signed in. Chaox
then opens full screen under its own icon, like any other app. An Android phone asks you to confirm. On an iPhone or iPad the
page shows which of the browser's buttons to press, and you sign in once more when you open it from there.

## Next

| You want to | Read |
|---|---|
| Write a model of your own, line by line, and run it on a server or your machine | [Write a model in Python](model-walkthrough.md) |
| Find the kind of model that fits: agents, networks, queues, equations, grids | [Patterns](patterns.md) and [Examples](examples.md) |
| Look up the `chaox` functions, and what a run can show | [Writing simulations](simulations.md) and [Channels](channels.md) |
| Try many values and seeds, and see what makes the difference | [Sweeps](runs.md#sweeps) |
| Use your own CSV, JSON, text or NumPy file | [Data files](data-files.md) |
| Have ChatGPT, Claude, Gemini, Codex or Claude Code write and compare simulations | [Set up your assistant](connect.md) and [what it can do](agents.md) |
| Share a simulation, a run or a class | [Features](features.md#sharing-and-versions) and [Workspaces](workspaces.md) |
