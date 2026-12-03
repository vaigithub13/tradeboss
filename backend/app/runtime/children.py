"""Child worker processes of the backend.

On shutdown every process below this one is stopped (TERM, then KILL after a grace period), so no scan worker,
Time Machine pool, similar-days pool, Pine worker or Node review outlives the backend. On startup, workers an
earlier backend left behind (orphans: their parent is gone, so launchd/init adopted them) are stopped too.

Only processes we recognise as TradeBoss workers are touched by the startup sweep: a Python multiprocessing
worker or Pine worker started from this project's virtualenv, or the Learn review's Node bundle. The process
table comes from `ps`, which macOS and Linux both have.
"""

from __future__ import annotations

import logging
import os
import signal
import subprocess
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path

log = logging.getLogger("tradeboss.runtime.children")

#: what a worker's command line contains (multiprocessing spawn/fork-server workers, the resource tracker, the
#: isolated Pine worker, the Learn review bundle)
WORKER_MARKERS = (
    "multiprocessing.spawn",
    "multiprocessing.resource_tracker",
    "multiprocessing.forkserver",
    "app.pine.worker",
    "tradeboss-learn-signals",
)
#: the project's backend folder (its .venv python runs every Python worker)
BACKEND_DIR = Path(__file__).resolve().parents[2]


@dataclass(frozen=True)
class Proc:
    pid: int
    ppid: int
    command: str


def list_processes(run: Callable[..., subprocess.CompletedProcess] = subprocess.run) -> list[Proc]:
    done = run(["ps", "-axo", "pid=,ppid=,command="], capture_output=True, text=True, timeout=10)
    out: list[Proc] = []
    for line in (done.stdout or "").splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) < 2:
            continue
        try:
            pid, ppid = int(parts[0]), int(parts[1])
        except ValueError:
            continue
        out.append(Proc(pid, ppid, parts[2] if len(parts) > 2 else ""))
    return out


def descendants(root: int, procs: Iterable[Proc]) -> list[Proc]:
    """Every process below `root`, children before grandchildren."""
    kids: dict[int, list[Proc]] = {}
    for p in procs:
        kids.setdefault(p.ppid, []).append(p)
    out: list[Proc] = []
    todo = list(kids.get(root, []))
    while todo:
        p = todo.pop(0)
        if p.pid == root or any(p.pid == q.pid for q in out):
            continue
        out.append(p)
        todo.extend(kids.get(p.pid, []))
    return out


def is_tradeboss_worker(proc: Proc, backend_dir: Path = BACKEND_DIR) -> bool:
    cmd = proc.command
    if not any(marker in cmd for marker in WORKER_MARKERS):
        return False
    return "tradeboss-learn-signals" in cmd or str(backend_dir) in cmd


def stale_workers(procs: Iterable[Proc], *, me: int, backend_dir: Path = BACKEND_DIR) -> list[Proc]:
    """TradeBoss workers whose backend is gone: adopted by pid 1, or whose parent is no longer running."""
    procs = list(procs)
    alive = {p.pid for p in procs}
    mine = {p.pid for p in descendants(me, procs)}
    return [
        p for p in procs
        if p.pid != me and p.pid not in mine and is_tradeboss_worker(p, backend_dir)
        and (p.ppid == 1 or p.ppid not in alive)
    ]


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def terminate(pids: Iterable[int], *, grace_s: float = 3.0, kill: Callable[[int, int], None] = os.kill,
              alive: Callable[[int], bool] = _alive, sleep: Callable[[float], None] = time.sleep) -> list[int]:
    """TERM each pid, wait up to `grace_s`, then KILL what is left. Returns the pids that needed KILL."""
    pids = [p for p in pids if p > 1 and p != os.getpid()]
    for pid in pids:
        try:
            kill(pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            pass
    waited = 0.0
    while waited < grace_s and any(alive(p) for p in pids):
        sleep(0.1)
        waited += 0.1
    forced = [p for p in pids if alive(p)]
    for pid in forced:
        try:
            kill(pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
    return forced


def kill_children(grace_s: float = 3.0) -> int:
    """Stop every process below this one. Returns how many there were."""
    try:
        kids = descendants(os.getpid(), list_processes())
    except Exception as exc:  # noqa: BLE001 - shutdown goes on
        log.warning("child sweep: cannot list processes: %s", exc)
        return 0
    if not kids:
        return 0
    forced = terminate([p.pid for p in reversed(kids)], grace_s=grace_s)
    log.info("stopped %d child worker(s)%s", len(kids), f", {len(forced)} needed KILL" if forced else "")
    return len(kids)


def kill_stale_workers(grace_s: float = 3.0) -> int:
    """Stop workers an earlier backend left behind. Returns how many."""
    try:
        stale = stale_workers(list_processes(), me=os.getpid())
    except Exception as exc:  # noqa: BLE001 - startup goes on
        log.warning("stale worker sweep: cannot list processes: %s", exc)
        return 0
    if not stale:
        return 0
    for p in stale:
        log.warning("stopping stale TradeBoss worker pid %d (parent %d): %s", p.pid, p.ppid, p.command[:160])
    terminate([p.pid for p in stale], grace_s=grace_s)
    return len(stale)
