from ..checks import Check
from . import Task

PROMPT = """\
The Kuramoto model of 100 coupled oscillators. Draw the natural frequencies ωᵢ from a normal distribution \
with mean 0 and standard deviation 1, and the starting phases uniformly from 0 to 2π. Each phase follows \
dθᵢ/dt = ωᵢ + (K/N) Σⱼ sin(θⱼ − θᵢ) with coupling K = 4 and N = 100.

Emit these metrics every step:
- `order`: the order parameter r = |(1/N) Σⱼ e^{iθⱼ}|, between 0 and 1
- `mean_frequency`: the average of the oscillators' current dθᵢ/dt

It will run for 1,000 steps of dt = 0.05."""


def check(c: Check) -> None:
    order, freq = c.metric("order"), c.metric("mean_frequency")
    c.at_least(order, 0.0)
    c.at_most(order, 1.0, tol=1e-9)
    # The coupling terms cancel in pairs, so the mean frequency is the mean natural frequency, every step.
    c.conserved(freq, abs_tol=1e-6, label=f"{freq.label} (the coupling cancels out of the mean)")
    c.expect(abs(freq.first) < 0.5, f"the mean of 100 standard-normal frequencies is near 0, not {freq.first:.3g}")
    c.expect(
        order.first < 0.35, f"random phases start nearly incoherent, but {order.label} starts at {order.first:.3g}"
    )
    # At K = 4 (critical coupling about 1.6) the oscillators lock: the order parameter settles at 0.95-0.98 (20
    # seeds of the reference). K = 2 gives about 0.84, a coupling without the 1/N nearly 1.
    late = order.window(0.8, 1.0).mean()
    c.expect(
        0.93 <= late <= 0.985,
        f"at K = 4 the oscillators synchronize to an order of about 0.96 (0.93 to "
        f"0.985), but {order.label} averages {late:.3g} at the end",
    )


TASK = Task(
    id="kuramoto",
    title="Kuramoto synchronization",
    difficulty="medium",
    prompt=PROMPT,
    steps=1000,
    dt=0.05,
    metrics=("order", "mean_frequency"),
    check=check,
)
