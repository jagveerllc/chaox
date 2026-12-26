# Non-dumpable first: before the worker reads its token (stdin with the process executor), nothing else runs.
from ._protect import make_non_dumpable

make_non_dumpable()

import sys  # noqa: E402

from .worker import main  # noqa: E402

sys.exit(main())
