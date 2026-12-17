"""Launch helpers: ``python run.py`` or ``python -m ilock_server``. """
from __future__ import annotations

import sys

from ilock_server.__main__ import main

if __name__ == "__main__":
    sys.exit(main())
