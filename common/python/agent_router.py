import sys
import os
import json
import ast
import re
import time
from runtime_limits import configure_worker_threads
configure_worker_threads()

import asyncio
import subprocess
import webbrowser
import requests
from pathlib import Path

# ── sys.path setup: must run before any platform-specific imports ──
_SCRIPT_DIR = Path(__file__).resolve().parent
_COMMON_PY = str(_SCRIPT_DIR)
if _COMMON_PY not in sys.path:
    sys.path.insert(0, _COMMON_PY)

from tools.whatsapp_tool import resolve_whatsapp_request, resolve_whatsapp_send_request
from tools.spreadsheet_tool import resolve_spreadsheet_request

if sys.platform == "win32":
    _PLATFORM_PY = str(_SCRIPT_DIR.parent.parent / "windows" / "python")
else:
    _PLATFORM_PY = str(_SCRIPT_DIR.parent.parent / "linux" / "python")
if os.path.isdir(_PLATFORM_PY) and _PLATFORM_PY not in sys.path:
    sys.path.insert(0, _PLATFORM_PY)
from urllib.parse import quote_plus
from ai.client import ask_text_model
from browser_agent import plan_browser_action, run_browser_plan

REGISTRY_PATH = Path(__file__).parent / "tools" / "registry.json"
REGISTRY_LOCK = asyncio.Lock()
ROUTE_CACHE = {}
GENERATED_TOOL_VERIFY_TIMEOUT = 12

async def load_registry_async():
    async with REGISTRY_LOCK:
        if not REGISTRY_PATH.exists():
            return {}
        try:
            loop = asyncio.get_running_loop()
            content = await loop.run_in_executor(None, REGISTRY_PATH.read_text)
            return json.loads(content)
        except Exception:
            return {}

async def save_registry_async(registry):
    async with REGISTRY_LOCK:
        try:
            REGISTRY_PATH.parent.mkdir(parents=True, exist_ok=True)
            loop = asyncio.get_running_loop()
            content = json.dumps(registry, indent=2)
            await loop.run_in_executor(None, REGISTRY_PATH.write_text, content)
        except Exception:
            pass


def send_response(request_id, status, data=None, error=None):
    response = {
        "requestId": request_id,
        "status": status,
        "data": data or {},
        "error": error
    }
    print(json.dumps(response), flush=True)

def repair_generated_playwright_code(code_str: str) -> str:
    code = code_str
    code = re.sub(
        r"await\s+((?:page|context)\.set_default_(?:navigation_)?timeout\()",
        r"\1",
        code,
    )
    for method in (
        "query_selector_all",
        "query_selector",
        "text_content",
        "inner_text",
        "get_attribute",
        "evaluate",
    ):
        code = re.sub(
            rf"(\.{method}\(.*),\s*timeout\s*=\s*\d+(\))",
            r"\1\2",
            code,
        )
        code = re.sub(
            rf"\.{method}\(\s*timeout\s*=\s*\d+\s*\)",
            f".{method}()",
            code,
        )
    return code

def audit_code(code_str):
    try:
        tree = ast.parse(code_str)
    except Exception as e:
        return False, f"AST parsing failed: {str(e)}"

    forbidden_imports = {"subprocess", "shutil", "os.system", "os.popen", "pty"}
    forbidden_calls = {"exec", "eval", "system", "popen", "spawn"}

    uses_playwright = False
    has_default_timeout = False

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name in forbidden_imports:
                    return False, f"Forbidden import found: {alias.name}"
                if alias.name == "playwright" or alias.name.startswith("playwright."):
                    uses_playwright = True
        elif isinstance(node, ast.ImportFrom):
            if node.module in forbidden_imports:
                return False, f"Forbidden import found: {node.module}"
            if node.module and (node.module == "playwright" or node.module.startswith("playwright.")):
                uses_playwright = True
            for alias in node.names:
                if f"{node.module}.{alias.name}" in forbidden_imports:
                    return False, f"Forbidden import found: {node.module}.{alias.name}"
        
        elif isinstance(node, ast.Call):
            if isinstance(node.func, ast.Name):
                if node.func.id in forbidden_calls:
                    return False, f"Forbidden function call: {node.func.id}"
            elif isinstance(node.func, ast.Attribute):
                if node.func.attr in forbidden_calls:
                    return False, f"Forbidden attribute call: {node.func.attr}"
                if node.func.attr in {"set_default_timeout", "set_default_navigation_timeout"}:
                    has_default_timeout = True
                if uses_playwright and node.func.attr in {"goto", "wait_for_selector", "wait_for_load_state"}:
                    has_timeout_kwarg = any(keyword.arg == "timeout" for keyword in node.keywords)
                    if not has_timeout_kwarg:
                        return False, f"Playwright call '{node.func.attr}' must include a bounded timeout"

    if uses_playwright and not has_default_timeout:
        return False, "Generated Playwright code must set a bounded timeout with page.set_default_timeout(...) or context.set_default_timeout(...)"

    return True, ""

async def execute_script(filepath, args_json, timeout=30):
    cmd = [sys.executable, str(filepath), json.dumps(args_json)]
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE
        )
        try:
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except asyncio.TimeoutError:
            proc.kill()
            try:
                await proc.wait()
            except Exception:
                pass
            return False, "TIMEOUT", f"Process execution timed out after {timeout:g} seconds"

        stdout_decoded = stdout.decode().strip()
        stderr_decoded = stderr.decode().strip()

        if proc.returncode != 0:
            return False, "CRASH", f"Exit code {proc.returncode}. Stderr: {stderr_decoded}"

        try:
            data = json.loads(stdout_decoded)
            return True, data, ""
        except json.JSONDecodeError:
            return True, {"raw_output": stdout_decoded}, ""

    except Exception as e:
        return False, "SPAWN_ERROR", str(e)

def stream_synthesis_llm(query, tool_output, callback):
    provider = (os.getenv("BLINKY_AI_PROVIDER", "ollama").strip() or "ollama").lower()
    
    prompt = f"""
You are Blinky, a helpful AI assistant.
The user asked: "{query}"

We executed a web browser automation search and gathered this raw data:
{json.dumps(tool_output, indent=2)}

Synthesize a professional, user-friendly final response answering the user's request. Avoid mentioning system internal details (like "Playwright script output"). Give direct details.
"""

    if provider == "groq":
        api_key = os.getenv("GROQ_API_KEY", "").strip()
        model = os.getenv("BLINKY_GROQ_MODEL", "qwen/qwen3.8-27b").strip() or "qwen/qwen3.8-27b"
        if model in ("llama-3.3-70b-versatile", "llama-3.2-90b-vision-preview", "llama-3.2-11b-vision-preview", "meta-llama/llama-4-scout-17b-16e-instruct"):
            model = "qwen/qwen3.8-27b"
        groq_url = os.getenv("BLINKY_GROQ_URL", "https://api.groq.com/openai/v1/chat/completions").strip()

        
        try:
            response = requests.post(
                groq_url,
                headers={
                    "Authorization": f"Bearer {api_key}",
                    "Content-Type": "application/json",
                },
                json={
                    "model": model,
                    "temperature": 0.3,
                    "messages": [{"role": "user", "content": prompt}],
                    "stream": True
                },
                stream=True,
                timeout=30
            )
            response.raise_for_status()
            for chunk in response.iter_lines():
                if chunk:
                    line = chunk.decode("utf-8").strip()
                    if line.startswith("data: "):
                        data_str = line[6:]
                        if data_str == "[DONE]":
                            break
                        try:
                            data = json.loads(data_str)
                            delta = data["choices"][0]["delta"].get("content", "")
                            if delta:
                                callback(delta)
                        except Exception:
                            pass
        except Exception as e:
            callback(f"\n[Synthesis Error: {str(e)}]")
    else:
        # Ollama
        ollama_url = os.getenv("BLINKY_OLLAMA_URL", "http://localhost:11434/api/generate").strip()
        model = os.getenv("BLINKY_OLLAMA_MODEL", "gemma4:e4b").strip()
        
        try:
            response = requests.post(
                ollama_url,
                json={
                    "model": model,
                    "prompt": prompt,
                    "stream": True,
                    "options": {
                        "temperature": 0.3
                    }
                },
                stream=True,
                timeout=45
            )
            response.raise_for_status()
            for chunk in response.iter_lines():
                if chunk:
                    try:
                        data = json.loads(chunk.decode("utf-8"))
                        delta = data.get("response", "")
                        if delta:
                            callback(delta)
                    except Exception:
                        pass
        except Exception as e:
            callback(f"\n[Synthesis Error: {str(e)}]")

def get_query_signature(query: str) -> str:
    cleaned = query.strip().lower()
    cleaned = re.sub(r"[?!.,;]+", "", cleaned)
    return " ".join(cleaned.split())

def parse_routing_decision(raw_decision: str) -> dict:
    if isinstance(raw_decision, dict):
        return raw_decision
    try:
        return json.loads(raw_decision)
    except Exception:
        pass
    
    # Regex search for JSON block
    match_obj = re.search(r"\{.*\}", str(raw_decision), re.DOTALL)
    if match_obj:
        try:
            return json.loads(match_obj.group(0))
        except Exception:
            pass
            
    # Regex fallback parsing
    decision = {"match": False, "tool_calls": [], "confidence": 0, "reasoning": "Failed to parse json response"}
    
    match_match = re.search(r'"match"\s*:\s*(true|false)', str(raw_decision), re.IGNORECASE)
    if match_match:
        decision["match"] = match_match.group(1).lower() == "true"
        
    conf_match = re.search(r'"confidence"\s*:\s*(\d+)', str(raw_decision))
    if conf_match:
        decision["confidence"] = int(conf_match.group(1))
        
    reason_match = re.search(r'"reasoning"\s*:\s*"([^"]*)"', str(raw_decision))
    if reason_match:
        decision["reasoning"] = reason_match.group(1)
        
    tool_calls_match = re.search(r'"tool_calls"\s*:\s*(\[.*?\])', str(raw_decision), re.DOTALL)
    if tool_calls_match:
        try:
            decision["tool_calls"] = json.loads(tool_calls_match.group(1))
        except Exception:
            dicts = re.findall(r"\{[^}]*\}", tool_calls_match.group(1))
            calls = []
            for d in dicts:
                try:
                    calls.append(json.loads(d))
                except Exception:
                    pass
            decision["tool_calls"] = calls
            
    return decision

def resolve_open_url_request(query: str) -> tuple[str, str] | None:
    raw = query.strip()
    if re.fullmatch(r"https?://[^\s]+", raw):
        label = raw
        if "docs.google.com/spreadsheets" in raw:
            label = "Google Spreadsheet"
        elif "docs.google.com" in raw:
            label = "Google Docs"
        elif "youtube.com" in raw or "youtu.be" in raw:
            label = "YouTube"
        elif "github.com" in raw:
            label = "GitHub"
        return (label, raw)

    normalized = " ".join(raw.lower().split())
    if not normalized.startswith(("open ", "launch ", "go to ", "navigate to ")):
        return None

    target = re.sub(r"^(open|launch|go to|navigate to)\s+", "", normalized).strip()
    target = target.strip(" .,!?:;\"'`()[]")
    if not target:
        return None

    known_sites = {
        "youtube": ("YouTube", "https://www.youtube.com"),
        "you tube": ("YouTube", "https://www.youtube.com"),
        "google": ("Google", "https://www.google.com"),
        "gmail": ("Gmail", "https://mail.google.com"),
        "github": ("GitHub", "https://github.com"),
        "chatgpt": ("ChatGPT", "https://chatgpt.com"),
        "wikipedia": ("Wikipedia", "https://www.wikipedia.org"),
        "whatsapp": ("WhatsApp", "https://web.whatsapp.com"),
        "whatsapp web": ("WhatsApp", "https://web.whatsapp.com"),
        "instagram": ("Instagram", "https://www.instagram.com"),
        "facebook": ("Facebook", "https://www.facebook.com"),
        "twitter": ("Twitter", "https://x.com"),
        "x": ("X", "https://x.com"),
        "reddit": ("Reddit", "https://www.reddit.com"),
        "linkedin": ("LinkedIn", "https://www.linkedin.com"),
    }
    if target in known_sites:
        return known_sites[target]

    if re.fullmatch(r"https?://[^\s]+", target):
        return (target, target)

    if re.fullmatch(r"(?:[a-z0-9-]+\.)+[a-z]{2,}(?:/[^\s]*)?", target):
        return (target, f"https://{target}")

    return None

def resolve_ai_open_url_request(query: str) -> tuple[str, str] | None:
    normalized = " ".join(query.strip().split())
    if not normalized.lower().startswith(("open ", "launch ", "go to ", "navigate to ")):
        return None

    prompt = f"""
You resolve browser open/navigation commands for Blinky.

User command: "{query}"

If this command asks to open a website or web app, infer the best public URL.
Return ONLY valid JSON with:
{{
  "match": true,
  "label": "short human-readable app/site name",
  "url": "https://...",
  "confidence": 0-100,
  "reasoning": "brief reason"
}}

If it is not a web open/navigation request or you are unsure, return:
{{
  "match": false,
  "label": "",
  "url": "",
  "confidence": 0,
  "reasoning": "brief reason"
}}

Rules:
- Use the official public website or web app URL when clear.
- Do not return local filesystem paths or shell commands.
- Do not invent a URL for ambiguous commands.
- The URL must start with https:// or http://.
"""
    try:
        decision = parse_routing_decision(ask_text_model(prompt))
    except Exception:
        return None

    if not decision.get("match"):
        return None

    confidence = int(decision.get("confidence", 0) or 0)
    url = str(decision.get("url", "")).strip()
    label = str(decision.get("label", "")).strip() or url
    if confidence < 70 or not re.fullmatch(r"https?://[^\s]+", url):
        return None

    return (label, url)

def resolve_web_search_request(query: str) -> tuple[str, str] | None:
    normalized = " ".join(query.strip().split())
    if not normalized.lower().startswith(("search ", "google ")):
        return None

    terms = re.sub(r"^(search|google)\s+", "", normalized, flags=re.IGNORECASE).strip()
    terms = terms.strip(" .,!?:;\"'`()[]")
    if not terms:
        return None

    return (terms, f"https://www.google.com/search?q={quote_plus(terms)}")

def resolve_youtube_search_request(query: str) -> tuple[str, str] | None:
    normalized = " ".join(query.strip().split())
    match = re.match(
        r"^(?:open|search|find|play)\s+(.+?)\s+(?:(?:on|in)\s+)?(?:you\s*tube|youtube)$",
        normalized,
        flags=re.IGNORECASE,
    )
    terms = match.group(1).strip(" .,!?:;\"'`()[]") if match else ""
    if not terms:
        flexible_match = re.match(
            r"^(?:open|search|find|play)\s+(.+)$",
            normalized,
            flags=re.IGNORECASE,
        )
        if not flexible_match:
            return None
        tail = flexible_match.group(1)
        if not re.search(r"\byou\s*tube\b|\byoutube\b", tail, flags=re.IGNORECASE):
            return None
        terms = re.sub(r"\b(?:you\s*tube|youtube)\b", " ", tail, flags=re.IGNORECASE)
        terms = re.sub(r"\b(?:video|videos)\b", " video ", terms, count=1, flags=re.IGNORECASE)
        terms = " ".join(terms.strip(" .,!?:;\"'`()[]").split())

    if not terms:
        return None

    return (terms, f"https://www.youtube.com/results?search_query={quote_plus(terms)}")

def is_playwright_health_check_request(query: str) -> bool:
    normalized = re.sub(r"[?!.]+$", "", " ".join(query.lower().strip().split()))
    return normalized in {
        "test playwright",
        "check playwright",
        "playwright test",
        "does playwright work",
        "is playwright working",
    }

async def run_playwright_health_check() -> tuple[bool, str]:
    try:
        from playwright.async_api import async_playwright
    except Exception as e:
        return False, f"Playwright import failed: {e}"

    browser = None
    try:
        async with async_playwright() as p:
            try:
                browser = await p.chromium.launch(headless=True)
            except Exception as e:
                err_msg = str(e)
                if any(k in err_msg for k in ["Executable doesn't exist", "run the command", "playwright install"]):
                    print("Playwright chromium browser not found during health check. Installing chromium...", flush=True)
                    import subprocess
                    import sys
                    try:
                        subprocess.run(
                            [sys.executable, "-m", "playwright", "install", "chromium"],
                            check=True,
                            stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE
                        )
                        browser = await p.chromium.launch(headless=True)
                    except Exception as install_err:
                        return False, f"Playwright chromium installation failed: {install_err}"
                else:
                    return False, f"Playwright chromium launch failed: {e}"

            page = await browser.new_page()
            page.set_default_timeout(5000)
            await page.goto(
                "data:text/html,<html><title>Blinky Playwright OK</title><body><h1 id='ok'>ok</h1></body></html>",
                wait_until="domcontentloaded",
                timeout=5000,
            )
            text = await page.locator("#ok").text_content(timeout=5000)
            if str(text).strip() != "ok":
                return False, "Playwright launched Chromium, but the local smoke page did not render correctly."
            return True, "Playwright is working."
    except Exception as e:
        return False, f"Playwright smoke test failed: {e}"
    finally:
        if browser:
            try:
                await browser.close()
            except Exception:
                pass

def build_generator_prompt(query: str, combined_result=None, sufficiency_reason: str = "") -> str:
    prompt = f"""
You are Blinky's Playwright code generator.
Write a complete, single-file Python script to automate a browser using Playwright to solve this query:
"{query}"
"""
    if combined_result:
        prompt += f"""
Note: We previously tried executing registered tools, but the results were insufficient.
Partial results retrieved: {json.dumps(combined_result, indent=2)}
Reason for insufficiency: {sufficiency_reason}

Please write the custom script targeting specifically the missing details or correcting the insufficiency.
"""

    prompt += """
Standards:
- Use Playwright's async API.
- Run Chromium in headless mode by default.
- Use `try...finally` to guarantee browser closure.
- The script must accept JSON input via `sys.argv[1]` to extract parameters.
- The script MUST output the final retrieved data as a single JSON object to stdout. Print all debugging or log messages to stderr.
- Return JSON for handled failures too, for example `{"success": false, "error": "..."}`; do not only print errors to stderr.
- Set bounded Playwright waits in the generated code: call `page.set_default_timeout(8000)` and pass explicit `timeout=8000` to navigation waits and locator waits.
- Do not await set_default_timeout or set_default_navigation_timeout; they are synchronous methods in Playwright Python.
- Do not pass timeout to ElementHandle methods such as query_selector_all, query_selector, text_content, inner_text, get_attribute, or evaluate.
- Prefer `wait_until="domcontentloaded"` for `page.goto(...)` so verification does not hang on ads, analytics, or long-polling resources.
- Avoid selector waits that depend on Google-specific markup such as `div.g`; collect useful data from stable page titles, URLs, links, or site-specific selectors with short timeouts.
- Keep the code highly concise, clean, and avoid verbose comments or redundant logic to ensure the response fits within limits.
- IMPORTANT: Do NOT use fragile Google Shopping-specific selectors (like `div[data-section-title*='Shopping']`). If searching on Google, use general, robust result headers (e.g. `div.g` or `h3`) or query e-commerce sites directly.

Format your output exactly as follows:
TOOL_NAME: <a_descriptive_snake_case_name_relevant_to_the_query>
DESCRIPTION: <a_one_line_description_of_what_this_tool_does>
ARGUMENTS: query
CODE:
```python
# Your full python code here
```
"""
    return prompt

async def execute_single_tool_call(tool_call, registry, query, semaphore, request_id):
    tool_name = tool_call.get("tool_name", "")
    arguments = tool_call.get("arguments", {})
    if tool_name not in registry:
        return False, None, f"Tool '{tool_name}' not found in registry"
    
    tool_details = registry[tool_name]
    filepath = Path(__file__).parent / "tools" / f"{tool_name}.py"
    
    # Map arguments
    registered_args = tool_details.get("arguments", [])
    mapped_args = {}
    for arg in registered_args:
        if arg in arguments:
            mapped_args[arg] = arguments[arg]
        elif len(registered_args) == 1:
            val = list(arguments.values())[0] if arguments else query
            mapped_args[arg] = val
        else:
            # For multi-argument tools, do not populate missing arguments
            # so the tool script can use its default values via get("arg", default)
            pass
            
    # Granular Status Reporting
    send_response(request_id, "processing", data={
        "status": "executing_tool",
        "tool_name": tool_name,
        "arguments": mapped_args,
        "message": f"Executing tool '{tool_name}' with arguments {mapped_args}..."
    })
    
    async with semaphore:
        success, result_data, error_details = await execute_script(filepath, mapped_args)
        
    return success, result_data, error_details

async def run_main_py_subprocess(payload: dict, request_id: str) -> dict:
    script_path = Path(__file__).resolve().parent / "main.py"
    cmd = [sys.executable, str(script_path)]
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE
        )
        
        # Write payload to stdin
        proc.stdin.write(json.dumps(payload).encode() + b"\n")
        await proc.stdin.drain()
        proc.stdin.close()
        
        final_result = {}
        # Read stdout line by line
        while True:
            line_bytes = await proc.stdout.readline()
            if not line_bytes:
                break
            line = line_bytes.decode().strip()
            if not line:
                continue
            if line == "__BLINKY_CAPTURED__":
                continue
            try:
                parsed = json.loads(line)
                if isinstance(parsed, dict) and parsed.get("type") == "status":
                    send_response(request_id, "processing", data={
                        "message": parsed.get("message", "Processing..."),
                        "confidence": parsed.get("confidence"),
                        "reasoning": parsed.get("reasoning"),
                    })
                    continue
                # If it's a dict and doesn't have a "type" or is the final result
                if isinstance(parsed, dict) and "type" not in parsed:
                    final_result = parsed
            except Exception:
                # If it's not valid JSON, it might be some random print/warning, accumulate or ignore
                pass

        stderr_bytes = await proc.stderr.read()
        stderr_decoded = stderr_bytes.decode().strip()
        if stderr_decoded:
            import logging
            logging.getLogger("blinky.agent_router").info(f"main.py stderr: {stderr_decoded}")

        await proc.wait()
        if proc.returncode != 0:
            raise RuntimeError(f"main.py failed with exit code {proc.returncode}. Stderr: {stderr_decoded}")
            
        return final_result
    except Exception as e:
        import logging
        logging.getLogger("blinky.agent_router").error(f"Failed to run main.py subprocess: {e}")
        raise

async def handle_request(line):
    try:
        req = json.loads(line)
    except Exception as e:
        send_response("unknown", "error", error={"code": "PARSE_ERROR", "message": "Invalid line JSON", "details": str(e)})
        return

    request_id = req.get("requestId", "unknown")
    query = req.get("query", "").strip()

    from utils.logging import get_logger
    logger = get_logger("blinky.agent_router")
    logger.info(f"handle_request received request_id={request_id} query='{query}'")

    if not query:
        logger.warning(f"Empty query received for request_id={request_id}")
        send_response(request_id, "error", error={"code": "INVALID_QUERY", "message": "Query text cannot be empty", "details": ""})
        return

    logger.info(f"Sending processing response for request_id={request_id}")
    send_response(request_id, "processing", data={"message": "Analyzing query and routing...", "percent": 15})

    # ── Instant PC Screenshot Handler ──
    cleaned_query = query.lower().strip()
    if any(k in cleaned_query for k in {"capture screenshot", "take screenshot", "get screenshot", "capture current pc screen", "capture screen", "pc screenshot"}):
        send_response(request_id, "processing", data={"message": "Capturing PC screenshot...", "percent": 50})
        try:
            from capture import capture_screen
            import base64
            shot = await asyncio.to_thread(capture_screen)
            with open(shot.path, "rb") as f:
                b64_data = base64.b64encode(f.read()).decode("utf-8")
            send_response(request_id, "success", data={
                "response": "Here is your current PC screen.",
                "screenshot_b64": b64_data,
                "steps": []
            })
            return
        except Exception as e:
            send_response(request_id, "error", error={"code": "SCREENSHOT_FAILED", "message": "Failed to capture PC screen", "details": str(e)})
            return

    # ── Conversational & Greeting Intent Fast-Path ──
    norm_q = cleaned_query.rstrip("?.!,;:")
    GREETINGS = {
        "hi", "hello", "hey", "hey blinky", "hello blinky", "hi blinky",
        "greetings", "howdy", "sup", "what's up", "whats up", "good morning",
        "good afternoon", "good evening", "good day", "who are you", "what is your name",
        "how are you", "how are you doing", "what can you do", "help", "thanks", "thank you",
        "bye", "goodbye", "ping", "test"
    }
    if norm_q in GREETINGS or re.match(r"^(hi|hello|hey|greetings|howdy|good\s+(morning|afternoon|evening))\b", norm_q):
        send_response(request_id, "processing", data={"message": "Thinking...", "percent": 50})
        try:
            prompt = (
                "You are Blinky, a fast, friendly, and helpful AI assistant for PC and mobile control.\n"
                f"The user said: '{query}'\n"
                "Respond in a natural, concise, and friendly manner (1-2 sentences max). Introduce what you can help with if it's a greeting."
            )
            answer = await asyncio.to_thread(ask_text_model, prompt)
            send_response(request_id, "success", data={"response": answer.strip()})
            return
        except Exception as e:
            send_response(request_id, "success", data={"response": "Hello! I'm Blinky, your AI assistant. How can I help you today?"})
            return

    # Dedicated tools retain priority over browser/desktop UI-agent fallbacks.
    from computer_use.dedicated_routes import resolve_dedicated_request, execute_dedicated_request
    dedicated = resolve_dedicated_request(query)
    if dedicated and dedicated["kind"] == "information":
        from main import answer_without_screen
        result = await asyncio.to_thread(answer_without_screen, query)
        send_response(request_id, "success", data={"response": result["summary"], "tool": "chat", **result})
        return
    if dedicated and dedicated["kind"] == "web_search":
        from main import run_web_intelligence
        result = await asyncio.to_thread(run_web_intelligence, query, [], time.perf_counter(), [])
        send_response(request_id, "success", data={"response": result.get("summary", ""), **result})
        return
    if dedicated and dedicated["kind"] not in {"information", "web_search"}:
        direct = await asyncio.to_thread(execute_dedicated_request, dedicated)
        if direct is not None:
            send_response(request_id, "success" if direct.success else "error", data={"response": direct.message, "tool": direct.tool, **direct.to_dict()})
            return

    # Share PC accessibility routing with mobile requests.
    from computer_use.vercel_engine import should_route, run_desktop_request
    if should_route(query, agent_mode=bool(req.get("agent_mode", False))):
        cursor_sink = lambda kind, x, y, label: send_response(request_id, "action", data={"type": kind, "x": x, "y": y, "label": label})
        result = await asyncio.to_thread(run_desktop_request, query, time.perf_counter(), [], cursor_sink=cursor_sink)
        send_response(request_id, "success" if result["success"] else "error",
                      data={"response": result["summary"], "tool": "agent-desktop", **result})
        return

    # ── Check for Local Desktop Agent Actions (aligning mobile behavior with PC chatbar) ──
    try:
        import platform
        from main import classify_request, _has_computer_use_action
        from computer_use import is_web_destination, looks_like_app_name, try_run_agent_action, is_in_app_action
        from computer_use.tools import play_spotify_track_tool, play_youtube_video_tool, open_app_tool, shortcut_tool

        # Check WhatsApp direct request fast-path
        wa_send_match = resolve_whatsapp_send_request(query)
        if wa_send_match:
            chat_name, message = wa_send_match
            send_response(request_id, "processing", data={"message": "Sending WhatsApp message...", "percent": 50})
            from main import run_whatsapp_tool
            wa_result = await asyncio.to_thread(run_whatsapp_tool, "send", chat_name, time.perf_counter(), [], message)
            summary = wa_result.get("summary", "No WhatsApp response.")
            send_response(request_id, "success", data={"response": summary})
            return

        # Check Browser-Use direct request fast-path
        try:
            from tools.browser_use_tool import resolve_browser_use_request, run_browser_task
            bu_match = resolve_browser_use_request(query)
            if bu_match:
                send_response(request_id, "processing", data={"message": "Starting autonomous browser agent...", "percent": 30})
                cursor_sink = lambda kind, x, y, label: send_response(request_id, "action", data={"type": kind, "x": x, "y": y, "label": label})
                bu_res = await run_browser_task(bu_match["task"], cursor_sink=cursor_sink)
                summary = bu_res.get("result", "Browser task completed.")
                send_response(request_id, "success" if bu_res.get("success") else "error",
                              data={"response": summary, "tool": bu_res.get("engine", "browser_use"), **bu_res,
                                    "execution_steps": bu_res.get("steps", 0), "steps": bu_res.get("guidance_steps", [])})
                return
        except Exception as exc:
            LOGGER.debug("Fast-path browser-use failed: %s", exc)
            if locals().get("bu_match"):
                send_response(request_id, "error", error={"code": "AGENT_BROWSER_FAILED", "message": str(exc)})
                return

        # Check Spreadsheet direct request fast-path
        sheet_match = resolve_spreadsheet_request(query)
        if sheet_match:
            if sheet_match.get("action") == "type_in_cell":
                cell = sheet_match.get("cell", "A1")
                status_msg = f"Writing into cell {cell} in Microsoft Excel..."
            elif sheet_match.get("action") == "type_in_cells":
                cells_desc = ", ".join(c.get("cell", "") for c in sheet_match.get("cells", []))
                status_msg = f"Writing into cells {cells_desc} in Microsoft Excel..."
            elif sheet_match.get("action") == "format":
                status_msg = "Formatting Microsoft Excel worksheet: auto-fitting columns and styling text..."
            else:
                status_msg = "Opening Microsoft Excel spreadsheet..."
            send_response(request_id, "processing", data={"message": status_msg, "percent": 50})
            from main import run_spreadsheet_tool
            sheet_result = await asyncio.to_thread(run_spreadsheet_tool, sheet_match, time.perf_counter(), [])
            summary = sheet_result.get("summary", "Microsoft Excel action completed.")
            send_response(request_id, "success", data={"response": summary})
            return
        wa_match = resolve_whatsapp_request(query)
        if wa_match:
            action, chat_name = wa_match
            send_response(request_id, "processing", data={"message": f"Querying WhatsApp ({action})...", "percent": 50})
            from main import run_whatsapp_tool
            wa_result = await asyncio.to_thread(run_whatsapp_tool, action, chat_name, time.perf_counter(), [])
            summary = wa_result.get("summary", "No WhatsApp response.")
            send_response(request_id, "success", data={"response": summary})
            return

        # Run direct regex action checks FIRST before LLM classification to ensure instant execution
        # and prevent misclassification of seek/skip commands as music/playback tracks.
        direct_result = try_run_agent_action(query)

        if direct_result is not None:
            if direct_result.success or direct_result.tool in {"seek_spotify", "shortcut", "play_spotify", "play_youtube"}:
                if direct_result.success:
                    payload = {"response": direct_result.message}
                    if direct_result.tool in {"list_apps", "list_windows"} and isinstance(direct_result.details, dict):
                        payload.update({"tool": direct_result.tool, **direct_result.details})
                    send_response(request_id, "success", data=payload)
                else:
                    send_response(request_id, "error", error={"code": "MEDIA_ACTION_FAILED", "message": direct_result.message, "details": ""})
                return

        # If regex matched but failed (and is not media-related), clear it to let it fall back
        direct_result = None

        if is_playwright_health_check_request(query):
            send_response(request_id, "processing", data={"message": "Testing Playwright locally...", "percent": 55})
            ok, message = await run_playwright_health_check()
            if ok:
                send_response(request_id, "success", data={"response": message})
            else:
                send_response(request_id, "error", error={"code": "PLAYWRIGHT_HEALTHCHECK_FAILED", "message": "Playwright health check failed", "details": message})
            return

        youtube_search = resolve_youtube_search_request(query)
        if youtube_search:
            terms, url = youtube_search
            send_response(request_id, "processing", data={"message": f"Searching YouTube for {terms}...", "percent": 50})
            try:
                from computer_use.tools import extract_channel_from_query, resolve_youtube_video_url
                msg = f"Searched YouTube for {terms}."
                if extract_channel_from_query(query):
                    try:
                        resolved_url = await resolve_youtube_video_url(query)
                        if resolved_url:
                            url = resolved_url
                            msg = "Playing latest video on YouTube."
                    except Exception as ex:
                        import logging
                        logging.getLogger("blinky.agent_router").warning(f"Failed to resolve latest video URL in agent_router: {ex}")
                opened = await asyncio.to_thread(webbrowser.open, url)
                if not opened:
                    raise RuntimeError("The default browser did not accept the YouTube search request")
                send_response(request_id, "success", data={"response": msg})
            except Exception as e:
                send_response(request_id, "error", error={"code": "YOUTUBE_SEARCH_FAILED", "message": f"Failed to search YouTube for {terms}", "details": str(e)})
            return

        web_search = resolve_web_search_request(query)
        if web_search:
            terms, url = web_search
            send_response(request_id, "processing", data={"message": f"Searching for {terms}...", "percent": 50})
            try:
                opened = await asyncio.to_thread(webbrowser.open, url)
                if not opened:
                    raise RuntimeError("The default browser did not accept the search request")
                send_response(request_id, "success", data={"response": f"Searched for {terms}."})
            except Exception as e:
                send_response(request_id, "error", error={"code": "WEB_SEARCH_FAILED", "message": f"Failed to search for {terms}", "details": str(e)})
            return

        open_url = resolve_open_url_request(query)
        if open_url:
            label, url = open_url
            send_response(request_id, "processing", data={"message": f"Opening {label}...", "percent": 60})
            try:
                opened = await asyncio.to_thread(webbrowser.open, url)
                if not opened:
                    raise RuntimeError("The default browser did not accept the open request")
                send_response(request_id, "success", data={"response": f"Opened {label}."})
            except Exception as e:
                send_response(request_id, "error", error={"code": "OPEN_URL_FAILED", "message": f"Failed to open {label}", "details": str(e)})
            return

        # ── Direct Screen Action Fast-Path (matches PC execution logic) ──
        # Uses the exact same UIA, element ref, and OmniParser screen-action pipeline as PC.
        # Bypasses slow LLM classification to execute fast and glide the visual companion cursor.
        from main import extract_click_target, extract_locator_target
        click_target = extract_click_target(query)
        locator_target = extract_locator_target(query)
        is_click_cmd = bool(click_target) or query.lower().strip().startswith(("click ", "tap ", "press ", "select ", "hit ", "push "))
        is_locator_cmd = bool(locator_target) or is_click_cmd or query.lower().strip().startswith(("find ", "where ", "locate ", "show me ", "look for ", "spot "))
        if is_locator_cmd:
            target_name = click_target or locator_target or "target"
            send_response(request_id, "processing", data={"message": f"Locating {target_name} on screen with AI cursor...", "percent": 50})
            
            tutor_result = None
            try:
                from main import run as main_run
                tutor_result = await asyncio.to_thread(
                    main_run,
                    query,
                    agent_mode=False,
                )
            except Exception as exc:
                import logging
                logging.getLogger("blinky.agent_router").warning(f"In-process main_run failed: {exc}, using subprocess fallback")
                payload_in = {
                    "question": query,
                    "previous_question": None,
                    "progress": {},
                    "conversation_history": [],
                    "web_search_enabled": False,
                    "agent_mode": False,
                }
                tutor_result = await run_main_py_subprocess(payload_in, request_id)

            steps = tutor_result.get("steps", []) if tutor_result else []
            matched_step = next((s for s in steps if s.get("match")), None)
            if matched_step:
                match_obj = matched_step.get("match", {})
                mx = float(match_obj.get("x", 0))
                my = float(match_obj.get("y", 0))
                mw = float(match_obj.get("width", 0))
                mh = float(match_obj.get("height", 0))
                point_x = mx + mw / 2.0
                point_y = my + mh / 2.0

                # Convert screenshot space to physical screen pixel space (exact match with PC getPhysicalClickablePoint)
                screenshot_info = tutor_result.get("screenshot") or {}
                s_w = float(screenshot_info.get("width") or 0)
                s_h = float(screenshot_info.get("height") or 0)
                sc_w = float(screenshot_info.get("screen_width") or 0)
                sc_h = float(screenshot_info.get("screen_height") or 0)

                if s_w > 0 and sc_w > 0 and s_h > 0 and sc_h > 0:
                    cx = round(point_x * (sc_w / s_w))
                    cy = round(point_y * (sc_h / s_h))
                else:
                    cx = round(point_x)
                    cy = round(point_y)

                label = matched_step.get("target_text") or click_target or locator_target or target_name
                if cx is not None and cy is not None:
                    if is_click_cmd:
                        send_response(request_id, "processing", data={"message": f"Moving AI cursor to {label}...", "percent": 90})
                        # Emit action event so Tauri desktop glides the AI cursor overlay and dispatches the click
                        send_response(request_id, "action", data={
                            "type": "click",
                            "x": int(cx),
                            "y": int(cy),
                            "label": str(label),
                        })
                        send_response(request_id, "success", data={"response": f"Clicked {label}."})
                        return
                    else:
                        send_response(request_id, "action", data={
                            "type": "point",
                            "x": int(cx),
                            "y": int(cy),
                            "label": str(label),
                        })
                        send_response(request_id, "success", data={
                            "response": tutor_result.get("summary") or f"Located {label} on screen.",
                            "steps": steps,
                            "active_app": tutor_result.get("active_app", {}),
                            "ocr": tutor_result.get("ocr", {}),
                        })
                        return
            elif click_target or locator_target:
                target_to_open = click_target or locator_target
                from computer_use import is_web_destination, looks_like_app_name
                from computer_use.tools import normalize_app_name, APP_PROTOCOLS, APP_NAME_ALIASES
                norm_target = normalize_app_name(target_to_open)
                if is_web_destination(norm_target):
                    from computer_use.tools import open_web_destination_tool
                    send_response(request_id, "processing", data={"message": f"'{target_to_open}' is not on screen. Opening {target_to_open} in browser...", "percent": 90})
                    web_res = await asyncio.to_thread(open_web_destination_tool, norm_target)
                    if web_res.success:
                        send_response(request_id, "success", data={"response": f"I couldn't locate {target_to_open} on your screen, so I opened it in your browser."})
                        return
                elif norm_target in APP_PROTOCOLS or norm_target in APP_NAME_ALIASES or looks_like_app_name(norm_target):
                    from computer_use.tools import open_app_tool
                    send_response(request_id, "processing", data={"message": f"'{target_to_open}' is not on screen. Opening {target_to_open}...", "percent": 90})
                    app_res = await asyncio.to_thread(open_app_tool, target_to_open)
                    if app_res.success:
                        send_response(request_id, "success", data={"response": f"I couldn't locate {target_to_open} on your screen, so I launched the app for you."})
                        return
                send_response(request_id, "success", data={"response": f"I could not find '{target_to_open}' on your screen."})
                return

        preflight = classify_request(query, None, [], None, agent_mode=True)

        if preflight:
            intent = preflight.get("intent", "DESKTOP_AUTOMATION")
            extracted_params = preflight.get("extracted_params", {}) or {}
            from computer_use.vercel_engine import desktop_enabled
            if desktop_enabled() and not dedicated and intent in {"DESKTOP_REFS", "DESKTOP_AUTOMATION", "COMPUTER_USE", "LOCATOR", "SCREEN_EXPLANATION"}:
                cursor_sink = lambda kind, x, y, label: send_response(request_id, "action", data={"type": kind, "x": x, "y": y, "label": label})
                result = await asyncio.to_thread(run_desktop_request, query, time.perf_counter(), [], cursor_sink=cursor_sink)
                send_response(request_id, "success" if result["success"] else "error", data={"response": result["summary"], "tool": "agent-desktop", **result})
                return
            
            # Match the routing logic in main.py
            if intent == "OPEN_APP" and _has_computer_use_action(query):
                intent = "COMPUTER_USE"
                
            direct_result = None
            from computer_use.agent import STOP_SPOTIFY_RE
            if STOP_SPOTIFY_RE.match(query.strip().rstrip("?.!,;:")):
                send_response(request_id, "processing", data={"message": "Toggling media playback...", "percent": 50})
                direct_result = shortcut_tool("media_play_pause")
            elif intent == "WHATSAPP":
                wa_action = str(extracted_params.get("wa_action") or "status").lower().strip()
                wa_chat_name = extracted_params.get("wa_chat_name") or None
                wa_message = extracted_params.get("wa_message") or None
                send_response(request_id, "processing", data={"message": f"Querying WhatsApp ({wa_action})...", "percent": 50})
                from main import run_whatsapp_tool
                wa_result = await asyncio.to_thread(run_whatsapp_tool, wa_action, wa_chat_name, time.perf_counter(), [], wa_message)
                summary = wa_result.get("summary", "No WhatsApp response.")
                send_response(request_id, "success", data={"response": summary})
                return
            elif intent == "SPREADSHEET":
                from tools.spreadsheet_tool import normalize_spreadsheet_url
                target_url = normalize_spreadsheet_url(extracted_params.get("target_url"))
                extracted_params["target_url"] = target_url
                if "raw_prompt" not in extracted_params:
                    extracted_params["raw_prompt"] = query
                if extracted_params.get("action") == "type_in_cell":
                    cell = extracted_params.get("cell", "A1")
                    status_msg = f"Writing into cell {cell} in Microsoft Excel..."
                elif extracted_params.get("action") == "type_in_cells":
                    cells_desc = ", ".join(c.get("cell", "") for c in extracted_params.get("cells", []))
                    status_msg = f"Writing into cells {cells_desc} in Microsoft Excel..."
                else:
                    status_msg = "Opening Microsoft Excel spreadsheet..."
                send_response(request_id, "processing", data={"message": status_msg, "percent": 50})
                from main import run_spreadsheet_tool
                sheet_result = await asyncio.to_thread(run_spreadsheet_tool, extracted_params, time.perf_counter(), [])
                summary = sheet_result.get("summary", "Microsoft Excel action completed.")
                send_response(request_id, "success", data={"response": summary})
                return
            elif intent == "BROWSER_USE":
                from tools.browser_use_tool import run_browser_task
                task_desc = extracted_params.get("task", query)
                send_response(request_id, "processing", data={"message": "Starting autonomous browser agent...", "percent": 30})
                cursor_sink = lambda kind, x, y, label: send_response(request_id, "action", data={"type": kind, "x": x, "y": y, "label": label})
                bu_res = await run_browser_task(task_desc, cursor_sink=cursor_sink)
                summary = bu_res.get("result", "Browser task completed.")
                send_response(request_id, "success" if bu_res.get("success") else "error", data={"response": summary, "tool": "agent-browser", **bu_res})
                return
            elif intent == "WINDOWS_USE":
                send_response(request_id, "processing", data={"message": "Executing Windows automation...", "percent": 50})
                from main import run_windows_use_tool
                wu_result = await asyncio.to_thread(run_windows_use_tool, extracted_params, query, time.perf_counter(), [])
                summary = wu_result.get("summary", "Windows UI action completed.")
                send_response(request_id, "success", data={"response": summary, "tool": "windows_use"})
                return
            elif intent == "VIDEO_EDIT":
                send_response(request_id, "processing", data={"message": "Editing media with AiCut...", "percent": 50})
                from main import run_aicut_tool
                aicut_result = await asyncio.to_thread(run_aicut_tool, extracted_params, query, time.perf_counter(), [])
                summary = aicut_result.get("summary", "Media editing completed.")
                send_response(request_id, "success", data={"response": summary, "tool": "aicut"})
                return
            elif intent in {"INFORMATIONAL_CHAT", "CHAT"}:
                from main import answer_without_screen
                chat_res = await asyncio.to_thread(answer_without_screen, query)
                summary = chat_res.get("summary", "")
                send_response(request_id, "success", data={"response": summary})
                return
            elif intent == "MEDIA_PLAYBACK":
                from computer_use.agent import handle_media_playback_action
                direct_result = handle_media_playback_action(extracted_params, query)
            elif intent == "OPEN_APP":
                app = extracted_params.get("app_name")
                if app:
                    from computer_use.tools import APP_PROTOCOLS, APP_NAME_ALIASES, normalize_app_name
                    normalized = normalize_app_name(app)
                    is_known_app = normalized in APP_PROTOCOLS or normalized in APP_NAME_ALIASES
                    if is_known_app or not (is_web_destination(app) or is_in_app_action(app) or not looks_like_app_name(app)):
                        send_response(request_id, "processing", data={"message": f"Opening {app}...", "percent": 60})
                        direct_result = open_app_tool(app)
            elif intent == "SYSTEM_SHORTCUT":
                shortcut = extracted_params.get("shortcut")
                if shortcut:
                    send_response(request_id, "processing", data={"message": f"Triggering shortcut {shortcut}...", "percent": 60})
                    direct_result = shortcut_tool(shortcut)
            elif intent == "COMPUTER_USE":
                from computer_use.loop import run_computer_use_loop
                send_response(request_id, "processing", data={"message": "Running desktop automation loop...", "percent": 60})
                loop_result = run_computer_use_loop(query)
                if loop_result.get("success"):
                    send_response(request_id, "success", data={"response": loop_result.get("answer", "Task completed.")})
                else:
                    send_response(request_id, "error", error={"code": "COMPUTER_USE_FAILED", "message": loop_result.get("error", "Task failed"), "details": ""})
                return
                    
            if direct_result is None and intent in {"COMPUTER_USE", "DESKTOP_AUTOMATION"}:
                # Try regex-based try_run_agent_action fallback
                direct_result = try_run_agent_action(query)
                
            if direct_result is not None and not direct_result.success:
                # If a direct action was matched but failed (e.g. app not installed),
                # reset it to None so it can fall back to browser automation.
                direct_result = None

            if direct_result is not None:
                send_response(request_id, "success", data={"response": direct_result.message})
                return

            def is_screen_query(q: str, i: str) -> bool:
                if i in {"DESKTOP_AUTOMATION", "COMPUTER_USE"}:
                    return True
                lowered = q.lower().strip()
                screen_keywords = {"highlight", "point", "where is", "where's", "show me", "locate", "click", "click on", "select", "which button", "find", "tap", "press"}
                return any(k in lowered for k in screen_keywords)

            if is_screen_query(query, intent):
                from main import extract_click_target
                click_target = extract_click_target(query)
                is_click_cmd = bool(click_target) or query.lower().strip().startswith(("click", "tap", "press", "select"))

                if is_click_cmd:
                    target_name = click_target or "target"
                    send_response(request_id, "processing", data={"message": f"Locating {target_name} on screen with AI cursor...", "percent": 50})
                else:
                    send_response(request_id, "processing", data={"message": "Inspecting PC screen...", "percent": 50})

                from utils.screen_annotator import annotate_screenshot
                
                payload_in = {
                    "question": query,
                    "previous_question": None,
                    "progress": {},
                    "conversation_history": [],
                    "web_search_enabled": False,
                    "agent_mode": True if is_click_cmd else False,
                }
                tutor_result = None
                try:
                    from main import run as main_run
                    tutor_result = await asyncio.to_thread(
                        main_run,
                        query,
                        agent_mode=True if is_click_cmd else False,
                    )
                except Exception as exc:
                    import logging
                    logging.getLogger("blinky.agent_router").warning(f"In-process main_run failed: {exc}, using subprocess fallback")
                    tutor_result = await run_main_py_subprocess(payload_in, request_id)
                screenshot_path = tutor_result.get("screenshot", {}).get("path")
                steps = tutor_result.get("steps", [])

                if not is_click_cmd and any("click" in str(s.get("instruction", "")).lower() for s in steps):
                    is_click_cmd = True

                click_step = next((s for s in steps if s.get("match")), None)
                if is_click_cmd and click_step:
                    match_obj = click_step.get("match", {})
                    cx = match_obj.get("x")
                    cy = match_obj.get("y")
                    label = click_step.get("target_text") or click_target or "the target"
                    if cx is not None and cy is not None:
                        send_response(request_id, "processing", data={"message": f"Moving AI cursor to {label}...", "percent": 90})
                        # Emit action event so Tauri desktop can glide the AI cursor overlay and execute the click
                        send_response(request_id, "action", data={
                            "type": "click",
                            "x": int(cx),
                            "y": int(cy),
                            "label": str(label),
                        })
                        from computer_use.actuator import click_element
                        click_res = await asyncio.to_thread(click_element, x=int(cx), y=int(cy), name=str(label))
                        send_response(request_id, "success", data={"response": f"Clicked {label}."})
                        return
                elif is_click_cmd and not click_step and click_target:
                    # Target was not found on screen. Check if it's a known web destination or app to open as fallback
                    from computer_use import is_web_destination, looks_like_app_name
                    from computer_use.tools import normalize_app_name, APP_PROTOCOLS, APP_NAME_ALIASES
                    norm_target = normalize_app_name(click_target)
                    if is_web_destination(norm_target):
                        from computer_use.tools import open_web_destination_tool
                        send_response(request_id, "processing", data={"message": f"'{click_target}' is not on screen. Opening {click_target} in browser...", "percent": 90})
                        web_res = await asyncio.to_thread(open_web_destination_tool, norm_target)
                        if web_res.success:
                            send_response(request_id, "success", data={"response": f"I couldn't locate {click_target} on your screen, so I opened it in your browser."})
                            return
                    elif norm_target in APP_PROTOCOLS or norm_target in APP_NAME_ALIASES or looks_like_app_name(norm_target):
                        from computer_use.tools import open_app_tool
                        send_response(request_id, "processing", data={"message": f"'{click_target}' is not on screen. Opening {click_target}...", "percent": 90})
                        app_res = await asyncio.to_thread(open_app_tool, click_target)
                        if app_res.success:
                            send_response(request_id, "success", data={"response": f"I couldn't locate {click_target} on your screen, so I launched the app for you."})
                            return
                    send_response(request_id, "success", data={"response": f"I could not find '{click_target}' on your screen to click."})
                    return

                # Non-click screen queries (e.g. "where is...", "highlight..."): return annotated screenshot
                screenshot_b64 = None
                if screenshot_path and steps:
                    screenshot_b64 = await asyncio.to_thread(annotate_screenshot, screenshot_path, steps)

                payload = {
                    "response": tutor_result.get("summary", ""),
                    "steps": steps,
                    "active_app": tutor_result.get("active_app", {"title": "", "process": "", "supported": False}),
                    "ocr": tutor_result.get("ocr", {"count": 0, "items": []}),
                    "screenshot": tutor_result.get("screenshot"),
                }
                if screenshot_b64:
                    payload["screenshot_b64"] = screenshot_b64

                send_response(request_id, "success", data=payload)
                return
    except Exception as ex:
        import logging
        logging.getLogger("blinky.agent_router").warning(f"Error during local desktop routing check: {ex}")
 
 
    ai_open_url = resolve_ai_open_url_request(query)
    if ai_open_url:
        label, url = ai_open_url
        send_response(request_id, "processing", data={"message": f"Opening {label}...", "percent": 60})
        try:
            opened = await asyncio.to_thread(webbrowser.open, url)
            if not opened:
                raise RuntimeError("The default browser did not accept the AI-resolved open request")
            send_response(request_id, "success", data={"response": f"Opened {label}."})
        except Exception as e:
            send_response(request_id, "error", error={"code": "AI_OPEN_URL_FAILED", "message": f"Failed to open {label}", "details": str(e)})
        return
 
    browser_plan = plan_browser_action(query)
    if browser_plan.get("match"):
        send_response(request_id, "processing", data={
            "message": "Planning safe browser action...",
            "action": browser_plan.get("action", ""),
            "confidence": browser_plan.get("confidence", 0),
            "percent": 35,
        })
        try:
            if os.getenv("BLINKY_BROWSER_ENGINE", "agent-browser") == "agent-browser":
                from tools.browser_use_tool import run_browser_task
                result = await run_browser_task(query)
                send_response(request_id, "success" if result.get("success") else "error", data={"response": result.get("result"), **result})
                return
            result = await run_browser_plan(browser_plan)
            send_response(request_id, "success", data=result)
            return
        except Exception as e:
            send_response(request_id, "error", error={"code": "BROWSER_PLAN_FAILED", "message": "Failed to run browser action", "details": str(e)})
            return

    registry = await load_registry_async()
    
    # 1. Routing Phase
    tools_summary = ""
    for name, details in registry.items():
        tools_summary += f"- Name: {name}\n  Description: {details.get('description', '')}\n  Arguments: {details.get('arguments', [])}\n"

    routing_prompt = f"""
You are the Blinky AI agent router.
Here is a list of registered browser automation tools:
{tools_summary or "No registered tools yet."}

User query: "{query}"

Decide if the user query can be resolved by executing one or more of the registered tools above.
We support executing multiple tools concurrently (either the same tool with different arguments, or different tools) to satisfy the query.
Return a JSON object containing:
1. "match": boolean (true if one or more tools match, false otherwise)
2. "tool_calls": a list of tool call objects. Each object has:
   - "tool_name": string (the name of the matched tool)
   - "arguments": a dictionary of arguments extracted from the user query to pass to the tool
3. "confidence": integer between 0 and 100 representing your confidence level in the match or mismatch
4. "reasoning": string explaining the reasoning for your decision

Example matched response with multiple calls:
{{
  "match": true,
  "tool_calls": [
    {{ "tool_name": "lookup_youtube_stats", "arguments": {{ "channel_name": "@MrBeast" }} }},
    {{ "tool_name": "lookup_youtube_stats", "arguments": {{ "channel_name": "@PewDiePie" }} }}
  ],
  "confidence": 95,
  "reasoning": "The query asks for subscriber stats for MrBeast and PewDiePie, matching two calls to lookup_youtube_stats.",
  "arguments": {{}}
}}

Example unmatched response:
{{
  "match": false,
  "tool_calls": [],
  "confidence": 15,
  "reasoning": "The query asks for the weather, which none of the existing tools can resolve.",
  "arguments": {{}}
}}

Respond ONLY with valid JSON.
"""
    query_sig = get_query_signature(query)
    route_decision = None
    if query_sig in ROUTE_CACHE:
        route_decision = ROUTE_CACHE[query_sig]
    else:
        try:
            raw_decision = ask_text_model(routing_prompt)
            route_decision = parse_routing_decision(raw_decision)
            ROUTE_CACHE[query_sig] = route_decision
        except Exception as e:
            send_response(request_id, "error", error={"code": "LLM_ROUTING_ERROR", "message": "AI routing failed", "details": str(e)})
            return

    match = route_decision.get("match", False)
    confidence = int(route_decision.get("confidence", 0))
    reasoning = route_decision.get("reasoning", "")
    
    # Backward compatibility and extraction
    tool_calls = route_decision.get("tool_calls", [])
    if not tool_calls and route_decision.get("tool_name"):
        tool_calls = [{
            "tool_name": route_decision["tool_name"],
            "arguments": route_decision.get("arguments", {})
        }]

    # Routing confidence threshold check (>= 80)
    routing_confidence_low = False
    if match and confidence < 80:
        match = False
        routing_confidence_low = True

    raw_result = None
    combined_result = None
    new_tool_generated = False
    new_tool_name = None
    new_arguments = None
    
    successful_results = []
    failed_details = []

    if match and tool_calls:
        # Enforce rate-limit and resources: max 3 concurrent executions
        tool_calls = tool_calls[:3]
        
        send_response(request_id, "processing", data={
            "message": f"Routing to {len(tool_calls)} tool call(s) (Confidence: {confidence}%)...",
            "confidence": confidence,
            "reasoning": reasoning,
            "percent": 50
        })
        
        semaphore = asyncio.Semaphore(3)
        tasks = [
            execute_single_tool_call(tc, registry, query, semaphore, request_id)
            for tc in tool_calls
        ]
        
        execution_results = await asyncio.gather(*tasks, return_exceptions=True)
        
        for idx, res in enumerate(execution_results):
            if isinstance(res, Exception):
                failed_details.append(f"Tool call {idx} crashed: {str(res)}")
                continue
            success, result_data, error_details = res
            if success:
                successful_results.append(result_data)
            else:
                failed_details.append(f"Tool call {idx} failed: {error_details}")

        # Combine results
        if len(successful_results) == 1:
            combined_result = successful_results[0]
        elif len(successful_results) > 1:
            combined_result = {
                "combined_tool_outputs": successful_results
            }

    # Evaluate sufficiency using sufficiency_checker
    is_sufficient = False
    sufficiency_reason = "No successful tool execution"
    if combined_result:
        from utils.sufficiency_checker import check_sufficiency
        is_sufficient, sufficiency_reason = check_sufficiency(query, combined_result)

    if is_sufficient:
        raw_result = combined_result
    else:
        # Fallback / Unmatched: instead of generating a custom Playwright script, use web intelligence directly
        if combined_result:
            raw_result = combined_result
        else:
            send_response(request_id, "processing", data={
                "message": "No matching tools. Retrieving web intelligence...",
                "confidence": confidence,
                "reasoning": reasoning,
                "percent": 25
            })
            
            from wil.pipeline import WILPipeline
            pipeline = WILPipeline()

            def on_status(phase: str, status_data: dict) -> None:
                msg = status_data.get("message", f"Web search stage: {phase}")
                phase_percents = {
                    "planning": 30,
                    "retrieving": 50,
                    "acquiring": 70,
                    "processing": 85,
                    "reasoning": 90,
                }
                percent = phase_percents.get(phase, 25)
                send_response(request_id, "processing", data={
                    "message": msg,
                    "confidence": confidence,
                    "reasoning": reasoning,
                    "percent": percent
                })

            send_response(request_id, "processing", data={"message": "", "is_chunk": True})

            def on_chunk(chunk: str) -> None:
                send_response(request_id, "processing", data={"message": chunk, "is_chunk": True})

            try:
                pipeline_result = await pipeline.run(
                    query=query,
                    conversation_history=None,
                    on_status=on_status,
                    on_chunk=on_chunk
                )
                final_text = pipeline_result.get("synthesized_response", "")
                send_response(request_id, "success", data={"response": final_text})
                return
            except Exception as e:
                send_response(request_id, "error", error={
                    "code": "WIL_PIPELINE_ERROR",
                    "message": "Failed to retrieve web intelligence",
                    "details": str(e)
                })
                return

    # 3. Real-time Text Streaming Synthesis Phase
    if raw_result:
        send_response(request_id, "processing", data={"message": "", "is_chunk": True})
        
        full_synthesis = []
        def chunk_callback(chunk):
            full_synthesis.append(chunk)
            send_response(request_id, "processing", data={"message": chunk, "is_chunk": True})

        # Run block in threadpool executor to avoid blocking asyncio loop
        loop = asyncio.get_running_loop()
        await loop.run_in_executor(None, stream_synthesis_llm, query, raw_result, chunk_callback)

        final_text = "".join(full_synthesis)
        send_response(request_id, "success", data={"response": final_text})

        # Launch background tool generalization loop after success response has been sent to client
        if new_tool_generated:
            from utils.generalizer import generalize_tool
            asyncio.create_task(generalize_tool(
                new_tool_name,
                query,
                new_arguments,
                REGISTRY_PATH,
                audit_code
            ))


async def main():
    sys.stdout.reconfigure(line_buffering=True)
    
    # Startup Generalization Check for Legacy/Specific Tools
    try:
        registry = await load_registry_async()
        # Collect all tool names that are already generalized to skip them
        generalized_names = set()
        for name, details in registry.items():
            if details.get("status") == "generalized":
                generalized_names.add(name)
        
        for name, details in list(registry.items()):
            # Skip tools that are already generalized, or known static tools
            if name in generalized_names:
                continue
            if name in ("lookup_youtube_stats", "find_crypto_price"):
                continue
            from utils.generalizer import generalize_tool
            dummy_query = details.get("description", name)
            asyncio.create_task(generalize_tool(
                name,
                dummy_query,
                details.get("arguments", ["query"]),
                REGISTRY_PATH,
                audit_code
            ))
    except Exception:
        pass

    tasks = []
    while True:
        line = await asyncio.to_thread(sys.stdin.readline)
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        t = asyncio.create_task(handle_request(line))
        tasks.append(t)
    
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)

if __name__ == "__main__":
    asyncio.run(main())
