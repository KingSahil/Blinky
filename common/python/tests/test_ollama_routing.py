import os
from unittest.mock import MagicMock, patch

from ai import ollama_client


def _mock_response(payload: dict) -> MagicMock:
    resp = MagicMock()
    resp.raise_for_status.return_value = None
    resp.json.return_value = payload
    return resp


def test_simple_task_stays_on_layer1(monkeypatch):
    monkeypatch.setenv("BLINKY_OLLAMA_MODEL", "qwen2.5:0.5b")
    monkeypatch.setenv("BLINKY_OLLAMA_SECONDARY_MODEL", "qwen2.5:7b")

    calls = []

    def fake_post(url, json=None, timeout=None):
        calls.append(json)
        if "Classify if the following user task" in json.get("prompt", ""):
            return _mock_response({"response": '{"complex": false}'})
        return _mock_response({"response": '{"answer": "ok"}'})

    with patch("ai.ollama_client.requests.post", side_effect=fake_post):
        res = ollama_client.ask_ollama_text("What is 2+2?")

    assert res == {"answer": "ok"}
    assert [c["model"] for c in calls] == ["qwen2.5:0.5b", "qwen2.5:0.5b"]
    assert all(c.get("keep_alive") != 0 for c in calls)


def test_complex_task_low_ram_unloads_layer1_before_layer2(monkeypatch):
    monkeypatch.setenv("BLINKY_OLLAMA_MODEL", "qwen2.5:0.5b")
    monkeypatch.setenv("BLINKY_OLLAMA_SECONDARY_MODEL", "qwen2.5:7b")

    calls = []

    def fake_post(url, json=None, timeout=None):
        calls.append(json)
        if "Classify if the following user task" in json.get("prompt", ""):
            return _mock_response({"response": '{"complex": true}'})
        if json.get("keep_alive") == 0:
            return _mock_response({"done": True})
        return _mock_response({"response": '{"answer": "deep"}'})

    with (
        patch("ai.ollama_client._get_ram_info_gb", return_value=(8.0, 3.2)),
        patch("ai.ollama_client.requests.post", side_effect=fake_post),
    ):
        res = ollama_client.ask_ollama_text("Design a distributed consensus algorithm.")

    assert res == {"answer": "deep"}
    assert len(calls) == 3
    assert calls[0]["model"] == "qwen2.5:0.5b"
    assert calls[1]["model"] == "qwen2.5:0.5b" and calls[1]["keep_alive"] == 0
    assert calls[2]["model"] == "qwen2.5:7b"


def test_complex_task_high_ram_skips_unload_and_loads_layer2(monkeypatch):
    monkeypatch.setenv("BLINKY_OLLAMA_MODEL", "qwen2.5:1.5b")
    monkeypatch.setenv("BLINKY_OLLAMA_SECONDARY_MODEL", "qwen2.5:7b")

    calls = []

    def fake_post(url, json=None, timeout=None):
        calls.append(json)
        if "Classify if the following user task" in json.get("prompt", ""):
            return _mock_response({"response": '{"complex": true}'})
        return _mock_response({"response": '{"answer": "deep"}'})

    with (
        patch("ai.ollama_client._get_ram_info_gb", return_value=(16.0, 10.5)),
        patch("ai.ollama_client.requests.post", side_effect=fake_post),
    ):
        res = ollama_client.ask_ollama_text("Design a distributed consensus algorithm.")

    assert res == {"answer": "deep"}
    assert [c["model"] for c in calls] == ["qwen2.5:1.5b", "qwen2.5:7b"]
    assert all(c.get("keep_alive") != 0 for c in calls)


def test_api_provider_simple_task_stays_on_layer1_to_save_tokens(monkeypatch):
    from ai import client as ai_client

    monkeypatch.setenv("BLINKY_AI_PROVIDER", "groq")
    monkeypatch.setenv("GROQ_API_KEY", "test-key")
    monkeypatch.setenv("BLINKY_GROQ_MODEL", "qwen/qwen3.8-27b")

    used_models = []

    def fake_call(provider, prompt, max_tokens, model_override=None):
        used_models.append(model_override or os.environ.get("BLINKY_GROQ_MODEL"))
        if "Classify if the following user task" in prompt:
            return {"complex": False}
        return {"answer": "fast-groq"}

    with patch("ai.client._call_text_provider", side_effect=fake_call):
        res = ai_client.ask_text_model("Summarize this short line.")

    assert res == {"answer": "fast-groq"}
    assert used_models == ["llama-3.1-8b-instant", "llama-3.1-8b-instant"]
    assert os.environ.get("BLINKY_GROQ_MODEL") == "qwen/qwen3.8-27b"


def test_auth_provider_complex_task_escalates_to_layer2(monkeypatch):
    from ai import client as ai_client

    monkeypatch.setenv("BLINKY_AI_PROVIDER", "openrouter")
    monkeypatch.setenv("OPENROUTER_API_KEY", "oauth-token")
    monkeypatch.setenv("BLINKY_OPENROUTER_MODEL", "openai/gpt-4o")

    used_models = []

    def fake_call(provider, prompt, max_tokens, model_override=None):
        used_models.append(model_override or os.environ.get("BLINKY_OPENROUTER_MODEL"))
        if "Classify if the following user task" in prompt:
            return {"complex": True}
        return {"answer": "pro-openrouter"}

    with patch("ai.client._call_text_provider", side_effect=fake_call):
        res = ai_client.ask_text_model("Architect a multi-region failover system.")

    assert res == {"answer": "pro-openrouter"}
    assert used_models == ["google/gemini-2.0-flash-exp:free", "openai/gpt-4o"]
    assert os.environ.get("BLINKY_OPENROUTER_MODEL") == "openai/gpt-4o"


def test_api_provider_triage_error_falls_back_to_layer2(monkeypatch):
    from ai import client as ai_client

    monkeypatch.setenv("BLINKY_AI_PROVIDER", "nanogpt")
    monkeypatch.setenv("NANOGPT_API_KEY", "oauth-token")
    monkeypatch.setenv("BLINKY_NANOGPT_MODEL", "claude-3-5-sonnet-20241022")

    used_models = []

    def fake_call(provider, prompt, max_tokens, model_override=None):
        used_models.append(model_override or os.environ.get("BLINKY_NANOGPT_MODEL"))
        if "Classify if the following user task" in prompt:
            raise RuntimeError("transient error")
        return {"answer": "fallback-layer2"}

    with patch("ai.client._call_text_provider", side_effect=fake_call):
        res = ai_client.ask_text_model("Explain quantum error correction.")

    assert res == {"answer": "fallback-layer2"}
    assert used_models == ["gpt-4o-mini", "claude-3-5-sonnet-20241022"]


def test_api_provider_layer1_execution_error_falls_back_to_layer2(monkeypatch):
    from ai import client as ai_client

    monkeypatch.setenv("BLINKY_AI_PROVIDER", "groq")
    monkeypatch.setenv("GROQ_API_KEY", "test-key")
    monkeypatch.setenv("BLINKY_GROQ_MODEL", "qwen/qwen3.8-27b")

    used_models = []

    def fake_call(provider, prompt, max_tokens, model_override=None):
        used_models.append(model_override or os.environ.get("BLINKY_GROQ_MODEL"))
        if "Classify if the following user task" in prompt:
            return {"complex": False}
        if model_override == "llama-3.1-8b-instant":
            raise RuntimeError("layer1 execution failed")
        return {"answer": "layer2-recovery"}

    with patch("ai.client._call_text_provider", side_effect=fake_call):
        res = ai_client.ask_text_model("Simple question.")

    assert res == {"answer": "layer2-recovery"}
    assert used_models == ["llama-3.1-8b-instant", "llama-3.1-8b-instant", "qwen/qwen3.8-27b"]


def test_vision_chain_skips_text_only_deepseek_when_vision_available(monkeypatch):
    from pathlib import Path
    from ai import client as ai_client

    monkeypatch.setenv("BLINKY_AI_PROVIDER", "deepseek")
    monkeypatch.setenv("BLINKY_PROVIDER_ORDER", "deepseek,groq")
    monkeypatch.setenv("DEEPSEEK_API_KEY", "ds-key")
    monkeypatch.setenv("GROQ_API_KEY", "gq-key")

    called = []

    def fake_vision(provider, prompt, screenshot_path):
        called.append(provider)
        return {"ok": True, "provider": provider}

    with patch("ai.client._call_vision_provider", side_effect=fake_vision):
        res = ai_client.ask_model("What is on screen?", Path("dummy.png"))

    assert res == {"ok": True, "provider": "groq"}
    assert called == ["groq"]
