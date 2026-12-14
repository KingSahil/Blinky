from __future__ import annotations

import base64
import ctypes
import json
import os
import platform
import re
import time
from pathlib import Path
from typing import Any

import requests

from utils.logging import get_logger

LOGGER = get_logger("blinky.ollama")

DEFAULT_OLLAMA_URL = "http://localhost:11434/api/generate"
DEFAULT_OLLAMA_MODEL = "gemma4:e4b"
DEFAULT_OLLAMA_TIMEOUT_SECONDS = 90


def _get_ram_info_gb() -> tuple[float, float]:
    """Return (total_ram_gb, available_ram_gb), or (0.0, 0.0) if unavailable."""
    system = platform.system()
    if system == "Windows":
        class _MemoryStatusEx(ctypes.Structure):
            _fields_ = [
                ("dwLength", ctypes.c_ulong),
                ("dwMemoryLoad", ctypes.c_ulong),
                ("ullTotalPhys", ctypes.c_ulonglong),
                ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong),
                ("ullAvailPageFile", ctypes.c_ulonglong),
                ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong),
                ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
            ]

        mem = _MemoryStatusEx()
        mem.dwLength = ctypes.sizeof(_MemoryStatusEx)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(mem)):
            gb = 1024.0 * 1024.0 * 1024.0
            return mem.ullTotalPhys / gb, mem.ullAvailPhys / gb
    elif system == "Linux":
        try:
            total_kb = 0.0
            avail_kb = 0.0
            with open("/proc/meminfo", "r", encoding="utf-8") as f:
                for line in f:
                    if line.startswith("MemTotal:"):
                        total_kb = float(line.split()[1])
                    elif line.startswith("MemAvailable:"):
                        avail_kb = float(line.split()[1])
            return total_kb / (1024.0 * 1024.0), avail_kb / (1024.0 * 1024.0)
        except OSError:
            pass
    return 0.0, 0.0


def _is_short_on_ram() -> bool:
    total_gb, avail_gb = _get_ram_info_gb()
    if total_gb > 0 and total_gb <= 8.5:
        return True
    if avail_gb > 0 and avail_gb < 5.0:
        return True
    return False


def _unload_ollama_model(ollama_url: str, model: str) -> None:
    """Unload a model from Ollama memory immediately using keep_alive=0."""
    try:
        requests.post(
            ollama_url,
            json={"model": model, "prompt": "", "keep_alive": 0, "stream": False},
            timeout=5,
        )
        LOGGER.info("Unloaded Layer 1 Ollama model %s to free RAM", model)
    except Exception as exc:
        LOGGER.warning("Failed to unload Layer 1 Ollama model %s: %s", model, exc)


def _should_escalate_with_layer1(
    ollama_url: str, layer1_model: str, prompt: str, timeout_seconds: int
) -> bool:
    """Ask Layer 1 whether the task is complex enough to escalate to Layer 2."""
    triage_prompt = (
        "Classify if the following user task requires a larger, higher-knowledge model "
        "(multi-step reasoning, deep coding, or complex analysis) or can be handled by a small fast model. "
        'Reply ONLY with JSON: {"complex": true} or {"complex": false}.\n\n'
        f"Task:\n{prompt[:1200]}"
    )
    try:
        resp = requests.post(
            ollama_url,
            json={
                "model": layer1_model,
                "prompt": triage_prompt,
                "stream": False,
                "format": "json",
                "think": False,
                "options": {"temperature": 0.0, "num_predict": 40},
            },
            timeout=max(timeout_seconds, 30),
        )
        resp.raise_for_status()
        parsed = _parse_json(resp.json().get("response", ""))
        return bool(parsed.get("complex", False))
    except Exception as exc:
        LOGGER.debug("Layer 1 triage failed (%s); staying on Layer 1", exc)
        return False


def _select_ollama_model(ollama_url: str, prompt: str, timeout_seconds: int) -> str:
    """Select Layer 1 or escalate to Layer 2 with RAM-aware unloading."""
    layer1 = os.getenv("BLINKY_OLLAMA_MODEL", DEFAULT_OLLAMA_MODEL).strip() or DEFAULT_OLLAMA_MODEL
    layer2 = os.getenv("BLINKY_OLLAMA_SECONDARY_MODEL", "").strip()
    if layer2 and layer2 != layer1 and _should_escalate_with_layer1(ollama_url, layer1, prompt, timeout_seconds):
        if _is_short_on_ram():
            _unload_ollama_model(ollama_url, layer1)
        LOGGER.info("Escalating Ollama request from Layer 1 (%s) to Layer 2 (%s)", layer1, layer2)
        return layer2
    return layer1


def _ensure_json_prompt(prompt: str) -> str:
    if "json" not in prompt.lower():
        return f"{prompt}\n\nReply in valid JSON format: {{\"answer\": \"your result here\"}}"
    return prompt


def ask_ollama(prompt: str, screenshot_path: Path | str | None = None) -> dict[str, Any]:
    ollama_url = os.getenv("BLINKY_OLLAMA_URL", DEFAULT_OLLAMA_URL).strip() or DEFAULT_OLLAMA_URL
    timeout_seconds = _ollama_timeout_seconds()
    model = _select_ollama_model(ollama_url, prompt, timeout_seconds)

    payload: dict[str, Any] = {
        "model": model,
        "prompt": _ensure_json_prompt(prompt),
        "stream": False,
        "format": "json",
        # gemma4 and other thinking models consume their token budget on
        # chain-of-thought otherwise; force non-thinking responses.
        "think": False,
        "options": {
            "temperature": 0.1,
            "num_predict": 350,
        },
    }
    if screenshot_path:
        path = Path(screenshot_path)
        if path.exists():
            payload["images"] = [base64.b64encode(path.read_bytes()).decode("utf-8")]

    last_error: Exception | None = None
    for attempt in range(2):
        try:
            response = requests.post(
                ollama_url,
                json=payload,
                timeout=timeout_seconds,
            )
            response.raise_for_status()
            body = response.json()
            return _validate_response(_parse_json(body.get("response", "")))
        except requests.exceptions.Timeout as exc:
            LOGGER.warning("Ollama timed out after %s seconds on attempt %s", timeout_seconds, attempt + 1)
            raise RuntimeError(f"Ollama timed out after {timeout_seconds} seconds. Try Groq or a smaller local model.") from exc
        except Exception as exc:
            last_error = exc
            LOGGER.warning("Ollama attempt %s failed: %s", attempt + 1, exc)
            time.sleep(0.4)

    raise RuntimeError(
        f"Ollama did not return valid guidance. Is Ollama running with {model}? {last_error}"
    )


def ask_ollama_text(prompt: str, max_tokens: int = 300) -> dict[str, Any]:
    ollama_url = os.getenv("BLINKY_OLLAMA_URL", DEFAULT_OLLAMA_URL).strip() or DEFAULT_OLLAMA_URL
    timeout_seconds = _ollama_timeout_seconds()
    model = _select_ollama_model(ollama_url, prompt, timeout_seconds)

    try:
        response = requests.post(
            ollama_url,
            json={
                "model": model,
                "prompt": _ensure_json_prompt(prompt),
                "stream": False,
                "format": "json",
                # gemma4 and other thinking models consume their token budget on
                # chain-of-thought otherwise; force non-thinking responses.
                "think": False,
                "options": {
                    "temperature": 0.1,
                    "num_predict": max_tokens,
                },
            },
            timeout=timeout_seconds,
        )
    except requests.exceptions.Timeout as exc:
        raise RuntimeError(f"Ollama timed out after {timeout_seconds} seconds. Try Groq or a smaller local model.") from exc
    response.raise_for_status()
    body = response.json()
    return _parse_json(body.get("response", ""))



def _ollama_timeout_seconds() -> int:
    try:
        return max(5, int(os.getenv("BLINKY_OLLAMA_TIMEOUT", str(DEFAULT_OLLAMA_TIMEOUT_SECONDS)).strip()))
    except ValueError:
        return DEFAULT_OLLAMA_TIMEOUT_SECONDS


def _parse_json(text: str) -> dict[str, Any]:
    # LLMs frequently wrap JSON in markdown code fences even with format=json.
    cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip(), flags=re.IGNORECASE)
    try:
        return json.loads(cleaned)
    except json.JSONDecodeError:
        match = re.search(r"\{.*\}", cleaned, re.DOTALL)
        if not match:
            raise
        return json.loads(match.group(0))


def _validate_response(payload: dict[str, Any]) -> dict[str, Any]:
    summary = str(payload.get("summary", "")).strip() or "Here is the shortest visible path."
    steps = payload.get("steps", [])
    if not isinstance(steps, list):
        steps = []

    normalized_steps = []
    for index, step in enumerate(steps[:6], start=1):
        if not isinstance(step, dict):
            continue
        instruction = str(step.get("instruction", "")).strip()
        target_ref = str(step.get("target_ref", "")).strip()
        target_text = str(step.get("target_text", "")).strip()
        if instruction:
            normalized_steps.append(
                {
                    "step": int(step.get("step") or index),
                    "instruction": instruction,
                    "target_ref": target_ref,
                    "target_text": target_text,
                }
            )

    return {"summary": summary, "steps": normalized_steps, "warnings": []}
