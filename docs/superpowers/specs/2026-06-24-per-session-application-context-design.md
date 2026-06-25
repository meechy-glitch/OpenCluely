# Per-Session Application Context — Design

Date: 2026-06-24
Branch: fix/interview-fixes

## Goal

Replace the previously-discussed static `role`/`skillLevel`/`background` fields
with per-session **application context**: the user pastes a Job Description and a
Resume right before an interview, one LLM call extracts only what is explicitly
stated, and that extracted context is prepended to the interview/DSA system
prompts for the rest of the session. The context is session-only — never written
to disk, discarded on restart.

## Context: what actually exists in the code today

The spec's framing ("dsa/system-design/behavioral prompt builders", placeholders
`{role}/{skillLevel}/{background}`) does **not** match the current code:

- There are **no** `{role}/{skillLevel}/{background}` placeholders anywhere.
- Only `dsa` is a live skill. `promptLoader.getAvailableSkills()` returns
  `['dsa']`. There are no `system-design.md` / `behavioral.md` prompt files
  (only `prompts/dsa.md` and `prompts/programming.md`).
- The system prompt is assembled at **three runtime points** in
  `src/services/llm.service.js`, not in per-skill files:
  - `getIntelligentTranscriptionPrompt()` — the "whispering answers during a
    live interview" prompt (speech path). This *is* the de-facto behavioral /
    interview builder.
  - `getSkillContext()` (in `session.manager.js`) → consumed by
    `buildGroqRequestWithHistory()` — uses `prompts/dsa.md` for the **typed-text**
    path.
  - `processImageWithSkill()` — the **screenshot/vision** path. A captured
    screenshot is sent as an image directly to the vision model
    (`main.js:triggerScreenshotOCR` → `processImageWithSkill`), NOT routed
    through `buildGroqRequestWithHistory`. This path builds its own
    system message (skill prompt) + user `[text, image_url]` message and uses
    the vision token budget (1600).

> **Correction (post-implementation):** an earlier draft of this section
> wrongly folded the screenshot path into `buildGroqRequestWithHistory`.
> Screenshots actually use `processImageWithSkill`, so the original Task 3
> (which injected only into the two text/speech builders) left DSA screenshot
> answers uncalibrated. Task 3 was reopened to inject into
> `processImageWithSkill` as well — see Injection (C) and the reopened-Task-3
> verification.

Therefore the injection is implemented inside these three runtime assembly
points, gated on `applicationContext` being set. New skill-prompt files
(`system-design.md`, `behavioral.md`) are explicitly **out of scope** — a
separate next step once this plumbing is proven.

Settings persistence (M4) lives in `main.js`:
`saveSettings()` → `persistSettings()` → `fs.writeFileSync(~/.OpenCluely/settings.json)`.
The new application-context path must never touch this chain. Note also that
`saveSettings()` logs the entire settings object at info level — another reason
to stay completely off that path.

## Design decisions (resolved during brainstorming)

1. **Injection point:** both runtime builders
   (`getIntelligentTranscriptionPrompt` + `buildGroqRequestWithHistory`), gated.
2. **UI placement:** a modal inside `chat.html` (the interview surface), not
   settings, not a new window.
3. **Raw text lifetime:** `resumeText` / `jobDescriptionText` are nulled out
   **immediately after extraction succeeds**. They are never stored resident on
   the session for the session's duration. Re-extraction, if ever needed, is its
   own future design — we do not keep raw PII "just in case".
4. **Re-start behavior:** "Start Session" = replace `applicationContext` AND
   clear conversation memory. A fresh JD means a new interview; keeping prior
   history risks mixing two applications inside the `getConversationHistory(4)`
   window.
5. **DSA token re-test scope:** both the 450 text-complex budget and the 1600
   vision-complex budget get the empirical `finish_reason` re-test with the
   context block prepended. The 450 budget is the tighter margin and most likely
   to be affected, so it is explicitly not skipped.

## Components

### A. Session state — `src/managers/session.manager.js`

New in-memory-only field + accessors on the SessionManager singleton:

```
// constructor
this.applicationContext = null;   // { role, seniorityLevel, keyStack, relevantExperience } | null

setApplicationContext(applicationContext)   // stores the extracted JSON only
getApplicationContext()                      // → JSON or null
clearApplicationContext()                    // → null
```

- The raw `resumeText` / `jobDescriptionText` are **not** stored as fields (per
  decision 3) — they live only as local variables inside the IPC handler during
  the extraction call, then go out of scope.
- `applicationContext` is **not** added to `getMemoryUsage`, compression,
  maintenance, or any persistence path. It is never serialized to `settings.json`.
- `clear()` (session reset / restart) also resets `applicationContext` to `null`.

### B. Extraction — `src/services/llm.service.js`

`async extractApplicationContext(jobDescriptionText, resumeText)`:

- Builds the exact prompt from the task spec (verbatim, including the JSON shape
  and the "Extract ONLY what is explicitly stated" instructions), interpolating
  the two texts.
- One LLM call via the existing text `executeRequest` path.
- `max_tokens`: **empirically determined**, not assumed. Run a multi-sample
  harness (same method as the vision `maxTokensForMode` fix): real JD/resume
  samples, observe `completion_tokens` and `finish_reason` across runs, set the
  budget with headroom. Expected to be small but verified before commit.
- Parses JSON defensively: trim, strip any non-JSON preamble/fences, `try/catch`.
  On parse failure or empty extraction → return `null`. The session then runs
  with generic defaults; no crash, no broken DSA.
- **Logging (step-5 PII requirement):** logs only lengths / counts /
  `finish_reason`. Never logs `jobDescriptionText`, `resumeText`, or the
  extracted JSON, at *any* level (debug/info/warn/error). Handled at the source.

### C. Injection — `src/services/llm.service.js`

A shared helper:

```
buildApplicationContextBlock()
  -> '' when sessionManager.getApplicationContext() is null
  -> otherwise the exact block from the spec:

     Application context for this session:
     Role: {role || "not specified — calibrate generically"}
     Seniority: {seniorityLevel || "not specified — assume mid-level"}
     Key stack: {keyStack.length ? keyStack.join(', ') : "not specified"}
     Relevant candidate experience:
     {relevantExperience.map(e => `- ${e}`).join('\n') || "(none extracted)"}
```

Prepended (as the leading part of the system message) in **three** builders:
- `getIntelligentTranscriptionPrompt()` — speech/interview path.
- `buildGroqRequestWithHistory()` — the `skillContext.skillPrompt` system
  message (typed-text DSA path).
- `processImageWithSkill()` — the screenshot/vision DSA path. To keep the
  dump verification honest (no mirror), the message assembly is extracted into
  a `buildImageMessages(activeSkill, programmingLanguage, imageDataUrl)` helper
  that prepends the gated block to the skill-prompt system message; both
  production and the verification dump call this single helper.

When no context is set, the helper returns `''` and all three paths must emit
byte-for-byte what they emit today (verified, not assumed — see Verification).

**Vision-call observability (no parallel request).** For the empirical
1600-budget re-test, `executeRequest` optionally populates an out-param
(`options.meta`) with the real call's `finishReason` and `completionTokens`;
`processImageWithSkill` passes one and surfaces those in its returned
`metadata`. Default behavior (no `options.meta`) is unchanged for every
existing caller. This lets the vision test read real numbers off the actual
production call instead of hand-building a parallel SDK request.

### D. UI — `chat.html`

- A "Start Session" icon-button added to the existing chat header toolbar (next
  to the clear-history button), following the existing `.icon-button` pattern.
- A modal overlay following the existing `shortcutOverlay` pattern, containing:
  - Job Description textarea
  - Resume textarea
  - "Start Session" (primary) and "Cancel" buttons
- On Start Session: disable the button, show an "extracting…" state, call
  `window.electronAPI.setApplicationContext({ jobDescriptionText, resumeText })`.
  On success, close the modal and show a brief confirmation chip (e.g. "Session
  context set: {role || 'generic'}"). Textareas are pasted fresh each time; no
  saved versions, no pre-fill.

### E. IPC — `main.js` + `preload.js`

New handler, entirely separate from the M4 settings chain:

```
ipcMain.handle("set-application-context", async (event, { jobDescriptionText, resumeText }) => {
  const applicationContext = await llmService.extractApplicationContext(jobDescriptionText, resumeText);
  sessionManager.clear();                          // decision 4: new session ⇒ wipe conversation memory
  sessionManager.setApplicationContext(applicationContext);  // apply AFTER clear (clear() nulls it)
  return { success: true, applicationContext };
});
```

Ordering is fixed: extract → `clear()` (which resets `applicationContext` to
`null` as part of session reset) → `setApplicationContext()` so the handler ends
with the new context applied. The raw `jobDescriptionText`/`resumeText` are only
local variables here and go out of scope when the handler returns.

- This handler **never** calls `saveSettings()`, `persistSettings()`, or
  `_settingsFilePath()`. The actual handler will be shown to confirm separation.
- `preload.js` gains `setApplicationContext: (payload) => ipcRenderer.invoke('set-application-context', payload)`.

## Data flow

```
chat.html modal
  → electronAPI.setApplicationContext({ jd, resume })
  → ipcMain "set-application-context"
  → llmService.extractApplicationContext(jd, resume)   // one LLM call, JSON out
  → sessionManager: clear() + setApplicationContext(json)   // raw jd/resume go out of scope
  → returns { success, applicationContext } → modal confirms

later, every interview/DSA request:
  llm.service builders
  → buildApplicationContextBlock()  // '' if unset
  → prepended to system prompt → Groq
```

## Error handling

Two distinct failure classes — do not conflate them:

- **Uninitialized LLM service** (no/placeholder Groq key) → `extractApplicationContext`
  **throws**, by design, matching the loud-failure pattern of every sibling
  method (`processTextWithSkill` etc., AUDIT C1). This is an app-wide failure
  (no interview answers are possible either), not a personalization gap. The
  Task-4 IPC handler `try/catch` surfaces it as a modal toast ("Could not start
  session: LLM service not initialized"). A silent `null`/generic-context
  fallback here would wrongly hide a missing key behind "personalization didn't
  apply", so it is explicitly NOT done. This throw is correct, not a defect.
- **Extraction-call failure** (network error, model exhaustion) → caught inside
  `extractApplicationContext`'s own `try/catch`, returns `null`; UI shows a
  non-fatal "running with generic defaults" message; session proceeds.
- **JSON parse failure** → `parseApplicationContext` returns `null` (never
  throws); same generic-defaults outcome as above.
- Missing/empty JD or resume → UI validation prevents submit; handler also
  guards against empty input (`extractApplicationContext` returns `null`).
- No context ever set → builders emit `''`; DSA/interview behave exactly as today.

## Verification (required before claiming done)

1. **Context-set assembled-prompt dump — all three builders.** With
   `applicationContext` set, print the real `messages`/prompt for the typed-text
   builder, the transcription builder, AND the screenshot/vision builder
   (`buildImageMessages`), showing the context block is present in each.
2. **Regression dump — all three builders.** With `applicationContext` unset,
   show each assembled prompt is byte-for-byte identical to current behavior
   (real check, not "the if-statement covers it"). The vision dump must call the
   real `buildImageMessages` helper (single-source with production), not a
   hand-built mirror.
3. **Extraction token test.** Multi-sample run of `extractApplicationContext`
   against real JD/resume samples; record `completion_tokens` + `finish_reason`;
   set `max_tokens` with headroom.
4. **DSA budget re-test — both paths.** With the context block prepended, re-run
   the empirical `finish_reason` test against both the **450** text-complex and
   the **1600** vision-complex DSA budgets, multi-sample. The vision arm runs
   the REAL `processImageWithSkill` call and reads `finishReason` /
   `completionTokens` off its returned `metadata` (surfaced via `options.meta`
   from the real internal `executeRequest`) — never a parallel/mirror request.
   The 1600 case is a regression check (the block adds *input* tokens only;
   `max_tokens` caps output) — clean `finish_reason: "stop"` across samples with
   visible `completionTokens` headroom is sufficient; escalate to an explicit
   `max_tokens` sweep only if any sample is borderline. The 450 text arm is a
   direct multi-sample sweep. No single lucky draw counted as proof; adjust
   budgets if evidence requires.
5. **PII log audit.** Grep the new/changed code paths and confirm no
   `jobDescriptionText`, `resumeText`, or `applicationContext` content is logged
   at any level.
6. **Handler separation — show real code.** "Show the handler" means paste the
   actual `set-application-context` handler source (and the `setApplicationContext`
   path it calls), not a summary — same evidence standard as every other
   verification here. Confirm by inspection of the pasted code that it never
   reaches `saveSettings` / `persistSettings` / `_settingsFilePath`.

## Out of scope

- New skill-prompt files (`system-design.md`, `behavioral.md`) and expanding
  active skills beyond `dsa`.
- Persisting / saving application-context versions to disk.
- A separate "edit my pasted text" affordance (only full re-paste via Start
  Session for now).
- Re-extraction from retained raw text (raw text is not retained).

## Future-skills note: text-complex token budget (1100 is DSA-calibrated)

The text-complex budget in `maxTokensForMode` was raised from 450 to **1100**
to fix a pre-existing truncation of code-heavy DSA answers (Edit Distance
naturally reaches ~870 tokens; 450 cut it off with `finish_reason: "length"`
even with NO application-context block). This 1100 is calibrated for the
**DSA / code-generation** skill specifically.

When `system-design` / `behavioral` skills are added later, **do not let them
silently inherit 1100 just because they also use "complex" mode.** In
particular, **behavioral** should stay near the original 450 (or lower): its
prompt already constrains answers to short, spoken-length replies, so a large
cap works against that design rather than with it. At that point,
`maxTokensForMode` should become skill-aware (or per-skill budgets introduced)
rather than applying one text-complex number to every skill.
