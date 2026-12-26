"""Town meeting with LLM agents

Eight residents sit in a circle and debate whether to build a park. Each round, everyone who heard a neighbour
change their mind decides again with the language model: one cx.llm_batch per round, with a JSON schema for
the answer. The others keep their stance without a call, which saves most calls once opinions settle. It needs
a model: a server run with AI, CHAOX_LLM_PROVIDER on your machine, or the recorded calls next to this file
(chaox run llm_town_meeting.py --llm-replay llm_town_meeting.llm.jsonl), which come from a scripted stand-in
model, not a real one.
"""

import numpy as np

import chaox as cx

params = cx.params(
    rounds=cx.integer(6, min=1, max=20, help="Rounds of discussion at most"),
    stubborn=cx.boolean(False, help="Tell the residents to rarely change their minds"),
)
cx.settings(steps=20, dt=1.0)

RESIDENTS = [  # name, who they are, what they think at first, and why
    ("Ana", "a retired teacher who walks by the river every morning", "for", "I miss a bench by the water."),
    ("Ben", "a shop owner who worries about his customers", "against", "My customers park on that lot."),
    ("Chloe", "a parent of two small children", "for", "The nearest playground is a bus ride away."),
    ("Dev", "a council accountant who watches the budget", "against", "Nobody has said who pays for it."),
    ("Elena", "a nurse who works night shifts", "undecided", "Green is good, noise while I sleep isn't."),
    ("Femi", "a student who plays football", "for", "We have nowhere to play."),
    ("Greta", "a builder who wanted to put flats on the lot", "against", "The town needs homes more than grass."),
    ("Hugo", "a bird watcher", "undecided", "Herons nest there. It depends on the plan."),
]
STANCES = {"for": "#4caf50", "against": "#e45756", "undecided": "#9e9e9e"}  # each with its colour
DECISION = {
    "type": "object",
    "properties": {"stance": {"enum": list(STANCES)}, "reason": {"type": "string", "maxLength": 120}},
    "required": ["stance", "reason"],
}
SYSTEM = (
    "You are a resident at a town meeting about building a park on the empty lot by the river. "
    "Stay in character, answer what your neighbours said, and give a short reason. "
)
OPEN = "You want the town to agree: an idea that meets your worry, or a better argument, changes your mind."
STUBBORN = "You rarely change your mind."


def setup(sim):
    n = len(RESIDENTS)
    sim.stance = [stance for _, _, stance, _ in RESIDENTS]
    sim.reason = [reason for _, _, _, reason in RESIDENTS]
    sim.changed = [True] * n  # everyone has just spoken
    sim.calls = 0
    angle = np.linspace(0, 2 * np.pi, n, endpoint=False)
    sim.seats = np.column_stack([np.cos(angle), np.sin(angle)])
    show(sim, asked=0)


def prompt(sim, i):
    n = len(RESIDENTS)
    name, who, *_ = RESIDENTS[i]
    heard = []
    for j in ((i - 1) % n, (i + 1) % n):
        heard.append(f"{RESIDENTS[j][0]} said ({sim.stance[j]}): {sim.reason[j]}")
    return (
        f"You are {name}, {who}. Your stance so far: {sim.stance[i]}. {sim.reason[i]}\n"
        + "\n".join(heard)
        + "\nWhat is your stance now: for, against or undecided?"
    )


def step(sim, dt):
    n = len(RESIDENTS)
    # Only someone who changed their mind, or whose neighbour did, has something new to think about. The others' answers
    # stand and cost nothing.
    ask = [i for i in range(n) if sim.changed[i] or sim.changed[(i - 1) % n] or sim.changed[(i + 1) % n]]
    system = SYSTEM + (STUBBORN if sim.params.stubborn else OPEN)
    answers = cx.llm_batch([prompt(sim, i) for i in ask], system=system, schema=DECISION, max_tokens=120)
    changed = [False] * n
    for i, answer in zip(ask, answers, strict=True):
        changed[i] = answer["stance"] != sim.stance[i]
        sim.stance[i], sim.reason[i] = answer["stance"], answer["reason"]
    sim.changed = changed
    sim.calls += len(ask)
    show(sim, asked=len(ask))


def show(sim, asked):
    cx.points(
        "room",
        sim.seats,
        color=[list(STANCES).index(s) for s in sim.stance],
        states=STANCES,
        size=14,
        label=[name for name, *_ in RESIDENTS],
        bounds=(-1.5, -1.5, 1.5, 1.5),
    )
    for stance in STANCES:
        cx.metric(stance, sim.stance.count(stance), group="residents")
    cx.metric("model calls", asked)
    cx.value("said", {name: f"{sim.stance[i]}: {sim.reason[i]}" for i, (name, *_) in enumerate(RESIDENTS)})


def done(sim):
    # The meeting ends after its rounds, or once a round changed nobody's mind.
    return sim.step >= sim.params.rounds or not any(sim.changed)


def summary(sim):
    return {**{stance: sim.stance.count(stance) for stance in STANCES}, "model_calls": sim.calls}
