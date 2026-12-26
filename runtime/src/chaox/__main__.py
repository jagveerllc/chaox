"""``python -m chaox``: the same as the ``chaox`` command."""

import sys

from .cli import main

sys.exit(main())
