"""Chaox run worker.

The cloudrunner starts it as the entrypoint of every run pod (or process) with three environment variables:
``CHAOX_RUNNER_URL``, ``CHAOX_TASK`` and ``CHAOX_TOKEN``, a one-time token for this task only. The worker
fetches the task's input from the cloudrunner, runs the simulation in a child process (``chaox_worker.child``)
whose environment holds no token, streams progress, uploads the C4 recording through the cloudrunner and exits
with the chaox CLI's codes: 0 completed or time_limit, 1 failed, 2 parameters refused, 3 internal error.
"""

__all__ = ["__version__"]

__version__ = "0.0.0"
