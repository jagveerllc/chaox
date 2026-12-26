from ..checks import Check
from . import Task

CARS, ROAD = 50, 200

PROMPT = """\
Traffic on a single-lane circular road of 200 cells with 50 cars, using the Nagel–Schreckenberg model: a \
maximum speed of 5 cells per step and a random slowdown probability of 0.3. The cars start evenly spaced and \
stopped. Each step, for all cars at once: accelerate by 1 up to the maximum speed; slow down to avoid the car \
ahead (a car's speed is at most the number of empty cells in front of it); with probability 0.3 slow down by \
1 (not below 0); then move forward by the speed.

Emit these metrics every step:
- `cars`: the number of cars on the road
- `mean_speed`: the cars' mean speed, in cells per step
- `min_gap`: the smallest number of empty cells between any car and the car ahead of it
- `flow`: the number of cars that drove past the end of the road back to its start during the step

Show the cars on the road as a 2D scatter plot. It will run for 500 steps (dt = 1)."""


def check(c: Check) -> None:
    cars, speed, gap, flow = c.metric("cars"), c.metric("mean_speed"), c.metric("min_gap"), c.metric("flow")
    c.conserved(cars, label=f"{cars.label} (cars neither appear nor vanish on a ring)")
    c.expect(cars.first == CARS, f"there are 50 cars, but {cars.label} starts at {cars.first:g}")
    c.at_least(gap, 0.0)
    c.whole_numbers(gap)
    c.at_least(speed, 0.0)
    c.at_most(speed, 5.0)
    c.at_least(flow, 0.0)
    c.expect(
        speed.first <= 1.0,
        f"the cars start stopped, so {speed.label} starts at no more than 1 (after one step), not {speed.first:.3g}",
    )
    # At a density of 0.25, well above the critical density, traffic jams. With the rules in this order the
    # mean speed settles near 1.7: calibrated over 30 seeds of the reference (1.61 to 1.76 from step 100 on);
    # dawdling before braking instead gives 2.0 to 2.4, and no braking 4.7.
    settled = speed.window(0.2, 1.0).mean()
    c.expect(
        1.4 <= settled <= 1.88,
        f"the Nagel–Schreckenberg model at this density settles at a mean speed of "
        f"about 1.7 (1.4 to 1.88), but {speed.label} averages {settled:.3g} from step 100 on: are the rules in "
        "the right order?",
    )
    late = speed.window(0.5, 1.0)
    # In a steady state the flow past a point is density × mean speed.
    expected = CARS / ROAD * late.mean()
    measured = flow.window(0.5, 1.0).mean()
    c.expect(
        abs(measured - expected) <= 0.4 * expected + 0.02,
        f"{flow.label} averages {measured:.3g} cars per step, but density × mean speed is {expected:.3g}",
    )
    c.shows("points", "the cars", items=50)


TASK = Task(
    id="traffic",
    title="Traffic jams (Nagel–Schreckenberg)",
    difficulty="medium",
    prompt=PROMPT,
    steps=500,
    dt=1.0,
    metrics=("cars", "mean_speed", "min_gap", "flow"),
    check=check,
)
