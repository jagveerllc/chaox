# Does stronger alignment make birds flock faster?

Each bird steers towards the heading of the birds near it. Both flocks here have the same 200 birds and the same start.
Only the strength of that pull is different.

[0.05, the default](run:alignment=0.05&seed=1&steps=400)
[0.12, stronger](run:alignment=0.12&seed=1&steps=400)

Press **Play** and follow *polarisation* in the chart: 1 means that all birds face the same way. The stronger pull gets
halfway first, after 80 steps instead of 104. Then the default catches up, and it is the first to get to 0.9.

## One start is not an answer

Birds that start in other places meet in another order. So here are five starts for each strength, after 150 steps:

[Polarisation after 150 steps](sweep:alignment=0,0.025,0.05,0.075,0.1,0.125,0.15,0.175,0.2&seeds=5&steps=150&metric=polarisation)

Without any pull there is no flock. Up to the default every bit of it helps a lot. Above that it helps much less, and the
long error bars say that chance has a large part in it.

## Try it

Open **Player** and set *cohesion* to 0. The birds still agree on a heading. Do they stay together?

## The model

Craig Reynolds' boids (1986): each bird follows three local rules (keep apart from the closest neighbours, match their
heading, move towards their centre) and a flock emerges. The square wraps around at the edges.
