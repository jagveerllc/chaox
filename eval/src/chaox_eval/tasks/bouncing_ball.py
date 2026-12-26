from ..checks import Check, align
from . import Task

G = 9.81
DROP = 10.0

PROMPT = """\
Simulate a ball dropped from a height of 10 m with no initial velocity. Gravity is 9.81 m/s² downwards and \
the ground is at height 0. When the ball hits the ground it bounces back up, keeping 80% of its speed \
(a coefficient of restitution of 0.8). Ignore air resistance and horizontal motion.

Emit these metrics every step:
- `height`: the ball's height above the ground, in m
- `velocity`: its vertical velocity in m/s (positive is up)
- `energy`: its mechanical energy per unit mass, g × height + velocity² / 2, in J/kg
- `bounces`: how many times it has hit the ground so far

It will run for 500 steps of dt = 0.01 s."""


def check(c: Check) -> None:
    height, velocity, bounces = c.metric("height"), c.metric("velocity"), c.metric("bounces")
    energy = c.metric("energy")
    e0 = G * DROP
    c.at_least(height, 0.0, tol=0.2)
    c.expect(
        abs(height.first - DROP) < 0.5,
        f"the ball should start at 10 m, but {height.label} starts at {height.first:.3g}",
    )
    c.whole_numbers(bounces)
    c.nondecreasing(bounces)
    c.expect(2 <= bounces.last <= 3, f"a ball dropped from 10 m bounces 2 times in 5 s, not {bounces.last:g}")
    # Energy from the state itself, so a wrong `energy` formula can't hide wrong physics.
    _, (h, v) = align(height, velocity)
    e = G * h + v * v / 2
    c.expect(
        e.max() <= e0 * 1.03, f"the ball gains energy: {e.max():.4g} J/kg is more than the {e0:.4g} it started with"
    )
    fraction = e[-1] / e0
    c.expect(
        0.3 <= fraction <= 0.52,
        f"after two bounces keeping 80% of the speed the ball should have about "
        f"41% of its energy, but it has {fraction:.0%}",
    )
    c.expect(
        abs(energy.last - e[-1]) <= 0.05 * e0,
        f"{energy.label} ends at {energy.last:.4g}, but g·h + v²/2 is {e[-1]:.4g}",
    )
    # Positive is up: the ball falls first (no bounce before t = 1.4 s), reaching about −14 m/s.
    c.expect(
        velocity.window(0.0, 0.2).max() <= 1e-9 and velocity.min < -12,
        f"{velocity.label} should be negative "
        "while the ball falls (positive is up) and reach about −14 m/s before the first bounce",
    )


TASK = Task(
    id="bouncing_ball",
    title="Bouncing ball",
    difficulty="easy",
    prompt=PROMPT,
    steps=500,
    dt=0.01,
    metrics=("height", "velocity", "energy", "bounces"),
    check=check,
    stochastic=False,
)
