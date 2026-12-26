# Does a forest remember how it started?

A burning tree sets fire to the trees beside it. Lightning starts the fires, and empty ground grows new trees. One of these
forests starts with few trees and the other with many.

[35% trees](run:density=0.35&size=90&seed=1)
[75% trees](run:density=0.75&size=90&seed=1)

Press **Play** and follow *trees* in the chart, the share of the ground that has a tree. By step 100 the dense forest has
lost most of them, while the sparse one still grows: fires can't cross its gaps. By step 125 the sparse one is dense too, and
then it burns.

## In the end

Four different forests for each start, after 600 steps:

[Share of trees after 600 steps](sweep:density=0.2,0.3,0.4,0.5,0.6,0.7,0.8,0.9&seeds=4&metric=trees)

The start is forgotten: whatever it was, a little under half of the ground has trees, give or take a few percent. Growth
and lightning decide how a forest looks, not how many trees it had at first.

## Try it

Open **Player** and set *lightning* to 0. A forest without fires fills up. Then move it to 0.001. Are many small fires better
than a few large ones?

## The model

The Drossel-Schwabl forest-fire automaton. Every step, burning cells burn out, fire spreads to trees next to a fire,
lightning sets a few trees alight, and empty ground regrows. The forest settles into a state where fires of every size
happen.
