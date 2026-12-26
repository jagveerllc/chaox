"""Live parameters: changing them while a run goes on, and runs with planned changes."""

import json

import pytest

import chaox as cx
from chaox._changes import MAX_CHANGES
from chaox.cli import main

SOURCE = """
import chaox as cx

params = cx.params(
    speed=cx.number(1.0, min=0, max=5, live=True),
    wrap=cx.boolean(False, live=True),
    mode=cx.choice("sum", ["sum", "none"], live=True),
    n=cx.integer(3, min=1, max=9),
)
cx.settings(steps=10, dt=1.0)


def setup(sim):
    sim.x = 0.0
    cx.metric("x", sim.x)


def step(sim, dt):
    if sim.params["mode"] == "sum":
        sim.x += params.speed * dt
    if sim.params.wrap:
        sim.x %= 4
    cx.metric("x", sim.x)
"""


def started(**options):
    session = cx.Session(SOURCE, seed=1, **options)
    session.setup()
    return session


def test_a_change_counts_from_the_next_step_on():
    session = started()
    assert dict(session.step().metrics)["x"] == 1
    session.change({"speed": 3})
    assert session.params["speed"] == 1  # nothing changes between steps
    frame = session.step()
    assert dict(frame.metrics)["x"] == 4
    assert frame.changed == {"speed": 3.0}
    assert frame.encode()[0]["changed"] == {"speed": 3.0}
    assert "changed" not in frame.encode(metrics_and_logs=False)[0]
    assert session.step().changed == {}
    assert session.changes == [{"step": 2, "params": {"speed": 3.0}}]


def test_changes_before_one_step_are_one_change():
    session = started()
    session.change({"speed": 2})
    session.change({"speed": 5, "wrap": True})
    session.change({"speed": 4})
    session.step()
    session.change({"speed": 1})
    session.change({"speed": 4})  # back where it was
    session.step()
    assert session.changes == [{"step": 1, "params": {"speed": 4.0, "wrap": True}}]


@pytest.mark.parametrize(
    ("values", "message"),
    [
        (
            {"n": 4},
            "n can't change while a run goes on, because it isn't declared with live=True (live parameters: mode",
        ),
        ({"size": 4}, "unknown parameter 'size'"),
        ({"speed": 6}, "speed must be at most 5.0"),
        ({"speed": "fast"}, "speed must be a number"),
        ({"wrap": 1}, "wrap must be true or false"),
        ({"mode": "max"}, "mode must be one of"),
        ({"speed": 2, "n": 4}, "n can't change"),
        ({}, "needs parameters"),
        ([1], "needs parameters"),
    ],
)
def test_refused_values_change_nothing(values, message):
    session = started()
    with pytest.raises(cx.ParamError, match=message.replace("(", r"\(")):
        session.change(values)
    assert session.step().changed == {}
    with pytest.raises(cx.SimulationError, match=message.replace("(", r"\(")) as refused:
        cx.Session(SOURCE, changes=[{"step": 3, "params": values}])
    assert refused.value.phase == "params"
    assert "step 3" in refused.value.message


@pytest.mark.parametrize(
    "changes",
    [
        {"step": 1, "params": {"speed": 2}},
        "speed",
        [{"step": 0, "params": {"speed": 2}}],
        [{"step": 1.5, "params": {"speed": 2}}],
        [{"step": True, "params": {"speed": 2}}],
        [{"params": {"speed": 2}}],
        [{"step": 1, "params": {"speed": 2}, "why": "because"}],
        [["speed", 2]],
    ],
)
def test_refuses_changes_that_are_not_a_list_of_steps_and_values(changes):
    result = cx.run(SOURCE, changes=changes)
    assert (result.status, result.error.phase) == ("failed", "params")


def test_the_same_changes_give_the_same_run(tmp_path):
    session = started()
    recorder = cx.Recorder(session)
    for step in range(10):
        if step == 4:
            session.change({"speed": 0.5})
        if step == 7:
            session.change({"wrap": True, "speed": 2})
        recorder.add(session.step())
    steered = recorder.snapshot(tmp_path / "steered").run_json
    assert steered["params"]["speed"] == 1.0  # what it started with
    assert steered["changes"] == [
        {"step": 5, "params": {"speed": 0.5}},
        {"step": 8, "params": {"wrap": True, "speed": 2.0}},
    ]
    again = cx.run(SOURCE, params=steered["params"], seed=1, changes=steered["changes"], directory=tmp_path / "again")
    assert again.run_json["changes"] == steered["changes"]
    assert again.run_json["summary"] == steered["summary"]
    assert "changes" not in cx.run(SOURCE, seed=1).manifest()


def test_a_run_changes_at_a_limited_number_of_steps():
    session = started()
    session.steps = None
    for step in range(MAX_CHANGES):
        session.change({"speed": step % 2 * 2})
        session.step()
    with pytest.raises(cx.ParamError, match="1000 steps"):
        session.change({"speed": 5})
    assert session.step().changed == {}
    assert len(session.changes) == MAX_CHANGES
    too_many = [{"step": step + 1, "params": {"speed": 2}} for step in range(MAX_CHANGES + 1)]
    assert "1000 steps at most" in cx.run(SOURCE, changes=too_many).error.message


def test_declares_live_parameters():
    info = cx.inspect_source(SOURCE)
    assert [spec.to_json(name).get("live") for name, spec in info.params.items()] == [True, True, True, None]
    assert info.problems == []
    refused = cx.inspect_source(SOURCE.replace("live=True", "live=1"))
    assert "live must be True or False" in refused.problems[0].message


def test_warns_about_a_live_parameter_that_only_setup_reads():
    source = SOURCE.replace("sim.x = 0.0", "sim.x = 0.0\n    sim.speed = sim.params.speed").replace(
        "params.speed *", "sim.speed *"
    )
    assert [p.message for p in cx.inspect_source(source).problems] == []  # step() reads something called speed
    source = source.replace("sim.speed", "sim.v")
    [problem] = cx.inspect_source(source).problems
    assert problem.severity == "warning"
    assert problem.message.startswith("speed is declared with live=True, but only setup() reads it")
    assert cx.check(source)["ok"]


def test_the_command_changes_parameters(tmp_path, capsys):
    sim = tmp_path / "sim.py"
    sim.write_text(SOURCE, encoding="utf-8")
    args = ["run", str(sim), "--seed", "1", "--out", str(tmp_path / "run")]
    assert main([*args, "--change", "3:speed=2", "--change", "3:wrap=yes", "--change", "9:speed=0"]) == 0
    assert "changes: step 3: speed=2, wrap=true; step 9: speed=0" in capsys.readouterr().out
    run = json.loads((tmp_path / "run" / "run.json").read_text(encoding="utf-8"))
    assert run["changes"][1] == {"step": 9, "params": {"speed": 0.0}}
    assert cx.read_run(tmp_path / "run").run["changes"] == run["changes"]
    for wrong in ("speed=2", "x:speed=2", "0:speed=2", "3:speed", "3:n=2", "3:speed=9"):
        assert main([*args, "--change", wrong]) == 2, wrong
