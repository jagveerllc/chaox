---
title: Workspaces, roles and plans
description: "Who can do what in a Personal or Team workspace, where members and plans are managed, what a plan limits and what counts as usage."
---

Everything in Chaox belongs to a workspace: simulations with their versions, data files, runs and sweeps. You have a
Personal workspace of your own and can belong to any number of Teams. Switch between them in the header.

Accounts keeps the people, Teams, roles and plans of every app. Create a Team, invite someone, change a role or
upgrade there. The workspace menu and the [settings](#settings) open the right pages. Changes reach Chaox within minutes.

## Roles

| Role | Can |
|---|---|
| Viewer | Open the workspace's simulations, runs and sweeps, comment on them, run simulations in the browser, and create API keys that only read |
| Member | Also create, edit, publish, delete and restore simulations, start server runs and sweeps, save and delete runs, and use Chaox AI |
| Admin | The same as a Member here. Admins manage people in Accounts |
| Owner | The same as a Member here. Owners manage the Team itself in Accounts |

An API key or a connected assistant never has more access than the person who created it
([Assistants and API keys](agents.md)).

## Settings

**Settings** in the account menu has everything about you and, below it, about the open workspace. What you change there is
saved at once.

| Page | What it has |
|---|---|
| **General** | The theme, dates and numbers, shortcuts of a single key, and the AI model. They follow you to every browser. The first three are the same in every app |
| **Notifications** | What you are told on this device |
| **Your comments** | Everything you [commented](#comments), to delete it |
| **API keys**, **Connect an assistant** | [How other programs get in](agents.md) |
| **Account**, **Email** | Your name, sign-in and what you get by email, in Accounts |
| The workspace's **General** | Its name, address and your role. Owners and Admins change it in Accounts |

## Report a bug

Choose **Report a bug** in the account menu and say what went wrong. Leave out passwords and private data.
On an installation with [Support](self-hosting.md#operator-cutover), the report includes your description,
account identifier and app version. The app skips screenshots and browser logs. Check Support for replies.

On the default Accounts route, review the screenshot and browser logs before sending. You can leave either
out. Replies go to your email address. Simulation output stays blank in the picture because the app cannot read it.
If the menu has no reporting option, use the installation's support contact.

## What others can see

A simulation is private until someone publishes it.

- Anyone can open the **published versions** of a public simulation, with their code and data files, and the server runs
  that were made from a published version while it was public. They also see its name, description, readme and picture.
  Drafts, browser recordings and sweeps stay in the workspace, except for a [secret link](features.md#sharing-and-versions)
  to one of them. Members, Admins and Owners make those and switch them off.
- Anyone signed in can **fork a published version** into a workspace where they may edit. The copy starts private.
- A private simulation can only be copied within its workspace, so a copy can't carry it out of a Team.
- A link to a recording's file works for 15 minutes for whoever has it. Don't pass it on.

A moderator can hide a simulation, a person or a Team ([Reports](#reports)), and two people who blocked each other don't see
each other's simulations.

## Handles and profiles

Everyone has one handle and one profile for every app that uses the same Accounts, and so has a Team. The handle is the
`@name` next to what they make and the address of their page, `/u/name`. It has 3 to 40 lowercase letters, digits or hyphens.
After a change the old one leads to the new one, and nobody else can ever take it. Accounts asks for a handle when somebody
signs up, and a person edits their name, picture and links there.

A simulation is by the person or Team whose workspace it is in. To publish it for everyone or make a secret link or a class, they
need a handle, and so does whoever wants to comment or take a copy from a class. Until then Chaox answers `handle-needed`, with a link to where to choose it.
Nothing else needs one.

A page here has the public simulations of that person or Team. While they have none it is the same 404 as a handle that nobody
has, so nobody finds out here who uses which app.

**Follow** and **Block** on a page count in every app. **Following** in the gallery shows only what the people and Teams you
follow made. Between two people who blocked each other, or a person and a Team, neither finds the other's public simulations
or can open or copy them. Copies made before stay, and don't say where they came from. A secret link still works, but neither
sees the other's comments, and they can't comment on what the other's link opens.

## Comments

People can comment on a draft, a run or a sweep.

- **Who sees them:** the workspace, and everyone who has the [secret link](features.md#sharing-and-versions) to exactly that
  draft, run or sweep, without an account too. Each comment shows its author's name, picture and handle. A public simulation
  or run shows no comments to other people, and neither do embeds and guides.
- **Who writes them:** every member of the workspace, and whoever has the link and is signed in. A comment is plain text of up
  to 1,000 characters. It can't be changed later.
- **Deleting:** you can delete your comments, and whoever can edit the simulation sees and can delete all of them, for good.
  **Your comments** in the [settings](#settings) lists all of yours, also those behind a link that was switched off since.
- A comment goes when what it is about is deleted, or its author's account. While a simulation is on the
  [Deleted list](#deleted-simulations) nobody sees its comments.

**Notifications** tells you when somebody comments on a simulation, run or sweep that you made, on a copy in your class, or
where you commented too, as long as you can open it. What you haven't seen after ten minutes comes in one email, which you can turn off in
Accounts.

## Reports

**Report** is under **Info** on a public simulation, on what a secret link opens, on a comment and on a person's page. It needs
an account. Someone without one can send a copyright notice from there by email, to the address in the `support` link
(`mailto:`). Accounts handles reports by default.

When an installation uses [Support](self-hosting.md#operator-cutover), the private queue receives your
category, reason and a reference to the simulation or comment. Chaox checks for decisions every five seconds.
Three separate ordinary reports can temporarily hide an item until review. Check Support for the decision
and appeal. Profile reports continue through Accounts.

- **A hidden simulation** is there only for its workspace, which sees **Hidden by a moderator** with a link to the decision,
  where they can appeal. Its page, code, files, runs, embeds, link previews and secret links stop working for everyone else.
- **A hidden comment** is there only for its author, who sees that a moderator hid it.
- **A hidden person or Team** has nothing public here, and can publish nothing new for everyone (`profile-hidden`). Others don't
  see a hidden person's comments either, and they can't write new ones.

A separate restriction can keep an item hidden after an appeal. Nobody can report their own work. The ordinary
report limit is 20 per day. On the Support route separate copyright submissions are exempt.

## Plans

The workspace's plan in Accounts sets these.

| Feature | Turns on |
|---|---|
| `ai` | [Chaox AI](features.md#chaox-ai), and simulations that call a model with `cx.llm` |
| `cloud` | Server runs and sweeps. Checks, and runs in your browser, are always there |

| Limit | Counts |
|---|---|
| `simulations` | Simulations in the workspace |
| `concurrent_cloud_runs` | Server runs that are waiting or running. A sweep uses the slots that are free |
| `max_run_minutes` | The longest time limit of a server run. The server allows 60 minutes at most |
| `max_sweep_runs` | The runs of one sweep: points × seeds |
| `run_retention_days` | How long a run and its recording are kept. It is fixed when the run is made |
| `storage_mb` | What the workspace's [data files and saved runs](data-files.md#the-files-tab) take together |
| `monthly_delivery_mb` | What is downloaded of them in a calendar month (UTC), by everyone together |

When a limit stops you, the message says which one and links to the upgrade page. A lower limit deletes nothing: a
workspace that is over it can't add more.

**Downloads.** Playing a recording downloads it, and so does opening a public simulation that reads a data file. When a month's
downloads are used up, visitors can't load these files until the next month (`download-limit`). Members go on to twice the limit.
A signed download link uses the visitor allowance. A Parquet conversion or signed CSV or JSON export counts the
size of the source metrics or log file, even when a filter selects fewer rows.
**Settings → Files** shows both numbers to everyone in the workspace.

## Usage

| Meter | Counts |
|---|---|
| `ai_tokens` | The tokens of each model call, by Chaox AI or by a server run with `cx.llm`. Some models count [more or less](configuration.md#charging-by-kind-of-token) per token |
| `cloud_cpu_seconds` | A server run's CPU cores × the seconds it ran. Waiting for a machine doesn't count |

Checks and runs in the browser are free. Before a run or a model call starts, Chaox reserves the most it can cost and
gives back what it didn't use. So a run can be refused although a little is left. What a run used until it failed, was
canceled or reached its time limit is charged. A run that never started, or that ended because of a fault of the server,
is free. Accounts shows what the workspace used, and who used it.

## Deleted simulations

A deleted simulation stays in the workspace's Deleted list for 30 days. Nobody can open it, its links and embeds stop working,
its server runs stop, and it doesn't count toward the plan. **Simulations → Deleted simulations** restores it with its
versions, files, runs and links, or deletes it for good.

## Classes

A class gives many people a copy of one simulation, and shows you what each of them does with it.

1. Choose **Share** in the editor, name the class and choose **Make a class link**. It hands out the code and files as they are
   saved at that moment. What you change later stays with you. For another start, make another class.
2. Send the link. Whoever opens it sees the simulation's name and description, signs in and chooses **Take your copy**. The copy
   is private, in their Personal workspace, and counts toward their plan. The link leads back to it.
3. **Open** the class under **Share**. It lists each copy with who has it and when it was last saved. Open one to run it, to see
   what was changed in it (**Changes**) and to [comment](#comments).

- **Who sees a copy:** its owner, and everyone who can edit the simulation that was handed out, with the owner's name, picture
  and handle. They see the draft, its files and the comments on it, not its runs and sweeps. The page with the link says so
  before anybody takes a copy. Nobody can open a copy with somebody else's link to it.
- **Leaving:** the class is among the links under **Share** in the copy. **Leave** keeps the copy and ends what the others see.
- **Ending it:** **Stop new copies** closes the link to those who have none yet. **Remove** takes one copy out of the class, and
  **Delete class** all of them. The copies stay with their owners, and you can't open them any more.
- A class has up to 500 copies.

## Deleted accounts and Teams

Deleting an account in Accounts deletes its Personal workspace, its API keys and all its comments here. Its copies leave the
[classes](#classes) that they came from, and the classes of its own simulations end. What the person made in
a Team stays with the Team, without their name. Deleting a Team deletes everything it stored here. Public simulations disappear at
once, running work stops, and the rest is gone within minutes. It can't be undone.
