using System.Text.Json;

namespace Chaox.Application.Simulations;

/// <summary>
/// The source a new simulation starts from when it is created without any: a small, complete example of the
/// <c>chaox</c> API (parameters, settings, <c>setup</c>, <c>step</c>, a points channel, metrics and a summary).
/// </summary>
public static class StarterSimulation
{
    public const string Source = """
        import numpy as np
        import chaox as cx

        params = cx.params(
            n=cx.integer(30, min=1, max=500, help="Number of balls"),
            gravity=cx.number(9.8, min=0.0, max=50.0, help="Downward acceleration", unit="m/s²"),
            bounce=cx.number(0.85, min=0.0, max=1.0, help="Share of speed kept on each bounce"),
        )
        cx.settings(steps=600, dt=0.02)

        SIZE = 100.0


        def setup(sim):
            p = sim.params
            sim.pos = sim.rng.uniform([0.0, SIZE / 2], [SIZE, SIZE], (p.n, 2))
            sim.vel = sim.rng.normal(0.0, 15.0, (p.n, 2))


        def step(sim, dt):
            p = sim.params
            sim.vel[:, 1] -= p.gravity * dt
            sim.pos += sim.vel * dt

            # Bounce off the floor, losing some speed, and off the side walls.
            floor = sim.pos[:, 1] < 0
            sim.pos[floor, 1] = -sim.pos[floor, 1]
            sim.vel[floor, 1] = -sim.vel[floor, 1] * p.bounce
            for wall, inside in ((0.0, sim.pos[:, 0] < 0.0), (SIZE, sim.pos[:, 0] > SIZE)):
                sim.pos[inside, 0] = 2 * wall - sim.pos[inside, 0]
                sim.vel[inside, 0] = -sim.vel[inside, 0]

            speed = np.linalg.norm(sim.vel, axis=1)
            cx.points("balls", sim.pos, color=speed, size=5, bounds=(0, 0, SIZE, SIZE))
            cx.metric("mean height", float(sim.pos[:, 1].mean()), unit="m")
            cx.metric("mean speed", float(speed.mean()), unit="m/s")


        def summary(sim):
            return {"mean_height": float(sim.pos[:, 1].mean())}

        """;

    /// <summary>The parameters <see cref="Source"/> declares, as the runtime reports them (normalized ParamJSON).</summary>
    public static readonly string ParamsSchemaJson = ParamsSchema.Normalize(JsonDocument.Parse("""
        [
          {"name": "n", "kind": "integer", "default": 30, "min": 1, "max": 500, "help": "Number of balls"},
          {"name": "gravity", "kind": "number", "default": 9.8, "min": 0.0, "max": 50.0, "help": "Downward acceleration", "unit": "m/s²"},
          {"name": "bounce", "kind": "number", "default": 0.85, "min": 0.0, "max": 1.0, "help": "Share of speed kept on each bounce"}
        ]
        """).RootElement, out _) ?? throw new InvalidOperationException("The starter's parameter schema is invalid.");
}
