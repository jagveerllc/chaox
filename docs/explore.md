---
title: Explore and compare
description: "Find public simulations, read guides, share a published revision and play recordings together."
---

## Explore

**Explore** at `/simulations` lists public simulations. Without an account you can open one, read its code
and change its settings. Most run in the browser. Simulations that call a language model need a server run.
[Features](features.md#sharing-and-versions) describes the search and filters.

When you're signed out, the first page of results can take up to 30 seconds to reflect a change.
If you open a simulation that someone has just hidden or withdrawn, its page is already unavailable.

Some simulations open on a **Guide**: a text with saved runs that you play side by side on one clock, and the chart of
a sweep. The runs are recordings, so they play at once, without Python. To write a guide of your own, put runs and
sweeps in the [readme](features.md#sharing-and-versions).

A new installation has no simulations. Its operator can [publish the examples](self-hosting.md#demo-simulations).
The default set includes three guides. [Examples](examples.md) also lists optional simulations that use language models.

## Published simulations

The public page opens on the player, or on the simulation's guide when it has one. Use **View Python** to show the code beside it on
a wide screen, or the **Code** tab on a smaller screen. **Info** lists the published versions. Opening one shows its code and
input files.

**Copy simulation link** shares the simulation with the parameter values from the address you opened. It leaves out a run or sweep
that is open. To share values you chose yourself, use **Copy run settings** in the player.

A link with `?version=N` always opens that published version, and so does an embed. A fork of it copies that version. When the
version isn't available any more, the page says so and doesn't show another one. Without `version`, a link follows the latest
published version. A link gives nobody access to what is private.

## Compare saved runs

Select runs in **Runs**, open **Compare**, then choose **Link replays** to load their recordings. Drag the common time slider, use
the buttons beside it or click a chart to go to a moment. The replays wait for each other, and the clock stops at the shortest
recording. The tables and charts still show each run to its own end. Before you compare values, check that the runs completed,
cover the same time and use the same units, above all when code or parameters changed.

A link with `?run=ID&step=N` opens the recording at a step. When that exact step was not recorded, the player shows the nearest
one and says so. Saved recordings can expire or be deleted: see [how long runs are kept](runs.md#how-long-runs-are-kept).
