use axum::{response::Html, routing::get, Router};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    OnceLock,
};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::platform::open_url_impl;

const API_KEY_GUIDE_HTML: &str = include_str!("../../frontend/public/api-key-guide.html");

static GUIDE_PORT: OnceLock<u16> = OnceLock::new();
static OAUTH_GENERATION: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OAuthResult {
    pub ok: bool,
    pub provider: String,
    pub key_preview: String,
    pub message: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OllamaDetectionResult {
    pub available: bool,
    pub base_url: String,
    pub models: Vec<String>,
    pub system_ram_gb: f64,
}

pub fn generate_code_verifier() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("Failed to generate PKCE verifier: {e}"))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

pub fn code_challenge_s256(verifier: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(verifier.as_bytes());
    let digest = hasher.finalize();
    URL_SAFE_NO_PAD.encode(digest)
}

pub fn generate_state() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| format!("Failed to generate OAuth state: {e}"))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

pub fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
        } else if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
            out.push(bytes[i]);
            i += 1;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

pub fn parse_query_params(target: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let query = match target.split_once('?') {
        Some((_, q)) => q,
        None => return map,
    };
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = match pair.split_once('=') {
            Some((k, v)) => (percent_decode(k), percent_decode(v)),
            None => (percent_decode(pair), String::new()),
        };
        map.insert(k, v);
    }
    map
}

fn mask_key_preview(key: &str) -> String {
    let trimmed = key.trim();
    if trimmed.len() <= 10 {
        return "••••••••".to_string();
    }
    format!("{}••••{}", &trimmed[..6], &trimmed[trimmed.len() - 4..])
}

fn render_callback_html(success: bool, title: &str, body: &str) -> String {
    let accent = if success { "#4ade80" } else { "#f87171" };
    let badge = if success { "Connected" } else { "Auth Failed" };
    format!(
        r#"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>{title}</title>
<style>
  body {{
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #0b0d14;
    color: #f1f5f9;
  }}
  .card {{
    max-width: 440px;
    background: #131724;
    border: 1px solid rgba(255,255,255,0.1);
    border-radius: 16px;
    padding: 28px;
    text-align: center;
    box-shadow: 0 20px 50px rgba(0,0,0,0.45);
  }}
  .pill {{
    display: inline-block;
    padding: 4px 12px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    color: {accent};
    background: rgba(255,255,255,0.06);
    margin-bottom: 12px;
  }}
  h1 {{ margin: 0 0 8px; font-size: 22px; }}
  p {{ margin: 0; color: #94a3b8; font-size: 14px; line-height: 1.5; }}
</style>
</head>
<body>
  <div class="card">
    <div class="pill">{badge}</div>
    <h1>{title}</h1>
    <p>{body}</p>
  </div>
  <script>
    if ({success_js}) {{
      setTimeout(function() {{ try {{ window.close(); }} catch (e) {{}} }}, 1800);
    }}
  </script>
</body>
</html>"#,
        title = title,
        body = body,
        accent = accent,
        badge = badge,
        success_js = if success { "true" } else { "false" }
    )
}

async fn write_http_response(
    stream: &mut tokio::net::TcpStream,
    status: &str,
    content_type: &str,
    body: &str,
) {
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes()).await;
    let _ = stream.flush().await;
}

pub fn build_authorize_url(
    provider: &str,
    callback_url: &str,
    code_challenge: &str,
    state: &str,
) -> Result<String, String> {
    let prov = provider.trim().to_lowercase();
    match prov.as_str() {
        "openrouter" => Ok(format!(
            "https://openrouter.ai/auth?callback_url={}&code_challenge={}&code_challenge_method=S256&state={}&key_label={}",
            percent_encode(callback_url),
            percent_encode(code_challenge),
            percent_encode(state),
            percent_encode("Blinky Desktop")
        )),
        "nanogpt" => Ok(format!(
            "https://nano-gpt.com/auth?callback_url={}&code_challenge={}&code_challenge_method=S256&scope={}&state={}&client_name={}",
            percent_encode(callback_url),
            percent_encode(code_challenge),
            percent_encode("api.use models.read"),
            percent_encode(state),
            percent_encode("Blinky")
        )),
        _ => Err(format!("Unsupported OAuth PKCE provider: {provider}")),
    }
}

pub fn upsert_env_vars(root: &Path, updates: &[(&str, &str)]) -> Result<(), String> {
    // 1. Update in-memory process environment variables instantly
    for (key, val) in updates {
        std::env::set_var(key, val);
    }

    // 2. Read existing settings JSON or start empty
    let json_path = root.join("blinky_settings.json");
    let mut map: serde_json::Map<String, serde_json::Value> = if json_path.exists() {
        std::fs::read_to_string(&json_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    } else {
        serde_json::Map::new()
    };

    // 3. Update settings keys
    for (key, val) in updates {
        map.insert(key.to_string(), serde_json::Value::String(val.to_string()));
    }

    // 4. Write to blinky_settings.json (avoids triggering Vite .env watcher)
    if let Ok(contents) = serde_json::to_string_pretty(&map) {
        let _ = std::fs::write(&json_path, contents);
    }

    Ok(())
}

pub async fn start_oauth_flow(
    app: &AppHandle,
    root: &Path,
    provider: &str,
) -> Result<OAuthResult, String> {
    let prov = provider.trim().to_lowercase();
    if prov != "openrouter" && prov != "nanogpt" {
        return Err(format!("OAuth PKCE is not supported for '{provider}'."));
    }

    let generation = OAUTH_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let verifier = generate_code_verifier()?;
    let challenge = code_challenge_s256(&verifier);
    let expected_state = generate_state()?;

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Failed to start local OAuth callback listener: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read OAuth callback port: {e}"))?
        .port();

    let callback_url = format!("http://127.0.0.1:{port}/callback");
    let authorize_url = build_authorize_url(&prov, &callback_url, &challenge, &expected_state)?;

    open_url_impl(&authorize_url)?;

    let deadline = tokio::time::Instant::now() + Duration::from_secs(300);
    let code = loop {
        if OAUTH_GENERATION.load(Ordering::SeqCst) != generation {
            return Err("Authentication cancelled by a newer sign-in request.".to_string());
        }

        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err("Sign-in timed out after 5 minutes. Please try again.".to_string());
        }

        let accept_res = tokio::time::timeout(
            remaining.min(Duration::from_secs(2)),
            listener.accept(),
        )
        .await;

        let (mut stream, _) = match accept_res {
            Ok(Ok(conn)) => conn,
            Ok(Err(e)) => return Err(format!("OAuth callback accept error: {e}")),
            Err(_) => continue,
        };

        let mut buf = [0u8; 8192];
        let read_res = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut buf)).await;
        let n = match read_res {
            Ok(Ok(n)) if n > 0 => n,
            _ => continue,
        };
        let req = String::from_utf8_lossy(&buf[..n]);
        let first_line = req.lines().next().unwrap_or("");
        let target = first_line.split_whitespace().nth(1).unwrap_or("/");

        if !target.starts_with("/callback") {
            write_http_response(&mut stream, "404 Not Found", "text/plain", "Not Found").await;
            continue;
        }

        let params = parse_query_params(target);
        if let Some(err) = params.get("error") {
            let desc = params
                .get("error_description")
                .cloned()
                .unwrap_or_else(|| err.clone());
            let html = render_callback_html(
                false,
                "Sign-In Declined",
                "Authorization was cancelled or denied. You can return to Blinky and retry anytime.",
            );
            write_http_response(&mut stream, "200 OK", "text/html; charset=utf-8", &html).await;
            return Err(format!("Authorization denied: {desc}"));
        }

        if let Some(returned_state) = params.get("state") {
            if !returned_state.is_empty() && returned_state != &expected_state {
                let html = render_callback_html(
                    false,
                    "State Verification Failed",
                    "Security state mismatch. Please close this tab and restart sign-in from Blinky.",
                );
                write_http_response(&mut stream, "400 Bad Request", "text/html; charset=utf-8", &html)
                    .await;
                return Err("OAuth state mismatch; please try again.".to_string());
            }
        }

        match params.get("code") {
            Some(c) if !c.trim().is_empty() => {
                let html = render_callback_html(
                    true,
                    "Blinky Connected!",
                    "Your account is now linked. You can close this browser tab and return to Blinky.",
                );
                write_http_response(&mut stream, "200 OK", "text/html; charset=utf-8", &html).await;
                break c.trim().to_string();
            }
            _ => {
                let html = render_callback_html(
                    false,
                    "Missing Authorization Code",
                    "No authorization code was received. Please try signing in again.",
                );
                write_http_response(&mut stream, "400 Bad Request", "text/html; charset=utf-8", &html)
                    .await;
                return Err("Callback did not include an authorization code.".to_string());
            }
        }
    };

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {e}"))?;

    let (exchange_url, payload) = if prov == "openrouter" {
        (
            "https://openrouter.ai/api/v1/auth/keys",
            serde_json::json!({
                "code": code,
                "code_verifier": verifier,
                "code_challenge_method": "S256"
            }),
        )
    } else {
        (
            "https://nano-gpt.com/api/v1/auth/keys",
            serde_json::json!({
                "code": code,
                "code_verifier": verifier
            }),
        )
    };

    let resp = client
        .post(exchange_url)
        .header("Content-Type", "application/json")
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("Failed to exchange OAuth code with {prov}: {e}"))?;

    let status = resp.status();
    let body_text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!(
            "{prov} token exchange failed (HTTP {status}): {}",
            &body_text.chars().take(240).collect::<String>()
        ));
    }

    let parsed: serde_json::Value = serde_json::from_str(&body_text)
        .map_err(|e| format!("Invalid JSON response from {prov}: {e}"))?;

    let api_key = parsed
        .get("key")
        .or_else(|| parsed.get("access_token"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("{prov} did not return an API key."))?;

    if OAUTH_GENERATION.load(Ordering::SeqCst) != generation {
        return Err("Authentication was cancelled or signed out before completion.".to_string());
    }

    if prov == "openrouter" {
        upsert_env_vars(
            root,
            &[
                ("OPENROUTER_API_KEY", &api_key),
                ("BLINKY_AI_PROVIDER", "openrouter"),
            ],
        )?;
    } else {
        upsert_env_vars(
            root,
            &[
                ("NANOGPT_API_KEY", &api_key),
                ("BLINKY_AI_PROVIDER", "nanogpt"),
            ],
        )?;
    }

    if OAUTH_GENERATION.load(Ordering::SeqCst) != generation {
        return Err("Authentication was cancelled or signed out before completion.".to_string());
    }

    let result = OAuthResult {
        ok: true,
        provider: prov.clone(),
        key_preview: mask_key_preview(&api_key),
        message: format!("Connected {} via OAuth PKCE", prov),
        error: None,
    };

    let _ = app.emit("blinky://oauth-completed", result.clone());
    Ok(result)
}

pub async fn sign_out_oauth_provider(
    app: &AppHandle,
    root: &Path,
    provider: &str,
) -> Result<(), String> {
    OAUTH_GENERATION.fetch_add(1, Ordering::SeqCst);
    let prov = provider.trim().to_lowercase();
    let env_vars = crate::read_env_file(&root.to_path_buf());
    let env_key = match prov.as_str() {
        "openrouter" => "OPENROUTER_API_KEY",
        "nanogpt" => "NANOGPT_API_KEY",
        _ => return Err(format!("Unknown OAuth provider: {provider}")),
    };

    let existing_token = env_vars
        .iter()
        .find(|(k, _)| k == env_key)
        .map(|(_, v)| v.clone())
        .unwrap_or_default();

    if prov == "nanogpt" && !existing_token.is_empty() {
        if let Ok(client) = reqwest::Client::builder().timeout(Duration::from_secs(6)).build() {
            let _ = client
                .post("https://nano-gpt.com/oauth/revoke")
                .header("Content-Type", "application/x-www-form-urlencoded")
                .body(format!("token={}", percent_encode(&existing_token)))
                .send()
                .await;
        }
    }

    upsert_env_vars(root, &[(env_key, "")])?;
    let _ = app.emit(
        "blinky://oauth-completed",
        serde_json::json!({ "ok": false, "provider": prov, "signed_out": true }),
    );
    Ok(())
}

fn get_system_ram_gb() -> f64 {
    #[cfg(target_os = "windows")]
    {
        #[repr(C)]
        struct MemoryStatusEx {
            dw_length: u32,
            dw_memory_load: u32,
            ull_total_phys: u64,
            ull_avail_phys: u64,
            ull_total_page_file: u64,
            ull_avail_page_file: u64,
            ull_total_virtual: u64,
            ull_avail_virtual: u64,
            ull_avail_extended_virtual: u64,
        }
        unsafe extern "system" {
            fn GlobalMemoryStatusEx(lp_buffer: *mut MemoryStatusEx) -> i32;
        }
        let mut mem = MemoryStatusEx {
            dw_length: std::mem::size_of::<MemoryStatusEx>() as u32,
            dw_memory_load: 0,
            ull_total_phys: 0,
            ull_avail_phys: 0,
            ull_total_page_file: 0,
            ull_avail_page_file: 0,
            ull_total_virtual: 0,
            ull_avail_virtual: 0,
            ull_avail_extended_virtual: 0,
        };
        if unsafe { GlobalMemoryStatusEx(&mut mem) } != 0 && mem.ull_total_phys > 0 {
            return (mem.ull_total_phys as f64) / (1024.0 * 1024.0 * 1024.0);
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(meminfo) = std::fs::read_to_string("/proc/meminfo") {
            for line in meminfo.lines() {
                if let Some(rest) = line.strip_prefix("MemTotal:") {
                    if let Some(kb_str) = rest.split_whitespace().next() {
                        if let Ok(kb) = kb_str.parse::<f64>() {
                            return kb / (1024.0 * 1024.0);
                        }
                    }
                }
            }
        }
    }
    0.0
}

pub async fn detect_local_ollama() -> OllamaDetectionResult {
    let system_ram_gb = get_system_ram_gb();
    let base_url = std::env::var("BLINKY_OLLAMA_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "http://127.0.0.1:11434".to_string());

    let tags_url = if base_url.ends_with("/api/generate") {
        base_url.replace("/api/generate", "/api/tags")
    } else if base_url.ends_with("/api/tags") {
        base_url.clone()
    } else {
        format!("{base_url}/api/tags")
    };

    let client = match reqwest::Client::builder().timeout(Duration::from_secs(2)).build() {
        Ok(c) => c,
        Err(_) => {
            return OllamaDetectionResult {
                available: false,
                base_url,
                models: vec![],
                system_ram_gb,
            };
        }
    };

    match client.get(&tags_url).send().await {
        Ok(resp) if resp.status().is_success() => {
            let body: serde_json::Value = resp.json().await.unwrap_or_default();
            let models = body
                .get("models")
                .and_then(|m| m.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|item| {
                            item.get("name")
                                .or_else(|| item.get("model"))
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string())
                        })
                        .collect()
                })
                .unwrap_or_default();
            OllamaDetectionResult {
                available: true,
                base_url,
                models,
                system_ram_gb,
            }
        }
        _ => OllamaDetectionResult {
            available: false,
            base_url,
            models: vec![],
            system_ram_gb,
        },
    }
}

pub async fn pull_ollama_model(model: String) -> Result<String, String> {
    let model = model.trim().to_string();
    if model.is_empty() {
        return Err("Model name cannot be empty.".to_string());
    }
    let mut base_url = std::env::var("BLINKY_OLLAMA_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "http://127.0.0.1:11434".to_string());
    if base_url.ends_with("/api/generate") {
        base_url = base_url[..base_url.len() - "/api/generate".len()].to_string();
    }
    let base_url = base_url.trim_end_matches('/').to_string();
    let pull_url = format!("{base_url}/api/pull");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {e}"))?;
    let resp = client
        .post(&pull_url)
        .json(&serde_json::json!({ "name": model, "stream": false }))
        .send()
        .await
        .map_err(|e| format!("Failed to reach Ollama at {base_url}: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("Ollama pull failed ({status}): {text}"));
    }
    Ok(format!("Downloaded {model} successfully."))
}

pub async fn open_local_guide(section: Option<&str>) -> Result<(), String> {
    let port = if let Some(&p) = GUIDE_PORT.get() {
        p
    } else {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Failed to start local guide server: {e}"))?;
        let bound_port = listener
            .local_addr()
            .map_err(|e| format!("Failed to read local guide port: {e}"))?
            .port();

        let router = Router::new()
            .route("/", get(|| async { Html(API_KEY_GUIDE_HTML) }))
            .route("/api-key-guide.html", get(|| async { Html(API_KEY_GUIDE_HTML) }));

        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let _ = GUIDE_PORT.set(bound_port);
        *GUIDE_PORT.get().unwrap_or(&bound_port)
    };

    let clean_section = section
        .map(|s| s.trim().trim_start_matches('#'))
        .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));

    let url = match clean_section {
        Some(sec) => format!("http://127.0.0.1:{port}/api-key-guide.html#{sec}"),
        None => format!("http://127.0.0.1:{port}/api-key-guide.html"),
    };

    open_url_impl(&url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_challenge_is_url_safe_without_padding() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let challenge = code_challenge_s256(verifier);
        assert_eq!(challenge, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
        assert!(!challenge.contains('='));
        assert!(!challenge.contains('+'));
        assert!(!challenge.contains('/'));
    }

    #[test]
    fn parse_query_params_decodes_code_and_state() {
        let params = parse_query_params("/callback?code=abc%2B123&state=xyz_1");
        assert_eq!(params.get("code").map(String::as_str), Some("abc+123"));
        assert_eq!(params.get("state").map(String::as_str), Some("xyz_1"));
    }

    #[test]
    fn authorize_url_targets_expected_providers() {
        let or_url = build_authorize_url(
            "openrouter",
            "http://127.0.0.1:4321/callback",
            "CHALLENGE",
            "STATE",
        )
        .unwrap();
        assert!(or_url.starts_with("https://openrouter.ai/auth?"));
        assert!(or_url.contains("code_challenge_method=S256"));
        assert!(or_url.contains("callback_url=http%3A%2F%2F127.0.0.1%3A4321%2Fcallback"));

        let ng_url = build_authorize_url(
            "nanogpt",
            "http://127.0.0.1:4321/callback",
            "CHALLENGE",
            "STATE",
        )
        .unwrap();
        assert!(ng_url.starts_with("https://nano-gpt.com/auth?"));
        assert!(ng_url.contains("scope=api.use%20models.read"));
    }
}
