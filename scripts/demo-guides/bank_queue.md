# How many tellers keep the waits short?

Customers arrive at random, 2.5 a minute on average, and being served takes a minute on average. One line leads to every
teller. The three banks here differ only in how many tellers they have.

[3 tellers](run:tellers=3&seed=16)
[4 tellers](run:tellers=4&seed=16)
[5 tellers](run:tellers=5&seed=16)

Press **Play** to watch an eight-hour day. The chart counts the people in the line. Three tellers are enough to serve
everyone, and busy for only 83% of the day, but the line still grows long whenever a few people come at once.

## A good day or a good bank?

One day can be lucky. Here are ten days for each number of tellers, and the wait that 90% of the customers didn't exceed:

[90% waited at most this many minutes](sweep:tellers=3,4,5,6&seeds=10&metric=summary.p90_wait)

With three tellers it is about four minutes, and it changes a lot from day to day. With four it is under one. A fifth
teller takes away the rest, which few customers would notice.

## Try it

Open **Player** and set *arrival_rate* to 3.2, a busy Friday. How many tellers do you need now?

## The model

An M/M/c queue in SimPy. The results compare the measured mean wait with queueing theory, the Erlang C formula, as
`theory_mean_wait`.
