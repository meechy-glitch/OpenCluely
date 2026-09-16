# OpenCluely — Architecture (Phase 1)

> A reverse-engineered, code-grounded map of how this app actually works as of branch
> `fix/interview-fixes`. Every claim here is traceable to a file/line. Where the
> *intended* design and the *actual* implementation diverge, that divergence is called
> out explicitly — those gaps drive most of the findings in `AUDIT.md`.

## 1. What this app is

OpenCluely is an **Electron desktop "interview assistant"**. It runs as a set of always-on-top,
screen-capture-resistant overlay windows that disguise themselves as a system utility
("Terminal", "Activity Monitor", "System Settings"). It listens to the microphone, transcribes
speech, and feeds the transcript (plus optional screenshots and uploaded documents) to an LLM,
then whispers back concise answers in a chat overlay.

**Important framing correction up front.** The mental model in the task ("mic + system/interviewer
audio → speaker identification → transcription → model decides to respond") is *not* what the code
does. In reality:

- Only **one audio source** is captured: the default system microphone via `sox` (`speech-worker.js:54-72`).
  There is **no system/loopback capture** and **no second stream**.
- There is **no speaker identification / diarization** anywhere in the codebase. The only thing that
  even mentions "interviewer vs interviewee" is a *prompt string* telling the LLM to "only answer the
  interviewer's questions" (`src/services/llm.service.js:397`). The model is handed an undifferentiated
  blob of text and asked to guess who said what.
- The model does **not** "decide whether to respond." Every finalized transcript chunk is unconditionally
  sent to the LLM after a debounce (`main.js:240-256`).

So the real pipeline is simpler — and more fragile — than the conceptual one. Keep that in mind
throughout.

## 2. Tech stack & external dependencies

| Concern | What's actually used | Where |
|---|---|---|
| App shell | Electron 29 (main + renderer processes) | `package.json`, `main.js` |
| Transcription (STT) | **Groq Whisper** (`whisper-large-v3-turbo`) over HTTP | `speech-worker.js:100-105` |
| Audio capture | **`sox`** external binary, spawned as child process | `speech-worker.js:59-72` |
| LLM (text + vision) | **Groq chat completions** (Llama 3.x / Llama-4-Scout vision) | `src/services/llm.service.js` |
| Screenshot | Electron `desktopCapturer` + `nativeImage` | `src/services/capture.service.js` |
| Document ingest | `pdf-parse` (PDF), `mammoth` (DOCX) | `main.js:289-325` |
| Markdown render (chat) | local `lib/markdown.js` (HTML-escaping) | `chat.html:1163` |
| Markdown render (popup) | `marked` from CDN (NOT escaping) | `llm-response.html:811,854` |
| Logging | Winston + daily-rotate-file → `~/.OpenCluely/logs` | `src/core/logger.js` |

**Declared-but-unused / vestigial dependencies** (see AUDIT): `microsoft-cognitiveservices-speech-sdk`
(Azure — replaced by Groq Whisper but key still in `.env` and referenced in comments),
`@google/generative-ai` (Gemini — replaced by Groq but the entire `prompt-loader.prepareGeminiRequest`
path and several `*-gemini-*` IPC names remain), and `node-record-lpcm16` (never imported; `sox` is
spawned directly).

**OS-level dependencies & permissions:** microphone access (granted in `main.js:162-172`), screen
recording permission (for `desktopCapturer`), the `sox` binary on `PATH`, and outbound HTTPS to
`api.groq.com`. Renderer windows additionally fetch JS/CSS from `cdn.jsdelivr.net`,
`cdnjs.cloudflare.com`, and `cdn.tailwindcss.com` at load time.

## 3. Process & module topology

```
┌──────────────────────────────── ELECTRON MAIN PROCESS ────────────────────────────────┐
│                                                                                        │
│  main.js  ── ApplicationController (orchestrator, IPC hub, global shortcuts)           │
│     │                                                                                  │
│     ├── src/core/config.js      (in-memory config tree; env-derived API keys)          │
│     ├── src/core/logger.js      (Winston service loggers)                              │
│     │                                                                                  │
│     ├── Services (singletons)                                                          │
│     │     ├── capture.service.js   desktopCapturer → JPEG buffer                       │
│     │     ├── llm.service.js       Groq chat/vision, model+key rotation, fallbacks     │
│     │     └── speech.service.js    EventEmitter wrapper over a forked child process    │
│     │                                                                                  │
│     ├── Managers (singletons)                                                          │
│     │     ├── window.manager.js    creates/positions 4 BrowserWindows, stealth,        │
│     │     │                        always-on-top enforcement, screen tracking          │
│     │     └── session.manager.js   in-memory conversation history + skill prompts      │
│     │                                                                                  │
│     └── prompt-loader.js          loads prompts/dsa.md, injects language directives    │
│                                                                                        │
│   forks ▼ (child_process.fork, ELECTRON_RUN_AS_NODE=1 → pure Node)                     │
│  ┌───────────────────────────────────────────────────────────────────────────────┐   │
│  │ speech-worker.js   spawn `sox` → temp_audio.wav → Groq Whisper → IPC messages   │   │
│  │                    (isolated to dodge Electron/Chromium TLS conflicts)          │   │
│  └───────────────────────────────────────────────────────────────────────────────┘   │
└────────────────────────────────────────────────────────────────────────────────────────┘
        ▲ contextBridge IPC (preload.js)                          ▲ webContents.send
        │                                                         │
┌───────┴──────────────── RENDERER WINDOWS (contextIsolation: true, nodeIntegration: false) ──┐
│  index.html      → src/ui/main-window.js     toolbar / control strip ("main")               │
│  chat.html       → inline JS + lib/markdown.js   PRIMARY surface: transcript + AI answers   │
│  llm-response.html → inline JS + CDN marked   popup AI panel (mostly loading/legacy)        │
│  settings.html   → src/ui/settings-window.js  language / skill / icon / API-key config      │
└─────────────────────────────────────────────────────────────────────────────────────────────┘
```

> Note: `src/ui/chat-window.js` and `src/ui/llm-response-window.js` exist on disk but are **not loaded**
> by any HTML file (`chat.html`/`llm-response.html` use inline scripts). They are dead/legacy. Only
> `main-window.js` and `settings-window.js` are actually referenced.

## 4. Entry point & startup sequence

`new ApplicationController()` at `main.js:1411` is the single entry. Constructor wires stealth
(`setupStealth`), then `setupEventHandlers` registers Electron lifecycle hooks plus **all** IPC
handlers and service event handlers.

On `app.whenReady()` → `onAppReady()` (`main.js:81-127`):

1. Force stealth app name to `"Terminal "` (note trailing space).
2. `setupPermissions()` — auto-grant mic/camera/display-capture to any requester.
3. `setupNetworkConfiguration()` — spoof User-Agent for Google/Azure endpoints and trust
   `generativelanguage.googleapis.com` certs (both now dead since Gemini/Azure are unused).
4. 200 ms sleep, then `windowManager.initializeWindows()` builds the 4 windows.
5. `setupGlobalShortcuts()` registers ~16 global accelerators.
6. **Auto-start recording** (`speechService.startRecording()`) and show the chat window immediately.
7. Set dock icon, mark `isReady = true`.

Failure anywhere here calls `app.quit()` (`main.js:121-126`).

### Global shortcuts (`main.js:174-204`)
`Cmd/Ctrl+Shift+S` screenshot → LLM · `+V` toggle visibility · `+I`/`Alt+A` toggle click-through ·
`+C` chat · `+\` clear memory · `Cmd+,` settings · `Alt+R` toggle mic · `+Shift+X` cycle response
length (simple/medium/complex) · `+Shift+Z` help overlay · arrows move window or navigate skill
depending on interaction mode.

## 5. Data flow A — Audio → transcription → LLM → answer

This is the core loop. End to end:

```
 microphone
    │  (sox: record until 0.9s of <1% silence)            speech-worker.js:54-72
    ▼
 temp_audio.wav  ──(>2KB?)──►  Groq Whisper transcription   speech-worker.js:93-105
    │                              │ (whisper-large-v3-turbo, lang=en)
    │                              ▼
    │                       IPC {type:'transcription', text}  → speech.service.js:147-149
    │                              ▼  (EventEmitter 'transcription')
    │   ApplicationController.on('transcription')              main.js:219-256
    │      ├─ sessionManager.addUserInput(text,'speech')       (history)
    │      ├─ broadcast 'transcription-received' to all windows (chat shows it)
    │      └─ accumulate text; debounce 600ms of silence
    │             ▼  (debounce fires)
    │   processTranscriptionWithLLM(fullText, history)         main.js:992-1089
    │      ▼
    │   llm.service.processTranscriptionWithIntelligentResponse  llm.service.js:213
    │      ├─ build messages: [interview "whisper answers" system prompt]
    │      │    + last 4 conversation turns + user text         llm.service.js:365-392
    │      ├─ executeRequest(): pick model from pool, round-robin API key,
    │      │    retry across keys on 429/auth, fall through models  llm.service.js:434-529
    │      └─ enforceProgrammingLanguage() rewrites code fences   llm.service.js:262-280
    │      ▼
    │   sessionManager.addModelResponse(...)                   (history)
    │      ▼
    │   broadcast 'transcription-llm-response' → chat.html renders answer
    ▼
 (loop: sox respawns every ~10ms while recording)            speech-worker.js:127-129
```

Key behaviours and their consequences:

- **Silence-gated chunking.** `sox` records one utterance at a time (start on 0.1 s of >1% sound,
  stop after 0.9 s of <1% silence), writes a fresh `temp_audio.wav`, the worker uploads it, then
  *immediately respawns sox*. So transcription is a serial loop of short clips, not a streaming
  recognizer. Files under ~2 KB are discarded as empty (`speech-worker.js:95`).
- **The 600 ms debounce in main** (`main.js:240`) is a *second* layer of batching on top of sox's
  silence detection: multiple Whisper chunks that arrive within 600 ms of each other are concatenated
  into one LLM request. This is the closest thing to "deciding when to respond" — it's purely timing,
  not content.
- **"Interim transcription"** is just the literal string `"Transcribing..."` (`speech-worker.js:98`),
  not a real partial hypothesis.
- **Key rotation for STT vs LLM are separate.** The worker auto-selects Groq key index 1 for voice
  (`speech-worker.js:35`) and rotates on 429 (`:118-121`); the LLM service maintains its own
  round-robin index across all keys (`llm.service.js:457-459`). Both read the comma-separated
  `GROQ_API_KEY`.
- **Response "length" (simple/medium/complex)** is global state on the session manager
  (`session.manager.js:86-95`) and is consulted both when building the system prompt
  (`llm.service.js:394-428`) and when choosing `max_tokens` (`llm.service.js:437-439`).

## 6. Data flow B — Screenshot (vision) path

Separate trigger, separate model, separate routing. From `Cmd+Shift+S` or the `take-screenshot`
IPC → `triggerScreenshotOCR()` (`main.js:1030-1148`):

```
 hide all visible windows (so the overlay isn't in the shot)   main.js:1043-1056
   │  awaits each window's own 'hide' event (400ms per-window safety net),
   │  then a 50ms settle for native dropdowns the OS draws itself (AUDIT M1)
   ▼
 captureService.captureAndProcess()                            capture.service.js:30-65
   ├─ desktopCapturer.getSources({types:['screen']}) at display resolution
   ├─ pick source matching target display by size heuristic
   ├─ optional crop to area
   └─ encode toJPEG(80) → { imageBuffer, mimeType:'image/jpeg' }
   ▼
 restore windows (showOnCurrentDesktop)                        main.js:1063-1068
   ▼
 windowManager.showLLMLoading()   (spinner in llm-response win) main.js:1070
   ▼
 STAGE 1  llm.service.transcribeImageToText(buffer, mime)      llm.service.js:262
   ├─ vision model (config llm.groq.visionModel) transcribes the page to text
   ├─ budget TRANSCRIPTION_MAX_TOKENS; finish_reason 'length' → retry, then throw
   └─ long numeric example runs dropped before Stage 2 (stripLongNumericExamples)
   ▼
 STAGE 2  llm.service.solveTextWithSkill(text, skill, lang)    llm.service.js:387
   └─ full prompts/dsa.md system prompt, reasoning over the TEXT (no image)
   ▼
 sessionManager.addModelResponse(..., isImageAnalysis:true)    main.js:1106
   ▼
 hide llm-response window; show chat window; broadcast 'llm-response' → chat shows answer  main.js:1114-1127
```

Stage 1 never silently feeds a bad transcript to Stage 2: if it throws, the error propagates to
`triggerScreenshotOCR`'s catch and surfaces via `broadcastOCRError` (audit C1/H4).
`processImageWithSkill()` (`llm.service.js:76`) was the single-call predecessor to this pipeline and
now has **no production callers** — only a comment at `main.js:1085` and the older spec docs
under `docs/superpowers/` still mention it.

Despite the name `triggerScreenshotOCR`, there is **no OCR** — the raw JPEG is sent to a Groq vision
model and the model reads the image directly. The "OCR" naming is legacy. The answer is routed to the
**chat** window, not the popup; the popup is only used for the transient loading spinner here.

## 7. Data flow C — Typed chat & uploaded documents

- **Typed message:** chat renderer → `send-chat-message` IPC (`main.js:463-482`) → `addUserInput(text,'chat')`
  → after 500 ms, `processTranscriptionWithLLM()` (same path as voice). So typed and spoken input
  converge on the identical "intelligent transcription" prompt.
- **Document upload:** `upload-document` IPC (`main.js:289-325`) opens a file dialog, extracts text via
  `pdf-parse`/`mammoth`, and stores it as `sessionManager.documentContext`. That text is then injected
  as a **first-person persona** system message on every subsequent request
  (`llm.service.js:313-315`, `:423-425`) — i.e. "answer as the person described in this document,"
  intended for résumé-driven behavioral answers.

## 8. State management — what lives where

All state is **in-memory and per-process; nothing is persisted across launches** (except logs and the
renderer's own `localStorage` chat history).

| State | Owner | Lifetime / notes |
|---|---|---|
| Conversation history (`sessionMemory[]`) | `session.manager.js:7` | In-memory array; seeded with skill prompt(s); pruned at 1000 events (`:384-405`). The LLM actually reads the last 4 turns via `getConversationHistory(4)` (`llm.service.js:286,348`). |
| Document/persona context | `session.manager.js:615-631` | In-memory string; injected each request until cleared. |
| Active skill | `ApplicationController.activeSkill` (`main.js:36`) **and** `sessionManager.currentSkill` (`session.manager.js:11`) | Duplicated in two places; only `dsa` is real (`prompt-loader.js:369`). |
| Coding language | `ApplicationController.codingLanguage` (`main.js:38`) | Default `"auto"`; settings can override. |
| Response mode | `session.manager.js:12` | simple/medium/complex; global. |
| Recording / availability | `speech.service.js:21-31` (mirrors worker state) | `available` set from worker `init-result`. |
| Window/interaction/stealth state | `window.manager.js:7-31` | `isInteractive`, `isVisible`, `bindWindows`, `currentDisplay`, `isScreenBeingShared`. |
| Settings (language/skill/icon) | `ApplicationController` fields | `persistSettings()` is a **no-op** (`main.js:1245-1249`) — settings are not saved to disk. |
| Chat transcript | renderer `localStorage` | Only durable user-visible state. |

`getOptimizedHistory()` (`session.manager.js:505-516`) builds a rich `{recent, important, summary}`
object that is threaded through `main.js` into the services — but the services largely **ignore** it
and re-query `sessionManager.getConversationHistory()` directly. So that summarization machinery is
mostly vestigial (see AUDIT).

## 9. Window system & stealth

`window.manager.js` creates four `BrowserWindow`s (`main`, `chat`, `llmResponse`, `settings`), all
frameless, transparent, `skipTaskbar`, `alwaysOnTop`, and `setContentProtection(true)` (the real
anti-screen-capture mechanism, `:520-524`). Stealth/visibility is enforced aggressively:

- Per-window always-on-top is re-applied on `blur`/`show`/`focus`/`restore` **and** on a 3-second
  `setInterval` per window (`window.manager.js:548-574`).
- `showOnCurrentDesktop()` (`:715-774`) hides→re-shows windows with multiple `setAlwaysOnTop` level
  attempts to pin them to the current macOS Space without following Space switches.
- Process/app name + dock icon are continuously rewritten to a chosen disguise
  (`main.js:1251-1408`), with repeated timed re-applications.
- **Screen-sharing detection is advisory only.** `checkScreenSharingStatus` polls `desktopCapturer`
  every 5 s and sets `isScreenBeingShared`, which drives logging and reported state and **nothing
  else**. It used to hide windows and move them to `(-10000, -10000)`; that was a real, visible hide
  that removed the overlay from the *user's own* display, duplicating — and degrading — what
  `setContentProtection(true)` already does correctly (invisible to capture, visible to the user).
  The detector is scoped to `types: ['screen']`; matching names of arbitrary open `'window'` sources
  meant a merely-open Teams/Zoom/Discord window counted as an active share.

`main` and `llmResponse` are "bound" into a vertical column and moved together
(`positionBoundWindows`/`moveBoundWindows`). Active display is tracked by polling the cursor's display
every 2 s (`:1390-1392`).

## 10. IPC surface

`preload.js` exposes two bridges: `electronAPI` (invoke/handle request-response + `on` event
subscriptions) and a narrower `api` with channel allowlists. The main process registers the matching
`ipcMain.handle`/`ipcMain.on` handlers in `setupIPCHandlers()` (`main.js:284-686`). Categories:
screenshot/capture, speech start/stop/availability, document upload, window management
(show/hide/interaction/binding/move/resize), session history/clear, chat message, skill/language/
response-mode, settings, app-icon/stealth, and Groq status/diagnostics (named `*-gemini-*` for
historical reasons but backed by the Groq service).

## 11. Error handling & fallbacks (summary; detailed in AUDIT)

- **STT:** sox spawn error → emit error + stop; Whisper 429 → rotate key and keep looping; other
  Whisper errors → swallowed, loop continues (`speech-worker.js:114-129`).
- **LLM:** model+key matrix retry; on total exhaustion either return a canned fallback string
  (`generate*FallbackResponse`) or throw, depending on `fallbackEnabled` (`llm.service.js:205-209,
  254-258`). Vision errors are surfaced verbatim as the "answer" (`:128-137`).
- **Worker crash:** auto-respawn after 2 s unless shutting down (`speech.service.js:61-73`).
- **Renderer markdown:** chat uses an HTML-escaping renderer (safe); the popup uses unsanitized
  `marked` (`llm-response.html`).

---

*Phase 2 findings — bugs, fragility, security/privacy, dead code, performance — are in `AUDIT.md`,
cross-referenced back to the sections above.*
