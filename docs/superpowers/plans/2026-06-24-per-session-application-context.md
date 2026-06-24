# Per-Session Application Context Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the user paste a Job Description + Resume per session, extract only explicitly-stated facts via one LLM call, and prepend that context to the interview/DSA system prompts — session-only, never persisted to disk.

**Architecture:** Three in-memory fields on the SessionManager singleton hold the extracted JSON (raw JD/resume are never stored as fields). A new `extractApplicationContext` LLM call produces the JSON. A shared `buildApplicationContextBlock` helper prepends a context block inside the two existing runtime prompt builders (`getIntelligentTranscriptionPrompt`, `buildGroqRequestWithHistory`), gated so unset behavior is byte-identical to today. A chat-window modal collects input and routes through a new IPC handler entirely separate from the M4 `saveSettings`/`persistSettings` chain.

**Tech Stack:** Electron, Node, `groq-sdk`, winston logging. No automated test framework exists in this repo — verification uses standalone Node scripts (the same empirical approach used for the vision `maxTokensForMode` fix).

## Global Constraints

- `applicationContext` and raw JD/resume text are **never** written to disk and never serialized into `~/.OpenCluely/settings.json`. The new IPC handler must never call `saveSettings` / `persistSettings` / `_settingsFilePath`.
- Raw `jobDescriptionText` / `resumeText` are nulled the moment extraction returns — they exist only as local variables in the IPC handler, never as SessionManager fields.
- No logging of `jobDescriptionText`, `resumeText`, or `applicationContext` **content** at any level (debug/info/warn/error). Only lengths / counts / booleans / `finish_reason`.
- When `applicationContext` is `null`, both prompt builders must emit byte-for-byte what they emit today.
- "Start Session" replaces context AND clears conversation memory.
- Token budgets (extraction max_tokens; DSA 450 text + 1600 vision) are set/confirmed by multi-sample empirical `finish_reason` evidence, never assumed.
- Verification "show the handler" means paste the real source, not a summary.
- Error-handling distinction (do NOT re-flag): `extractApplicationContext`
  **throws** on uninitialized LLM service (no Groq key) — an app-wide failure
  surfaced loudly via the Task-4 IPC `try/catch` toast, matching sibling
  methods (AUDIT C1). Only *extraction-call* failures (network/exhaustion) and
  *JSON parse* failures return `null` → generic defaults. "Return null on
  failure" applies to those two cases, not to the uninitialized-service guard.

---

## File Structure

- `src/managers/session.manager.js` — add `applicationContext` field, `setApplicationContext` / `getApplicationContext` / `clearApplicationContext`, and reset in `clear()`.
- `src/services/llm.service.js` — add `extractApplicationContext`, `parseApplicationContext`, `buildApplicationContextBlock`; add `maxTokensOverride` option to `executeRequest`; inject the block in `getIntelligentTranscriptionPrompt` and `buildGroqRequestWithHistory`.
- `main.js` — add `set-application-context` IPC handler.
- `preload.js` — expose `setApplicationContext`.
- `chat.html` — Start Session button + modal + script.

Throwaway verification scripts: create under `/tmp` (do NOT commit). Each task below gives the full script.

---

### Task 1: SessionManager application-context state

**Files:**
- Modify: `src/managers/session.manager.js` (constructor ~line 6-16; `clear()` ~line 470-479; add accessors near `getDocumentContext` ~line 505)
- Test: `/tmp/verify-task1.js` (throwaway)

**Interfaces:**
- Produces:
  - `sessionManager.setApplicationContext(applicationContext: object|null): void`
  - `sessionManager.getApplicationContext(): object|null`
  - `sessionManager.clearApplicationContext(): void`
  - `clear()` additionally resets `applicationContext` to `null`.

- [ ] **Step 1: Write the failing test**

Create `/tmp/verify-task1.js`:

```js
const assert = require('assert');
const sm = require('/Users/big_meech/Desktop/OpenCluely/src/managers/session.manager');

// default is null
assert.strictEqual(sm.getApplicationContext(), null, 'default should be null');

// set + get round-trips
const ctx = { role: 'Backend Engineer', seniorityLevel: 'mid', keyStack: ['Go'], relevantExperience: ['Built X'] };
sm.setApplicationContext(ctx);
assert.deepStrictEqual(sm.getApplicationContext(), ctx, 'get should return what was set');

// clearApplicationContext nulls it
sm.clearApplicationContext();
assert.strictEqual(sm.getApplicationContext(), null, 'clearApplicationContext should null it');

// clear() (session reset) also nulls it
sm.setApplicationContext(ctx);
sm.clear();
assert.strictEqual(sm.getApplicationContext(), null, 'clear() should null applicationContext');

console.log('TASK1 OK');
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node /tmp/verify-task1.js`
Expected: FAIL — `TypeError: sm.getApplicationContext is not a function`

- [ ] **Step 3: Implement**

In the constructor, add after `this.isInitialized = false;`:

```js
    this.applicationContext = null; // session-only; never persisted to disk
```

In `clear()`, add after `this.isInitialized = false;`:

```js
    this.applicationContext = null;
```

Add these methods after `getDocumentContext()` (before the closing `}` of the class):

```js
  /**
   * Per-session application context (extracted JD/resume facts).
   * In-memory only — never persisted to disk, discarded on restart/clear.
   */
  setApplicationContext(applicationContext) {
    this.applicationContext = applicationContext || null;
    logger.info('Application context updated', {
      hasContext: !!this.applicationContext,
      keyStackCount: this.applicationContext && Array.isArray(this.applicationContext.keyStack)
        ? this.applicationContext.keyStack.length : 0,
      experienceCount: this.applicationContext && Array.isArray(this.applicationContext.relevantExperience)
        ? this.applicationContext.relevantExperience.length : 0
    });
  }

  getApplicationContext() {
    return this.applicationContext || null;
  }

  clearApplicationContext() {
    this.applicationContext = null;
  }
```

(Note: `setApplicationContext` logs only counts/booleans — never role text, stack values, or experience strings.)

- [ ] **Step 4: Run test to verify it passes**

Run: `node /tmp/verify-task1.js`
Expected: PASS — prints `TASK1 OK`

- [ ] **Step 5: Commit**

```bash
git add src/managers/session.manager.js
git commit -m "feat: add session-only applicationContext state to SessionManager"
```

---

### Task 2: Extraction call + JSON parsing + maxTokensOverride

**Files:**
- Modify: `src/services/llm.service.js` (`executeRequest` ~line 474-495; add new methods near `formatUserMessage` ~line 470)
- Test: `/tmp/verify-task2.js` (throwaway, offline — parsing only)

**Interfaces:**
- Consumes: `sessionManager.getApplicationContext()` (Task 1) — not yet, used in Task 3.
- Produces:
  - `llmService.parseApplicationContext(text: string): object|null` — normalized `{role, seniorityLevel, keyStack, relevantExperience}` or `null`.
  - `llmService.extractApplicationContext(jobDescriptionText: string, resumeText: string): Promise<object|null>`
  - `executeRequest(messages, isVision = false, options = {})` now honors `options.maxTokensOverride`.

- [ ] **Step 1: Write the failing test (offline parsing)**

Create `/tmp/verify-task2.js`:

```js
const assert = require('assert');
const llm = require('/Users/big_meech/Desktop/OpenCluely/src/services/llm.service');

// clean JSON
let r = llm.parseApplicationContext('{"role":"Backend Engineer","seniorityLevel":"senior","keyStack":["Go","Postgres"],"relevantExperience":["Built A","Scaled B"]}');
assert.deepStrictEqual(r, { role: 'Backend Engineer', seniorityLevel: 'senior', keyStack: ['Go','Postgres'], relevantExperience: ['Built A','Scaled B'] });

// fenced + preamble
r = llm.parseApplicationContext('Here you go:\n```json\n{"role":null,"seniorityLevel":"weird","keyStack":[],"relevantExperience":[]}\n```');
assert.deepStrictEqual(r, { role: null, seniorityLevel: null, keyStack: [], relevantExperience: [] }, 'invalid seniority -> null, role null preserved');

// garbage -> null
assert.strictEqual(llm.parseApplicationContext('not json at all'), null);
assert.strictEqual(llm.parseApplicationContext(''), null);
assert.strictEqual(llm.parseApplicationContext(null), null);

// non-string array members filtered
r = llm.parseApplicationContext('{"role":"X","seniorityLevel":"mid","keyStack":["Go",5,null],"relevantExperience":["ok",{}]}');
assert.deepStrictEqual(r.keyStack, ['Go']);
assert.deepStrictEqual(r.relevantExperience, ['ok']);

console.log('TASK2 OK');
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node /tmp/verify-task2.js`
Expected: FAIL — `TypeError: llm.parseApplicationContext is not a function`

- [ ] **Step 3: Implement**

In `executeRequest`, change the signature and the `maxTokens` line.

Replace:
```js
  async executeRequest(messages, isVision = false) {
    const sessionManager = require('../managers/session.manager');
    const mode = sessionManager.getResponseMode();
    const maxTokens = this.maxTokensForMode(mode, isVision);
```
with:
```js
  async executeRequest(messages, isVision = false, options = {}) {
    const sessionManager = require('../managers/session.manager');
    const mode = sessionManager.getResponseMode();
    const maxTokens = options.maxTokensOverride != null
      ? options.maxTokensOverride
      : this.maxTokensForMode(mode, isVision);
```

Add these methods immediately before `formatUserMessage(text, activeSkill)`:

```js
  /**
   * Defensive parse of the extraction model's output into the fixed shape.
   * Returns null on any failure — caller falls back to generic defaults.
   * Never logs input/output content (PII).
   */
  parseApplicationContext(text) {
    if (!text || typeof text !== 'string') return null;
    try {
      let s = text.trim();
      const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
      if (fence) s = fence[1].trim();
      const start = s.indexOf('{');
      const end = s.lastIndexOf('}');
      if (start === -1 || end === -1 || end <= start) return null;
      const json = JSON.parse(s.substring(start, end + 1));
      return {
        role: typeof json.role === 'string' ? json.role : null,
        seniorityLevel: ['junior', 'mid', 'senior'].includes(json.seniorityLevel) ? json.seniorityLevel : null,
        keyStack: Array.isArray(json.keyStack) ? json.keyStack.filter(x => typeof x === 'string') : [],
        relevantExperience: Array.isArray(json.relevantExperience) ? json.relevantExperience.filter(x => typeof x === 'string') : []
      };
    } catch (_) {
      return null;
    }
  }

  /**
   * One LLM call to extract explicitly-stated facts from JD + resume.
   * Token budget set empirically in Task 6 (APP_CONTEXT_MAX_TOKENS).
   * Logs only lengths / finish-state — never the JD, resume, or extracted JSON.
   */
  async extractApplicationContext(jobDescriptionText, resumeText) {
    if (!this.isInitialized) {
      throw new Error('LLM service not initialized. Check Groq API key configuration.');
    }
    const jd = (jobDescriptionText || '').trim();
    const resume = (resumeText || '').trim();
    if (!jd || !resume) return null;

    const APP_CONTEXT_MAX_TOKENS = 600; // PROVISIONAL — finalized empirically in Task 6

    const prompt = `You will be given a job description and a candidate's resume. Extract ONLY what is explicitly stated. Do not infer, assume, or fill in anything not literally present in the text.
Return valid JSON only, no other text:
{
  "role": string | null,           // exact title from JD; null if not stated
  "seniorityLevel": "junior" | "mid" | "senior" | null,
                                    // only if explicitly stated or strongly
                                    // implied (e.g. years-of-experience
                                    // requirement) — null otherwise, do not guess
  "keyStack": string[],            // technologies explicitly named in the JD
  "relevantExperience": string[]   // 3-5 short, one-sentence items drawn
                                    // directly from the resume that are
                                    // relevant to this JD — paraphrase for
                                    // brevity if needed, but never invent or
                                    // embellish beyond what's written
}
Job description:
---
${jd}
---
Resume:
---
${resume}
---
`;

    try {
      logger.info('Extracting application context', {
        jdLength: jd.length,
        resumeLength: resume.length
      });
      const responseText = await this.executeRequest(
        [{ role: 'user', content: prompt }],
        false,
        { maxTokensOverride: APP_CONTEXT_MAX_TOKENS }
      );
      const parsed = this.parseApplicationContext(responseText);
      logger.info('Application context extraction complete', { parsed: !!parsed });
      return parsed;
    } catch (error) {
      logger.error('Application context extraction failed', { error: error.message });
      return null;
    }
  }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node /tmp/verify-task2.js`
Expected: PASS — prints `TASK2 OK`

- [ ] **Step 5: Commit**

```bash
git add src/services/llm.service.js
git commit -m "feat: add extractApplicationContext + JSON parse + maxTokensOverride"
```

---

### Task 3: Context block helper + injection into both builders

**Files:**
- Modify: `src/services/llm.service.js` (`buildGroqRequestWithHistory` ~line 321-350; `getIntelligentTranscriptionPrompt` ~line 407-441; add helper near them)
- Test: `/tmp/verify-task3.js` (throwaway, offline)

**Interfaces:**
- Consumes: `sessionManager.getApplicationContext()` (Task 1).
- Produces: `llmService.buildApplicationContextBlock(): string` — exact spec block, or `''` when context is null.

- [ ] **Step 1: Write the failing test (offline, both states)**

Create `/tmp/verify-task3.js`:

```js
const assert = require('assert');
const llm = require('/Users/big_meech/Desktop/OpenCluely/src/services/llm.service');
const sm = require('/Users/big_meech/Desktop/OpenCluely/src/managers/session.manager');

// UNSET: block is '' and builders are byte-identical to baseline
sm.clearApplicationContext();
const baselineTranscription = llm.getIntelligentTranscriptionPrompt('dsa', null, null);
assert.strictEqual(llm.buildApplicationContextBlock(), '', 'unset -> empty block');
assert.ok(!baselineTranscription.includes('Application context for this session'), 'unset transcription has no block');

const skillCtx = { skillPrompt: 'SKILL_PROMPT_BODY' };
const baseMsgs = llm.buildGroqRequestWithHistory('solve this', 'dsa', [], skillCtx, null);
const baseSys = baseMsgs.find(m => m.role === 'system' && m.content.includes('SKILL_PROMPT_BODY'));
assert.strictEqual(baseSys.content, 'SKILL_PROMPT_BODY', 'unset DSA system msg is exactly the skill prompt');

// SET: block present and prepended in both builders
sm.setApplicationContext({ role: 'Backend Engineer', seniorityLevel: 'senior', keyStack: ['Go','Postgres'], relevantExperience: ['Built A','Scaled B'] });
const block = llm.buildApplicationContextBlock();
assert.ok(block.includes('Role: Backend Engineer'));
assert.ok(block.includes('Seniority: senior'));
assert.ok(block.includes('Key stack: Go, Postgres'));
assert.ok(block.includes('- Built A'));

const setTranscription = llm.getIntelligentTranscriptionPrompt('dsa', null, null);
assert.ok(setTranscription.startsWith('Application context for this session'), 'block prepended to transcription prompt');

const setMsgs = llm.buildGroqRequestWithHistory('solve this', 'dsa', [], skillCtx, null);
const setSys = setMsgs.find(m => m.role === 'system' && m.content.includes('SKILL_PROMPT_BODY'));
assert.ok(setSys.content.startsWith('Application context for this session'), 'block prepended to DSA system msg');
assert.ok(setSys.content.includes('SKILL_PROMPT_BODY'), 'skill prompt still present');

// fallback strings when fields empty
sm.setApplicationContext({ role: null, seniorityLevel: null, keyStack: [], relevantExperience: [] });
const fb = llm.buildApplicationContextBlock();
assert.ok(fb.includes('Role: not specified — calibrate generically'));
assert.ok(fb.includes('Seniority: not specified — assume mid-level'));
assert.ok(fb.includes('Key stack: not specified'));
assert.ok(fb.includes('(none extracted)'));

sm.clearApplicationContext();
console.log('TASK3 OK');
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node /tmp/verify-task3.js`
Expected: FAIL — `TypeError: llm.buildApplicationContextBlock is not a function`

- [ ] **Step 3: Implement**

Add the helper immediately before `buildGroqRequest(text, activeSkill, ...)` (~line 295):

```js
  /**
   * Returns the per-session application-context block to prepend to system
   * prompts, or '' when no context is set (so unset behavior is unchanged).
   */
  buildApplicationContextBlock() {
    const sessionManager = require('../managers/session.manager');
    const ctx = sessionManager.getApplicationContext();
    if (!ctx) return '';
    const role = ctx.role || 'not specified — calibrate generically';
    const seniority = ctx.seniorityLevel || 'not specified — assume mid-level';
    const keyStack = (Array.isArray(ctx.keyStack) && ctx.keyStack.length)
      ? ctx.keyStack.join(', ') : 'not specified';
    const experience = (Array.isArray(ctx.relevantExperience) && ctx.relevantExperience.length)
      ? ctx.relevantExperience.map(e => `- ${e}`).join('\n')
      : '(none extracted)';
    return `Application context for this session:
Role: ${role}
Seniority: ${seniority}
Key stack: ${keyStack}
Relevant candidate experience:
${experience}`;
  }
```

In `buildGroqRequestWithHistory`, replace:
```js
    if (skillContext.skillPrompt) {
      messages.push({ role: 'system', content: skillContext.skillPrompt });
    }
```
with:
```js
    const appContextBlock = this.buildApplicationContextBlock();
    if (skillContext.skillPrompt) {
      const systemContent = appContextBlock
        ? `${appContextBlock}\n\n${skillContext.skillPrompt}`
        : skillContext.skillPrompt;
      messages.push({ role: 'system', content: systemContent });
    } else if (appContextBlock) {
      messages.push({ role: 'system', content: appContextBlock });
    }
```

In `getIntelligentTranscriptionPrompt`, replace:
```js
    const sessionManager = require('../managers/session.manager');
    const mode = sessionManager.getResponseMode();
    let prompt = `You are whispering answers to an interviewee during a live interview. The transcription has both the interviewer and interviewee's voice — ONLY answer the interviewer's questions. Ignore anything the interviewee says.

ABSOLUTE RULES:`;
```
with:
```js
    const sessionManager = require('../managers/session.manager');
    const mode = sessionManager.getResponseMode();
    const appContextBlock = this.buildApplicationContextBlock();
    let prompt = `${appContextBlock ? appContextBlock + '\n\n' : ''}You are whispering answers to an interviewee during a live interview. The transcription has both the interviewer and interviewee's voice — ONLY answer the interviewer's questions. Ignore anything the interviewee says.

ABSOLUTE RULES:`;
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node /tmp/verify-task3.js`
Expected: PASS — prints `TASK3 OK`

- [ ] **Step 5: Verification dumps (spec gate 1 + 2) — paste real assembled prompts**

Create `/tmp/dump-prompts.js`:

```js
const llm = require('/Users/big_meech/Desktop/OpenCluely/src/services/llm.service');
const sm = require('/Users/big_meech/Desktop/OpenCluely/src/managers/session.manager');
const skillCtx = sm.getSkillContext('dsa', 'python'); // real dsa.md prompt

console.log('==== UNSET (regression) ====');
sm.clearApplicationContext();
console.log(JSON.stringify(llm.buildGroqRequestWithHistory('Two Sum problem', 'dsa', [], skillCtx, 'python'), null, 2));
console.log('---- transcription (unset) ----');
console.log(llm.getIntelligentTranscriptionPrompt('dsa', 'python', null));

console.log('\n==== SET ====');
sm.setApplicationContext({ role: 'Senior Backend Engineer', seniorityLevel: 'senior', keyStack: ['Go','Kubernetes'], relevantExperience: ['Led payments service','Cut latency 40%'] });
console.log(JSON.stringify(llm.buildGroqRequestWithHistory('Two Sum problem', 'dsa', [], skillCtx, 'python'), null, 2));
console.log('---- transcription (set) ----');
console.log(llm.getIntelligentTranscriptionPrompt('dsa', 'python', null));
sm.clearApplicationContext();
```

Run: `node /tmp/dump-prompts.js`
Expected & paste into the task report:
- UNSET DSA system message content is exactly the `dsa.md` prompt (no context block) — proving regression.
- SET DSA system message begins with `Application context for this session:` then the dsa.md prompt.
- Same for transcription prompt (unset has no block; set starts with the block).

- [ ] **Step 6: Commit**

```bash
git add src/services/llm.service.js
git commit -m "feat: prepend application-context block in both prompt builders (gated)"
```

---

### Task 4: IPC handler (separate from M4) + preload

**Files:**
- Modify: `main.js` (add handler after the `send-chat-message` handler ~line 471)
- Modify: `preload.js` (add to `electronAPI` after `sendChatMessage` ~line 33)

**Interfaces:**
- Consumes: `llmService.extractApplicationContext` (Task 2), `sessionManager.clear` + `setApplicationContext` (Task 1).
- Produces: IPC `set-application-context` → `{ success: boolean, applicationContext: object|null, error?: string }`; preload `window.electronAPI.setApplicationContext(payload)`.

- [ ] **Step 1: Add the IPC handler**

In `main.js`, immediately after the `send-chat-message` handler's closing `});` (~line 471), add:

```js
    ipcMain.handle("set-application-context", async (event, payload) => {
      try {
        const jobDescriptionText = payload && payload.jobDescriptionText;
        const resumeText = payload && payload.resumeText;

        // One extraction call. Raw JD/resume are only these locals — they are
        // never stored on sessionManager and go out of scope when this returns.
        const applicationContext = await llmService.extractApplicationContext(
          jobDescriptionText,
          resumeText
        );

        // New session: wipe conversation memory, then apply the new context
        // (clear() resets applicationContext, so set AFTER it).
        sessionManager.clear();
        sessionManager.setApplicationContext(applicationContext);
        windowManager.broadcastToAllWindows("session-cleared", {});

        // Log only counts/booleans — never the JD, resume, or extracted content.
        logger.info("Application context session started", {
          extracted: !!applicationContext,
          keyStackCount: applicationContext && Array.isArray(applicationContext.keyStack)
            ? applicationContext.keyStack.length : 0,
          experienceCount: applicationContext && Array.isArray(applicationContext.relevantExperience)
            ? applicationContext.relevantExperience.length : 0
        });

        return { success: true, applicationContext };
      } catch (error) {
        logger.error("Failed to set application context", { error: error.message });
        return { success: false, error: error.message };
      }
    });
```

- [ ] **Step 2: Expose in preload**

In `preload.js`, after `sendChatMessage: (text) => ipcRenderer.invoke('send-chat-message', text),` add:

```js
  setApplicationContext: (payload) => ipcRenderer.invoke('set-application-context', payload),
```

- [ ] **Step 3: Verification — paste the real handler (spec gate 6)**

Run: `grep -n "set-application-context" -A 30 /Users/big_meech/Desktop/OpenCluely/main.js`
Then run: `grep -n "saveSettings\|persistSettings\|_settingsFilePath" /Users/big_meech/Desktop/OpenCluely/main.js`
Paste both outputs into the task report. Confirm by inspection that the pasted handler source contains none of `saveSettings` / `persistSettings` / `_settingsFilePath`, and that those symbols appear only in the unrelated M4 methods.

- [ ] **Step 4: Smoke-test the wiring (no API needed for the separation check)**

Create `/tmp/verify-task4.js`:

```js
const fs = require('fs');
const src = fs.readFileSync('/Users/big_meech/Desktop/OpenCluely/main.js', 'utf8');
const start = src.indexOf('"set-application-context"');
const slice = src.slice(start, start + 1200);
const assert = require('assert');
assert.ok(start !== -1, 'handler registered');
assert.ok(!/saveSettings|persistSettings|_settingsFilePath/.test(slice), 'handler must not touch M4 persistence');
assert.ok(/sessionManager\.clear\(\)/.test(slice), 'handler clears session');
assert.ok(/setApplicationContext/.test(slice), 'handler sets context');
const preload = fs.readFileSync('/Users/big_meech/Desktop/OpenCluely/preload.js', 'utf8');
assert.ok(/setApplicationContext:/.test(preload), 'preload exposes setApplicationContext');
console.log('TASK4 OK');
```

Run: `node /tmp/verify-task4.js`
Expected: PASS — prints `TASK4 OK`

- [ ] **Step 5: Commit**

```bash
git add main.js preload.js
git commit -m "feat: set-application-context IPC handler (off the M4 persistence path) + preload"
```

---

### Task 5: chat.html Start Session modal

**Files:**
- Modify: `chat.html` (header toolbar near `clearHistoryBtn` ~line 848; add modal markup near `shortcutOverlay` ~line 878; add CSS near other overlay styles; add script in the existing `<script>` block)

**Interfaces:**
- Consumes: `window.electronAPI.setApplicationContext({ jobDescriptionText, resumeText })` (Task 4).

- [ ] **Step 1: Add the toolbar button**

In `chat.html`, immediately before the `clearHistoryBtn` button (~line 848), add:

```html
          <button class="icon-button" id="startSessionBtn" title="Start interview session (paste JD + resume)">
            <i class="fa-solid fa-id-card-clip"></i>
          </button>
```

- [ ] **Step 2: Add the modal markup**

Immediately after the `shortcutOverlay` div closes (find `id="shortcutOverlay"` and its matching closing `</div>`, ~line 878+), add:

```html
      <div class="session-modal-overlay" id="sessionModalOverlay" style="display:none;">
        <div class="session-modal">
          <div class="session-modal-title">Start Interview Session</div>
          <label class="session-modal-label">Job Description</label>
          <textarea id="sessionJdInput" class="session-modal-textarea" placeholder="Paste the job description..."></textarea>
          <label class="session-modal-label">Resume</label>
          <textarea id="sessionResumeInput" class="session-modal-textarea" placeholder="Paste your resume..."></textarea>
          <div class="session-modal-status" id="sessionModalStatus"></div>
          <div class="session-modal-actions">
            <button class="session-modal-btn" id="sessionCancelBtn">Cancel</button>
            <button class="session-modal-btn primary" id="sessionStartBtn">Start Session</button>
          </div>
        </div>
      </div>
```

- [ ] **Step 3: Add CSS**

Inside the existing `<style>` block (append near the other overlay styles), add:

```css
      .session-modal-overlay {
        position: fixed; inset: 0; z-index: 1000;
        background: rgba(0,0,0,0.6);
        display: flex; align-items: center; justify-content: center;
        -webkit-app-region: no-drag;
      }
      .session-modal {
        width: 88%; max-width: 460px; max-height: 82vh; overflow-y: auto;
        background: rgba(20,20,20,0.97); border: 1px solid rgba(255,255,255,0.12);
        border-radius: 10px; padding: 16px; color: #eee;
      }
      .session-modal-title { font-size: 14px; font-weight: 600; margin-bottom: 10px; }
      .session-modal-label { display: block; font-size: 11px; opacity: 0.8; margin: 8px 0 4px; }
      .session-modal-textarea {
        width: 100%; min-height: 96px; resize: vertical;
        background: rgba(255,255,255,0.06); color: #eee;
        border: 1px solid rgba(255,255,255,0.12); border-radius: 6px;
        padding: 8px; font-size: 12px; font-family: inherit;
      }
      .session-modal-status { font-size: 11px; min-height: 16px; margin-top: 8px; opacity: 0.9; }
      .session-modal-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 12px; }
      .session-modal-btn {
        background: rgba(255,255,255,0.1); color: #eee; border: none;
        border-radius: 6px; padding: 6px 14px; font-size: 12px; cursor: pointer;
      }
      .session-modal-btn.primary { background: rgba(76,175,80,0.8); }
      .session-modal-btn:disabled { opacity: 0.5; cursor: default; }
```

- [ ] **Step 4: Add the script**

Inside the existing `<script>` block (after DOM is available; place near other button wiring), add:

```js
      (function setupSessionModal() {
        const openBtn = document.getElementById('startSessionBtn');
        const overlay = document.getElementById('sessionModalOverlay');
        const jdInput = document.getElementById('sessionJdInput');
        const resumeInput = document.getElementById('sessionResumeInput');
        const statusEl = document.getElementById('sessionModalStatus');
        const cancelBtn = document.getElementById('sessionCancelBtn');
        const startBtn = document.getElementById('sessionStartBtn');
        if (!openBtn || !overlay) return;

        const setStatus = (msg) => { statusEl.textContent = msg || ''; };
        const open = () => { setStatus(''); overlay.style.display = 'flex'; };
        const close = () => { overlay.style.display = 'none'; };

        openBtn.addEventListener('click', open);
        cancelBtn.addEventListener('click', close);
        overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

        startBtn.addEventListener('click', async () => {
          const jobDescriptionText = (jdInput.value || '').trim();
          const resumeText = (resumeInput.value || '').trim();
          if (!jobDescriptionText || !resumeText) {
            setStatus('Please paste both the job description and your resume.');
            return;
          }
          startBtn.disabled = true; cancelBtn.disabled = true;
          setStatus('Extracting session context…');
          try {
            const res = await window.electronAPI.setApplicationContext({ jobDescriptionText, resumeText });
            if (res && res.success) {
              const role = res.applicationContext && res.applicationContext.role;
              setStatus(`Session started${role ? ' — ' + role : ' (generic context)'}.`);
              jdInput.value = ''; resumeInput.value = '';
              setTimeout(close, 900);
            } else {
              setStatus('Could not start session: ' + ((res && res.error) || 'unknown error'));
            }
          } catch (err) {
            setStatus('Could not start session: ' + err.message);
          } finally {
            startBtn.disabled = false; cancelBtn.disabled = false;
          }
        });
      })();
```

- [ ] **Step 5: Manual verify in-app**

Run: `npm run dev`
- Click the new id-card button in the chat header → modal opens.
- Empty submit → shows the "paste both" message.
- Paste a short JD + resume → "Extracting…" → "Session started — {role}", modal closes, chat history cleared.
Expected: all of the above; no errors in the Electron console.

- [ ] **Step 6: Commit**

```bash
git add chat.html
git commit -m "feat: Start Session modal in chat window for per-session application context"
```

---

### Task 6: Empirical token-budget tests (spec gate 3 + 4)

**Files:**
- Modify (only if evidence requires): `src/services/llm.service.js` (`APP_CONTEXT_MAX_TOKENS` in `extractApplicationContext`; `maxTokensForMode` 450/1600 values)
- Test: `/tmp/tokentest-extraction.js`, `/tmp/tokentest-dsa.js` (throwaway; real Groq calls — needs `GROQ_API_KEY` in `.env`)

**Interfaces:** none produced; this task finalizes constants from evidence.

- [ ] **Step 1: Extraction budget — multi-sample**

Create `/tmp/tokentest-extraction.js`:

```js
require('dotenv').config({ path: '/Users/big_meech/Desktop/OpenCluely/.env' });
const Groq = require('/Users/big_meech/Desktop/OpenCluely/node_modules/groq-sdk');
const key = (process.env.GROQ_API_KEY || '').split(',')[0].trim();
const client = new Groq({ apiKey: key });

const JD = `Senior Backend Engineer. Build and scale payment services in Go and Kubernetes on AWS. Requires 5+ years backend experience, strong Postgres, gRPC, and observability (Prometheus/Grafana). Nice to have: Kafka, Terraform.`;
const RESUME = `Jane Doe — Software Engineer (6 yrs). Built payments microservices in Go, deployed on Kubernetes/AWS. Owned Postgres schema + query optimization cutting p99 latency 40%. Instrumented services with Prometheus/Grafana. Shipped gRPC APIs. Mentored 3 engineers.`;

const prompt = `You will be given a job description and a candidate's resume. Extract ONLY what is explicitly stated. Do not infer, assume, or fill in anything not literally present in the text.
Return valid JSON only, no other text:
{
  "role": string | null,
  "seniorityLevel": "junior" | "mid" | "senior" | null,
  "keyStack": string[],
  "relevantExperience": string[]
}
Job description:
---
${JD}
---
Resume:
---
${RESUME}
---
`;

(async () => {
  const CANDIDATE = 600;
  for (let i = 0; i < 6; i++) {
    const r = await client.chat.completions.create({
      model: 'llama-3.1-8b-instant',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.4, top_p: 0.95,
      max_tokens: CANDIDATE
    });
    const c = r.choices[0];
    console.log(`run ${i}: finish=${c.finish_reason} completion_tokens=${r.usage.completion_tokens} validJSON=${(() => { try { JSON.parse(c.message.content.slice(c.message.content.indexOf('{'), c.message.content.lastIndexOf('}')+1)); return true; } catch { return false; } })()}`);
  }
})();
```

Run: `node /tmp/tokentest-extraction.js`
Acceptance: all 6 runs `finish=stop` AND valid JSON, with headroom (max `completion_tokens` comfortably below `CANDIDATE`). If any run is `length`, raise `CANDIDATE`, re-run; if all finish well under, you may lower it. Record the final number.

- [ ] **Step 2: Set the final extraction budget**

Update `APP_CONTEXT_MAX_TOKENS` in `extractApplicationContext` to the empirically-confirmed value. Paste the 6-run table into the task report as justification.

- [ ] **Step 3: DSA budgets with context block — both 450 (text) and 1600 (vision)**

Create `/tmp/tokentest-dsa.js`:

```js
require('dotenv').config({ path: '/Users/big_meech/Desktop/OpenCluely/.env' });
const Groq = require('/Users/big_meech/Desktop/OpenCluely/node_modules/groq-sdk');
const llm = require('/Users/big_meech/Desktop/OpenCluely/src/services/llm.service');
const sm = require('/Users/big_meech/Desktop/OpenCluely/src/managers/session.manager');
const key = (process.env.GROQ_API_KEY || '').split(',')[0].trim();
const client = new Groq({ apiKey: key });

// context block prepended (the new failure surface)
sm.setApplicationContext({ role: 'Senior Backend Engineer', seniorityLevel: 'senior', keyStack: ['Go','Kubernetes','Postgres'], relevantExperience: ['Built payments microservices in Go','Optimized Postgres cutting p99 40%','Shipped gRPC APIs'] });
const skillCtx = sm.getSkillContext('dsa', 'python');
const block = llm.buildApplicationContextBlock();
const systemContent = `${block}\n\n${skillCtx.skillPrompt}`;

const PROBLEM = `Given an array of n integers and a target, return indices of the two numbers that add up to target. Also explain a follow-up for when the array is sorted. Provide the optimal Python solution with complexity analysis.`;

async function sample(maxTokens, label) {
  for (let i = 0; i < 5; i++) {
    const r = await client.chat.completions.create({
      model: 'llama-3.1-8b-instant',
      messages: [
        { role: 'system', content: systemContent },
        { role: 'user', content: `Context: DSA analysis request\n\nText to analyze:\n${PROBLEM}` }
      ],
      temperature: 0.4, top_p: 0.95, max_tokens: maxTokens
    });
    const c = r.choices[0];
    console.log(`${label} run ${i}: finish=${c.finish_reason} completion_tokens=${r.usage.completion_tokens}`);
  }
}

(async () => {
  await sample(450, 'TEXT-450');
  // NOTE: 1600 is the vision-complex budget. Run the vision arm with a real
  // multi-part DSA *screenshot* through llm.processImageWithSkill (context set),
  // confirming finish_reason across 5 samples — see Step 4.
})();
```

Run: `node /tmp/tokentest-dsa.js`
Acceptance (text/450): all 5 runs `finish=stop`. If any `length`, the context block has pushed the natural completion past 450 — raise the text-complex budget in `maxTokensForMode` and re-run until stable, recording the table.

- [ ] **Step 4: DSA vision budget (1600) with context block — multi-sample**

Add to `/tmp/tokentest-dsa.js` a vision arm that calls the real path with context set:

```js
// Append inside the async IIFE, after the text sampling:
const fs = require('fs');
const imgPath = '/tmp/dsa-screenshot.png'; // a real multi-part DSA problem screenshot
if (fs.existsSync(imgPath)) {
  const buf = fs.readFileSync(imgPath);
  for (let i = 0; i < 5; i++) {
    const out = await llm.processImageWithSkill(buf, 'image/png', 'dsa', [], 'python');
    console.log(`VISION-1600 run ${i}: len=${out.response.length} fallback=${out.metadata.usedFallback}`);
  }
  console.log('Check ~/.OpenCluely console logs for any "did not finish naturally" warnings during these runs.');
} else {
  console.log('VISION: place a multi-part DSA screenshot at /tmp/dsa-screenshot.png and re-run the vision arm.');
}
```

Run: `node /tmp/tokentest-dsa.js` (with `/tmp/dsa-screenshot.png` present)
Acceptance (vision/1600): across 5 samples, no `usedFallback` and no `finish_reason !== 'stop'` warning (the existing `executeRequest` logs `"Groq response did not finish naturally"` on truncation — watch the console). If truncation appears, raise the vision-complex budget in `maxTokensForMode` and re-run. Record the table.

- [ ] **Step 5: Commit (only if budgets changed)**

```bash
git add src/services/llm.service.js
git commit -m "perf: confirm/adjust token budgets for application-context prompts (empirical)"
```

If no constant changed, record "budgets held; no change" in the report and skip the commit.

---

### Task 7: PII log audit (spec gate 5)

**Files:** none modified (audit only, unless a leak is found)

- [ ] **Step 1: Grep for content logging in the changed paths**

Run:
```bash
cd /Users/big_meech/Desktop/OpenCluely
grep -n "logger\.\(info\|debug\|warn\|error\)" src/services/llm.service.js src/managers/session.manager.js main.js | grep -i "context\|resume\|jobdescription\|jd\|extract"
```
Inspect each hit and confirm it logs only lengths/counts/booleans/`finish_reason` — never the JD text, resume text, role/stack/experience values, or the parsed JSON object.

- [ ] **Step 2: Confirm the extraction prompt itself is never logged**

Run:
```bash
grep -n "prompt\b" src/services/llm.service.js | grep -i "logger"
```
Expected: no matches (the extraction `prompt` variable is never passed to a logger).

- [ ] **Step 3: Confirm the IPC return path doesn't get logged as content**

Run: `grep -n "applicationContext" main.js`
Confirm `applicationContext` is only returned to the renderer and used for counts in logging — its `role`/array contents are never interpolated into a log message.

- [ ] **Step 4: Record the audit result**

Paste the grep outputs and a one-line conclusion ("no JD/resume/applicationContext content logged at any level") into the task report. If any leak is found, fix it (replace with a length/count) and re-run before concluding.

---

## Self-Review

**Spec coverage:**
- State on sessionManager (in-memory, not persisted) → Task 1.
- Extraction call + verbatim prompt + defensive parse → Task 2.
- Raw text never stored as fields; nulled after extraction → Task 4 (locals only) + design.
- Injection in both builders, gated → Task 3.
- UI modal in chat.html → Task 5.
- IPC separate from M4 → Task 4.
- Empirical extraction budget → Task 6 Steps 1-2.
- Empirical DSA 450 + 1600 re-test → Task 6 Steps 3-4.
- Assembled-prompt dumps (set + unset) → Task 3 Step 5.
- PII log audit → Task 7.
- "Show real handler" → Task 4 Step 3.
All spec sections map to a task. No gaps.

**Type consistency:** `setApplicationContext`/`getApplicationContext`/`clearApplicationContext`, `buildApplicationContextBlock`, `parseApplicationContext`, `extractApplicationContext`, `executeRequest(messages, isVision, options)` — names used identically across Tasks 1-6.

**Placeholders:** `APP_CONTEXT_MAX_TOKENS` is intentionally provisional in Task 2 and finalized by evidence in Task 6 (flagged in both). No other TBDs.
