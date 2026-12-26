"""Where the eval's own files are: it runs from a checkout of the repository, not from an installed wheel."""

from __future__ import annotations

from pathlib import Path

EVAL_DIR = Path(__file__).resolve().parents[2]
REPO_DIR = EVAL_DIR.parent
REFERENCES_DIR = EVAL_DIR / "references"
RESULTS_DIR = EVAL_DIR / "results"
