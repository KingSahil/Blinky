import sys
import types
from unittest.mock import Mock, patch

from computer_use.agent import cleanup_app_name, try_run_agent_action
from computer_use.tools import ToolResult, find_start_app, normalize_app_name, normalize_shortcut, open_app_tool, open_app_via_windows_search, open_web_destination_tool


def test_cleanup_app_name_removes_trailing_app_word() -> None:
    assert cleanup_app_name("Spotify app") == "Spotify"


def test_agent_routes_open_app_request() -> None:
    with patch("computer_use.agent.open_app_tool") as open_app:
        open_app.return_value = Mock()
        result = try_run_agent_action("open Spotify")

    assert result is open_app.return_value
    open_app.assert_called_once_with("Spotify")


def test_agent_routes_web_destination_to_browser_tool() -> None:
    with (
        patch("computer_use.agent.open_app_tool", side_effect=AssertionError("web destination should not open as a desktop app")),
        patch("computer_use.agent.open_web_destination_tool") as open_web,
    ):
        open_web.return_value = Mock()
        # Without observation, should return None to trigger screen capture and locator fast path
        assert try_run_agent_action("open YouTube", observation=None) is None
        
        # With observation (fallback), should route to browser tool
        result = try_run_agent_action("open YouTube", observation={})

    assert result is open_web.return_value
    open_web.assert_called_once_with("YouTube")


def test_open_web_destination_uses_known_url() -> None:
    with patch("computer_use.tools.webbrowser.open", return_value=True) as open_url:
        result = open_web_destination_tool("YouTube")

    assert result.success is True
    assert result.tool == "open_web_destination"
    assert result.details["url"] == "https://www.youtube.com/"
    open_url.assert_called_once_with("https://www.youtube.com/")


def test_open_app_routes_to_linux_launcher_on_linux() -> None:
    with (
        patch("computer_use.tools.os.name", "posix"),
        patch("computer_use.tools.platform.system", return_value="Linux"),
        patch("computer_use.tools.open_app_tool_linux") as open_linux,
    ):
        open_linux.return_value = ToolResult(True, "open_app", "Launched Spotify.", {"app_name": "Spotify"})
        result = open_app_tool("Spotify")

    assert result is open_linux.return_value
    open_linux.assert_called_once_with("Spotify")


def test_agent_routes_help_menu_to_shortcut_when_context_matches() -> None:
    observation = {
        "active_app": {"process": "Code.exe"},
        "app_context": "Help is in the top menu bar after Terminal. Shortcut: Alt+H.",
    }
    with patch("computer_use.agent.shortcut_tool") as shortcut:
        shortcut.return_value = Mock()
        result = try_run_agent_action("open Help", observation)

    assert result is shortcut.return_value
    shortcut.assert_called_once_with("alt+h")


def test_find_start_app_parses_powershell_json() -> None:
    completed = Mock(returncode=0, stdout='{"Name":"Spotify","AppID":"SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify"}')
    with patch("computer_use.tools.subprocess.run", return_value=completed):
        result = find_start_app("spotify")

    assert result == {"Name": "Spotify", "AppID": "SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify"}


def test_open_app_uses_start_apps_appid_on_windows() -> None:
    from pathlib import Path
    win_py = str(Path(__file__).resolve().parents[3] / "windows" / "python")
    if win_py not in sys.path:
        sys.path.insert(0, win_py)
    import app_inventory
    import fast_app_launcher

    with (
        patch("computer_use.tools.os.name", "nt"),
        patch("fast_app_launcher.os.name", "nt"),
        patch.object(fast_app_launcher._CACHE, "wait_ready", return_value=True),
        patch.object(fast_app_launcher._CACHE, "protocols", {}),
        patch.object(fast_app_launcher._CACHE, "known_paths", {}),
        patch.object(fast_app_launcher._CACHE, "aliases", {}),
        patch.object(app_inventory, "find_app_in_inventory", return_value=None),
        patch.object(fast_app_launcher._CACHE, "find_start_app", return_value={"Name": "Notion", "AppID": "Notion.App!Notion"}),
        patch("fast_app_launcher.subprocess.Popen") as popen,
        patch("computer_use.tools.time.sleep"),
    ):
        result = open_app_tool("Notion")

    assert result.success is True
    assert result.tool == "open_app"
    popen.assert_called_once_with(["explorer.exe", "shell:AppsFolder\\Notion.App!Notion"], creationflags=0x08000000)


def test_open_app_uses_protocol_before_start_apps() -> None:
    from pathlib import Path
    win_py = str(Path(__file__).resolve().parents[3] / "windows" / "python")
    if win_py not in sys.path:
        sys.path.insert(0, win_py)
    import app_inventory
    import fast_app_launcher

    with (
        patch("computer_use.tools.os.name", "nt"),
        patch.object(fast_app_launcher._CACHE, "wait_ready", return_value=True),
        patch.object(fast_app_launcher._CACHE, "protocols", {"edge": "microsoft-edge:"}),
        patch("fast_app_launcher.os.startfile", create=True) as startfile,
        patch.object(app_inventory, "find_app_in_inventory", side_effect=AssertionError("Inventory should not run first")),
        patch.object(fast_app_launcher._CACHE, "find_start_app", side_effect=AssertionError("StartApps should not run first")),
        patch("computer_use.tools.time.sleep"),
    ):
        result = open_app_tool("Edge")

    assert result.success is True
    assert result.details["method"] == "protocol"
    startfile.assert_called_once_with("microsoft-edge:")


def test_open_app_uses_windows_search_as_last_fallback() -> None:
    from pathlib import Path
    win_py = str(Path(__file__).resolve().parents[3] / "windows" / "python")
    if win_py not in sys.path:
        sys.path.insert(0, win_py)
    import fast_app_launcher

    with (
        patch("computer_use.tools.os.name", "nt"),
        patch.object(fast_app_launcher, "launch_app_fast", return_value=(False, "Could not find whatsapp installed", {})),
        patch("computer_use.tools.open_app_via_windows_search") as search,
    ):
        search.return_value = ToolResult(True, "open_app", "Searched Windows and opened WhatsApp.", {"method": "windows_search_enter"})
        result = open_app_tool("WhatsApp installed")

    assert result.success is True
    search.assert_called_once_with("whatsapp")


def test_normalize_app_name_removes_filler_words() -> None:
    assert normalize_app_name("WhatsApp installed app please") == "whatsapp"
    assert normalize_app_name("Microsoft Edge browser") == "microsoft edge"
    assert normalize_app_name("Microsoft Store") == "store"


def test_windows_search_fallback_clicks_visible_result() -> None:
    match = {"text": "WhatsApp", "x": 100, "y": 200, "width": 160, "height": 40}
    pywinauto_module = types.ModuleType("pywinauto")
    keyboard_module = types.ModuleType("pywinauto.keyboard")
    send_keys = Mock()
    setattr(keyboard_module, "send_keys", send_keys)
    setattr(pywinauto_module, "keyboard", keyboard_module)

    with (
        patch.dict(sys.modules, {"pywinauto": pywinauto_module, "pywinauto.keyboard": keyboard_module}),
        patch("computer_use.tools.os.name", "nt"),
        patch("computer_use.tools.find_windows_search_result", return_value=match),
        patch("computer_use.tools.click_item_center") as click_item,
        patch("computer_use.tools.time.sleep"),
    ):
        result = open_app_via_windows_search("whatsapp")

    assert result.success is True
    assert result.details["method"] == "windows_search_screen_match"
    click_item.assert_called_once_with(match)
    assert send_keys.call_count == 2


def test_normalize_shortcut_translates_alt_h() -> None:
    assert normalize_shortcut("alt+h") == "%h"


def test_agent_ignores_in_app_open_requests() -> None:
    assert try_run_agent_action("open new tab") is None
    assert try_run_agent_action("open settings") is None
    assert try_run_agent_action("open status on whatsapp") is None
