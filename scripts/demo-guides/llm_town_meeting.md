# Can eight neighbours agree on a park?

Eight residents sit in a circle and talk about building a park by the river. Each has a name, a life, an opinion and a
reason for it. In every round they hear their two neighbours, and a language model decides for each of them what they
think now, and why.

[Set in their ways](run:rounds=6&stubborn=true)
[Open to arguments](run:rounds=6&stubborn=false)

Press **Play**. Green is for the park, red against it, and grey undecided. In the first meeting the residents were told to
rarely change their minds. In the second one, a good idea may win them over.

To read what they say, choose **Open to arguments** below the chart: **said** has each resident's words. Look for an idea
that travels around the circle from neighbour to neighbour.

These are recordings of two meetings. A model answers a little differently every time, so yours will go another way.

## Try it

A language model answers only in a run on the server, not in your browser. Fork this simulation, change what the
residents care about in `RESIDENTS`, and start a server run. Its calls count towards your workspace's usage.

## The model

A resident is asked again only after they or a neighbour changed their mind. The others keep their answer, which saves
most of the calls once opinions settle. The meeting ends when a round changes nobody's mind.
