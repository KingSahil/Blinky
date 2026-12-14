pub(crate) mod platform;
mod file_transfer;
mod oauth;
mod tls_identity;
mod transport;
mod websocket;

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{atomic::{AtomicU64, Ordering}, Mutex, OnceLock};
use std::thread;
use std::time::Duration;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, WebviewWindow, WindowEvent,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use platform::{
    click_element_impl, click_screen_point_impl, configure_overlay_passthrough,
    get_cursor_position_impl, open_url_impl, register_exit_cursor_restorer,
    scroll_at_point_impl, set_system_cursor_visibility, set_window_capture_exclusion,
    start_global_click_listener, type_text_impl,
};

type ActivePythonWorkers = Mutex<HashMap<String, u32>>;
static ACTIVE_PYTHON_WORKERS: OnceLock<ActivePythonWorkers> = OnceLock::new();
static NEXT_PYTHON_WORKER_ID: AtomicU64 = AtomicU64::new(1);

fn active_python_workers() -> &'static ActivePythonWorkers {
    ACTIVE_PYTHON_WORKERS.get_or_init(|| Mutex::new(HashMap::new()))
}



#[derive(Debug, Deserialize)]
struct TutorRequest {
    #[serde(alias = "instruction")]
    question: String,
    previous_question: Option<String>,
    progress: Option<serde_json::Value>,
    conversation_history: Option<serde_json::Value>,
    web_search_enabled: Option<bool>,
    agent_mode: Option<bool>,
    attached_image: Option<String>,
    attached_file: Option<serde_json::Value>,
    run_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct AgentQueryRequest {
    query: String,
}

#[tauri::command]
async fn run_tutor(app: AppHandle, request: TutorRequest) -> Result<serde_json::Value, String> {
    if std::env::var("BLINKY_USE_NATIVE_AGENT")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false)
    {
        let query = request.question.trim();
        if query.is_empty() {
            return Err("Question is required.".to_string());
        }

        let provider = blinky_agent::providers::create_provider_from_env()
            .map_err(|e| format!("Failed to create AI provider: {e:#}"))?;
        let tools = std::sync::Arc::new(blinky_agent::tools::ToolRegistry::new());
        let agent = blinky_agent::agent::AgentLoop::new(provider, tools);

        let res = agent
            .run(query, 150)
            .await
            .map_err(|e| format!("Agent execution failed: {e:#}"))?;

        let summary = res
            .answer
            .clone()
            .unwrap_or_else(|| "Task completed.".to_string());

        return Ok(serde_json::json!({
            "summary": summary,
            "steps": [
                {
                    "instruction": summary,
                    "completed": res.success
                }
            ],
            "active_app": "Desktop",
            "ocr": [],
            "elapsed_ms": res.elapsed_ms,
            "agent_mode": request.agent_mode.unwrap_or(false),
        }));
    }

    let overlay = app.get_webview_window("overlay");
    let command = app.get_webview_window("command");

    // The overlay contains the AI cursor and must remain visible to screen
    // recorders. Only the private command panel is excluded from capture.
    if let Some(ref w) = command {
        set_window_capture_exclusion(w, true);
    }
    if let Some(ref w) = overlay {
        set_window_capture_exclusion(w, false);
    }

    std::thread::sleep(Duration::from_millis(40));

    let worker_run_id = request.run_id.clone().unwrap_or_else(|| {
        format!("{}-{}", std::process::id(), NEXT_PYTHON_WORKER_ID.fetch_add(1, Ordering::Relaxed))
    });

    let output_res = run_python_worker(
        &app,
        &worker_run_id,
        &request.question,
        request.previous_question.as_deref(),
        request.progress.as_ref(),
        request.conversation_history.as_ref(),
        request.web_search_enabled.unwrap_or(false),
        request.agent_mode.unwrap_or(false),
        request.attached_image.as_deref(),
        request.attached_file.as_ref(),
        command.clone(),
        overlay.clone(),
    );

    if let Some(ref w) = command {
        set_window_capture_exclusion(w, false);
    }
    if let Some(ref w) = overlay {
        set_window_capture_exclusion(w, false);
    }
    let output = output_res?;

    let parsed: serde_json::Value = parse_worker_output(&output)
        .map_err(|err| format!("Python worker returned invalid JSON: {err}. Raw: {output}"))?;

    Ok(parsed)
}

#[tauri::command]
fn cancel_tutor(run_id: String) -> Result<bool, String> {
    let worker = active_python_workers()
        .lock()
        .map_err(|_| "Active Python worker registry is unavailable.".to_string())?
        .get(&run_id)
        .cloned();
    let Some(pid) = worker else {
        return Ok(false);
    };

    #[cfg(target_os = "windows")]
    {
        // The Python worker may have launched cua-driver or another actuator
        // subprocess. Kill the process tree so no detached click loop survives.
        let taskkill = Command::new("taskkill")
            .arg("/PID")
            .arg(pid.to_string())
            .arg("/T")
            .arg("/F")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|error| format!("Failed to stop desktop task process tree: {error}"))?;
        if !taskkill.success() {
            return Err("Windows could not stop the desktop task process tree.".to_string());
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        let status = Command::new("kill")
            .arg("-TERM")
            .arg(pid.to_string())
            .status()
            .map_err(|error| format!("Failed to stop desktop task: {error}"))?;
        if !status.success() {
            return Err("The operating system could not stop the desktop task.".to_string());
        }
    }

    if let Ok(mut workers) = active_python_workers().lock() {
        workers.remove(&run_id);
    }

    Ok(true)
}

#[tauri::command]
async fn run_agent_query(
    app: AppHandle,
    request: AgentQueryRequest,
) -> Result<serde_json::Value, String> {
    websocket::run_agent_query(&app, &request.query).await
}

#[tauri::command]
fn get_secure_transport_info(app: AppHandle) -> Result<serde_json::Value, String> {
    websocket::secure_transport_info(&app).map_err(|error| error.to_string())
}

#[tauri::command]
fn get_mobile_pairing_payload(app: AppHandle) -> Result<serde_json::Value, String> {
    websocket::mobile_pairing_payload(&app).map_err(|error| error.to_string())
}

#[tauri::command]
fn regenerate_remote_token() -> Result<String, String> {
    websocket::regenerate_remote_token().map_err(|error| error.to_string())
}

#[tauri::command]
async fn secure_socket_connect(
    app: AppHandle,
    socket_id: String,
    url: String,
    expected_pin: Option<String>,
) -> Result<(), String> {
    websocket::secure_socket_connect(app, socket_id, url, expected_pin).await
}

#[tauri::command]
async fn secure_socket_send(socket_id: String, kind: String, data: String) -> Result<(), String> {
    websocket::secure_socket_send(socket_id, kind, data).await
}

#[tauri::command]
async fn secure_socket_close(socket_id: String) -> Result<(), String> {
    websocket::secure_socket_close(socket_id).await
}

/// User decision on a staged workflow recipe (saved after a successful agent
/// task). Flips the recipe file's status directly so the Python registry
/// picks it up on the next load: "active" (usable as inspiration) or the
/// file is removed (discarded).
#[tauri::command]
fn confirm_recipe_save(recipe_id: String, save: bool) -> Result<(), String> {
    let root = project_root_from_cwd().map_err(|e| e.to_string())?;
    let recipes_dir = root
        .join(".brain")
        .join("ARTIFACTS")
        .join("recipes");
    let path = recipes_dir.join(format!("{recipe_id}.json"));
    if !path.exists() {
        return Err(format!("Pending recipe not found: {recipe_id}"));
    }

    if !save {
        std::fs::remove_file(&path)
            .map_err(|err| format!("Failed to discard recipe: {err}"))?;
        eprintln!("Recipe {recipe_id} discarded by user");
        return Ok(());
    }

    // Activate: read the staged recipe, mark status=active, successes=1
    let contents = std::fs::read_to_string(&path)
        .map_err(|err| format!("Failed to read pending recipe: {err}"))?;
    let mut recipe: serde_json::Value = serde_json::from_str(&contents)
        .map_err(|err| format!("Failed to parse pending recipe: {err}"))?;
    recipe["status"] = serde_json::Value::String("active".to_string());
    recipe["successes"] = serde_json::Value::Number(serde_json::Number::from(1));
    std::fs::write(&path, serde_json::to_string_pretty(&recipe).unwrap_or_default())
        .map_err(|err| format!("Failed to activate recipe: {err}"))?;
    eprintln!("Recipe {recipe_id} activated by user");
    Ok(())
}

fn project_root_from_cwd() -> Result<std::path::PathBuf, String> {
    let mut dir = std::env::current_dir().map_err(|e| e.to_string())?;
    loop {
        if dir.join("common").join("python").is_dir() {
            return Ok(dir);
        }
        if !dir.pop() {
            return Err("Could not locate project root (no common/python found)".to_string());
        }
    }
}

#[tauri::command]
fn show_overlay(app: AppHandle) -> Result<(), String> {
    if let Some(overlay) = app.get_webview_window("overlay") {
        configure_overlay_passthrough(&overlay);
        overlay.show().map_err(|err| err.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn hide_overlay(app: AppHandle) -> Result<(), String> {
    if let Some(overlay) = app.get_webview_window("overlay") {
        let _ = overlay.emit("blinky://guidance", serde_json::json!({ "steps": [] }));
        overlay.hide().map_err(|err| err.to_string())?;
    }
    Ok(())
}

/// Run a blocking actuator call off the UI thread.
///
/// Tauri executes *synchronous* commands inline, on the thread that dispatched
/// the IPC message — on Windows that is the UI thread — so blocking I/O in one
/// freezes the entire window. The macro emits
/// `let result = $path(...); let kind = (&result).blocking_kind();` with no
/// spawn, so a slow command stalls the event loop: no repaints, no event
/// delivery, and the window reports "not responding".
///
/// That is invisible while the body is sub-millisecond `SendInput`, and becomes
/// a freeze the moment the actuator talks to cua-driver over a pipe. Anything
/// that spawns a process, writes to a pipe, or waits on a condition variable
/// belongs here.
async fn actuator<T, F>(work: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|err| format!("actuator task failed: {err}"))?
}

#[tauri::command]
async fn click_screen_point(x: i32, y: i32) -> Result<(), String> {
    actuator(move || click_screen_point_impl(x, y)).await
}

/// Click the element behind a screen point, preferring the background path.
///
/// `label` is the matched target text; cua-driver uses it, together with the
/// point, to pick the control to invoke.
#[tauri::command]
async fn click_element(x: i32, y: i32, label: String) -> Result<(), String> {
    actuator(move || click_element_impl(x, y, &label)).await
}

#[tauri::command]
async fn scroll_at_point(x: i32, y: i32, direction: String, amount: i32) -> Result<(), String> {
    actuator(move || scroll_at_point_impl(x, y, &direction, amount)).await
}

/// Type into the window behind a screen point, preferring the background path.
///
/// The point is required, not decorative: cua-driver refuses a `type_text` that names
/// no target, and without it the text would go to whichever window holds focus.
#[tauri::command]
async fn type_text(x: i32, y: i32, text: String, press_enter: bool) -> Result<(), String> {
    actuator(move || type_text_impl(x, y, &text, press_enter)).await
}

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("Only http and https links can be opened.".to_string());
    }

    open_url_impl(trimmed)
}

#[tauri::command]
fn open_folder(path: String) -> Result<(), String> {
    let p = path.trim();
    if p.is_empty() {
        return Err("No path provided.".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer.exe")
            .arg(p)
            .spawn()
            .map_err(|err| format!("Failed to open folder in File Explorer: {err}"))?;
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        std::process::Command::new("xdg-open")
            .arg(p)
            .spawn()
            .map_err(|err| format!("Failed to open folder: {err}"))?;
        Ok(())
    }
}

#[tauri::command]
fn get_cursor_position() -> Result<(i32, i32), String> {
    get_cursor_position_impl()
}

#[tauri::command]
fn set_agent_cursor_visibility(visible: bool) -> Result<(), String> {
    set_system_cursor_visibility(!visible);
    Ok(())
}

#[tauri::command]
fn log_debug_message(message: String) {

    use std::fs::OpenOptions;
    use std::io::Write;
    let _ = std::fs::create_dir_all("tmp");
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open("tmp/overlay_debug.log") {
        let _ = writeln!(file, "{}", message);
    }
}

#[tauri::command]
fn show_command_bar(app: AppHandle) -> Result<(), String> {
    show_command_window(&app);
    Ok(())
}

#[tauri::command]
fn resize_command_window(app: AppHandle, height: f64) -> Result<(), String> {
    if let Some(command) = app.get_webview_window("command") {
        let current_size = command
            .inner_size()
            .unwrap_or(tauri::PhysicalSize::new(760, 580));
        let scale_factor = command.scale_factor().unwrap_or(1.0);
        let current_logical_width = current_size.width as f64 / scale_factor;
        let size = tauri::LogicalSize::new(current_logical_width, height);
        let _ = command.set_size(size);
    }
    Ok(())
}

#[tauri::command]
fn resize_and_move_command_window(
    app: AppHandle,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    if let Some(command) = app.get_webview_window("command") {
        let size = tauri::LogicalSize::new(width, height);
        let pos = tauri::LogicalPosition::new(x, y);
        let _ = command.set_size(size);
        let _ = command.set_position(pos);
    }
    Ok(())
}

#[tauri::command]
fn set_command_window_size(app: AppHandle, width: f64, height: f64) -> Result<(), String> {
    if let Some(command) = app.get_webview_window("command") {
        let size = tauri::LogicalSize::new(width, height);
        let _ = command.set_size(size);
        let _ = command.center();
    }
    Ok(())
}

#[tauri::command]
fn open_notebook_window(app: AppHandle) -> Result<(), String> {
    if let Some(notebook) = app.get_webview_window("notebook") {
        let _ = notebook.unminimize();
        let _ = notebook.show();
        let _ = notebook.set_focus();
        Ok(())
    } else {
        Err("Notebook window not found".to_string())
    }
}

#[tauri::command]
fn close_notebook_window(app: AppHandle) -> Result<(), String> {
    if let Some(notebook) = app.get_webview_window("notebook") {
        let _ = notebook.hide();
        Ok(())
    } else {
        Err("Notebook window not found".to_string())
    }
}

#[derive(Serialize, Deserialize)]
struct BlinkySettings {
    provider: String,
    voice_provider: String,
    shortcut: String,
    sarvam_api_key: String,
    assemblyai_api_key: String,
    groq_api_key: String,
    deepseek_api_key: String,
    gemini_api_key: String,
    openrouter_api_key: String,
    nanogpt_api_key: String,
    ollama_model: String,
    ollama_secondary_model: String,
    provider_order: String,
    custom_url: String,
    custom_model: String,
    custom_api_key: String,
}

#[tauri::command]
async fn get_settings(app: AppHandle) -> Result<BlinkySettings, String> {
    let root = project_root(&app)?;
    let env_vars = read_env_file(&root);

    let mut provider = "groq".to_string();
    let mut voice_provider = "assemblyai".to_string();
    let mut shortcut = "Enter".to_string();
    let mut sarvam_api_key = "".to_string();
    let mut assemblyai_api_key = "".to_string();
    let mut groq_api_key = "".to_string();
    let mut deepseek_api_key = "".to_string();
    let mut gemini_api_key = "".to_string();
    let mut openrouter_api_key = "".to_string();
    let mut nanogpt_api_key = "".to_string();
    let mut ollama_model = "".to_string();
    let mut ollama_secondary_model = "".to_string();
    let mut provider_order = "".to_string();
    let mut custom_url = "".to_string();
    let mut custom_model = "".to_string();
    let mut custom_api_key = "".to_string();

    for (key, val) in env_vars {
        if key == "BLINKY_AI_PROVIDER" {
            provider = val.to_lowercase();
        } else if key == "BLINKY_VOICE_PROVIDER" {
            voice_provider = val.to_lowercase();
        } else if key == "BLINKY_SHORTCUT" {
            shortcut = val;
        } else if key == "SARVAM_API_KEY" {
            sarvam_api_key = val;
        } else if key == "ASSEMBLY_AI_API_KEY" || key == "ASSEMBLYAI_API_KEY" {
            assemblyai_api_key = val;
        } else if key == "GROQ_API_KEY" {
            groq_api_key = val;
        } else if key == "DEEPSEEK_API_KEY" {
            deepseek_api_key = val;
        } else if key == "GEMINI_API_KEY" {
            gemini_api_key = val;
        } else if key == "GOOGLE_API_KEY" && gemini_api_key.is_empty() {
            gemini_api_key = val;
        } else if key == "OPENROUTER_API_KEY" {
            openrouter_api_key = val;
        } else if key == "NANOGPT_API_KEY" {
            nanogpt_api_key = val;
        } else if key == "BLINKY_OLLAMA_MODEL" {
            ollama_model = val;
        } else if key == "BLINKY_OLLAMA_SECONDARY_MODEL" {
            ollama_secondary_model = val;
        } else if key == "BLINKY_PROVIDER_ORDER" {
            provider_order = val.to_lowercase();
        } else if key == "BLINKY_CUSTOM_URL" {
            custom_url = val;
        } else if key == "BLINKY_CUSTOM_MODEL" {
            custom_model = val;
        } else if key == "CUSTOM_API_KEY" {
            custom_api_key = val;
        }
    }

    Ok(BlinkySettings {
        provider,
        voice_provider,
        shortcut,
        sarvam_api_key,
        assemblyai_api_key,
        groq_api_key,
        deepseek_api_key,
        gemini_api_key,
        openrouter_api_key,
        nanogpt_api_key,
        ollama_model,
        ollama_secondary_model,
        provider_order,
        custom_url,
        custom_model,
        custom_api_key,
    })
}

#[tauri::command]
async fn save_settings(
    app: AppHandle,
    provider: String,
    shortcut: String,
    sarvam_api_key: String,
    assemblyai_api_key: Option<String>,
    voice_provider: Option<String>,
    groq_api_key: String,
    deepseek_api_key: String,
    gemini_api_key: Option<String>,
    openrouter_api_key: Option<String>,
    nanogpt_api_key: Option<String>,
    ollama_model: Option<String>,
    ollama_secondary_model: Option<String>,
    provider_order: Option<String>,
    custom_url: String,
    custom_model: String,
    custom_api_key: String,
) -> Result<(), String> {
    let root = project_root(&app)?;
    let aai_key = assemblyai_api_key.unwrap_or_default();
    let v_provider = voice_provider.unwrap_or_else(|| "assemblyai".to_string());

    let mut updates: Vec<(&str, &str)> = vec![
        ("BLINKY_AI_PROVIDER", &provider),
        ("BLINKY_VOICE_PROVIDER", &v_provider),
        ("BLINKY_SHORTCUT", &shortcut),
        ("SARVAM_API_KEY", &sarvam_api_key),
        ("GROQ_API_KEY", &groq_api_key),
        ("DEEPSEEK_API_KEY", &deepseek_api_key),
        ("BLINKY_CUSTOM_URL", &custom_url),
        ("BLINKY_CUSTOM_MODEL", &custom_model),
        ("CUSTOM_API_KEY", &custom_api_key),
    ];

    updates.push(("ASSEMBLYAI_API_KEY", &aai_key));
    updates.push(("ASSEMBLY_AI_API_KEY", &aai_key));
    if let Some(ref gk) = gemini_api_key {
        updates.push(("GEMINI_API_KEY", gk));
    }
    if let Some(ref ok) = openrouter_api_key {
        updates.push(("OPENROUTER_API_KEY", ok));
    }
    if let Some(ref nk) = nanogpt_api_key {
        updates.push(("NANOGPT_API_KEY", nk));
    }
    if let Some(ref om) = ollama_model {
        updates.push(("BLINKY_OLLAMA_MODEL", om));
    }
    if let Some(ref osm) = ollama_secondary_model {
        updates.push(("BLINKY_OLLAMA_SECONDARY_MODEL", osm));
    }
    if let Some(ref po) = provider_order {
        updates.push(("BLINKY_PROVIDER_ORDER", po));
    }

    oauth::upsert_env_vars(&root, &updates)?;

    Ok(())
}

#[tauri::command]
async fn start_oauth_pkce(app: AppHandle, provider: String) -> Result<oauth::OAuthResult, String> {
    let root = project_root(&app)?;
    oauth::start_oauth_flow(&app, &root, &provider).await
}

#[tauri::command]
async fn sign_out_oauth(app: AppHandle, provider: String) -> Result<(), String> {
    let root = project_root(&app)?;
    oauth::sign_out_oauth_provider(&app, &root, &provider).await
}

#[tauri::command]
async fn detect_local_ollama() -> Result<oauth::OllamaDetectionResult, String> {
    Ok(oauth::detect_local_ollama().await)
}

#[tauri::command]
async fn pull_ollama_model(model: String) -> Result<String, String> {
    oauth::pull_ollama_model(model).await
}

#[tauri::command]
async fn open_api_key_guide(section: Option<String>) -> Result<(), String> {
    oauth::open_local_guide(section.as_deref()).await
}

#[allow(dead_code)]
fn get_active_shortcut_from_env(app: &AppHandle) -> String {
    if let Ok(root) = project_root(app) {
        let env_vars = read_env_file(&root);
        for (key, val) in env_vars {
            if key == "BLINKY_SHORTCUT" {
                return val;
            }
        }
    }
    "Enter".to_string()
}

fn run_python_worker(
    app: &AppHandle,
    worker_run_id: &str,
    question: &str,
    previous_question: Option<&str>,
    progress: Option<&serde_json::Value>,
    conversation_history: Option<&serde_json::Value>,
    web_search_enabled: bool,
    agent_mode: bool,
    attached_image: Option<&str>,
    attached_file: Option<&serde_json::Value>,
    command_window: Option<WebviewWindow>,
    overlay_window: Option<WebviewWindow>,
) -> Result<String, String> {
    let root = project_root(app)?;
    let script = root.join("common").join("python").join("main.py");
    let python = python_executable(&root);
    let env_file_vars = read_env_file(&root);

    let mut child = Command::new(python)
        .arg(script)
        .current_dir(&root)
        .env("PYTHONWARNINGS", "ignore")
        .envs(env_file_vars)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|err| format!("Failed to start Python worker: {err}"))?;
    let pid = child.id();
    active_python_workers()
        .lock()
        .map_err(|_| "Active Python worker registry is unavailable.".to_string())?
        .insert(worker_run_id.to_string(), pid);

    let mut command_rect = serde_json::Value::Null;
    if let Some(ref w) = command_window {
        if let (Ok(pos), Ok(size)) = (w.outer_position(), w.outer_size()) {
            command_rect = serde_json::json!({
                "x": pos.x,
                "y": pos.y,
                "width": size.width,
                "height": size.height,
            });
        }
    }

    let payload = serde_json::json!({
        "question": question,
        "previous_question": previous_question,
        "progress": progress.unwrap_or(&serde_json::Value::Null),
        "conversation_history": conversation_history.unwrap_or(&serde_json::Value::Null),
        "web_search_enabled": web_search_enabled,
        "agent_mode": agent_mode,
        "attached_image": attached_image.unwrap_or(""),
        "attached_file": attached_file.unwrap_or(&serde_json::Value::Null),
        "ignored_rects": if command_rect.is_null() { vec![] } else { vec![command_rect] },
    });

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(payload.to_string().as_bytes())
            .map_err(|err| format!("Failed to write to Python worker: {err}"))?;
    }

    let child_stdout = child
        .stdout
        .take()
        .ok_or("Failed to open Python worker stdout")?;
    let mut reader = BufReader::new(child_stdout);
    let mut stdout_accumulated = String::new();
    let mut line = String::new();
    let mut restored = false;

    while reader.read_line(&mut line).unwrap_or(0) > 0 {
        let trimmed = line.trim();
        if trimmed == "__BLINKY_CAPTURED__" {
            if !restored {
                if let Some(ref w) = command_window {
                    set_window_capture_exclusion(w, false);
                }
                restored = true;
            }
        } else {
            let streamed = serde_json::Deserializer::from_str(trimmed)
                .into_iter::<serde_json::Value>()
                .collect::<Result<Vec<_>, _>>();
            if let Ok(values) = streamed {
                if !values.is_empty() {
                    for parsed in values {
                        if parsed.get("type").and_then(|value| value.as_str()) == Some("status") {
                            if parsed.get("phase").and_then(|value| value.as_str())
                                == Some("cursor_action")
                            {
                                handle_worker_cursor_action(overlay_window.as_ref(), &parsed);
                            } else if let Some(ref w) = command_window {
                                let _ = w.emit("blinky://tutor-status", parsed.clone());
                            }
                        } else if parsed.get("type").and_then(|value| value.as_str()) == Some("chunk") {
                            if let Some(ref w) = command_window {
                                let _ = w.emit("blinky://tutor-chunk", parsed.clone());
                            }
                        } else if matches!(
                            parsed.get("status").and_then(|value| value.as_str()),
                            Some("action" | "done")
                        ) {
                            // Older Python workers send cursor updates as adjacent JSON
                            // objects instead of the newer status/phase envelope.
                            handle_worker_cursor_action(overlay_window.as_ref(), &parsed);
                        } else {
                            stdout_accumulated.push_str(&parsed.to_string());
                            stdout_accumulated.push('\n');
                        }
                    }
                    line.clear();
                    continue;
                }
            }

            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(trimmed) {
                if let Some(msg_type) = parsed.get("type").and_then(|value| value.as_str()) {
                    if msg_type == "status" {
                        if parsed.get("phase").and_then(|value| value.as_str())
                            == Some("cursor_action")
                        {
                            handle_worker_cursor_action(overlay_window.as_ref(), &parsed);
                        } else if let Some(ref w) = command_window {
                            let _ = w.emit("blinky://tutor-status", parsed.clone());
                        }
                    } else if msg_type == "chunk" {
                        if let Some(ref w) = command_window {
                            let _ = w.emit("blinky://tutor-chunk", parsed.clone());
                        }
                    }
                }
            }
            stdout_accumulated.push_str(&line);
        }
        line.clear();
    }

    let stderr_reader = child.stderr.take().map(BufReader::new);
    let status = child
        .wait()
        .map_err(|err| format!("Failed to wait for python worker: {err}"))?;
    if let Ok(mut workers) = active_python_workers().lock() {
        workers.remove(worker_run_id);
    }

    if !status.success() {
        let mut stderr_str = String::new();
        if let Some(mut r) = stderr_reader {
            let _ = std::io::Read::read_to_string(&mut r, &mut stderr_str);
        }
        if let Some(error) = parse_worker_error(&stdout_accumulated) {
            return Err(error);
        }
        return Err(format!("Python worker exited with {status}: {stderr_str}"));
    }

    Ok(stdout_accumulated)
}

/// Route cursor bridge status frames to Blinky's overlay without adding them
/// to the Python worker's single-JSON result payload.
fn handle_worker_cursor_action(overlay: Option<&WebviewWindow>, parsed: &serde_json::Value) {
    let Some(overlay) = overlay else { return };
    let Some(data) = parsed.get("data") else { return };
    match data.get("type").and_then(|value| value.as_str()) {
        Some("done") => {
            let _ = overlay.emit("blinky://agent-cursor-done", serde_json::json!({}));
        }
        Some("point") => {
            let (Some(x), Some(y)) = (
                data.get("x").and_then(|value| value.as_i64()),
                data.get("y").and_then(|value| value.as_i64()),
            ) else {
                return;
            };
            let label = data
                .get("label")
                .and_then(|value| value.as_str())
                .unwrap_or("target");
            configure_overlay_passthrough(overlay);
            let _ = overlay.show();
            let _ = overlay.emit(
                "blinky://agent-cursor-move",
                serde_json::json!({
                    "x": x,
                    "y": y,
                    "instruction": format!("Here is {label}"),
                }),
            );
        }
        _ => {}
    }
}

/// Parse a JSON stream from the Python worker and return its final result.
/// Cursor-action frames are transport events, not the task's answer.
fn parse_worker_output(output: &str) -> Result<serde_json::Value, serde_json::Error> {
    let mut last_result = None;
    for value in serde_json::Deserializer::from_str(output).into_iter::<serde_json::Value>() {
        let value = value?;
        if matches!(
            value.get("status").and_then(|status| status.as_str()),
            Some("action" | "done")
        ) || (value.get("type").and_then(|kind| kind.as_str()) == Some("status")
            && value.get("phase").and_then(|phase| phase.as_str()) == Some("cursor_action"))
        {
            continue;
        }
        last_result = Some(value);
    }
    last_result.ok_or_else(|| {
        serde_json::Error::io(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "worker output contained no result JSON",
        ))
    })
}

fn ensure_env_file(root: &Path) {
    let env_path = root.join(".env");
    if !env_path.exists() {
        let example_path = root.join("common").join(".envexample");
        if example_path.exists() {
            let _ = std::fs::copy(&example_path, &env_path);
        } else {
            let _ = std::fs::write(
                &env_path,
                b"BLINKY_AI_PROVIDER=groq\nBLINKY_SHORTCUT=Space\n",
            );
        }
    }
}

fn read_env_file(root: &PathBuf) -> Vec<(String, String)> {
    ensure_env_file(root);
    let env_path = root.join(".env");
    let mut map: std::collections::HashMap<String, String> = std::collections::HashMap::new();

    // 1. Load base .env values once at startup
    if let Ok(contents) = std::fs::read_to_string(env_path) {
        for line in contents.lines() {
            if let Some((k, v)) = parse_env_line(line) {
                map.insert(k, v);
            }
        }
    }

    // 2. Overlay persistent settings from blinky_settings.json (if present)
    let json_path = root.join("blinky_settings.json");
    if json_path.exists() {
        if let Ok(contents) = std::fs::read_to_string(json_path) {
            if let Ok(json_map) = serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&contents) {
                for (k, v) in json_map {
                    if let Some(val_str) = v.as_str() {
                        map.insert(k, val_str.to_string());
                    }
                }
            }
        }
    }

    // 3. Export to std::env for current process
    for (k, v) in &map {
        std::env::set_var(k, v);
    }

    map.into_iter().collect()
}

fn parse_env_line(line: &str) -> Option<(String, String)> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }

    let (key, value) = line.split_once('=')?;
    let key = key.trim();
    if key.is_empty() {
        return None;
    }

    Some((key.to_string(), trim_env_value(value)))
}

fn trim_env_value(value: &str) -> String {
    let value = value.trim();
    if value.len() >= 2 {
        let first = value.as_bytes()[0];
        let last = value.as_bytes()[value.len() - 1];
        if (first == b'"' && last == b'"') || (first == b'\'' && last == b'\'') {
            return value[1..value.len() - 1].to_string();
        }
    }
    value.to_string()
}

fn parse_worker_error(stdout: &str) -> Option<String> {
    let parsed: serde_json::Value = serde_json::from_str(stdout.trim()).ok()?;
    parsed
        .get("error")
        .and_then(|error| error.as_str())
        .map(|error| error.to_string())
}

fn project_root(app: &AppHandle) -> Result<PathBuf, String> {
    // Walk up from CWD to find the project root (directory containing common/python/)
    if let Ok(cwd) = std::env::current_dir() {
        let mut dir = Some(cwd.as_path());
        while let Some(path) = dir {
            if path.join("common").join("python").is_dir() {
                return Ok(path.to_path_buf());
            }
            dir = path.parent();
        }
    }

    // Also try from the executable path (useful in bundled/tests)
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            let mut dir = Some(exe_dir);
            while let Some(path) = dir {
                if path.join("common").join("python").is_dir() {
                    return Ok(path.to_path_buf());
                }
                dir = path.parent();
            }
        }
    }

    app.path()
        .resource_dir()
        .map_err(|err| format!("Cannot locate app resource directory: {err}"))
}

fn python_executable(root: &Path) -> PathBuf {
    let mut candidates = vec![root.join("python_runtime").join("Python313"), root.join(".venv")];

    if let Ok(cwd) = std::env::current_dir() {
        let mut dir = Some(cwd.as_path());
        while let Some(path) = dir {
            candidates.push(path.join(".venv"));
            dir = path.parent();
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            let mut dir = Some(exe_dir);
            while let Some(path) = dir {
                candidates.push(path.join(".venv"));
                dir = path.parent();
            }
        }
    }

    for venv in candidates {
        let bin_path = venv.join("bin").join("python");
        let scripts_path = venv.join("Scripts").join("python.exe");
        let direct_path = venv.join("python.exe");
        if bin_path.exists() {
            return bin_path;
        }
        if scripts_path.exists() {
            return scripts_path;
        }
        if direct_path.exists() {
            return direct_path;
        }
    }

    #[cfg(target_os = "windows")]
    {
        PathBuf::from("py")
    }
    #[cfg(not(target_os = "windows"))]
    {
        PathBuf::from("python3")
    }
}

fn start_ui_observer(app: &AppHandle) {
    if std::env::var("BLINKY_DISABLE_UI_OBSERVER")
        .map(|value| value == "1" || value.eq_ignore_ascii_case("true"))
        .unwrap_or(false)
    {
        return;
    }

    let root = match project_root(app) {
        Ok(root) => root,
        Err(err) => {
            eprintln!("Warning: UI observer skipped because project root was not found: {err}");
            return;
        }
    };
    let script = root.join("common").join("python").join("ui_observer.py");
    if !script.exists() {
        eprintln!(
            "Warning: UI observer script was not found: {}",
            script.display()
        );
        return;
    }

    let mut command = Command::new(python_executable(&root));
    command
        .arg(script)
        .arg("--parent-pid")
        .arg(std::process::id().to_string())
        .current_dir(&root)
        .env("PYTHONWARNINGS", "ignore")
        .envs(read_env_file(&root))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(target_os = "windows")]
    {
        command.creation_flags(0x08000000);
    }

    if let Err(err) = command.spawn() {
        eprintln!("Warning: Failed to start UI observer: {err}");
    }
}

// Spawns the Node.js WhatsApp backend server in the background
fn start_whatsapp_backend(app: &AppHandle) {
    if std::env::var("BLINKY_DISABLE_WHATSAPP")
        .map(|value| value == "1" || value.eq_ignore_ascii_case("true"))
        .unwrap_or(false)
    {
        return;
    }

    let root = match project_root(app) {
        Ok(root) => root,
        Err(err) => {
            eprintln!("Warning: WhatsApp backend skipped because project root was not found: {err}");
            return;
        }
    };
    let script = root.join("common").join("whatsapp_backend").join("server.js");
    if !script.exists() {
        eprintln!(
            "Warning: WhatsApp backend server.js was not found: {}",
            script.display()
        );
        return;
    }

    let mut command = Command::new("node");
    command
        .arg(&script)
        .current_dir(&root)
        .envs(read_env_file(&root))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(target_os = "windows")]
    {
        command.creation_flags(0x08000000);
    }

    match command.spawn() {
        Ok(_) => {
            eprintln!("WhatsApp backend server started successfully via Node");
        }
        Err(e) => {
            eprintln!("Warning: Failed to start WhatsApp backend via Node: {e}. Trying Bun...");
            let mut command_bun = Command::new("bun");
            command_bun
                .arg("run")
                .arg(&script)
                .current_dir(&root)
                .envs(read_env_file(&root))
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());

            #[cfg(target_os = "windows")]
            {
                command_bun.creation_flags(0x08000000);
            }

            if let Err(err) = command_bun.spawn() {
                eprintln!("Warning: Failed to start WhatsApp backend via Bun: {err}");
            } else {
                eprintln!("WhatsApp backend server started successfully via Bun");
            }
        }
    }
}

#[allow(dead_code)]
fn start_blinky_daemon(_app: &AppHandle) {
    #[cfg(target_os = "linux")]
    {
        let app_handle = _app.clone();
        std::thread::spawn(move || {
            let runtime = std::env::var("XDG_RUNTIME_DIR")
                .unwrap_or_else(|_| format!("/run/user/1000"));
            let sock_path = std::path::PathBuf::from(runtime).join("blinky-daemon.sock");
            if !sock_path.exists() {
                if let Ok(root) = project_root(&app_handle) {
                    let bin = root.join("target").join("debug").join("blinky-daemon");
                    if bin.exists() {
                        let _ = std::process::Command::new(bin)
                            .stdin(std::process::Stdio::null())
                            .stdout(std::process::Stdio::null())
                            .stderr(std::process::Stdio::null())
                            .spawn();
                    }
                }
            }
        });
    }
}

#[allow(dead_code)]
fn start_ydotoold() {
    #[cfg(target_os = "linux")]
    std::thread::spawn(|| {
        match std::process::Command::new("ydotoold")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
        {
            Ok(_) => eprintln!("ydotoold auto-started"),
            Err(_) => {}
        }
    });
}

struct WakeWordState {
    stdin: std::sync::Mutex<Option<std::process::ChildStdin>>,
}

#[tauri::command]
fn pause_wake_word(state: tauri::State<'_, WakeWordState>) -> Result<(), String> {
    if let Ok(mut lock) = state.stdin.lock() {
        if let Some(stdin) = lock.as_mut() {
            let _ = stdin.write_all(b"PAUSE\n");
            let _ = stdin.flush();
        }
    }
    Ok(())
}

#[tauri::command]
fn resume_wake_word(state: tauri::State<'_, WakeWordState>) -> Result<(), String> {
    if let Ok(mut lock) = state.stdin.lock() {
        if let Some(stdin) = lock.as_mut() {
            let _ = stdin.write_all(b"RESUME\n");
            let _ = stdin.flush();
        }
    }
    Ok(())
}

fn start_wake_word_detector(app: &AppHandle) {
    let state = WakeWordState {
        stdin: std::sync::Mutex::new(None),
    };
    app.manage(state);

    let root = match project_root(app) {
        Ok(root) => root,
        Err(err) => {
            eprintln!("Warning: Wake word detector skipped because project root was not found: {err}");
            return;
        }
    };
    let script_candidates = [
        root.join("python").join("wake_word.py"),
        root.join("common").join("python").join("wake_word.py"),
    ];
    let script = script_candidates
        .into_iter()
        .find(|path| path.exists())
        .unwrap_or_else(|| root.join("python").join("wake_word.py"));
    if !script.exists() {
        eprintln!(
            "Warning: Wake word script was not found: {}",
            script.display()
        );
        return;
    }

    let model_candidates = [
        root.join("python").join("hey_blinky.onnx"),
        root.join("common").join("python").join("hey_blinky.onnx"),
    ];
    let model_path = model_candidates
        .into_iter()
        .find(|path| path.exists())
        .unwrap_or_else(|| root.join("python").join("hey_blinky.onnx"));

    let mut command = Command::new(python_executable(&root));
    command
        .arg(script)
        .arg("--model")
        .arg(model_path)
        .current_dir(&root)
        .env("PYTHONWARNINGS", "ignore")
        .envs(read_env_file(&root))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());

    #[cfg(target_os = "windows")]
    {
        command.creation_flags(0x08000000);
    }

    match command.spawn() {
        Ok(mut child) => {
            if let Some(stdin) = child.stdin.take() {
                if let Some(state) = app.try_state::<WakeWordState>() {
                    if let Ok(mut lock) = state.stdin.lock() {
                        *lock = Some(stdin);
                    }
                }
            }
            let stdout = child.stdout.take().expect("Failed to open stdout");
            let app_handle = app.clone();
            
            thread::spawn(move || {
                let reader = BufReader::new(stdout);
                for line in reader.lines() {
                    match line {
                        Ok(text) => {
                            if text.trim() == "WAKE_WORD_DETECTED" {
                                if let Some(command_window) = app_handle.get_webview_window("command") {
                                    let _ = command_window.emit("blinky://wake-word-detected", ());
                                }
                            }
                        }
                        Err(e) => {
                            eprintln!("Error reading wake word detector output: {}", e);
                            break;
                        }
                    }
                }
                let _ = child.wait();
            });
        }
        Err(err) => {
            eprintln!("Warning: Failed to start wake word detector: {err}");
        }
    }
}

pub fn run() {
    #[cfg(target_os = "windows")]
    if !acquire_single_instance() {
        eprintln!("Blinky is already running; ignoring the duplicate launch.");
        return;
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            run_tutor,
            cancel_tutor,
            open_folder,
            run_agent_query,
            get_secure_transport_info,
            get_mobile_pairing_payload,
            regenerate_remote_token,
            secure_socket_connect,
            secure_socket_send,
            secure_socket_close,
            show_overlay,
            hide_overlay,
            click_screen_point,
            click_element,
            scroll_at_point,
            type_text,
            open_url,
            show_command_bar,
            resize_command_window,
            resize_and_move_command_window,
            set_command_window_size,
            get_settings,
            save_settings,
            start_oauth_pkce,
            sign_out_oauth,
            detect_local_ollama,
            pull_ollama_model,
            open_api_key_guide,
            log_debug_message,
            pause_wake_word,
            resume_wake_word,
            confirm_recipe_save,
            set_agent_cursor_visibility,
            get_cursor_position,
            open_notebook_window,
            close_notebook_window
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show_command" => show_command_window(app),
            "quit" => {
                set_system_cursor_visibility(true);
                app.exit(0);
            }
            _ => {}
        })

        .setup(|app| {
            register_exit_cursor_restorer();
            setup_tray(app)?;
            start_ui_observer(app.handle());

            start_whatsapp_backend(app.handle());
            start_wake_word_detector(app.handle());

            #[cfg(target_os = "linux")]
            {
                start_ydotoold();
                start_blinky_daemon(app.handle());
            }

            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                websocket::start_websocket_server(app_handle).await;
            });

            #[cfg(target_os = "windows")]
            if let Some(overlay) = app.get_webview_window("overlay") {
                configure_overlay_passthrough(&overlay);
                let _ = overlay.emit("blinky://guidance", serde_json::json!({ "steps": [] }));
            }

            if std::env::var("BLINKY_BACKGROUND_SERVER").ok().as_deref() != Some("1") {
                if let Some(command) = app.get_webview_window("command") {
                    let _ = command.show();
                    let _ = command.set_focus();
                }
            }

            let app_handle = app.handle().clone();
            start_global_click_listener(app_handle.clone());

            // Register Ctrl+Shift+Enter and Ctrl+Shift+Space for toggling / hiding the command window
            for code in [Code::Enter, Code::Space] {
                let shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), code);
                let app_handle = app_handle.clone();
                if let Err(err) =
                    app.global_shortcut()
                        .on_shortcut(shortcut, move |_app, _shortcut, event| {
                            if event.state() == ShortcutState::Pressed {
                                toggle_command_window(&app_handle);
                            }
                        })
                {
                    eprintln!("Failed to register command window shortcut {code:?}: {err}");
                }
            }

            // Register global push-to-talk voice recording shortcuts (Ctrl+Space and Win+Space)
            for (mods, name) in [
                (Modifiers::CONTROL, "Ctrl+Space"),
                (Modifiers::SUPER, "Win+Space"),
            ] {
                let shortcut = Shortcut::new(Some(mods), Code::Space);
                let ptt_handle = app_handle.clone();
                if let Err(err) = app
                    .global_shortcut()
                    .on_shortcut(shortcut, move |_app, _shortcut, event| {
                        if let Some(command) = ptt_handle.get_webview_window("command") {
                            if event.state() == ShortcutState::Pressed {
                                let _ = command.show();
                                let _ = command.set_focus();
                                let _ = command.emit("blinky://push-to-talk", true);
                            } else if event.state() == ShortcutState::Released {
                                let _ = command.emit("blinky://push-to-talk", false);
                            }
                        }
                    })
                {
                    // Win+Space is reserved by Windows OS for keyboard layout switching; Ctrl+Space acts as primary
                    if mods != Modifiers::SUPER {
                        eprintln!("Failed to register {name} push-to-talk shortcut: {err}");
                    }
                }
            }

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("failed to run Blinky");
}

#[cfg(target_os = "windows")]
fn acquire_single_instance() -> bool {
    use std::sync::OnceLock;
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::CreateMutexW;

    static INSTANCE_MUTEX: OnceLock<isize> = OnceLock::new();
    let name: Vec<u16> = "Local\\Blinky.Desktop.SingleInstance"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();

    unsafe {
        let handle = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
        if handle.is_null() {
            // Let Blinky run if Windows cannot create the guard.
            return true;
        }

        let already_running = GetLastError() == ERROR_ALREADY_EXISTS;
        let _ = INSTANCE_MUTEX.set(handle as isize);
        !already_running
    }
}

fn setup_tray(app: &mut tauri::App) -> tauri::Result<()> {
    let show_command = MenuItem::with_id(app, "show_command", "Open", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Exit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_command, &quit])?;

    let mut tray = TrayIconBuilder::with_id("blinky")
        .tooltip("Blinky")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                show_command_window(app);
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        tray = tray.icon(icon);
    }

    match tray.build(app) {
        Ok(_) => {}
        Err(err) => {
            eprintln!("Warning: Failed to setup system tray (might be unsupported/restricted in this DE): {err}");
        }
    }
    Ok(())
}

fn toggle_command_window(app: &AppHandle) {
    if let Some(command) = app.get_webview_window("command") {
        let is_visible = command.is_visible().unwrap_or(false);
        if is_visible {
            let _ = command.hide();
        } else {
            let _ = command.emit("blinky://open-command", ());
            let _ = command.unminimize();
            let _ = command.show();
            let _ = command.set_focus();
        }
    }
}

fn show_command_window(app: &AppHandle) {
    if let Some(command) = app.get_webview_window("command") {
        let _ = command.emit("blinky://open-command", ());
        let _ = command.unminimize();
        let _ = command.show();
        let _ = command.set_focus();
    }
}

#[cfg(test)]
mod tests {
    use super::{parse_env_line, parse_worker_error, parse_worker_output};

    #[test]
    fn parses_task_result_after_adjacent_cursor_action_frames() {
        let stdout = r#"{"status":"action","data":{"type":"point","x":1279,"y":35,"label":"Search"}} {"status":"action","data":{"type":"done"}} {"summary":"Searched Store","success":true}"#;

        assert_eq!(
            parse_worker_output(stdout).unwrap(),
            serde_json::json!({"summary":"Searched Store","success":true})
        );
    }

    #[test]
    fn accepts_single_json_task_result() {
        let stdout = r#"{"summary":"done","success":true}"#;
        assert_eq!(
            parse_worker_output(stdout).unwrap(),
            serde_json::json!({"summary":"done","success":true})
        );
    }

    #[test]
    fn parses_worker_json_error_from_stdout() {
        let stdout = r#"{"error":"Ollama is not running","steps":[],"warnings":[]}"#;

        assert_eq!(
            parse_worker_error(stdout),
            Some("Ollama is not running".to_string())
        );
    }

    #[test]
    fn ignores_non_json_worker_stdout() {
        assert_eq!(parse_worker_error("not json"), None);
    }

    #[test]
    fn parses_env_line_with_quoted_value() {
        assert_eq!(
            parse_env_line(r#"BLINKY_GROQ_MODEL="llama-3.3-70b-versatile""#),
            Some((
                "BLINKY_GROQ_MODEL".to_string(),
                "llama-3.3-70b-versatile".to_string()
            ))
        );
    }
}
