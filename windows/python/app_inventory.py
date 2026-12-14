"""Windows application discovery, custom app persistence, and inventory.

Discovers applications installed or used on Windows via:
1. Windows Start Apps (`Get-StartApps` — Win32 Start Menu + UWP / Microsoft Store apps)
2. Windows Registry `App Paths` (`HKCU` / `HKLM`, 64-bit & 32-bit views)
3. Start Menu `.lnk` shortcuts as a zero-PowerShell fallback when needed
4. Persistent custom/discovered apps registry (`data/custom_apps.json`) for
   portable or manually launched executables (e.g. `rufus.exe`) that have no
   Start Menu or Registry entry
5. Active desktop windows (`computer_use.actuator.list_windows`) to flag running
   apps and auto-register newly launched custom executables
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from utils.logging import get_logger

LOGGER = get_logger("blinky.windows.app_inventory")

_CACHE_TTL_SEC = 30.0
_CACHE_LOCK = threading.RLock()
_CACHED_APPS: Optional[list] = None
_CACHED_AT: float = 0.0
_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

_CUSTOM_LOCK = threading.RLock()

_IGNORED_EXTENSIONS = {".chm", ".hlp", ".url", ".txt", ".pdf", ".htm", ".html"}

_IGNORED_CUSTOM_PROCESSES = {
    "applicationframehost.exe",
    "backgroundtaskhost.exe",
    "blinky.exe",
    "blinky-agent.exe",
    "bun.exe",
    "cmd.exe",
    "conhost.exe",
    "crashpad_handler.exe",
    "dllhost.exe",
    "dwm.exe",
    "explorer.exe",
    "hh.exe",
    "installer.exe",
    "lockapp.exe",
    "lsass.exe",
    "msedgewebview2.exe",
    "msiexec.exe",
    "node.exe",
    "openconsole.exe",
    "powershell.exe",
    "pwsh.exe",
    "python.exe",
    "pythonw.exe",
    "regedit.exe",
    "runtimebroker.exe",
    "searchapp.exe",
    "searchhost.exe",
    "setup.exe",
    "shellexperiencehost.exe",
    "sihost.exe",
    "smartscreen.exe",
    "squirrel.exe",
    "startmenuexperiencehost.exe",
    "svchost.exe",
    "taskhostw.exe",
    "taskmgr.exe",
    "textinputhost.exe",
    "unins000.exe",
    "update.exe",
    "werfault.exe",
    "winhlp32.exe",
    "wscript.exe",
    "cscript.exe",
}

_IGNORED_CUSTOM_PATH_PARTS = (
    "\\windows\\system32\\",
    "\\windows\\syswow64\\",
    "\\windows\\winsxs\\",
    "\\windows\\systemapps\\",
    "\\windows\\servicing\\",
    "\\windows\\immersivecontrolpanel\\",
    "\\windows\\temp\\",
    "\\appdata\\local\\temp\\",
)

_VERSION_OR_ARCH_SUFFIX_RE = re.compile(
    r"(?:[-_ ]+(?:v?\d+(?:\.\d+)+|x64|x86|amd64|arm64|win32|win64|portable))+$",
    re.IGNORECASE,
)


def _normalize_key(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", name.lower())


def _is_ignored_target(target: str) -> bool:
    lower = target.strip().lower()
    if not lower:
        return False
    return Path(lower).suffix in _IGNORED_EXTENSIONS


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


def _custom_apps_path() -> Path:
    override = os.environ.get("BLINKY_CUSTOM_APPS_PATH", "").strip()
    if override:
        return Path(override)
    return _repo_root() / "data" / "custom_apps.json"


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _process_executable_path(pid: Optional[int]) -> str:
    """Resolve the full executable path for a running PID without failing."""
    if not pid or pid <= 0:
        return ""

    if os.name == "nt":
        try:
            import ctypes
            from ctypes import wintypes

            kernel32 = ctypes.windll.kernel32
            kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            kernel32.OpenProcess.restype = wintypes.HANDLE
            kernel32.QueryFullProcessImageNameW.argtypes = [
                wintypes.HANDLE,
                wintypes.DWORD,
                wintypes.LPWSTR,
                ctypes.POINTER(wintypes.DWORD),
            ]
            kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            kernel32.CloseHandle.restype = wintypes.BOOL

            handle = kernel32.OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
            if handle:
                try:
                    buf_len = wintypes.DWORD(1024)
                    buf = ctypes.create_unicode_buffer(1024)
                    if kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(buf_len)):
                        val = buf.value.strip()
                        if val:
                            return val
                finally:
                    kernel32.CloseHandle(handle)
        except Exception:
            pass

    try:
        import psutil

        val = psutil.Process(int(pid)).exe()
        return str(val or "").strip()
    except Exception:
        return ""


def _is_eligible_custom_exe(exec_path: str) -> bool:
    """Return True if exec_path is a user/custom GUI executable worth registering."""
    raw = str(exec_path or "").strip().strip('"')
    if not raw:
        return False
    lower = raw.lower().replace("/", "\\")
    if not lower.endswith(".exe"):
        return False

    exe_name = Path(lower).name
    if exe_name in _IGNORED_CUSTOM_PROCESSES:
        return False
    if any(tok in exe_name for tok in ("unins", "setup", "installer", "crashpad")):
        return False
    if any(part in lower for part in _IGNORED_CUSTOM_PATH_PARTS):
        return False
    if lower in {r"c:\windows\explorer.exe", r"c:\windows\regedit.exe"}:
        return False

    try:
        return Path(raw).is_file()
    except OSError:
        return False


def _clean_custom_app_names(exec_path: str, window_title: str = "") -> tuple[str, list[str]]:
    """Derive a clean display name and searchable aliases from an executable path."""
    stem = Path(exec_path).stem.strip()
    base = _VERSION_OR_ARCH_SUFFIX_RE.sub("", stem).strip(" -_.") or stem

    # Keep short, clean human-readable display name
    spaced = re.sub(r"[_-]+", " ", base).strip()
    display_name = spaced.title() if spaced.islower() and len(spaced) > 2 else (spaced or stem)

    aliases: list[str] = []
    for candidate in (
        display_name,
        base,
        stem,
        re.sub(r"[_-]+", " ", stem).strip(),
    ):
        cleaned = " ".join(str(candidate).split()).strip()
        if cleaned and cleaned.lower() not in {a.lower() for a in aliases}:
            aliases.append(cleaned)

    if window_title:
        # Take leading segment before " - " or version suffix if it looks like the app name
        title_head = re.split(r"\s+[-\u2013\u2014|]\s+", window_title.strip(), maxsplit=1)[0].strip()
        title_base = _VERSION_OR_ARCH_SUFFIX_RE.sub("", title_head).strip()
        if title_base and 2 <= len(title_base) <= 40:
            norm_base = _normalize_key(base)
            norm_title = _normalize_key(title_base)
            if norm_base and (norm_base in norm_title or norm_title in norm_base):
                if title_base.lower() not in {a.lower() for a in aliases}:
                    aliases.append(title_base)

    return display_name, aliases


def _read_custom_apps_raw() -> list[dict[str, Any]]:
    path = _custom_apps_path()
    if not path.is_file():
        return []
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        LOGGER.debug("Failed to read custom apps store %s: %s", path, exc)
        return []

    if isinstance(payload, dict):
        items = payload.get("apps", [])
    elif isinstance(payload, list):
        items = payload
    else:
        return []
    return [dict(item) for item in items if isinstance(item, dict)]


def _write_custom_apps_raw(items: list[dict[str, Any]]) -> None:
    path = _custom_apps_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(".tmp")
    data = {"version": 1, "apps": items}
    tmp_path.write_text(json.dumps(data, indent=2), encoding="utf-8")
    os.replace(tmp_path, path)


def load_custom_apps(*, validate_exists: bool = True) -> list[dict[str, Any]]:
    """Load persisted custom/discovered apps, optionally pruning missing executables."""
    kept: list[dict[str, Any]] = []
    with _CUSTOM_LOCK:
        raw_items = _read_custom_apps_raw()
        pruned = False
        for item in raw_items:
            exec_path = str(item.get("exec") or item.get("app_id") or "").strip()
            if not exec_path:
                pruned = True
                continue
            if validate_exists and not Path(exec_path).is_file():
                pruned = True
                continue
            name = str(item.get("name") or Path(exec_path).stem).strip()
            exe_name = Path(exec_path).name.lower()
            aliases = item.get("aliases") if isinstance(item.get("aliases"), list) else []
            normalized_item = {
                "name": name,
                "app_id": exec_path,
                "desktop_id": str(item.get("desktop_id") or exe_name).lower(),
                "exec": exec_path,
                "startup_wm_class": str(item.get("startup_wm_class") or exe_name).lower(),
                "aliases": [str(a).strip() for a in aliases if str(a).strip()],
                "window_title": str(item.get("window_title") or ""),
                "source": str(item.get("source") or "discovered_running"),
                "first_seen": str(item.get("first_seen") or ""),
                "last_seen": str(item.get("last_seen") or ""),
                "launch_count": int(item.get("launch_count") or 0),
                "running": False,
            }
            kept.append(normalized_item)

        if pruned and raw_items:
            try:
                _write_custom_apps_raw(kept)
            except Exception as exc:
                LOGGER.debug("Failed to prune custom apps file: %s", exc)
    return kept


def register_custom_app(
    exec_path: str,
    *,
    name: Optional[str] = None,
    window_title: str = "",
    source: str = "discovered_running",
    increment_launch: bool = False,
) -> Optional[dict]:
    """Register or update a custom/portable app executable in the persistent store."""
    raw_exec = str(exec_path or "").strip().strip('"')
    if not raw_exec:
        return None
    if source == "manual":
        if not Path(raw_exec).is_file():
            return None
    elif not _is_eligible_custom_exe(raw_exec):
        return None

    resolved_exec = str(Path(raw_exec))
    exec_norm = os.path.normcase(resolved_exec)
    derived_name, aliases = _clean_custom_app_names(resolved_exec, window_title=window_title)
    display_name = (name or "").strip() or derived_name
    if display_name.lower() not in {a.lower() for a in aliases}:
        aliases.insert(0, display_name)

    now_iso = _utc_now_iso()
    exe_name = Path(resolved_exec).name.lower()

    result_entry: Optional[dict] = None
    should_clear_cache = False
    with _CUSTOM_LOCK:
        items = _read_custom_apps_raw()
        existing: Optional[dict] = None
        for item in items:
            item_exec = os.path.normcase(str(item.get("exec") or item.get("app_id") or "").strip())
            if item_exec and item_exec == exec_norm:
                existing = item
                break

        if existing is None:
            entry: dict[str, Any] = {
                "name": display_name,
                "app_id": resolved_exec,
                "desktop_id": exe_name,
                "exec": resolved_exec,
                "startup_wm_class": exe_name,
                "aliases": aliases,
                "window_title": window_title.strip(),
                "source": source,
                "first_seen": now_iso,
                "last_seen": now_iso,
                "launch_count": 1 if increment_launch else 0,
            }
            items.append(entry)
            _write_custom_apps_raw(items)
            should_clear_cache = True
            LOGGER.info("Registered custom app '%s' -> %s", display_name, resolved_exec)
            result_entry = dict(entry, running=False)
        else:
            existing["last_seen"] = now_iso
            if window_title.strip():
                existing["window_title"] = window_title.strip()
            existing_aliases = existing.get("aliases") if isinstance(existing.get("aliases"), list) else []
            merged_aliases = list(existing_aliases)
            for a in aliases:
                if a.lower() not in {str(x).lower() for x in merged_aliases}:
                    merged_aliases.append(a)
            existing["aliases"] = merged_aliases
            if increment_launch:
                existing["launch_count"] = int(existing.get("launch_count") or 0) + 1
            _write_custom_apps_raw(items)
            result_entry = dict(existing, running=False)
    if should_clear_cache:
        clear_cache()
    return result_entry


def record_app_launch(exec_or_id: str) -> None:
    """Increment launch_count for a registered custom app when launched."""
    target = os.path.normcase(str(exec_or_id or "").strip())
    if not target:
        return
    with _CUSTOM_LOCK:
        items = _read_custom_apps_raw()
        changed = False
        for item in items:
            item_exec = os.path.normcase(str(item.get("exec") or item.get("app_id") or "").strip())
            if item_exec == target:
                item["launch_count"] = int(item.get("launch_count") or 0) + 1
                item["last_seen"] = _utc_now_iso()
                changed = True
                break
        if changed:
            try:
                _write_custom_apps_raw(items)
            except Exception as exc:
                LOGGER.debug("Failed to record launch for %s: %s", exec_or_id, exc)


def _known_catalog_exec_paths() -> set[str]:
    """Return normalized executable paths already known from Start Apps / Registry."""
    with _CACHE_LOCK:
        cached = list(_CACHED_APPS or [])
    known: set[str] = set()
    for item in cached:
        if item.get("source") in {"start_apps", "registry"}:
            ex = str(item.get("exec") or "").strip()
            if ex:
                known.add(os.path.normcase(ex))
    return known


def register_running_process(
    pid: Optional[int],
    *,
    window_title: str = "",
    process_name: str = "",
) -> Optional[dict]:
    """Inspect a running window PID and register it as a custom app if unregistered."""
    if os.name != "nt" or not pid or pid <= 0:
        return None
    exec_path = _process_executable_path(pid)
    if not exec_path or not _is_eligible_custom_exe(exec_path):
        return None

    with _CACHE_LOCK:
        cache_empty = _CACHED_APPS is None
    if cache_empty:
        list_installed_apps(include_running=False, refresh=False)

    exec_norm = os.path.normcase(str(Path(exec_path)))
    if exec_norm in _known_catalog_exec_paths():
        return None

    # Also skip if it's clearly an already-installed StartApp by exact exe filename in StartApps
    exe_key = _normalize_key(Path(exec_path).stem)
    with _CACHE_LOCK:
        cached = list(_CACHED_APPS or [])
    for item in cached:
        if item.get("source") in {"start_apps", "registry"}:
            item_exec = str(item.get("exec") or "").strip()
            item_wm = _normalize_key(str(item.get("startup_wm_class") or "").removesuffix(".exe"))
            if item_exec and os.path.normcase(item_exec) == exec_norm:
                return None
            if exe_key and item_wm == exe_key and item.get("exec"):
                return None

    title_hint = window_title.strip() or process_name.removesuffix(".exe").removesuffix(".EXE").strip()
    return register_custom_app(
        exec_path,
        window_title=title_hint,
        source="discovered_running",
    )


def discover_apps_from_windows(windows: Optional[list] = None) -> list[dict[str, Any]]:
    """Discover and persist any unregistered custom executables from open windows."""
    if windows is None:
        try:
            from computer_use.actuator import list_windows

            windows = list_windows()
        except Exception:
            return []

    discovered: list[dict[str, Any]] = []
    for w in windows or []:
        if not isinstance(w, dict):
            continue
        pid = w.get("pid")
        try:
            pid_int = int(pid) if pid is not None else None
        except (TypeError, ValueError):
            pid_int = None
        if not pid_int:
            continue
        entry = register_running_process(
            pid_int,
            window_title=str(w.get("title") or ""),
            process_name=str(w.get("process") or w.get("app_id") or ""),
        )
        if entry is not None:
            discovered.append(entry)
    return discovered


def _start_apps() -> list[dict[str, Any]]:
    """Query installed Start Menu & UWP apps via PowerShell Get-StartApps."""
    if os.name != "nt":
        return []
    script = "Get-StartApps | Select-Object Name,AppID | ConvertTo-Json -Compress"
    try:
        completed = subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=12,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if completed.returncode != 0 or not completed.stdout.strip():
            return []
        payload = json.loads(completed.stdout.lstrip("\ufeff"))
    except Exception as exc:
        LOGGER.debug("Get-StartApps discovery failed: %s", exc)
        return []

    rows = payload if isinstance(payload, list) else ([payload] if isinstance(payload, dict) else [])
    apps: list[dict[str, Any]] = []
    for item in rows:
        if not isinstance(item, dict):
            continue
        name = str(item.get("Name") or "").strip()
        app_id = str(item.get("AppID") or "").strip()
        if not name or not app_id or _is_ignored_target(app_id):
            continue
        is_exe = app_id.lower().endswith(".exe")
        exec_path = app_id if is_exe and Path(app_id).is_file() else ""
        wm_class = Path(app_id).name.lower() if is_exe else ""
        apps.append(
            {
                "name": name,
                "app_id": app_id,
                "desktop_id": app_id,
                "exec": exec_path,
                "startup_wm_class": wm_class,
                "source": "start_apps",
                "running": False,
            }
        )
    return apps


def _registry_app_paths() -> list[dict[str, Any]]:
    """Read classic Win32 applications registered under Windows App Paths."""
    if os.name != "nt":
        return []
    try:
        import winreg
    except ImportError:
        return []

    apps: list[dict[str, Any]] = []
    subkey_root = r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths"
    for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
        for view in (winreg.KEY_WOW64_64KEY, winreg.KEY_WOW64_32KEY):
            try:
                root_key = winreg.OpenKey(hive, subkey_root, 0, winreg.KEY_READ | view)
            except OSError:
                continue
            with root_key:
                idx = 0
                while True:
                    try:
                        sub_name = winreg.EnumKey(root_key, idx)
                        idx += 1
                    except OSError:
                        break
                    try:
                        with winreg.OpenKey(root_key, sub_name, 0, winreg.KEY_READ | view) as app_key:
                            raw_val, _ = winreg.QueryValueEx(app_key, "")
                    except OSError:
                        continue
                    exe_path = os.path.expandvars(str(raw_val or "")).strip().strip('"')
                    if not exe_path or not Path(exe_path).is_file():
                        continue
                    exe_name = Path(exe_path).name
                    display = Path(sub_name).stem or Path(exe_name).stem
                    apps.append(
                        {
                            "name": display,
                            "app_id": exe_path,
                            "desktop_id": exe_name.lower(),
                            "exec": exe_path,
                            "startup_wm_class": exe_name.lower(),
                            "source": "registry",
                            "running": False,
                        }
                    )
    return apps


def _start_menu_shortcuts() -> list[dict[str, Any]]:
    """Scan Windows Start Menu shortcut folders as a lightweight fallback."""
    if os.name != "nt":
        return []
    dirs = [
        Path(os.environ.get("APPDATA", "")) / "Microsoft" / "Windows" / "Start Menu" / "Programs",
        Path(os.environ.get("ProgramData", r"C:\ProgramData")) / "Microsoft" / "Windows" / "Start Menu" / "Programs",
    ]
    apps: list[dict[str, Any]] = []
    for base in dirs:
        if not base.is_dir():
            continue
        try:
            for lnk in base.rglob("*.lnk"):
                stem = lnk.stem.strip()
                if not stem or "uninstall" in stem.lower():
                    continue
                apps.append(
                    {
                        "name": stem,
                        "app_id": str(lnk),
                        "desktop_id": stem.lower(),
                        "exec": str(lnk),
                        "startup_wm_class": "",
                        "source": "start_menu",
                        "running": False,
                    }
                )
        except OSError as exc:
            LOGGER.debug("Start Menu scan failed for %s: %s", base, exc)
    return apps


def _running_window_apps() -> list[dict[str, Any]]:
    """Return currently open window descriptors via the active actuator."""
    try:
        from computer_use.actuator import list_windows

        windows = list_windows()
    except Exception as exc:
        LOGGER.debug("Running window lookup failed: %s", exc)
        return []

    running: list[dict[str, Any]] = []
    for w in windows:
        if not isinstance(w, dict):
            continue
        proc = str(w.get("process") or w.get("app_id") or "").strip()
        title = str(w.get("title") or "").strip()
        if not proc and not title:
            continue
        pid = w.get("pid")
        try:
            pid_int = int(pid) if pid is not None else None
        except (TypeError, ValueError):
            pid_int = None

        exec_path = _process_executable_path(pid_int) if pid_int else ""
        if exec_path:
            register_running_process(pid_int, window_title=title, process_name=proc)

        name = proc.removesuffix(".exe").removesuffix(".EXE") if proc else title
        running.append(
            {
                "name": name,
                "app_id": exec_path or proc or title,
                "desktop_id": proc.lower() if proc else title.lower(),
                "exec": exec_path,
                "startup_wm_class": proc.lower(),
                "source": "running",
                "running": True,
                "pid": pid,
            }
        )
    return running


def _collect_installed_catalog() -> list[dict[str, Any]]:
    """Collect and deduplicate installed and custom Windows apps."""
    by_key: dict[str, dict[str, Any]] = {}

    # Priority order: start_apps > registry > start_menu (only if start_apps was empty) > custom_apps
    start_entries = _start_apps()
    for entry in start_entries:
        key = _normalize_key(entry["name"]) or entry["app_id"].lower()
        if key and key not in by_key:
            by_key[key] = entry

    for entry in _registry_app_paths():
        key = _normalize_key(entry["name"]) or entry["desktop_id"]
        if not key:
            continue
        existing = by_key.get(key)
        if existing is None:
            by_key[key] = entry
        else:
            # Enrich Start Apps entries with concrete executable path/process when missing
            if not existing.get("exec") and entry.get("exec"):
                existing["exec"] = entry["exec"]
            if not existing.get("startup_wm_class") and entry.get("startup_wm_class"):
                existing["startup_wm_class"] = entry["startup_wm_class"]

    if not start_entries:
        for entry in _start_menu_shortcuts():
            key = _normalize_key(entry["name"])
            if key and key not in by_key:
                by_key[key] = entry

    known_execs = {
        os.path.normcase(str(item.get("exec") or "").strip())
        for item in by_key.values()
        if item.get("exec")
    }
    for entry in load_custom_apps(validate_exists=True):
        exec_norm = os.path.normcase(str(entry.get("exec") or "").strip())
        if exec_norm and exec_norm in known_execs:
            continue
        key = _normalize_key(entry["name"]) or _normalize_key(entry["desktop_id"]) or exec_norm
        if not key:
            continue
        if key not in by_key:
            by_key[key] = entry
        else:
            # Keep distinct custom executables under a unique key if name collides
            by_key[f"{key}::{exec_norm}"] = entry

    return sorted(by_key.values(), key=lambda item: item["name"].lower())


def list_installed_apps(*, include_running: bool = True, refresh: bool = False) -> list[dict[str, Any]]:
    """Return all apps currently installed (and optionally running) on Windows."""
    global _CACHED_APPS, _CACHED_AT

    now = time.monotonic()
    with _CACHE_LOCK:
        if not refresh and _CACHED_APPS is not None and (now - _CACHED_AT) < _CACHE_TTL_SEC:
            catalog = [dict(item) for item in _CACHED_APPS]
        else:
            catalog = _collect_installed_catalog()
            _CACHED_APPS = [dict(item) for item in catalog]
            _CACHED_AT = now

    if not include_running:
        return catalog

    running_entries = _running_window_apps()
    if not running_entries:
        return catalog

    by_proc: dict[str, dict[str, Any]] = {}
    by_exec: dict[str, dict[str, Any]] = {}
    by_key: dict[str, dict[str, Any]] = {}
    for app in catalog:
        wm = str(app.get("startup_wm_class") or "").lower()
        if wm:
            by_proc[wm] = app
        ex = str(app.get("exec") or "").strip()
        if ex:
            by_exec[os.path.normcase(ex)] = app
        key = _normalize_key(str(app.get("name") or ""))
        if key:
            by_key[key] = app

    for run_app in running_entries:
        ex = str(run_app.get("exec") or "").strip()
        wm = str(run_app.get("startup_wm_class") or "").lower()
        key = _normalize_key(str(run_app.get("name") or ""))
        matched = (
            (ex and by_exec.get(os.path.normcase(ex)))
            or (wm and by_proc.get(wm))
            or (key and by_key.get(key))
        )
        if matched is not None:
            matched["running"] = True
            if run_app.get("pid") is not None:
                matched["pid"] = run_app["pid"]
            if not matched.get("exec") and ex:
                matched["exec"] = ex
        elif key:
            catalog.append(run_app)
            by_key[key] = run_app
            if wm:
                by_proc[wm] = run_app
            if ex:
                by_exec[os.path.normcase(ex)] = run_app

    return sorted(catalog, key=lambda item: item["name"].lower())


def _score_app_candidate(query: str, query_norm: str, app: dict[str, Any]) -> Optional[int]:
    """Score how well an inventory item matches `query`. Lower is better; None means no match."""
    if not query_norm:
        return None

    candidates: list[str] = []
    for field in ("name", "desktop_id", "startup_wm_class"):
        val = str(app.get(field) or "").strip()
        if val:
            candidates.append(val)
            if val.lower().endswith(".exe"):
                candidates.append(val[:-4])
    for alias in app.get("aliases") or []:
        if str(alias).strip():
            candidates.append(str(alias).strip())

    # Also consider exe stem if exec is a file path
    exec_val = str(app.get("exec") or "").strip()
    if exec_val:
        candidates.append(Path(exec_val).stem)

    best: Optional[int] = None
    query_tokens = [t for t in re.split(r"[^a-z0-9]+", query.lower()) if t]
    has_launch_target = bool(
        (exec_val and Path(exec_val).is_file())
        or (app.get("app_id") and app.get("source") == "start_apps")
    )
    launch_penalty = 0 if has_launch_target else 500

    for cand in candidates:
        cand_norm = _normalize_key(cand)
        if not cand_norm:
            continue
        score: Optional[int] = None
        if cand_norm == query_norm:
            score = 0
        elif len(query_norm) >= 3 and cand_norm.startswith(query_norm):
            score = 10 + (len(cand_norm) - len(query_norm))
        elif query_tokens and all(
            any(tok == ct or (len(tok) >= 3 and ct.startswith(tok)) for ct in re.split(r"[^a-z0-9]+", cand.lower()) if ct)
            for tok in query_tokens
        ):
            score = 30 + abs(len(cand_norm) - len(query_norm))
        elif len(query_norm) >= 4 and query_norm in cand_norm:
            score = 60 + (len(cand_norm) - len(query_norm))

        if score is not None:
            total = score + launch_penalty
            if best is None or total < best:
                best = total

    return best


def find_app_in_inventory(
    query: str,
    *,
    refresh_on_miss: bool = True,
) -> Optional[dict]:
    """Find the best matching launchable app in the unified Windows inventory."""
    cleaned = " ".join(str(query or "").strip().split())
    query_norm = _normalize_key(cleaned)
    if not query_norm:
        return None

    def _search(catalog_items: list[dict[str, Any]]) -> Optional[dict]:
        best_item: Optional[dict] = None
        best_score: Optional[int] = None
        for item in catalog_items:
            score = _score_app_candidate(cleaned, query_norm, item)
            if score is None:
                continue
            # Prefer custom/start_apps/registry over bare running-without-exec entries
            if best_score is None or score < best_score:
                best_score = score
                best_item = item
        return best_item

    apps = list_installed_apps(include_running=True, refresh=False)
    match = _search(apps)
    if match is not None:
        return match

    if refresh_on_miss:
        apps = list_installed_apps(include_running=True, refresh=True)
        return _search(apps)

    return None


def get_app_inventory(limit: Optional[int] = 50) -> list[str]:
    """Return a sorted list of installed/running Windows app names for LLM context."""
    apps = list_installed_apps(include_running=True)
    names: list[str] = []
    seen: set[str] = set()
    for app in apps:
        name = str(app.get("name") or "").strip()
        if not name:
            continue
        norm = name.lower()
        if norm not in seen:
            seen.add(norm)
            names.append(name)
    if limit is not None and len(names) > limit:
        names = names[:limit]
    if names:
        LOGGER.info("Windows app inventory: %d apps discovered", len(names))
    else:
        LOGGER.debug("Windows app inventory: empty")
    return names


def clear_cache() -> None:
    """Clear the cached Windows app inventory (mainly for tests)."""
    global _CACHED_APPS, _CACHED_AT
    with _CACHE_LOCK:
        _CACHED_APPS = None
        _CACHED_AT = 0.0
