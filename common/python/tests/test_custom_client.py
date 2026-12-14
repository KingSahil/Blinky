import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from ai.custom_client import _extract_content, _parse_json, _post_with_fallback


class TestCustomClient(unittest.TestCase):
    def test_parse_json_strips_think_tags(self):
        raw = "<think>Here is the plan...</think>{\"intent\": \"TEST\", \"score\": 100}"
        parsed = _parse_json(raw)
        self.assertEqual(parsed, {"intent": "TEST", "score": 100})

    def test_parse_json_strips_markdown_code_blocks(self):
        raw = "```json\n{\"status\": \"ok\", \"count\": 5}\n```"
        parsed = _parse_json(raw)
        self.assertEqual(parsed, {"status": "ok", "count": 5})

    def test_extract_content_falls_back_to_reasoning(self):
        payload = {
            "choices": [
                {
                    "message": {
                        "content": "",
                        "reasoning_content": "{\"salvaged\": true}",
                    }
                }
            ]
        }
        content = _extract_content(payload)
        self.assertEqual(content, "{\"salvaged\": true}")

    def test_post_with_fallback_attempts_candidates(self):
        with patch("ai.custom_client._post") as mock_post:
            mock_post.side_effect = [
                RuntimeError("Invalid parameter: thinking"),
                {"choices": [{"message": {"content": "{\"ok\": true}"}}]},
            ]
            res = _post_with_fallback(
                {"model": "minimax-test"},
                "http://fake.api",
                "dummy_key",
                "minimax-test",
            )
            self.assertIn("choices", res)
            self.assertEqual(mock_post.call_count, 2)

    def test_openrouter_and_nanogpt_config_resolution(self):
        import os
        from ai.custom_client import _config
        from ai.client import _resolve_provider, has_vision_capability

        with patch.dict(
            os.environ,
            {
                "BLINKY_AI_PROVIDER": "openrouter",
                "OPENROUTER_API_KEY": "sk-or-v1-test",
            },
            clear=False,
        ):
            base_url, api_key, model = _config()
            self.assertEqual(base_url, "https://openrouter.ai/api/v1")
            self.assertEqual(api_key, "sk-or-v1-test")
            self.assertTrue(model)
            self.assertEqual(_resolve_provider(), "openrouter")
            self.assertTrue(has_vision_capability())

        with patch.dict(
            os.environ,
            {
                "BLINKY_AI_PROVIDER": "nanogpt",
                "NANOGPT_API_KEY": "sk-nano-test",
            },
            clear=False,
        ):
            base_url, api_key, model = _config()
            self.assertEqual(base_url, "https://nano-gpt.com/api/v1")
            self.assertEqual(api_key, "sk-nano-test")
            self.assertEqual(_resolve_provider(), "nanogpt")

    def test_provider_order_fallback_gemini_to_ollama(self):
        import os
        from ai.client import ask_model, ask_text_model, get_provider_chain

        with patch.dict(
            os.environ,
            {
                "BLINKY_AI_PROVIDER": "gemini",
                "GEMINI_API_KEY": "AIzaTestKey",
                "BLINKY_PROVIDER_ORDER": "gemini,ollama",
            },
            clear=False,
        ):
            self.assertEqual(get_provider_chain(), ["gemini", "ollama"])

            with (
                patch("ai.gemini_client.ask_gemini_vision", side_effect=RuntimeError("Gemini quota exceeded")),
                patch("ai.client.ask_ollama", return_value={"summary": "From Ollama", "steps": []}) as mock_ollama,
            ):
                res = ask_model("Inspect screen", Path("screen.png"))
                self.assertEqual(res["summary"], "From Ollama")
                mock_ollama.assert_called_once_with("Inspect screen", screenshot_path=Path("screen.png"))

            with (
                patch("ai.gemini_client.ask_gemini_text", side_effect=RuntimeError("Gemini down")),
                patch("ai.client.ask_ollama_text", return_value={"action": "reply"}) as mock_ollama_text,
            ):
                res = ask_text_model("Hello", max_tokens=150)
                self.assertEqual(res, {"action": "reply"})
                mock_ollama_text.assert_called_once_with("Hello", 150)

    def test_provider_order_fallback_groq_to_openrouter(self):
        import os
        from ai.client import ask_model, ask_text_model, get_provider_chain

        with patch.dict(
            os.environ,
            {
                "BLINKY_AI_PROVIDER": "groq",
                "GROQ_API_KEY": "gsk_test",
                "OPENROUTER_API_KEY": "sk-or-v1-test",
                "BLINKY_PROVIDER_ORDER": "groq,openrouter",
            },
            clear=False,
        ):
            self.assertEqual(get_provider_chain(), ["groq", "openrouter"])

            with (
                patch("ai.client.ask_groq_vision", side_effect=RuntimeError("Groq 429")),
                patch("ai.client.ask_custom_vision", return_value={"summary": "OpenRouter ok"}) as mock_or_vis,
            ):
                res = ask_model("Describe UI", Path("ui.png"))
                self.assertEqual(res["summary"], "OpenRouter ok")
                mock_or_vis.assert_called_once_with("Describe UI", Path("ui.png"), provider_override="openrouter")

            with (
                patch("ai.client.ask_groq_text", side_effect=RuntimeError("Groq rate limit")),
                patch("ai.client.ask_custom_text", return_value={"route": "chat"}) as mock_or_txt,
            ):
                res = ask_text_model("Hi", max_tokens=200)
                self.assertEqual(res, {"route": "chat"})
                mock_or_txt.assert_called_once_with("Hi", max_tokens=200, provider_override="openrouter", model_override=None)


if __name__ == "__main__":
    unittest.main()
