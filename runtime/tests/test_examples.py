"""Every example checks clean, runs, gives the same results for the same seed, and behaves as described. An example
that reads data files gets the data/ directory next to it, as chaox run does."""

from __future__ import annotations

import ast
import importlib.util
import json
from pathlib import Path

import numpy as np
import pytest

import chaox as cx

EXAMPLES = Path(__file__).resolve().parents[1] / "examples"
DATA = EXAMPLES / "data"
NAMES = sorted(p.stem for p in EXAMPLES.glob("*.py"))
NEEDS = {"boltzmann_wealth": "mesa", "bank_queue": "simpy", "lotka_volterra": "scipy", "network_contagion": "networkx"}
# Enough steps to see each example do its thing, small enough to keep the suite quick.
STEPS = {"predator_prey": 300, "pendulum": 600, "forest_fire": 200, "boltzmann_wealth": 100, "network_contagion": 120}


def source(name: str) -> str:
    return (EXAMPLES / f"{name}.py").read_text()


def data(name: str) -> Path | None:
    """The data directory of an example that reads data files (literal cx.data names), else None."""
    return DATA if cx.inspect_source(source(name), f"{name}.py").data else None


def replay(name: str) -> Path | None:
    """The recorded model calls of an example that calls cx.llm (NAME.llm.jsonl), which its runs replay."""
    path = EXAMPLES / f"{name}.llm.jsonl"
    return path if path.exists() else None


def needs(name: str) -> None:
    module = NEEDS.get(name)
    if module and importlib.util.find_spec(module) is None:
        pytest.skip(f"{module} isn't installed")


def test_every_old_example_is_ported():
    old = {"basic_counter", "boids", "bouncing_ball", "drone_agent", "entity_visualization", "network_contagion",
           "particle_system", "pendulum", "predator_prey"}  # fmt: skip
    new = {"bank_queue", "boltzmann_wealth", "lotka_volterra", "forest_fire"}
    assert old | new <= set(NAMES)


@pytest.mark.parametrize("name", NAMES)
def test_docstring_title_and_description(name):
    doc = ast.get_docstring(ast.parse(source(name)))
    assert doc, f"{name} needs a docstring"
    title, blank, *description = doc.splitlines()
    assert title and not title.endswith(".") and len(title) <= 60
    assert blank == "" and description, "a title line, a blank line, then a description"


@pytest.mark.parametrize("name", NAMES)
def test_check_is_clean(name):
    needs(name)
    result = cx.check(source(name), filename=f"{name}.py", data_dir=data(name))
    assert result["ok"], result["problems"]
    assert result["problems"] == []
    assert result["channels"]["order"]
    assert all(p.get("help") or p["kind"] in ("integer", "number") for p in result["params"])


@pytest.mark.parametrize("name", NAMES)
def test_runs_deterministically(name):
    needs(name)
    steps = STEPS.get(name, 150)
    first = cx.run(source(name), seed=7, steps=steps, llm_replay=replay(name), data_dir=data(name))
    assert first.status == "completed", first.error and first.error.describe()
    second = cx.run(source(name), seed=7, steps=steps, llm_replay=replay(name), data_dir=data(name))
    assert first.summary == second.summary
    assert first.metrics == second.metrics
    assert [f.encode(metrics_and_logs=False) for f in first.frames] == [
        f.encode(metrics_and_logs=False) for f in second.frames
    ]
    assert first.logs == second.logs


def run(name: str, steps: int | None = None, **params):
    needs(name)
    result = cx.run(
        source(name), seed=3, steps=steps, params=params or None, llm_replay=replay(name), data_dir=data(name)
    )
    assert result.status == "completed", result.error and result.error.describe()
    return result


def test_behaviour_basic_counter():
    r = run("basic_counter", increment=2)
    assert r.summary == {"counter": 200, "time": 10.0}


def test_behaviour_boids_flock_aligns():
    r = run("boids", steps=400)
    _, _, polarisation = r.series("polarisation")
    assert polarisation[0] < 0.3 and polarisation[-1] > 0.8


def test_behaviour_bouncing_ball_comes_to_rest():
    r = run("bouncing_ball")
    assert r.summary["resting"] and r.steps_completed < 3000
    _, _, energy = r.series("energy")
    assert energy.max() < energy[0] * 1.01 and energy[-1] < 1e-3 * energy[0]  # bounces only lose energy


def test_behaviour_drone_reaches_waypoints():
    r = run("drone_agent")
    assert r.summary["status"] == "done" and r.summary["waypoints_reached"] == 5
    assert sum("reached waypoint" in e["message"] for e in r.logs) == 5


def test_behaviour_entity_cards():
    r = run("entity_visualization", steps=50, count=3)
    table = r.frames[-1].channels["ball table"]["value"]
    assert [row["name"] for row in table] == ["Ada", "Bo", "Cy"]
    assert set(r.frames[-1].channels["totals"]["value"]) == {"energy", "bounces", "highest", "fastest"}


def test_behaviour_network_contagion_vaccination_helps():
    low = run("network_contagion", vaccinated=0.0).summary
    high = run("network_contagion", vaccinated=0.6).summary
    assert high["attack_rate"] < low["attack_rate"] and high["peak_infected"] < low["peak_infected"]


def test_behaviour_particles_stay_in_the_pool():
    r = run("particle_system", steps=300, particles=500)
    assert r.frames[-1].channels["fountain"]["xy"].shape == (500, 2)
    assert r.summary["born"] > 0


def test_behaviour_pendulum_is_chaotic_and_conserves_energy():
    r = run("pendulum", steps=1200)
    _, _, separation = r.series("log10 separation")
    assert separation[0] < -7 and separation[-1] > -2
    assert r.summary["energy_error"] < 1e-3


def test_behaviour_predator_prey_coexist():
    r = run("predator_prey", steps=600)
    _, _, wolves = r.series("wolves")
    assert r.summary["sheep"] > 0 and r.summary["eaten"] > 0 and wolves.max() > 40


def test_behaviour_bank_queue_matches_erlang_c():
    r = run("bank_queue", steps=3000)
    assert r.summary["mean_wait"] == pytest.approx(r.summary["theory_mean_wait"], rel=0.3)
    overloaded = run("bank_queue", steps=10, tellers=1, arrival_rate=3.0)
    assert overloaded.summary["theory_mean_wait"] is None


def test_behaviour_boltzmann_wealth_becomes_unequal():
    r = run("boltzmann_wealth", steps=100)
    _, _, gini = r.series("gini")
    assert gini[0] == 0 and gini[-1] > 0.4
    bars = r.frames[-1].channels["agents by wealth"]
    assert bars["values"] @ (bars["edges"][:-1] + 0.5) == 200  # no coin is lost: one bar per number of coins


def test_behaviour_lotka_volterra_conserves_its_invariant():
    r = run("lotka_volterra")
    assert abs(r.summary["drift"]) < 1e-6
    _, _, prey = r.series("prey")
    assert prey.max() > 2 * prey.min()  # it cycles


def test_behaviour_forest_fire_burns_and_regrows():
    r = run("forest_fire", steps=300, size=80)
    _, _, burning = r.series("burning")
    assert burning.max() > 0 and r.summary["lightning_strikes"] > 0


def test_behaviour_migration_fills_the_vacancies_people_reach():
    r = run("migration")
    assert r.summary["workers"] == 504_000, "people move between the cities; none appear or vanish"
    assert r.summary["unemployment_start"] == 7.54
    assert r.summary["unemployment"] == r.summary["lowest_possible"] == 3.27, "a year fills every vacancy"
    _, _, unemployment = r.series("unemployment")
    assert np.all(np.diff(unemployment) <= 1e-9) and unemployment[90] > 5, "it only falls, over months"
    by_city = {row["city"]: row for row in r.frames[-1].channels["by city"]["value"]}
    assert by_city["Millbrook"]["workers"] == by_city["Millbrook"]["jobs"] == 52_000
    # People who won't move far find few of the jobs; people who don't move find none.
    assert run("migration", range=10.0).summary["unemployment"] > 6.5
    assert run("migration", range=100.0).series("unemployment")[2][90] == pytest.approx(3.27, abs=0.01)
    still = run("migration", mobility=0.0).summary
    assert still["moved"] == 0 and still["unemployment"] == still["unemployment_start"]
    # The run lists the file it read (C16), and its data is the data/ next to the example.
    assert r.manifest()["data"]["files"][0]["name"] == "cities.csv"


def test_migration_needs_its_data_file():
    """Without cities.csv (code copied without its file), the check names the file, as a save's check allows."""
    checked = cx.check(source("migration"), filename="migration.py")
    assert not checked["ok"] and {p.get("data_file") for p in checked["problems"]} == {"cities.csv"}
    failed = cx.run(source("migration"), seed=1, steps=1)
    assert failed.status == "failed" and "cities.csv" in failed.error.message


def test_behaviour_basic_counter_shows_tidy_times():
    _, _, times = run("basic_counter").series("time")
    assert times[:3].tolist() == [0.1, 0.2, 0.3] and times[-1] == 10.0


def test_behaviour_llm_town_meeting_replays_its_recorded_calls():
    r = run("llm_town_meeting")
    recorded = [line for line in (EXAMPLES / "llm_town_meeting.llm.jsonl").read_text().splitlines() if line]
    assert len(r.llm_calls) == len(recorded) == r.summary["model_calls"]
    assert sum(r.summary[s] for s in ("for", "against", "undecided")) == 8
    # Later rounds ask only the residents whose neighbourhood changed: the cache saves calls.
    _, _, asked = r.series("model calls")
    assert asked[1] == 8 and asked[-1] < 8
    # A run with other parameters asks other prompts: the replay refuses it rather than make answers up.
    other = cx.run(source("llm_town_meeting"), seed=3, params={"stubborn": True}, llm_replay=replay("llm_town_meeting"))
    assert other.status == "failed" and "LLMError: replay" in other.error.message


def test_llm_town_meeting_recording_is_current():
    """The recorded calls are what the example asks now (re-record with: uv run python tests/llm_stub.py record)."""
    from llm_stub import StubModel

    from chaox._llm_providers import provider_from_env

    with StubModel() as stub:
        env = {"CHAOX_LLM_PROVIDER": "openai", "CHAOX_LLM_MODEL": "stub-model", "CHAOX_LLM_BASE_URL": stub.url + "/v1"}
        fresh = cx.run(source("llm_town_meeting"), seed=1, llm=provider_from_env(env))
    recorded = [json.loads(line) for line in (EXAMPLES / "llm_town_meeting.llm.jsonl").read_text().splitlines()]
    assert [c["prompt_sha256"] for c in fresh.llm_calls] == [c["prompt_sha256"] for c in recorded]
