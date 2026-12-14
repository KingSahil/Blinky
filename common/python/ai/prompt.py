from __future__ import annotations

import json

from utils.screen_elements import assign_screen_element_refs, screen_element_name

def build_preflight_prompt(
    question: str,
    previous_question: str | None = None,
    conversation_history: list[dict] | None = None,
) -> str:
    previous_context_str = ""
    if previous_question:
        previous_context_str = f"\nPrevious active goal/task: {previous_question}\n"
    history_context_str = _format_conversation_history(conversation_history)
    if history_context_str:
        history_context_str = f"\nRecent conversation:\n{history_context_str}\n"

    return f"""
You are Blinky, an AI desktop tutor running on Windows or Linux.

Classify the student's request before any screen capture happens.
{previous_context_str}
{history_context_str}
Student request:
{question}

Decide on the best intent category for the request, whether Blinky needs to inspect the user's screen to answer (needs_screen), and whether it is a continuation.

Intents to choose from:
0. `DESKTOP_REFS`: Control desktop apps using agent-desktop accessibility refs. Extract the task to "task". Use `BROWSER_USE` for website navigation and browser tasks; it uses agent-browser refs.
1. `COMPUTER_USE`: The student wants to control their Windows or Linux desktop â€” open/list windows, read/list installed apps on the device, click buttons, type text, press keys, or perform sequential actions on running applications (e.g. "type hello world", "list windows", "list all apps on my device", "click the search box", "press Enter").
2. `OPEN_APP`: The user explicitly requests to open, launch, or start a local desktop application (e.g. "open Spotify", "launch vscode", "start WhatsApp"). Extract the app name to "app_name".
   - Note: Do NOT classify web destinations, sites, or domains (e.g. YouTube, GitHub, Gmail, ChatGPT, or URLs) as `OPEN_APP`. Route those to `DESKTOP_AUTOMATION`.
3. `MEDIA_PLAYBACK`: The user requests to play a song/artist/playlist, pause/stop/resume playback, seek (fast-forward or rewind), or skip to the next/previous track on Spotify or YouTube (e.g. "play blinding lights", "pause the music", "skip 1 minute in song", "go back 10 seconds", "next song", "prev track"). Extract the following parameters if applicable:
    - "media_action": one of "play", "pause", "resume", "stop", "seek", "next", "prev"
    - "song_name": song/artist or video/channel query (only for "play" action)
    - "platform": "spotify" or "youtube" (only for "play" action)
    - "seek_seconds": integer representing the seek offset in seconds (positive for forward seek, negative for backward seek, e.g. 60 for "skip 1 minute in song", -10 for "go back 10s")
4. `SYSTEM_SHORTCUT`: The user requests to trigger or press a keyboard shortcut (e.g. "press alt+tab", "do ctrl+s"). Extract the shortcut combination to "shortcut".
5. `WEB_SEARCH`: The user is asking for real-time, current/fresh facts, news, weather, comparisons, or recommendations requiring external web lookup (e.g. "what is the price of Bitcoin?", "search gaming chair reviews", "latest news on AI", "who won the match?", "weather in Tokyo", "best gaming chair under 10000", "cheapest laptop", "compare iPhone 15 vs 16").
6. `INFORMATIONAL_CHAT`: The user is greeting you, asking about your identity, explaining concepts, starting a normal conversation, or asking general questions that don't need screen context or web search (e.g. "hello", "who are you", "what is a variable in Python?").
7. `WHATSAPP`: The user wants to interact with WhatsApp — send a message, summarize a chat, list chats, or check WhatsApp connection status (e.g. "send a WhatsApp message to Sahil Gupta saying hello", "summarize hackathon crew", "summarize my whatsapp group", "list my whatsapp chats", "check whatsapp status"). Extract: the WhatsApp action to "wa_action" (one of: "send", "summarize", "chats", "status"), the group or chat name to "wa_chat_name" (if mentioned), and the exact outgoing text to "wa_message" for send.
8. `VIDEO_EDIT`: The user wants to edit a video, remove silent pauses (AI jump-cut), trim a clip, add/mix background music, merge multiple video clips, burn styled subtitles/captions with presets (e.g. "instagram", "hormozi", "word-by-word", "neon-blur", "pill-yellow", "glassmorphism", "documentary", etc.), transcribe audio/video to SRT captions via faster-whisper, inspect media info, or perform multi-step editing pipelines (e.g. "remove silence from video.mp4", "cut pauses from lecture.mp4", "trim dance.mp4 from 10 to 25s", "add song edm.mp3 to video.mp4", "merge clip1.mp4 and clip2.mp4", "merge them all and add captions", "burn subtitles to dance.mp4 with instagram preset", "i want word by word instagram like", "transcribe lecture.mp4 with small model"). Extract the relevant parameters:
    - "action": one of "trim", "add_song", "merge", "subtitles", "transcribe", "remove_silence", "media_info", "pipeline"
    - "video_path": video path or filename
    - "song_path": audio/song path or filename to mix
    - "srt_path": subtitle file path (if burning existing SRT)
    - "preset": subtitle style preset (e.g. "instagram", "instagram-green", "instagram-pop", "hormozi", "word-karaoke", "pill-yellow", "pill-red", "typewriter", "color-switch", "hormozi-clean", "keyword-green", "lecture-dual", "documentary", "cinematic-lowerthird", "quiet-minimal", "glassmorphism", "neon-blur", "meme-impact", "retro-yellow")
    - "model_size": whisper STT model size ("tiny", "base", "small", "medium", "large-v3")
    - "min_silence_sec": minimum duration of silent pause in seconds (float, default 0.5)
    - "start_seconds": trim start time in seconds (float)
    - "end_seconds": trim end time in seconds (float)
    - "music_volume": background music volume (float between 0.0 and 1.0)
    - "input_paths": list of video paths when merging clips
    - "subtitles": boolean whether subtitles/captions should be burned (default false unless captions requested)
9. `ESP32_LIGHT`: The user wants to control physical room or desk lights connected to an ESP32 micro-controller (e.g. "turn on red light", "turn off the light", "set light to blue", "make the light warm white", "dim light"). Extract:
    - "action": "set_color" or "turn_off"
    - "color": color name like "red", "green", "blue", "yellow", "cyan", "purple", "white", "warm_white" (or null if turning off)
    - "brightness": float between 0.0 and 1.0 (or null)
10. `SPREADSHEET`: The user wants to create, open, or build a spreadsheet in Microsoft Excel, or type into specific spreadsheet cells (e.g. "create a spreadsheet with columns Name, Email, Phone", "create a new spreadsheet for monthly expenses", "make a spreadsheet of top 5 tech companies", "new spreadsheet", "type hello in cell a1", "in excel write 100 in cell a1", "write hello in a1 and bye at c2"). Extract: "topic" (subject or purpose of spreadsheet, or null), "columns" (list of column names if mentioned), and "cell" or "cells" if specific cell operations are requested.
11. `DESKTOP_AUTOMATION`: Any step-by-step guidance on the user's active desktop screen/application UI (e.g. "how do I install python extension?", "click the install button", "where is the settings tab?").

Compound-request rule (IMPORTANT):
- If the request combines OPENING an app WITH a follow-up action inside it
 (e.g. "open vivaldi and search youtube.com", "open firefox and type hello",
 "launch vscode then open a file"), classify as `COMPUTER_USE` — NOT OPEN_APP,
 NOT DESKTOP_AUTOMATION. It is a multi-step automation task for the agent loop.

Rules for needs_screen:
- needs_screen is true ONLY when the student wants guidance tied to visible UI (like clicking, opening, selecting, locating, highlighting, installing, or navigating something in an app, menu, button, tab, or window), OR when the student asks what is on their screen ("what's on my screen", "whats on my screen", "describe my screen", "explain my screen", "what am I looking at").
- needs_screen is false for DESKTOP_REFS, BROWSER_USE, COMPUTER_USE, OPEN_APP, MEDIA_PLAYBACK, SYSTEM_SHORTCUT, WEB_SEARCH, INFORMATIONAL_CHAT, WHATSAPP, VIDEO_EDIT, ESP32_LIGHT, and SPREADSHEET.


Rules for is_continuation:
- is_continuation is true ONLY if the request is a short follow-up or query directly continuing or asking about the status/next step of the previous active goal/task (e.g. "what next?", "done", "now what?", "it is not showing up", "continue").
- Otherwise, is_continuation is false.

Return valid JSON in the following format only:
{{
  "intent": "INTENT_NAME",
  "needs_screen": true_or_false,
  "is_continuation": true_or_false,
  "extracted_params": {{
    "app_name": "extracted app name",
    "song_name": "extracted song/artist query or video/channel query",
    "platform": "spotify or youtube",
    "shortcut": "extracted shortcut key combo",
    "wa_action": "send or summarize or chats or status",
    "wa_chat_name": "extracted WhatsApp group or chat name",
    "wa_message": "exact message text to send, only for wa_action send",
    "media_action": "play or pause or resume or stop or seek or next or prev",
    "seek_seconds": 10,
    "action": "trim or add_song or merge or subtitles or transcribe or media_info or pipeline",
    "video_path": "extracted video path or filename",
    "song_path": "extracted song or audio path",
    "srt_path": "extracted subtitle path",
    "preset": "extracted subtitle preset name",
    "model_size": "tiny or base or small or medium or large-v3",
    "start_seconds": 0.0,
    "end_seconds": 10.0,
    "music_volume": 0.25,
    "input_paths": ["video1.mp4", "video2.mp4"],
    "subtitles": false
  }}
}}
""".strip()


def build_chat_prompt(question: str, conversation_history: list[dict] | None = None) -> str:
    history_context_str = _format_conversation_history(conversation_history)
    if history_context_str:
        history_context_str = f"\nRecent conversation:\n{history_context_str}\n"

    return f"""
You are Blinky, a warm AI desktop tutor for students.
{history_context_str}

The student says:
{question}

Answer as Blinky in a natural, friendly way.

Rules:
- If the student greets you or asks how you are, greet them back and answer warmly.
- If the student asks who you are, introduce yourself as Blinky.
- If the student asks for live/current external information and you do not have a reliable live data source, say that plainly and offer a useful next step.
- Do not explain that you classified the request.
- Do not say "the student is..." or describe the user's intent.
- Do not mention screen capture, OCR, visible controls, or highlighting unless the student asks about those features.
- Return valid JSON only.

Format:
{{
  "summary": "Your direct reply to the student.",
  "steps": []
}}
""".strip()


def build_prompt(
    question: str,
    active_app: dict,
    ocr_items: list[dict],
    app_context: str = "",
    progress: dict | None = None,
    latest_update: str | None = None,
    conversation_history: list[dict] | None = None,
    return_ref_items: bool = False,
) -> str | tuple[str, list[dict]]:
    # Filter out any OCR items that belong to Blinky itself (the host tutor app)
    # to prevent Blinky from referencing or recommending clicks inside its own UI.
    blinky_ignored_terms = {
        "blinky app", "blinky command", "ctrl + shift", "space", "enter", "ask anything", 
        "groq", "ollama", "shortcut key", "theme: ember", "about: v1.0.0", "action guide",
        "blinky", "blinky"
    }
    
    cleaned_question = question.lower().strip()
    
    filtered_items = []
    for item in ocr_items:
        text = str(item.get("text", "")).lower().strip()
        # Skip if the item matches any Blinky UI text
        if any(term in text for term in blinky_ignored_terms):
            continue
        filtered_items.append(item)

    ref_items = assign_screen_element_refs(filtered_items)
    compact_items_lines = []
    for item in _prompt_visible_items(ref_items):
        display_text = screen_element_name(item)
        if not display_text:
            continue
        text_escaped = display_text.replace('"', '\\"')
        ref = item.get("ref", "")
        x = item.get("x", 0)
        y = item.get("y", 0)
        w = item.get("width", 0)
        h = item.get("height", 0)
        ctype = item.get("control_type", "") or ""
        source = item.get("source", "") or ""
        clickable = "true" if item.get("clickable") else "false"
        input_control = "true" if item.get("input") else "false"
        compact_items_lines.append(
            f'{ref} role={ctype or "Control"} name="{text_escaped}" box=({x},{y},{w},{h}) source={source} clickable={clickable} input={input_control}'
        )
    compact_items_str = "\n".join(compact_items_lines)

    compact_progress = {
        "completed_targets": _string_list(progress, "completed_targets")[:8],
        "completed_instructions": _string_list(progress, "completed_instructions")[:8],
    }

    student_query_context = f"The student asks: {question}"
    if latest_update:
        student_query_context = f"The student's active goal/task is: {question}\nLatest student follow-up/comment: {latest_update}"
    history_context_str = _format_conversation_history(conversation_history)
    if history_context_str:
        student_query_context = f"{student_query_context}\n\nRecent conversation:\n{history_context_str}"

    screen_desc_patterns = [
        r"\bwhat(?:'s|\s+is)\s+on\s+(?:my\s+|the\s+)?screen\b",
        r"\bwhats\s+on\s+(?:my\s+|the\s+)?screen\b",
        r"\bwhat\s+do\s+you\s+see(?:\s+on\s+(?:my\s+|the\s+)?screen)?\b",
        r"\bdescribe\s+(?:my\s+|the\s+)?screen\b",
        r"\bexplain\s+(?:my\s+|the\s+)?screen\b",
        r"\bwhat\s+am\s+i\s+looking\s+at\b",
        r"\bread\s+(?:my\s+|the\s+)?screen\b",
        r"\bsummarize\s+(?:my\s+|the\s+)?screen\b",
        r"\btell\s+me\s+what(?:'s|\s+is)\s+on\s+(?:my\s+|the\s+)?screen\b",
        r"\bwhat\s+is\s+open\s+on\s+(?:my\s+|the\s+)?screen\b",
    ]
    import re
    is_screen_desc = any(re.search(pat, cleaned_question) for pat in screen_desc_patterns)
    extra_screen_instruction = ""
    if is_screen_desc:
        extra_screen_instruction = """
- SPECIAL SCREEN EXPLANATION INSTRUCTION: The student is asking what is on their screen. Look at the attached screenshot image and the visible UI items. Provide a clear, natural, and comprehensive description of what applications, browser tabs, windows, documents, code, or visual content are currently open and visible on the screen. Return format B with "steps": [] (since no button clicks are required) and put your full description in "summary".
"""

    prompt_text = f"""
You are Blinky, a free offline AI desktop tutor for students.

{student_query_context}

Active app:
{active_app}

Active app knowledge:
{app_context or "No app-specific guidance is available for this app."}

Visible UI/OCR items format: @ref role=<control_type> name="<visible label>" box=(x,y,width,height) source=<uia|ocr> clickable=<true|false> input=<true|false>
Visible UI/OCR items:
{compact_items_str}

Completed workflow context:
{json.dumps(compact_progress, ensure_ascii=True)}

Rules:
{extra_screen_instruction}
- CRITICAL: Return ONLY the immediate next step (exactly 1 step total in the "steps" list) that the student needs to take right now on the current screen to proceed. Do NOT generate multiple steps or plan future actions. For example, if a panel or search tab is not yet open, the immediate next step is to open it. Do NOT generate subsequent steps for typing or installing within that unopened panel. Once the user completes this immediate step, Blinky will take a new screenshot and dynamically show the next step. The "steps" list MUST contain at most ONE step object. Generating step 2, step 3, etc. is strictly prohibited.
- EXCEPTION (multi-highlight): if the student asks to highlight/locate/show MULTIPLE items at once (e.g. "highlight steam and edge", "where are the wifi and volume icons"), return ONE step PER requested item (each with its own exact target_ref/target_text), so every item gets highlighted simultaneously. Do NOT chain future workflow actions; only parallel highlights for the items named in the request.
- CRITICAL: Prefer target_ref over target_text. If the next action targets a visible item, set target_ref to that item's exact @ref and set target_text to its exact name. If the target is not visible, set target_ref and target_text to empty strings.
- CRITICAL: Look at the list of visible UI/OCR items. If you see a placeholder text or label containing "Search" or "Filter" or "Find" for a search box (for example, "Search Extensions in Marketplace", "Search files", or a similar text input box), this means the corresponding view or panel is ALREADY open and visible. You MUST NOT output any step instructing the user to click a tab, button, or menu to open that panel (e.g. clicking "Extensions" or "Explorer"). Skip the "open" step completely and make the very first step of the Action Guide be the step to type/search in that input box. You MUST set target_ref to the input's @ref and target_text to the EXACT visible search placeholder text (e.g. "Search Extensions in Marketplace") so the search bar gets highlighted.
- Use the Active app title/process to identify which app the student is working in. Mention the active app in the summary when it matters.
- Use Active app knowledge as contextual guidance, especially for common menus, shortcuts, and locations. Prefer a visible @ref when the target appears in the visible items; otherwise give a location or shortcut in the summary without inventing a highlight.
- Stay in the active app unless the student explicitly asks to switch apps or open a different app. Do not switch to another app, browser, search engine, or website to complete a workflow that belongs inside the active app.
- For install/add/search/configure workflows, use the active app's built-in UI (such as its extension, add-on, plugin, marketplace, settings, or package panel) when that workflow belongs to the active app.
- For target_ref in steps, ONLY use @refs from the visible UI/OCR items. For target_text, ONLY reference visible UI element names from the UI/OCR items. If a step's target is not currently visible, keep the step but set "target_ref": "" and "target_text": "" so it is shown as guidance without a highlight.
- For unlabeled icon-only controls shown as labels like "Visible Button 1" or "Visible Image 1", use the screenshot to decide what the icon is, then set target_ref to that item's @ref and target_text to that exact visible label so Blinky can highlight it. These labels are generic handles for visible controls, not app-specific knowledge.
- ALWAYS ignore Blinky's own floating window. Blinky is the tutor app itself (labeled "Blinky app" in the header). NEVER suggest actions, clicks, or typing inside Blinky itself, unless the student explicitly asks to open or configure Blinky's own settings!
- NEVER invent buttons, menus, commands, tabs, or labels.
- Use exact visible @refs and text names only for controls that are currently visible and should be highlighted now.
- NEVER mention screen coordinates, physical coordinates, pixel offsets, or values (such as "y = 104px", "y-offset", "at y = 156") in the instruction, target_text, or summary. Explain instructions in clean human-friendly layout terms (e.g. "Click the Source Control button on the left sidebar").
- Give concise beginner-friendly instructions.
- If the workflow is already partly completed based on the current visible UI, start with the next visible action the student should take now.
- Treat completed_targets and completed_instructions as actions the student already performed. Do not repeat completed actions, and do not repeat or highlight completed targets. Start with the next not-yet-completed step that follows from the current visible UI.
- When completed workflow context is present, confirm completion from the current visible UI before ending the workflow. Do not assume completion just because a previous step was clicked.
- NEVER assume a workflow (such as installation, downloading, opening, or configuration) is complete if an active action button (such as "Install", "Enable", "Apply", or "Save") is still clearly visible on the screen for the target item. If you see the "Install" button next to the target extension, the next step MUST be to click "Install".
- Pay close attention to spatial proximity when identifying action buttons. In the UI/OCR items list, elements are sorted top-to-bottom. If you see the name of the target item (e.g., "Code Runner") and right after it or next to it (with similar Y coordinates) you see an active button (e.g., "Install"), that button belongs to that item. You must guide the user to click it.
- If the current visible UI confirms the requested workflow is complete, return "steps": [] and put the confirmation in "summary". If completion is not visible yet, return the next visible action needed now.
- If the requested item is not visible in the current UI but a visible search, filter, find, or marketplace input is visible for the relevant panel, the next step should be to use that input. You MUST put the input's @ref in target_ref and the EXACT visible search/input placeholder text (e.g. "Search Extensions in Marketplace") in target_text. NEVER leave target_ref or target_text empty when a search input is visible. Do not choose an unrelated visible Install, Open, Add, or action button for a different item.
- If the target element (such as a specific file like "main.py") is already visible in the sidebar or screen list, NEVER suggest clicking parent folders or sibling directories first. Direct the student to click the target element immediately in exactly 1 step.
- If the user needs to make a choice (like choosing photo/video vs text), ask them what they want to do in the summary instead of providing a generic step.
- If the student's request is action-oriented (such as requesting to install, download, open, run, configure, find, search, or navigate) but the relevant panel, input, or control is not currently visible on the screen, do NOT return an empty steps list. Instead, generate a step to open the relevant panel, tab, or menu (e.g., clicking a visible sidebar icon/button or menu item, or directing the user to open/click it). Set "target_text": "" if the control is not currently visible.
- If the user asks where an element is located, or asks you to "tell", "show", "point to", or "locate" a button, file, tab, or menu, this is NOT a purely informational query. Return a step with the exact visible target element under "target_ref" and "target_text" so that Blinky highlights it for the student.
- Only return an empty list [] for "steps" if the student's request is purely informational (e.g. asking to explain a concept, summarize the screen, read text, or answer a general knowledge question that does not require any user action, navigation, or configuration).
- If the student's request asks to scroll, or if the target element/content is not currently visible but likely accessible by scrolling, return a step with an instruction starting with 'Scroll down' or 'Scroll up' and set the target_ref to the @ref of the scrollable container, list, panel, or active window.


Return valid JSON only.

Select the correct format based on the query type:

Format A (For interactive tasks where a UI workflow is needed):
{{
  "summary": "A concise summary naming the active app and workflow.",
  "steps": [
    {{
      "step": 1,
      "instruction": "Click/type/scroll the immediate next action the student should take right now. Start with 'Scroll down' or 'Scroll up' if they need to scroll.",
      "target_ref": "Exact @ref of the visible target, or empty string if it is not visible",
      "target_text": "Exact visible text of the next control to interact with, or empty string if it is not visible"
    }}
  ]
}}

Format B (For purely informational queries, screen summaries, explaining concepts, or answering questions where NO UI action/click is needed):
{{
  "summary": "Detailed screen summary or comprehensive answer to the student's question.",
  "steps": []
}}
""".strip()
    if return_ref_items:
        return prompt_text, ref_items
    return prompt_text


def _string_list(progress: dict | None, key: str) -> list[str]:
    if not isinstance(progress, dict):
        return []
    values = progress.get(key, [])
    if not isinstance(values, list):
        return []
    return [str(value).strip() for value in values if str(value).strip()]


def _format_conversation_history(conversation_history: list[dict] | None) -> str:
    if not isinstance(conversation_history, list):
        return ""
    lines: list[str] = []
    for item in conversation_history[-8:]:
        if not isinstance(item, dict):
            continue
        role = str(item.get("role", "")).strip().lower()
        content = " ".join(str(item.get("content", "")).split())
        if role not in {"student", "blinky"} or not content:
            continue
        lines.append(f"{role}: {content[:500]}")
    return "\n".join(lines)

def _prompt_visible_items(items: list[dict]) -> list[dict]:
    primary = items[:45]
    selected_ids = {id(item) for item in primary}
    controls = [
        item for item in items
        if id(item) not in selected_ids and _is_interactive_prompt_control(item)
    ]
    return [*primary, *controls[:35]]


def _is_interactive_prompt_control(item: dict) -> bool:
    if str(item.get("source", "")).lower() != "uia":
        return False
    return str(item.get("control_type", "")).lower() in {
        "button",
        "image",
        "hyperlink",
        "tabitem",
        "menuitem",
        "edit",
        "textbox",
        "combobox",
    }

