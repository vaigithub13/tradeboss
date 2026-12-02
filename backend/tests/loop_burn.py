"""A module-level CPU burner a spawned worker can import (tests only)."""

import time


def burn(seconds: float) -> int:
    end = time.perf_counter() + seconds
    n = 0
    while time.perf_counter() < end:
        n += sum(i * i for i in range(500))
    return n
