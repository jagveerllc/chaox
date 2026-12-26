"""The eval's arms: ``new``, the chaox Python API (the 0.2 DSL arm it was compared with is gone)."""

from .base import Arm, ArmUnavailable, RunResult, StaticResult

ARM_NAMES = ("new",)

__all__ = ["ARM_NAMES", "Arm", "ArmUnavailable", "RunResult", "StaticResult"]
