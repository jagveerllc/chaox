# Eval results

`chaox-eval` writes each run here as `<UTC time>-<provider>-<model>/` (see `../README.md`, "Results"). The
directories are ignored by git; keep the ones worth sharing elsewhere, or quote their `report.md`.

## On record

| Date | Model | Output limit, thinking | Runs | Behaves | Behaves, first attempt |
|---|---|---|---|---|---|
| 2026-12-22 | Gemini Helium | 8,192 | 20/20 | 19/20 | 15/20 |
| 2026-12-22 | Gemini Helium | 32,768 | 20/20 | 20/20 | 17/20 |
| 2026-12-22 | Gemini Helium | 32,768, `--effort medium` | 40/40 | 40/40 | 40/40 |
| 2026-12-22 | Gemini Helium | 32,768, `--effort low` | 40/40 | 37/40 | 37/40 |

All 20 tasks, temperature 0.4, once each and twice for the last two. An answer took 37 s on average, 17 s with `medium` and
10 s with `low`, whose three mistakes were in the model itself (flocking twice, a double pendulum that gains energy): the code
ran, so nothing told the model to look again. Chaox's `Ai:ThinkingLevel` is the same setting.

With 8,192 tokens every failed first attempt was an answer cut off by the
limit: the model had used up to all of it to think. With 32,768 none was. The three failed first attempts were a metric and a
picture with the same name (twice) and a trail that was too long, which the guide now says more clearly.
