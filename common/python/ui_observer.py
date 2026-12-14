from __future__ import annotations

import argparse
import os
import sys
import time
from pathlib import Path
from typing import Optional

import psutil

from capture.screen import capture_screen
from main import get_or_build_visible_ui_map
from utils.logging import get_logger
from utils.window import get_active_window, get_target_window_element


LOGGER = get_logger("blinky.ui_observer")

_DISCOVERED_PIDS: dict[int, float] = {}
_PID_RECHECK_SEC = 60.0


def _discover_custom_app(pid: Optional[int], active_app: dict) -> None:
    """Register newly observed non-system Windows executables for future direct launching."""
    if os.name != "nt" or not pid or pid <= 0:
        return
    now = time.monotonic()
    last_checked = _DISCOVERED_PIDS.get(pid)
    if last_checked is not None and (now - last_checked) < _PID_RECHECK_SEC:
        return
    _DISCOVERED_PIDS[pid] = now
    if len(_DISCOVERED_PIDS) > 512:
        cutoff = now - _PID_RECHECK_SEC
        for old_pid in [k for k, ts in _DISCOVERED_PIDS.items() if ts < cutoff]:
            _DISCOVERED_PIDS.pop(old_pid, None)
    try:
        win_py = Path(__file__).resolve().parents[2] / "windows" / "python"
        if win_py.is_dir() and str(win_py) not in sys.path:
            sys.path.insert(0, str(win_py))
        from app_inventory import register_running_process  # type: ignore[import-not-found]

        register_running_process(
            pid,
            window_title=str(active_app.get("title") or ""),
            process_name=str(active_app.get("process") or ""),
        )
    except Exception as exc:
        LOGGER.debug("Custom app discovery in ui_observer skipped: %s", exc)


def observe_once() -> int:
    try:
        target = get_target_window_element()
        target_pid: Optional[int] = target.process_id() if target else None
    except Exception:
        target_pid = None

    screenshot = capture_screen()
    active_app = get_active_window(target_pid=target_pid)
    resolved_pid = target_pid or active_app.get("pid")
    _discover_custom_app(resolved_pid, active_app)
    items = get_or_build_visible_ui_map(active_app, screenshot, target_pid)
    LOGGER.info(
        "Warmed UI map for %s (%s): %d items",
        active_app.get("title"),
        active_app.get("process"),
        len(items),
    )
    return len(items)


def run_observer(interval_seconds: float, once: bool = False, parent_pid: Optional[int] = None) -> None:
    while True:
        if parent_pid is not None and not psutil.pid_exists(parent_pid):
            LOGGER.info("Stopping UI observer because parent process %s is gone", parent_pid)
            return

        try:
            observe_once()
        except Exception as exc:
            LOGGER.warning("UI observer refresh failed: %s", exc)

        if once:
            return

        time.sleep(max(0.25, interval_seconds))


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Continuously warm Blinky's UI map cache.")
    parser.add_argument("--interval", type=float, default=float(os.environ.get("BLINKY_UI_OBSERVER_INTERVAL", "1.5")))
    parser.add_argument("--parent-pid", type=int, default=int(os.environ.get("BLINKY_UI_OBSERVER_PARENT_PID", "0") or "0"))
    parser.add_argument("--once", action="store_true")
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    run_observer(args.interval, once=args.once, parent_pid=args.parent_pid or None)


if __name__ == "__main__":
    ROOT = Path(__file__).resolve().parent
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    main()
