"""Child worker sweeps: on shutdown everything below the backend stops; on startup only orphaned TradeBoss
workers are stopped, never a live backend's workers or unrelated processes."""

from __future__ import annotations

import signal
import subprocess
import sys
import time
from pathlib import Path

from app.runtime.children import Proc, descendants, is_tradeboss_worker, stale_workers, terminate

VENV = "/x/TradeBoss/backend/.venv/bin/python3"
BACKEND = Path("/x/TradeBoss/backend")


def test_descendants_walk_the_whole_tree() -> None:
    procs = [Proc(10, 1, "backend"), Proc(11, 10, "a"), Proc(12, 11, "b"), Proc(13, 1, "other"), Proc(14, 12, "c")]
    assert [p.pid for p in descendants(10, procs)] == [11, 12, 14]


def test_only_orphaned_tradeboss_workers_are_stale() -> None:
    procs = [
        Proc(100, 1, f"{VENV} -m app.serve app.main:app"),  # a running backend
        Proc(101, 100, f"{VENV} -c from multiprocessing.spawn import spawn_main; spawn_main(tracker_fd=5)"),
        Proc(200, 1, f"{VENV} -c from multiprocessing.spawn import spawn_main; spawn_main(tracker_fd=7)"),  # orphan
        Proc(201, 1, f"{VENV} -c from multiprocessing.resource_tracker import main;main(26)"),  # orphan
        Proc(202, 999, f"{VENV} -m app.pine.worker"),  # parent gone, not yet adopted
        Proc(203, 1, "node /tmp/tradeboss-learn-signals.mjs /tmp/x.json"),  # orphan Node review
        Proc(300, 1, "/usr/bin/python3 -c from multiprocessing.spawn import spawn_main"),  # someone else's
        Proc(301, 1, "/usr/sbin/cron"),
    ]
    stale = {p.pid for p in stale_workers(procs, me=500, backend_dir=BACKEND)}
    assert stale == {200, 201, 202, 203}
    assert not is_tradeboss_worker(procs[0], BACKEND)  # the backend itself is never a "worker"


def test_my_own_workers_are_never_stale() -> None:
    procs = [Proc(500, 1, f"{VENV} -m app.serve"), Proc(501, 500, f"{VENV} -c from multiprocessing.spawn import x")]
    assert stale_workers(procs, me=500, backend_dir=BACKEND) == []


def test_terminate_sends_term_then_kill_to_what_is_left() -> None:
    sent: list[tuple[int, int]] = []
    alive = {7: True, 8: True}

    def kill(pid: int, sig: int) -> None:
        sent.append((pid, sig))
        if pid == 7:
            alive[7] = False  # 7 exits on TERM, 8 ignores it

    forced = terminate([7, 8], grace_s=0.3, kill=kill, alive=lambda p: alive[p], sleep=lambda s: None)
    assert forced == [8]
    assert sent == [(7, signal.SIGTERM), (8, signal.SIGTERM), (8, signal.SIGKILL)]


def test_terminate_stops_a_real_child() -> None:
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    try:
        terminate([child.pid], grace_s=2.0)
        t = time.monotonic()
        while child.poll() is None and time.monotonic() - t < 5:
            time.sleep(0.05)
        assert child.poll() is not None
    finally:
        if child.poll() is None:
            child.kill()
