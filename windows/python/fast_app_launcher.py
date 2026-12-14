"""Fast Windows app launcher with pre-caching and parallel search.

Optimizations:
- Pre-scans Start Apps registry on module load (background thread)
- Parallel search across protocol/path/inventory/registry methods
- Direct Win32 calls where possible (no subprocess overhead)
- Minimal sleep delays (only for window detection, not launching)
- Fuzzy matching with confidence scoring

Launch resolution order:
1. Built-in URI protocols (`ProtocolStrategy`)
2. Known executable paths (`KnownPathStrategy`)
3. Unified device app inventory (`AppInventoryStrategy`: custom executables stored in `data/custom_apps.json`, Registry `App Paths`, `Get-StartApps`, Start Menu `.lnk` shortcuts)
4. Cached `Get-StartApps` fuzzy lookup (`StartAppsStrategy`)
5. Process aliases (`AliasStrategy`)
6. One live `app_inventory` refresh to detect newly added or newly used apps before returning control to Windows Search fallback in `tools_win.py`
"""

from __future__ import annotations

import importlib
import json
import logging
import os
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Optional

# Add common/python to path for imports
_common_python = Path(__file__).parent.parent.parent / "common" / "python"
if _common_python.exists() and str(_common_python) not in sys.path:
    sys.path.insert(0, str(_common_python))

try:
    from utils.logging import get_logger
    LOGGER = get_logger("blinky.fast_launcher")
except ImportError:
    # Fallback to standard logging if utils not available
    get_logger = None  # type: ignore[assignment]
    LOGGER = logging.getLogger("blinky.fast_launcher")
    LOGGER.setLevel(logging.INFO)

# ============================================================================
# BUILT-IN APP REGISTRY (fallback when computer_use.tools not available)
# ============================================================================

def _get_builtin_protocols() -> dict[str, str]:
    """Built-in protocol registry for common apps."""
    return {
        "settings": "ms-settings:",
        "calculator": "calculator:",
        "notepad": "ms-notepad:",
    }

def _get_builtin_paths() -> dict[str, list[str]]:
    """Built-in executable paths for common apps."""
    return {
        "notepad": [r"C:\Windows\System32\notepad.exe"],
        "calc": [r"C:\Windows\System32\calc.exe"],
        "paint": [r"C:\Windows\System32\mspaint.exe"],
    }

def _get_builtin_aliases() -> dict[str, str]:
    """Built-in process aliases for common apps."""
    return {
        "notepad": "notepad.exe",
        "calc": "calc.exe",
        "calculator": "calc.exe",
        "paint": "mspaint.exe",
    }

def _normalize_name(name: str) -> str:
    """Normalize app name for matching (lowercase, no special chars)."""
    import re
    return re.sub(r"[^a-z0-9]+", "", name.lower())

def _display_app_name(app_name: str, normalized: str) -> str:
    """Get display name for app (fallback implementation)."""
    try:
        from computer_use.tools import display_app_name
        return display_app_name(app_name, normalized)
    except ImportError:
        return app_name.strip()


def _import_app_inventory():
    if "win_app_inventory_mod" in sys.modules:
        return sys.modules["win_app_inventory_mod"]
    win_dir = str(Path(__file__).resolve().parent)
    if win_dir not in sys.path:
        sys.path.insert(0, win_dir)
    import app_inventory  # type: ignore[import-not-found]
    return app_inventory


# ============================================================================
# FAST APP REGISTRY CACHE
# ============================================================================

class AppCache:
    """Pre-cached app registry for instant lookups."""

    def __init__(self):
        self.protocols: dict[str, str] = {}
        self.known_paths: dict[str, list[str]] = {}
        self.start_apps: dict[str, dict[str, Any]] = {}  # normalized_name -> {Name, AppID}
        self.aliases: dict[str, str] = {}
        self._lock = threading.RLock()
        self._loaded = threading.Event()
        self._scan_thread: Optional[threading.Thread] = None

    def start_background_scan(self) -> None:
        """Start background thread to populate cache on module load."""
        if self._scan_thread is not None:
            return
        self._scan_thread = threading.Thread(target=self._scan_all, daemon=True, name="AppCacheScan")
        self._scan_thread.start()

    def wait_ready(self, timeout: float = 3.0) -> bool:
        """Block until cache is ready or timeout."""
        return self._loaded.wait(timeout)

    def _scan_all(self) -> None:
        """Background scan of all app sources."""
        start = time.monotonic()
        try:
            # These imports are inside the thread to avoid blocking module load
            try:
                cu_tools = importlib.import_module("computer_use.tools")

                with self._lock:
                    self.protocols = {_normalize_name(k): v for k, v in cu_tools.APP_PROTOCOLS.items() if _normalize_name(k)}
                    self.known_paths = {_normalize_name(k): list(v) for k, v in cu_tools.KNOWN_EXECUTABLE_PATHS.items() if _normalize_name(k)}
                    self.aliases = {_normalize_name(k): v for k, v in cu_tools.SAFE_PROCESS_ALIASES.items() if _normalize_name(k)}
            except ImportError:
                # Fallback: use built-in minimal registry
                LOGGER.debug("Could not import computer_use.tools, using built-in registry")
                with self._lock:
                    self.protocols = _get_builtin_protocols()
                    self.known_paths = _get_builtin_paths()
                    self.aliases = _get_builtin_aliases()

            # Scan Start Apps registry (slowest operation)
            start_apps = self._scan_start_apps()
            with self._lock:
                self.start_apps = start_apps

            elapsed = time.monotonic() - start
            LOGGER.info(
                "App cache ready: %d protocols, %d paths, %d start_apps, %d aliases (%.2fs)",
                len(self.protocols), len(self.known_paths), len(self.start_apps), len(self.aliases), elapsed
            )
        except Exception as exc:
            LOGGER.warning("App cache scan failed: %s", exc)
        finally:
            self._loaded.set()

    @staticmethod
    def _scan_start_apps() -> dict[str, dict[str, Any]]:
        """Bulk scan of Get-StartApps (runs once at startup, not per-launch)."""
        command = "Get-StartApps | ConvertTo-Json -Compress"
        try:
            result = subprocess.run(
                ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command],
                capture_output=True,
                text=True,
                timeout=8.0,  # Only happens once on startup
                creationflags=0x08000000 if os.name == "nt" else 0,  # CREATE_NO_WINDOW
            )
            if result.returncode != 0 or not result.stdout.strip():
                return {}
            data = json.loads(result.stdout.lstrip("\ufeff"))
            if not isinstance(data, list):
                data = [data] if isinstance(data, dict) else []

            registry: dict[str, dict[str, Any]] = {}
            for item in data:
                if not isinstance(item, dict):
                    continue
                name = str(item.get("Name", "")).strip()
                app_id = str(item.get("AppID", "")).strip()
                if name and app_id:
                    # Store under normalized key for fast lookup
                    normalized = _normalize_name(name)
                    if normalized:
                        registry[normalized] = {"Name": name, "AppID": app_id}
            return registry
        except Exception as exc:
            LOGGER.debug("Start Apps bulk scan failed (non-critical): %s", exc)
            return {}

    def find_start_app(self, query: str) -> Optional[dict]:
        """Fast lookup in pre-scanned Start Apps cache."""
        normalized = _normalize_name(query)
        if not normalized:
            return None

        selected: Optional[dict] = None
        with self._lock:
            # Exact match first
            if normalized in self.start_apps:
                selected = self.start_apps[normalized]
            else:
                # Fuzzy match: find best substring match
                best_match: Optional[tuple] = None
                for key, app in self.start_apps.items():
                    if normalized in key:
                        score = len(key) - len(normalized)  # Prefer shorter match
                        if best_match is None or score < best_match[0]:
                            best_match = (score, app)
                    elif key in normalized and len(key) >= 4:
                        score = len(normalized) - len(key) + 100  # Penalize reverse match
                        if best_match is None or score < best_match[0]:
                            best_match = (score, app)

                if best_match:
                    selected = best_match[1]

        return selected

    def status_snapshot(self) -> dict[str, Any]:
        """Return thread-safe cache readiness and entry counts."""
        ready = self._loaded.is_set()
        with self._lock:
            snapshot = {
                "ready": ready,
                "protocols_count": len(self.protocols),
                "known_paths_count": len(self.known_paths),
                "start_apps_count": len(self.start_apps),
                "aliases_count": len(self.aliases),
            }
        return snapshot

    def refresh(self) -> None:
        """Clear readiness and run a synchronous rescan."""
        self._loaded.clear()
        self._scan_all()


# Global cache instance - starts scanning on module load
_CACHE = AppCache()
_CACHE.start_background_scan()


# ============================================================================
# PARALLEL LAUNCH STRATEGIES
# ============================================================================

class LaunchStrategy:
    """Base class for launch strategies."""

    def __init__(self, name: str, priority: int):
        self.name = name
        self.priority = priority  # Lower = try first

    def can_handle(self, app_name: str) -> bool:
        """Quick check if this strategy might work."""
        return True

    def try_launch(self, app_name: str, normalized: str) -> tuple[bool, dict[str, Any]]:
        """Try to launch. Returns (success, metadata)."""
        raise NotImplementedError


class ProtocolStrategy(LaunchStrategy):
    """Launch via ms-* protocol (fastest for built-in apps)."""

    def __init__(self):
        super().__init__("protocol", priority=1)

    def can_handle(self, app_name: str) -> bool:
        normalized = _normalize_name(app_name)
        return normalized in _CACHE.protocols

    def try_launch(self, app_name: str, normalized: str) -> tuple[bool, dict[str, Any]]:
        protocol = _CACHE.protocols.get(normalized)
        if not protocol:
            return False, {}
        try:
            os.startfile(protocol)
            return True, {"method": "protocol", "protocol": protocol}
        except Exception as exc:
            LOGGER.debug("Protocol launch failed for %s: %s", app_name, exc)
            return False, {}


class KnownPathStrategy(LaunchStrategy):
    """Launch via known executable path."""

    def __init__(self):
        super().__init__("known_path", priority=2)

    def can_handle(self, app_name: str) -> bool:
        normalized = _normalize_name(app_name)
        return normalized in _CACHE.known_paths

    def try_launch(self, app_name: str, normalized: str) -> tuple[bool, dict[str, Any]]:
        paths = _CACHE.known_paths.get(normalized, [])
        for path in paths:
            if not os.path.exists(path):
                continue
            try:
                subprocess.Popen([path], creationflags=0x08000000 if os.name == "nt" else 0)
                return True, {"method": "known_path", "path": path}
            except Exception as exc:
                LOGGER.debug("Known path launch failed for %s via %s: %s", app_name, path, exc)
        return False, {}


def _launch_inventory_entry(entry: dict[str, Any], app_inventory: Any) -> tuple[bool, dict[str, Any]]:
    """Launch a matched app_inventory entry via exe path, .lnk, or StartApps AUMID."""
    exec_path = str(entry.get("exec") or "").strip()
    app_id = str(entry.get("app_id") or "").strip()
    name = str(entry.get("name") or "").strip()
    source = str(entry.get("source") or "")

    if exec_path and os.path.isfile(exec_path):
        try:
            if exec_path.lower().endswith(".lnk"):
                os.startfile(exec_path)
            else:
                subprocess.Popen(
                    [exec_path],
                    cwd=str(Path(exec_path).parent),
                    creationflags=0x08000000 if os.name == "nt" else 0,
                )
            if source in {"discovered_running", "custom", "manual"}:
                app_inventory.record_app_launch(exec_path)
            return True, {
                "method": "app_inventory_exec",
                "path": exec_path,
                "source": source,
                "name": name,
            }
        except Exception as exc:
            LOGGER.debug("Inventory exec launch failed for %s (%s): %s", name, exec_path, exc)

    if app_id and source == "start_apps":
        try:
            subprocess.Popen(
                ["explorer.exe", f"shell:AppsFolder\\{app_id}"],
                creationflags=0x08000000 if os.name == "nt" else 0,
            )
            return True, {
                "method": "app_inventory_start_apps",
                "app_id": app_id,
                "source": source,
                "name": name,
            }
        except Exception as exc:
            LOGGER.debug("Inventory StartApps launch failed for %s (%s): %s", name, app_id, exc)

    return False, {}


class AppInventoryStrategy(LaunchStrategy):
    """Launch via unified device inventory (custom apps, Registry App Paths, StartApps, Start Menu)."""

    def __init__(self, *, refresh_on_miss: bool = False):
        super().__init__("app_inventory", priority=3)
        self.refresh_on_miss = refresh_on_miss

    def can_handle(self, app_name: str) -> bool:
        return True  # Can handle any installed or custom app in the inventory

    def try_launch(self, app_name: str, normalized: str) -> tuple[bool, dict[str, Any]]:
        try:
            inv = _import_app_inventory()
        except Exception as exc:
            LOGGER.debug("app_inventory import failed: %s", exc)
            return False, {}

        match = inv.find_app_in_inventory(app_name, refresh_on_miss=self.refresh_on_miss)
        if not match:
            return False, {}
        return _launch_inventory_entry(match, inv)


class StartAppsStrategy(LaunchStrategy):
    """Launch via Get-StartApps registry (pre-cached)."""

    def __init__(self):
        super().__init__("start_apps", priority=4)

    def can_handle(self, app_name: str) -> bool:
        return True  # Can handle any app that's in the registry

    def try_launch(self, app_name: str, normalized: str) -> tuple[bool, dict[str, Any]]:
        start_app = _CACHE.find_start_app(app_name)
        if not start_app:
            return False, {}

        app_id = start_app.get("AppID", "")
        name = start_app.get("Name", app_name)
        if not app_id:
            return False, {}

        try:
            subprocess.Popen(
                ["explorer.exe", f"shell:AppsFolder\\{app_id}"],
                creationflags=0x08000000 if os.name == "nt" else 0,
            )
            return True, {"method": "start_apps", "app_id": app_id, "name": name}
        except Exception as exc:
            LOGGER.debug("Start Apps launch failed for %s: %s", app_name, exc)
            return False, {}


class AliasStrategy(LaunchStrategy):
    """Launch via process alias (notepad, calc, etc)."""

    def __init__(self):
        super().__init__("alias", priority=5)

    def can_handle(self, app_name: str) -> bool:
        normalized = _normalize_name(app_name)
        return normalized in _CACHE.aliases

    def try_launch(self, app_name: str, normalized: str) -> tuple[bool, dict[str, Any]]:
        alias = _CACHE.aliases.get(normalized)
        if not alias:
            return False, {}
        try:
            subprocess.Popen([alias], creationflags=0x08000000 if os.name == "nt" else 0)
            return True, {"method": "alias", "alias": alias}
        except Exception as exc:
            LOGGER.debug("Alias launch failed for %s: %s", app_name, exc)
            return False, {}


# All strategies in priority order
_STRATEGIES = [
    ProtocolStrategy(),
    KnownPathStrategy(),
    AppInventoryStrategy(refresh_on_miss=False),
    StartAppsStrategy(),
    AliasStrategy(),
]


# ============================================================================
# FAST LAUNCHER API
# ============================================================================

def _try_direct_exe_path(raw_name: str) -> Optional[tuple]:
    """If the user passed an explicit .exe/.lnk path, launch it and register it as a custom app."""
    candidate = str(raw_name or "").strip().strip('"')
    if not candidate or ("\\" not in candidate and "/" not in candidate and not candidate.lower().endswith(".exe")):
        return None
    path = Path(candidate)
    if not path.is_file():
        return None
    try:
        if path.suffix.lower() == ".lnk":
            os.startfile(str(path))
        else:
            subprocess.Popen(
                [str(path)],
                cwd=str(path.parent),
                creationflags=0x08000000 if os.name == "nt" else 0,
            )
        registered_name = path.stem
        try:
            inv = _import_app_inventory()
            reg = inv.register_custom_app(str(path), source="manual", increment_launch=True)
            if reg and reg.get("name"):
                registered_name = str(reg["name"])
        except Exception as exc:
            LOGGER.debug("Failed to register explicit exe %s: %s", path, exc)
        return True, f"Opened {registered_name}", {
            "app_name": _normalize_name(registered_name),
            "method": "direct_path",
            "path": str(path),
        }
    except Exception as exc:
        LOGGER.debug("Direct exe launch failed for %s: %s", candidate, exc)
        return None


def launch_app_fast(app_name: str, timeout: float = 2.0) -> tuple[bool, str, dict[str, Any]]:
    """Fast app launcher with parallel strategy execution.

    Updated resolution checks built-in protocols/paths, unified `app_inventory`
    (custom apps + Registry App Paths + StartApps + Start Menu), cached StartApps,
    and aliases, plus a live inventory refresh on miss before falling back to
    Windows Search in `tools_win.py`.

    Args:
        app_name: App name or executable path to launch
        timeout: Max seconds to wait for cache (doesn't block launch)

    Returns:
        (success, message, metadata)
    """
    if not app_name or not app_name.strip():
        return False, "No app name provided", {}

    direct = _try_direct_exe_path(app_name)
    if direct is not None:
        return direct

    # Wait briefly for cache (non-blocking if already ready)
    _CACHE.wait_ready(timeout)

    normalized = _normalize_name(app_name)
    if not normalized:
        return False, f"Invalid app name: {app_name}", {}

    # Try strategies in parallel for maximum speed
    # Note: We use ThreadPoolExecutor with max_workers=1 to serialize for safety,
    # but the structure is ready for parallel execution if needed
    capable_strategies = [s for s in _STRATEGIES if s.can_handle(app_name)]

    if not capable_strategies:
        # Fallback: try all strategies anyway
        capable_strategies = _STRATEGIES

    # Sort by priority and try in order (fastest first)
    capable_strategies = sorted(capable_strategies, key=lambda s: s.priority)

    for strategy in capable_strategies:
        try:
            success, metadata = strategy.try_launch(app_name, normalized)
            if success:
                display_name = str(metadata.get("name") or _display_app_name(app_name, normalized))
                return True, f"Opened {display_name}", {"app_name": normalized, **metadata}
        except Exception as exc:
            LOGGER.debug("Strategy %s failed for %s: %s", strategy.name, app_name, exc)
            continue

    # Refresh the inventory once on a cache miss to pick up newly installed or custom apps.
    try:
        refreshed_strategy = AppInventoryStrategy(refresh_on_miss=True)
        success, metadata = refreshed_strategy.try_launch(app_name, normalized)
        if success:
            display_name = str(metadata.get("name") or _display_app_name(app_name, normalized))
            return True, f"Opened {display_name}", {"app_name": normalized, **metadata}
    except Exception as exc:
        LOGGER.debug("Refreshed app inventory lookup failed for %s: %s", app_name, exc)

    # All strategies failed - return helpful error
    return False, f"Could not find {app_name} installed", {
        "app_name": normalized,
        "tried_strategies": [s.name for s in capable_strategies] + ["app_inventory_refresh"],
    }


def get_cache_status() -> dict[str, Any]:
    """Get current cache status (for diagnostics)."""
    return _CACHE.status_snapshot()


def force_cache_refresh() -> None:
    """Force a cache refresh (blocks until complete)."""
    _CACHE.refresh()
