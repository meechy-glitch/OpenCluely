const Groq = require('groq-sdk');
const logger = require('../core/logger').createServiceLogger('LLM');
const config = require('../core/config');
const { promptLoader } = require('../../prompt-loader');
const loopRepair = require('./loop-repair.service');

class LLMService {
  constructor() {
    this.clients = [];
    this.currentClientIndex = 0;
    this.isInitialized = false;
    this.requestCount = 0;
    this.errorCount = 0;

    this.initializeClient();
  }

  initializeClient() {
    const apiKeyString = config.getApiKey('GROQ') || '';
    const apiKeys = apiKeyString.split(',').map(k => k.trim()).filter(k => k && k !== 'your-api-key-here' && k !== 'your_groq_api_key_here');

    if (apiKeys.length === 0) {
      // Fail loudly instead of silently degrading: without a key every LLM
      // call will throw "service not initialized". Surface it at error level
      // and record it so callers/UI can report the misconfiguration.
      this.isInitialized = false;
      this.lastInitError = 'GROQ_API_KEY is missing or a placeholder — set a real key in .env';
      logger.error('Groq API key not configured — LLM features are disabled', {
        keyExists: !!apiKeyString,
        hint: this.lastInitError
      });
      return;
    }
    this.lastInitError = null;

    try {
      this.clients = apiKeys.map(apiKey => new Groq({ apiKey }));
      this.currentClientIndex = 0;
      this.isInitialized = true;

      logger.info('Groq AI clients initialized successfully', {
        keyCount: apiKeys.length,
        model: config.get('llm.groq.model')
      });
    } catch (error) {
      logger.error('Failed to initialize Groq clients', {
        error: error.message
      });
    }
  }

  getGenerationConfig(overrides = {}) {
    const defaults = config.get('llm.groq.generation') || {};
    const fallback = {
      temperature: 0.4,
      max_tokens: 350,
      top_p: 0.95
    };

    const merged = { ...fallback, ...defaults, ...overrides };
    return Object.fromEntries(
      Object.entries(merged).filter(([, value]) => value !== undefined && value !== null)
    );
  }

  /**
   * Process an image directly with Groq (using vision model).
   *
   * DEPRECATED (two-stage migration): the screenshot path in main.js now uses
   * transcribeImageToText → solveTextWithSkill instead of this single call,
   * to separate image reading (llama-4-scout) from code reasoning
   * (gpt-oss-120b). No remaining production caller. Kept intentionally (not
   * deleted) until the two-stage path is confirmed in review; safe to remove
   * once confirmed. Do NOT reintroduce as the screenshot entry point.
   */
  async processImageWithSkill(imageBuffer, mimeType, activeSkill, sessionMemory = [], programmingLanguage = null) {
    if (!this.isInitialized) {
      throw new Error('LLM service not initialized. Check Groq API key configuration.');
    }

    if (!imageBuffer || !Buffer.isBuffer(imageBuffer)) {
      throw new Error('Invalid image buffer provided to processImageWithSkill');
    }

    const startTime = Date.now();
    this.requestCount++;

    try {
      const base64Image = imageBuffer.toString('base64');
      const imageUrl = `data:${mimeType};base64,${base64Image}`;

      const messages = this.buildImageMessages(activeSkill, programmingLanguage, imageUrl);

      const meta = {};
      const responseText = await this.executeRequest(messages, true, { meta });

      const finalResponse = programmingLanguage
        ? this.enforceProgrammingLanguage(responseText, programmingLanguage)
        : responseText;

      logger.logPerformance('LLM image processing', startTime, {
        activeSkill,
        imageSize: imageBuffer.length,
        responseLength: finalResponse.length,
        programmingLanguage: programmingLanguage || 'not specified',
        requestId: this.requestCount
      });

      return {
        response: finalResponse,
        metadata: {
          skill: activeSkill,
          programmingLanguage,
          processingTime: Date.now() - startTime,
          requestId: this.requestCount,
          usedFallback: false,
          isImageAnalysis: true,
          mimeType,
          finishReason: meta.finishReason,
          completionTokens: meta.completionTokens
        }
      };
    } catch (error) {
      this.errorCount++;
      logger.error('LLM image processing failed', {
        error: error.message,
        activeSkill,
        requestId: this.requestCount
      });

      // Don't render the raw API error as if it were the answer (AUDIT H2).
      // Use the configured fallback, or rethrow so the caller shows an error state.
      if (config.get('llm.groq.fallbackEnabled')) {
        const fallback = this.generateFallbackResponse('(image)', activeSkill);
        fallback.metadata.isImageAnalysis = true;
        return fallback;
      }
      throw error;
    }
  }

  // --- Two-stage screenshot pipeline -------------------------------------
  // Stage 1: pure transcription. The vision model (qwen/qwen3.8-27b) reads the
  // image and emits the problem text verbatim — nothing else. Deliberately
  // isolated from the skill path: NO dsa.md, NO skill/mode/language injection,
  // NO buildImageMessages. Loading the vision model with reading + reasoning +
  // code-writing at once was the source of the K-Means loop-exit desync (6/6).
  // Here it only reads; gpt-oss-120b (proven 4/4 on that bug) does the
  // reasoning in stage 2.
  //
  // Budget: measured 2026-09-15 on qwen/qwen3.8-27b with the production Stage-1
  // request (runtime params temperature 0.7 / top_p 0.95, reasoning_effort
  // 'none') on FULL, uncropped LeetCode pages (statement + examples +
  // constraints + Python3 template). Completion tokens, all finish "stop" with
  // template + constraints present unless noted:
  //   743  Network Delay Time (short)     351
  //   1146 Snapshot Array (short design)  496 / 529 / 479
  //   68   Text Justification (medium)    599 / 592 / 642
  //   146  LRU Cache (medium design)      623 / 627 / 682
  //   1226 Dining Philosophers (long)     16/17 finished (15 measured 797–895); 1/17 ran past 1000
  //   2353 Food Rating System (long)      931 (stop, template omitted) / >1000 / >1000
  //   2296 Text Editor (long)             1046
  //   1396 Underground System (longest)   1716 / 1720
  // Typical short/medium pages need 480–680; long ones 800–1720. The first
  // attempt uses the tier's per-request maximum (1000, see below) so every page
  // up to that fits in ONE call: a lower first attempt (512 truncated 7/9
  // typical samples) would force a retry on most screenshots and waste the
  // cut-off tokens against the 1000/min output limit. A high cap does not cost
  // throughput: Groq reserves min(max_tokens, estimate from recent outputs), not
  // max_tokens. Pages over 1000 cannot be transcribed in one request on this
  // tier and fail loudly. (The earlier 512 was calibrated on llama-4-scout with
  // CROPPED screenshots, ceiling 179 — not representative of full pages.)
  TRANSCRIPTION_MAX_TOKENS = 1000;

  // Truncation-guard retry budget = the largest output Groq accepts per request
  // for qwen/qwen3.8-27b on this account (on_demand tier, OTPM limit 1000).
  // Measured 2026-09-15: max_tokens=1100 is rejected outright ("Request too
  // large… Limit 1000"), even after a cooldown; max_tokens=1000 is accepted.
  // So no retry above 1000 is possible on this tier. With the first attempt
  // already at 1000 the retry is dormant; it only fires if the first-attempt
  // cap is ever lowered below this (or the tier is upgraded and this raised).
  TRANSCRIPTION_RETRY_MAX_TOKENS = 1000;

  buildTranscriptionMessages(imageDataUrl) {
    // Minimal, skill-agnostic prompt. No system prompt at all.
    // Preserve any code template/starter signature in the image VERBATIM. The
    // prior "no code" instruction stripped provided templates ~75% of the time
    // (8/8 correlation), dropping e.g. `test_size: float | int = 0.2` so the
    // solver fell back to a library default instead of the given value. The
    // reason "no code" existed — stop the vision model WRITING its own solution
    // during transcription (tied to the earlier fence-corruption fix) — is kept
    // by retaining "no analysis, no solution, and no code of your own", which
    // forbids generated code AND analysis without suppressing the starter code
    // the user was actually shown. (An earlier draft dropped "no analysis" too,
    // which made Stage-1 emit verbose problem-analysis and truncate at the cap.)
    //
    // NOTE: the long-numeric-array rule is NOT in this prompt. Two wordings were
    // tried on 2026-09-16 (a soft "one exception" clause and a numbered "HARD
    // LIMIT: never write out a list of more than 12 numbers"); qwen3.8 ignored
    // both — LC 1226 still came back with its full 75-number array and no
    // omission marker in either run. The rule is therefore enforced
    // deterministically in stripLongNumericExamples() below, after transcription.
    //
    // Long numeric arrays are dropped deliberately (2026-09-16). Audited across
    // 48 transcripts by content type: example/sample numeric data was wrong in
    // 58.3% of them, vs constraints 8.3%, template 2.2%, prose 0.0% — and no
    // Stage-2 answer in 22 responses ever used an example value (the 13 apparent
    // hits were all incidental constants like -10**30 or mid+1). Re-running
    // Stage 2 with examples stripped kept every solution correct on 7 pages
    // (incl. Dining 30/30 concurrent runs, LC 273 11/11).
    // Short pairs are KEPT because they are NOT redundant: on a page whose prose
    // omits the tie-break rule, the worked example is the only source of the
    // convention, and Stage 2 used it in 1 of 3 samples (6/6 vs 3/6) — stripping
    // it dropped that to 0.
    // The "about a dozen" boundary is measured, not guessed: across these pages
    // the longest numeric run inside a convention-carrying example is 6, while
    // corrupted long arrays start at 15 (AtCoder knapsack) and reach 75
    // (LC 1226). 12 sits in that gap; anything in 10..15 classifies all 9 test
    // pages identically.
    return [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'Extract the problem statement from this image exactly as written, including any code template, starter code, or function signature shown, reproduced verbatim. Output only the text, no analysis, no solution, and no code of your own.'
          },
          { type: 'image_url', image_url: { url: imageDataUrl } }
        ]
      }
    ];
  }

  // Deterministic half of the Stage-1 example rule (the prompt half does not
  // work — see buildTranscriptionMessages). Replaces any run of more than
  // LONG_NUMERIC_RUN numbers with a marker, leaving prose, constraints,
  // templates and SHORT Input/Output pairs untouched.
  //
  // Threshold is measured, not guessed: across the 9 validation pages the
  // longest numeric run inside a convention-carrying example is 6, while
  // corrupted long arrays start at 15 and reach 75. Any value in 10..15
  // classifies all 9 identically; 12 sits in the middle of that gap.
  LONG_NUMERIC_RUN = 12;

  stripLongNumericExamples(text) {
    if (!text) return { text, stripped: 0, numbersRemoved: 0 };
    let stripped = 0;
    let numbersRemoved = 0;
    // Separator class must allow MULTIPLE chars: "],[" sits between numbers in a
    // nested array like [[3,2,1],[3,1,1]] — a single-char class missed LC 1226's
    // 75-number run entirely on the first attempt.
    const out = text.replace(/-?\d+(?:[\s,\[\]\(\)]+-?\d+)+/g, (run) => {
      const count = (run.match(/-?\d+/g) || []).length;
      if (count <= this.LONG_NUMERIC_RUN) return run;
      stripped++;
      numbersRemoved += count;
      return ` [long numeric example omitted: ${count} numbers] `;
    });
    return { text: out, stripped, numbersRemoved };
  }

  // ── MISSING-CONTENT DETECTOR (logged, NOT enforced) ───────────────────────
  // Named heuristic: "figure-gap". Passive signal for RISK CLASS 1 sub-risk 1b
  // (Stage 1 silently omits diagram content — measured at 12/12 omission across
  // LC 98, LC 973 and an ablated LC 112). It NEVER blocks, alters or rejects a
  // transcript; it only emits one info log so real-world precision accumulates
  // on its own. Promote to a gate only once enough logged cases justify it.
  //
  // Deictic vocabulary shared by tells A and B.
  FIGURE_REFERENCE = /\b(shown above|shown below|the figure|in the figure|the diagram|in the diagram|the image|the picture|as shown|pictured|illustrated above|the tree above|the graph above|the tree shown|the graph shown)\b/i;
  // Attribution phrasing mentions an image without depending on it. LC 1226's
  // real page says "the image above are taken from wikipedia.org", which made a
  // naive tell A fire on 18 transcripts that had lost nothing.
  FIGURE_ATTRIBUTION = /\b(taken from|courtesy of|source:|wikipedia|wikimedia|public domain|cc by)\b/i;

  // Minimum transcript length below which a signature-but-no-examples transcript is
  // treated as collapsed (tell D). See the tell D comment for how this was chosen.
  CONTENT_COLLAPSE_MIN_CHARS = 300;

  // Which detector family each tell belongs to. content-collapse is NOT a figure
  // problem and must not be logged under figure-gap: it fires identically on a page
  // with no image, and conflating them would corrupt figure-gap's precision data.
  TELL_FAMILY = {
    'figure-referenced-not-described': 'figure-gap',
    'input-refers-to-figure': 'figure-gap',
    'example-missing-parameter': 'figure-gap',
    'content-collapse': 'content-collapse'
  };

  DETECTOR_MESSAGE = {
    'figure-gap': 'Stage 1: transcript may be missing content shown in the image',
    'content-collapse': 'Stage 1: transcript has a solution signature but no example data — the problem statement may have collapsed'
  };

  detectPossibleMissingContent(text) {
    const tells = [];
    if (!text) return { tells, detail: {} };
    const detail = {};
    const lines = text.split('\n');

    // TELL A — a figure is referenced but nothing describes it, and the mention
    // is not a mere attribution/credit line.
    const referring = lines.filter(
      (l) => this.FIGURE_REFERENCE.test(l) && !this.FIGURE_ATTRIBUTION.test(l)
    );
    if (referring.length > 0) {
      tells.push('figure-referenced-not-described');
      detail.figureReferences = referring.slice(0, 3).map((l) => l.trim().slice(0, 90));
    }

    // An example's input is a REGION, not a line: qwen3.8 wraps long arrays, and
    // sometimes puts "Input:" on its own line with the values beneath. Reading
    // single lines made tell C fire on two text-justification transcripts whose
    // data was entirely present, just wrapped.
    const inputLines = this._inputRegions(text);

    // TELL B — the reference sits in a DATA position: an Input: region names the
    // figure instead of giving a value ("Input: the tree shown above, k = 22").
    const deicticInputs = inputLines.filter((l) => this.FIGURE_REFERENCE.test(l));
    if (deicticInputs.length > 0) {
      tells.push('input-refers-to-figure');
      detail.deicticInputs = deicticInputs.slice(0, 3).map((l) => l.trim().slice(0, 90));
    }

    // TELL C — structural gap: a parameter that SOME examples supply is absent
    // from others. Strongest of the three (4/4 true positives, 0/23 false on the
    // 2026-09-17 corpus) because it never reasons about images at all — it asks
    // whether the transcript is internally complete against the signature it
    // also transcribed. Must be PER EXAMPLE: LC 112's `root = []` in Example 3
    // masked the gap in Examples 1-2 when coverage was checked transcript-wide.
    const sig = this._solutionSignature(text);
    if (sig && sig.params.length > 0 && inputLines.length > 0) {
      const coverage = inputLines.map((line) =>
        sig.params.filter((p) => new RegExp(`\\b${p}\\s*=`).test(line)).length
      );
      const best = Math.max(...coverage);
      if (coverage.some((c) => c < best)) {
        tells.push('example-missing-parameter');
        detail.signature = `${sig.name}(${sig.params.join(', ')})`;
        detail.perExampleCoverage = coverage.map((c) => `${c}/${sig.params.length}`).join(' ');
      }
    }

    // TELL D — "content-collapse" (sub-risk 1c, found live 2026-09-22 on LC 68 S4).
    // NOT a figure problem, and deliberately a separate detector family: it would
    // fire identically on a page with no image at all.
    //
    // A transcript that parsed a solution signature but yielded ZERO Input regions is
    // self-contradictory — it transcribed the code pane and essentially nothing else.
    // Tells A-C every one require inputLines.length > 0 to even run, so S4 (finish
    // "stop", 32 tokens, 109 chars, entire statement/examples/constraints gone) was a
    // clean pass: {"tells": [], "detail": {}}.
    //
    // The length floor is a SECOND, INDEPENDENT condition, and it is NOT validated by
    // the 2026-09-22 corpus: there `inputLines.length === 0` alone already separated S4
    // from all 9 real transcripts, so every floor from 150 to 1500 scored 0 false
    // positives and the floor never decided anything. It was validated adversarially
    // instead (RULE A2) — a REAL LC 68 transcript with its `Input:` markers relabelled,
    // so content is fully present but regions are 0 (2126 chars), stays silent at 300
    // and FALSE-POSITIVES at 3000. 300 sits 2.75x above the known failure (109 chars)
    // and 3.3x below the shortest real transcript observed (989 chars).
    if (sig && inputLines.length === 0 && text.length < this.CONTENT_COLLAPSE_MIN_CHARS) {
      tells.push('content-collapse');
      detail.collapse = {
        chars: text.length,
        floor: this.CONTENT_COLLAPSE_MIN_CHARS,
        signature: `${sig.name}(${sig.params.join(', ')})`,
        inputRegions: 0
      };
    }
    return { tells, detail };
  }

  // Text of each example's Input, from the "Input:" marker up to whatever ends
  // it (Output/Explanation/the next Example/Constraints), so wrapped values and
  // values on the line below the marker are still seen.
  _inputRegions(text) {
    const regions = [];
    const re = /^[ \t]*Input:/gim;
    let m;
    while ((m = re.exec(text)) !== null) {
      const rest = text.slice(m.index);
      const stop = rest.slice(1).search(/^[ \t]*(Output|Explanation|Example|Constraints|Code)\b/im);
      regions.push(stop === -1 ? rest : rest.slice(0, stop + 1));
    }
    return regions;
  }

  // Last non-commented `def name(self, ...)` that is not __init__. The commented
  // TreeNode/ListNode __init__ block appears FIRST in most templates and is not
  // the solution signature — matching it made tell C fire on every tree page.
  _solutionSignature(text) {
    let found = null;
    for (const line of text.split('\n')) {
      if (line.trim().startsWith('#')) continue;
      const m = line.match(/def\s+(\w+)\s*\(\s*self\s*,\s*([^)]*)\)/);
      if (!m || m[1] === '__init__') continue;
      const params = m[2]
        .split(',')
        .map((p) => p.split(':')[0].split('=')[0].trim())
        .filter((p) => p && p !== 'self');
      found = { name: m[1], params };
    }
    return found;
  }

  async transcribeImageToText(imageBuffer, mimeType) {
    if (!this.isInitialized) {
      throw new Error('LLM service not initialized. Check Groq API key configuration.');
    }
    if (!imageBuffer || !Buffer.isBuffer(imageBuffer)) {
      throw new Error('Invalid image buffer provided to transcribeImageToText');
    }

    const startTime = Date.now();
    this.requestCount++;

    const base64Image = imageBuffer.toString('base64');
    const imageUrl = `data:${mimeType};base64,${base64Image}`;
    const messages = this.buildTranscriptionMessages(imageUrl);

    let meta = {};
    let budget = this.TRANSCRIPTION_MAX_TOKENS;
    let attempts = 1;
    let transcript;
    try {
      // isVision=true → vision model pool (qwen/qwen3.8-27b). Own pinned budget via
      // the maxTokens override, NOT the mode-based vision budget.
      //
      // qwen3.6-27b is a REASONING model (unlike the old scout). Left to default it
      // emits inline <think> chain-of-thought into the content, which both pollutes
      // the transcript and can consume the whole token budget before any clean text
      // appears (finish_reason "length"). Stage 1 is pure OCR — no reasoning wanted —
      // so we disable it with reasoning_effort:'none'. Empirically (reasoning-probe):
      // this yields clean problem text + verbatim template in ~96 tokens, finish
      // "stop", with no <think>. Scoped to this call only so gpt-oss's useful
      // reasoning in Stage 2 is untouched.
      transcript = await this.executeRequest(messages, true, {
        meta,
        maxTokens: budget,
        extraParams: { reasoning_effort: 'none' }
      });

      // Truncation guard, part 1: a "length" finish means the transcript was cut
      // off, which silently drops the constraints and the code template that
      // Stage 2 relies on. Retry once at the largest budget the tier allows.
      if (meta.finishReason === 'length' && this.TRANSCRIPTION_RETRY_MAX_TOKENS > budget) {
        logger.warn('Stage 1 transcription cut off — retrying with a larger budget', {
          budget,
          retryBudget: this.TRANSCRIPTION_RETRY_MAX_TOKENS,
          requestId: this.requestCount
        });
        budget = this.TRANSCRIPTION_RETRY_MAX_TOKENS;
        attempts++;
        meta = {};
        transcript = await this.executeRequest(messages, true, {
          meta,
          maxTokens: budget,
          extraParams: { reasoning_effort: 'none' }
        });
      }
    } catch (error) {
      this.errorCount++;
      logger.error('Stage 1 transcription failed', {
        error: error.message,
        imageSize: imageBuffer.length,
        requestId: this.requestCount
      });
      // Loud failure: never fall back to canned text (would feed garbage to
      // stage 2). Rethrow so the caller surfaces it to the UI (audit C1/H4).
      throw new Error(`Image transcription failed: ${error.message}`);
    }

    const cleaned = (transcript || '').trim();

    // Distinct timing line for stage 1 — separate from the stage-2 solve log.
    logger.logPerformance('LLM stage-1 transcription', startTime, {
      transcriptLength: cleaned.length,
      finishReason: meta.finishReason,
      completionTokens: meta.completionTokens,
      budget,
      attempts,
      requestId: this.requestCount
    });

    // Truncation guard, part 2: still cut off at the largest allowed budget.
    // Never hand a partial problem to Stage 2 — it would solve something
    // incomplete (e.g. without the template's signatures) and look confident.
    if (meta.finishReason === 'length') {
      this.errorCount++;
      logger.error('Stage 1 transcription cut off at max budget — refusing to solve a partial problem', {
        budget,
        attempts,
        transcriptLength: cleaned.length,
        requestId: this.requestCount
      });
      throw new Error(
        `Screenshot transcription was cut off at the ${budget}-token limit, so the problem text is ` +
        `incomplete (the constraints and code template would be missing). Not solving a partial problem. ` +
        `Capture a tighter region: the problem statement, constraints and code template.`
      );
    }

    // Validate it looks like a real problem statement, not empty/garbage.
    // Under ~20 chars can't be a problem; reject loudly rather than solve noise.
    if (cleaned.length < 20) {
      this.errorCount++;
      throw new Error(
        `Image transcription returned no usable problem statement (got ${cleaned.length} chars). ` +
        `The screenshot may be unreadable or contain no problem text.`
      );
    }

    // Drop long numeric example arrays before Stage 2 ever sees them (see
    // stripLongNumericExamples). Logged so a surprising strip is visible.
    const { text: filtered, stripped, numbersRemoved } = this.stripLongNumericExamples(cleaned);
    if (stripped > 0) {
      logger.info('Stage 1: dropped long numeric example data', {
        runs: stripped, numbersRemoved, before: cleaned.length, after: filtered.length,
        requestId: this.requestCount
      });
    }

    // Passive signals. Logged only — never block, never edit the transcript. Every
    // screenshot solve and every harness category run emits a data point automatically,
    // so precision accrues without anyone remembering to look.
    //
    // TWO families, logged as SEPARATE lines under their own detector names:
    //   figure-gap       — tells A/B/C, about content shown in an IMAGE
    //   content-collapse — tell D, sub-risk 1c; not a figure problem at all
    // Keeping them apart matters: lumping tell D under figure-gap would silently
    // corrupt figure-gap's accumulating precision data with non-figure cases.
    // See detectPossibleMissingContent.
    const { tells, detail } = this.detectPossibleMissingContent(filtered);
    if (tells.length > 0) {
      const byFamily = new Map();
      for (const tell of tells) {
        const family = this.TELL_FAMILY[tell] || 'figure-gap';
        if (!byFamily.has(family)) byFamily.set(family, []);
        byFamily.get(family).push(tell);
      }
      for (const [detector, familyTells] of byFamily) {
        logger.info(this.DETECTOR_MESSAGE[detector], {
          detector, enforced: false, tells: familyTells, ...detail,
          requestId: this.requestCount
        });
      }
    }

    return filtered;
  }

  // Stage 2: reason + solve over the transcribed text using the full dsa.md
  // system prompt on gpt-oss-120b (models.text[0], proven 4/4 on the desync
  // self-check). Reuses the existing text pipeline end-to-end — buildGroqRequest
  // (→ buildGroqRequestWithHistory → getSkillContext) + executeRequest(text
  // pool) + the empirically-tuned text-complex budget (1600).
  async solveTextWithSkill(text, activeSkill, programmingLanguage = null, sessionMemory = []) {
    if (!this.isInitialized) {
      throw new Error('LLM service not initialized. Check Groq API key configuration.');
    }

    const cleanText = text && typeof text === 'string' ? text.trim() : '';
    if (!cleanText) {
      throw new Error('Empty transcribed text provided to solveTextWithSkill');
    }

    const startTime = Date.now();
    this.requestCount++;

    try {
      logger.info('Stage 2: solving transcribed text with skill', {
        activeSkill,
        textLength: cleanText.length,
        programmingLanguage: programmingLanguage || 'not specified',
        requestId: this.requestCount
      });

      const messages = this.buildGroqRequest(cleanText, activeSkill, sessionMemory, programmingLanguage);

      const meta = {};
      const responseText = await this.executeRequest(messages, false, { meta });

      let finalResponse = programmingLanguage
        ? this.enforceProgrammingLanguage(responseText, programmingLanguage)
        : responseText;

      // Deterministic post-generation repair for the K-Means loop-exit desync
      // (DSA + python only). Fails safe: correct code comes back unchanged.
      if (activeSkill === 'dsa' && String(programmingLanguage).toLowerCase() === 'python') {
        finalResponse = await loopRepair.repairPythonInResponse(finalResponse);
      }

      logger.logPerformance('LLM stage-2 solve', startTime, {
        activeSkill,
        textLength: cleanText.length,
        responseLength: finalResponse.length,
        finishReason: meta.finishReason,
        completionTokens: meta.completionTokens,
        programmingLanguage: programmingLanguage || 'not specified',
        requestId: this.requestCount
      });

      return {
        response: finalResponse,
        metadata: {
          skill: activeSkill,
          programmingLanguage,
          processingTime: Date.now() - startTime,
          requestId: this.requestCount,
          usedFallback: false,
          isImageAnalysis: true,
          finishReason: meta.finishReason,
          completionTokens: meta.completionTokens
        }
      };
    } catch (error) {
      this.errorCount++;
      logger.error('Stage 2 solve failed', {
        error: error.message,
        activeSkill,
        requestId: this.requestCount
      });
      throw error;
    }
  }

  formatImageInstruction(activeSkill, programmingLanguage) {
    const sessionManager = require('../managers/session.manager');
    const mode = sessionManager.getResponseMode();
    const langNote = programmingLanguage ? ` Use only ${programmingLanguage.toUpperCase()} for any code.` : '';
    
    let modeNote = '';
    if (mode === 'simple') {
      modeNote = ' Provide ONLY the direct final answer. Do NOT include any explanations, breakdown, steps, or markdown formatting like "Problem Analysis" or "Time Complexity". Just the raw answer.';
    } else if (mode === 'medium') {
      modeNote = ' Provide the answer with a brief 1-2 sentence explanation. Keep it extremely concise.';
    } else {
      modeNote = ' Extract the problem concisely and provide the best possible solution with explanation and final code.';
    }
    
    return `Analyze this image for a ${activeSkill.toUpperCase()} question.${modeNote}${langNote}`;
  }

  async processTextWithSkill(text, activeSkill, sessionMemory = [], programmingLanguage = null) {
    if (!this.isInitialized) {
      throw new Error('LLM service not initialized. Check Groq API key configuration.');
    }

    const startTime = Date.now();
    this.requestCount++;

    try {
      logger.info('Processing text with LLM', {
        activeSkill,
        textLength: text.length,
        hasSessionMemory: sessionMemory.length > 0,
        requestId: this.requestCount
      });

      const messages = this.buildGroqRequest(text, activeSkill, sessionMemory, programmingLanguage);
      const responseText = await this.executeRequest(messages);

      const finalResponse = programmingLanguage
        ? this.enforceProgrammingLanguage(responseText, programmingLanguage)
        : responseText;

      logger.logPerformance('LLM text processing', startTime, {
        activeSkill,
        textLength: text.length,
        responseLength: finalResponse.length,
        requestId: this.requestCount
      });

      return {
        response: finalResponse,
        metadata: {
          skill: activeSkill,
          programmingLanguage,
          processingTime: Date.now() - startTime,
          requestId: this.requestCount,
          usedFallback: false
        }
      };
    } catch (error) {
      this.errorCount++;
      logger.error('LLM processing failed', {
        error: error.message,
        activeSkill,
        requestId: this.requestCount
      });

      if (config.get('llm.groq.fallbackEnabled')) {
        return this.generateFallbackResponse(text, activeSkill);
      }

      throw error;
    }
  }

  async processTranscriptionWithIntelligentResponse(text, activeSkill, sessionMemory = [], programmingLanguage = null, inputSource = 'speech') {
    if (!this.isInitialized) {
      throw new Error('LLM service not initialized. Check Groq API key configuration.');
    }

    const startTime = Date.now();
    this.requestCount++;

    try {
      logger.info('Processing transcription with intelligent response', {
        activeSkill,
        textLength: text.length,
        requestId: this.requestCount
      });

      const messages = this.buildIntelligentTranscriptionRequest(text, activeSkill, sessionMemory, programmingLanguage, inputSource);
      const responseText = await this.executeRequest(messages);

      const finalResponse = programmingLanguage
        ? this.enforceProgrammingLanguage(responseText, programmingLanguage)
        : responseText;

      return {
        response: finalResponse,
        metadata: {
          skill: activeSkill,
          programmingLanguage,
          processingTime: Date.now() - startTime,
          requestId: this.requestCount,
          usedFallback: false,
          isTranscriptionResponse: true
        }
      };
    } catch (error) {
      this.errorCount++;
      logger.error('LLM transcription processing failed', {
        error: error.message,
        activeSkill,
        requestId: this.requestCount
      });

      if (config.get('llm.groq.fallbackEnabled')) {
        return this.generateIntelligentFallbackResponse(text, activeSkill);
      }

      throw error;
    }
  }

  enforceProgrammingLanguage(text, programmingLanguage) {
    try {
      if (!text || !programmingLanguage) return text;
      const norm = String(programmingLanguage).toLowerCase();
      const fenceTagMap = { cpp: 'cpp', c: 'c', python: 'python', java: 'java', javascript: 'javascript', js: 'javascript' };
      const fenceTag = fenceTagMap[norm] || norm || 'text';

      // Fill in the language tag ONLY on untagged OPENING fences. A single scan
      // over every fence (``` or ~~~) in document order keeps an open/close
      // toggle that flips on each fence: the 1st fence opens a block, the 2nd
      // closes it, and so on. Closing fences MUST stay exactly as the model
      // wrote them (a bare ```): a closing fence carrying an info string is not
      // a valid close in CommonMark, so tagging one leaves the block
      // unterminated and swallows whatever follows (e.g. the Time/Space line).
      // The previous two-pass version tagged every empty-info fence regardless
      // of position, silently corrupting the closing fence of every
      // language-enforced solution. Explicitly tagged opens (json, bash, diff,
      // …) are still left alone so we don't mislabel non-solution snippets
      // (AUDIT M7).
      let inside = false;
      return text.replace(/(```|~~~)([^\n]*)\n/g, (match, fence, info) => {
        const isOpening = !inside;
        inside = !inside; // flip on every fence, opening or closing
        if (!isOpening) return match; // closing fence: never rewrite
        const current = (info || '').trim();
        if (current.length === 0) return '```' + fenceTag + '\n';
        return match; // opening fence already tagged
      });
    } catch (_) {
      return text;
    }
  }

  /**
   * Single source of truth for the screenshot/vision request messages.
   */
  buildImageMessages(activeSkill, programmingLanguage, imageDataUrl) {
    const { promptLoader } = require('../../prompt-loader');
    const skillPrompt = promptLoader.getSkillPrompt(activeSkill, programmingLanguage) || '';
    const messages = [];
    if (skillPrompt && skillPrompt.trim().length > 0) {
      messages.push({ role: 'system', content: skillPrompt });
    }
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: this.formatImageInstruction(activeSkill, programmingLanguage) },
        { type: 'image_url', image_url: { url: imageDataUrl } }
      ]
    });
    return messages;
  }

  buildGroqRequest(text, activeSkill, sessionMemory, programmingLanguage) {
    const sessionManager = require('../managers/session.manager');

    if (sessionManager && typeof sessionManager.getConversationHistory === 'function') {
      const conversationHistory = sessionManager.getConversationHistory(4);
      const skillContext = sessionManager.getSkillContext(activeSkill, programmingLanguage);
      return this.buildGroqRequestWithHistory(text, activeSkill, conversationHistory, skillContext, programmingLanguage);
    }

    const requestComponents = promptLoader.getRequestComponents(
      activeSkill,
      text,
      sessionMemory,
      programmingLanguage
    );

    const messages = [];

    if (requestComponents.shouldUseModelMemory && requestComponents.skillPrompt) {
      messages.push({ role: 'system', content: requestComponents.skillPrompt });
    }

    messages.push({ role: 'user', content: this.formatUserMessage(text, activeSkill) });
    return messages;
  }

  buildGroqRequestWithHistory(text, activeSkill, conversationHistory, skillContext, programmingLanguage) {
    const messages = [];
    const sessionManager = require('../managers/session.manager');
    const documentContext = sessionManager.getDocumentContext();

    if (documentContext) {
      messages.push({ role: 'system', content: `## Reference Document Context\n${documentContext}\n\n## FIRST-PERSON RULE\nYou must adopt a first-person persona based on the reference document context provided above. When answering questions, speak directly from the perspective of the document's subject or author. Use "I", "me", "my". Keep your answers extremely concise (not too long, not too short). Do not break character.` });
    }

    if (skillContext.skillPrompt) {
      messages.push({ role: 'system', content: skillContext.skillPrompt });
    }

    // Behavioral answers (typed/screenshot path) must be grounded in the
    // candidate's real stories only — inject the verbatim bank right after the
    // skill prompt, same as the spoken path does via getIntelligentTranscriptionPrompt.
    if (promptLoader.normalizeSkillName(activeSkill) === 'behavioral') {
      messages.push({ role: 'system', content: this._storyBankBlock() });
    }

    const conversationContents = conversationHistory
      .filter(event => event.role !== 'system' && event.content && typeof event.content === 'string' && event.content.trim().length > 0)
      .map(event => ({
        role: event.role === 'model' ? 'assistant' : 'user',
        content: event.content.trim()
      }));

    messages.push(...conversationContents);

    const formattedMessage = this.formatUserMessage(text, activeSkill);
    if (!formattedMessage || formattedMessage.trim().length === 0) {
      throw new Error('Failed to format user message or message is empty');
    }

    messages.push({ role: 'user', content: formattedMessage });
    return messages;
  }

  buildIntelligentTranscriptionRequest(text, activeSkill, sessionMemory, programmingLanguage, inputSource = 'speech') {
    const cleanText = text && typeof text === 'string' ? text.trim() : '';
    if (!cleanText) {
      throw new Error('Empty or invalid transcription text provided');
    }

    const sessionManager = require('../managers/session.manager');

    if (sessionManager && typeof sessionManager.getConversationHistory === 'function') {
      const conversationHistory = sessionManager.getConversationHistory(4);
      const skillContext = sessionManager.getSkillContext(activeSkill, programmingLanguage);
      return this.buildIntelligentTranscriptionRequestWithHistory(cleanText, activeSkill, conversationHistory, skillContext, programmingLanguage, inputSource);
    }

    const messages = [];
    const documentContext = sessionManager ? sessionManager.getDocumentContext() : null;
    const intelligentPrompt = this.getIntelligentTranscriptionPrompt(activeSkill, programmingLanguage, documentContext, inputSource);

    if (intelligentPrompt) {
      messages.push({ role: 'system', content: intelligentPrompt });
    }

    messages.push({ role: 'user', content: cleanText });
    return messages;
  }

  buildIntelligentTranscriptionRequestWithHistory(text, activeSkill, conversationHistory, skillContext, programmingLanguage, inputSource = 'speech') {
    const messages = [];
    const sessionManager = require('../managers/session.manager');
    const documentContext = sessionManager.getDocumentContext();
    const intelligentPrompt = this.getIntelligentTranscriptionPrompt(activeSkill, programmingLanguage, documentContext, inputSource);

    if (intelligentPrompt) {
      messages.push({ role: 'system', content: intelligentPrompt });
    }

    const cleanText = text && typeof text === 'string' ? text.trim() : '';
    if (!cleanText) {
      throw new Error('Empty or invalid transcription text provided');
    }

    const conversationContents = conversationHistory
      .filter(event => event.role !== 'system' && event.content && typeof event.content === 'string' && event.content.trim().length > 0)
      .slice(-4)
      .map(event => ({
        role: event.role === 'model' ? 'assistant' : 'user',
        content: event.content.trim()
      }));

    // The current message is recorded in session history (addUserInput) BEFORE
    // this builder runs, so it comes back as the last history turn — and we also
    // append it fresh below. Drop that trailing duplicate so the user's message
    // is sent exactly once. No-op for the audio path, whose accumulated fullText
    // never equals the last individual transcription event.
    if (conversationContents.length > 0) {
      const last = conversationContents[conversationContents.length - 1];
      if (last.role === 'user' && last.content === cleanText) {
        conversationContents.pop();
      }
    }

    messages.push(...conversationContents);
    messages.push({ role: 'user', content: cleanText });
    return messages;
  }

  // Formats the candidate's story bank as a system-message block for the
  // behavioral skill. The raw text is injected VERBATIM between explicit markers —
  // never summarized, extracted, or rephrased — so the model can only ground its
  // answer in real experiences. When empty, every question is a no-match by
  // construction, which the block states so the model outputs the skeleton.
  _storyBankBlock() {
    const sessionManager = require('../managers/session.manager');
    const raw = (sessionManager.getStoryBank() || '').trim();
    if (!raw) {
      return `## STORY BANK\n(empty — the candidate has provided no stories. Every question is therefore a no-match: output only the STAR skeleton with placeholders, and do not invent a story.)`;
    }
    return `## STORY BANK — the candidate's real experiences, pasted verbatim\n`
      + `Everything between the markers is the candidate's own words. Draw ONLY from this. Do not summarize, alter, or add any detail not written here.\n`
      + `<<<STORY_BANK\n${raw}\nSTORY_BANK>>>`;
  }

  getIntelligentTranscriptionPrompt(activeSkill, programmingLanguage, documentContext = null, inputSource = 'speech') {
    const sessionManager = require('../managers/session.manager');

    // Behavioral and system-design ship their own authoritative skill prompts
    // (prompts/*.md) that define the full workflow + guardrails. For these skills
    // the generic "whisper" length/format rules below do NOT apply — the .md drives
    // the spoken answer. Behavioral additionally gets the verbatim story bank so it
    // can only draw from the candidate's real experiences.
    const normalizedSkill = promptLoader.normalizeSkillName(activeSkill);
    if (normalizedSkill === 'behavioral' || normalizedSkill === 'system-design') {
      const skillPrompt = promptLoader.getSkillPrompt(normalizedSkill) || '';
      return normalizedSkill === 'behavioral'
        ? `${skillPrompt}\n\n${this._storyBankBlock()}`
        : skillPrompt;
    }

    const mode = sessionManager.getResponseMode();

    // In system-audio mode the captured audio IS the interviewer by construction
    // (getDisplayMedia loopback records only system output), so the mixed-voice
    // hedge is unnecessary. In mic mode the transcription still carries both
    // voices, so we keep the hedge that tells the model to ignore the interviewee.
    const audioSource = config.get('speech.audioSource') || 'mic';
    const preamble = audioSource === 'system'
      ? `You are whispering answers to an interviewee during a live interview. The transcription is the interviewer's voice only — answer the interviewer's question directly.`
      : `You are whispering answers to an interviewee during a live interview. The transcription has both the interviewer and interviewee's voice — ONLY answer the interviewer's questions. Ignore anything the interviewee says.`;
    let conversational = `${preamble}

ABSOLUTE RULES:`;

    if (mode === 'simple') {
      conversational += `
- Answer in 1-2 sentences only. Be extremely concise.
- NEVER use bullet points, numbered lists, headers, bold, markdown, or any formatting. Only plain flowing sentences.
- NEVER include code.
- Sound like a confident person speaking casually.`;
    } else if (mode === 'medium') {
      conversational += `
- Your answer must be 1-2 short paragraphs.
- NEVER use bullet points, numbered lists, headers, bold, markdown, or any formatting. Only plain flowing sentences.
- NEVER include code.
- Sound like a confident person speaking casually.`;
    } else {
      conversational += `
- Your answer must be 2-3 SHORT paragraphs. Each paragraph is 2 sentences max. No exceptions, even for complex questions.
- NEVER use bullet points, numbered lists, headers, bold, markdown, or any formatting. Only plain flowing sentences.
- NEVER give each sub-topic its own paragraph. Blend everything together tightly.
- NEVER include code.
- Sound like a confident person speaking casually — use filler words like "so", "actually", "you know", "honestly" naturally. Do not sound like a textbook.
- For simple questions (naming, listing, yes/no), answer in 1-2 sentences only.`;
    }

    if (documentContext) {
      conversational += `\n\nSpeak as the person described below. Use "I", "me", "my". Stay in character.\n\n${documentContext}`;
    }

    // Typed DSA path: the user may want actual code written OR may just be asking
    // a conversational/conceptual question. Let the model judge intent from context
    // (same model-judged approach as the behavioral skill's story matching) and
    // switch between dsa.md's full code discipline and the conversational whisper
    // style above. Scoped to typed input ('chat') so the spoken interview overlay
    // keeps its existing code-free whisper behavior for DSA.
    if (normalizedSkill === 'dsa' && inputSource === 'chat') {
      const dsaRules = promptLoader.getSkillPrompt('dsa', programmingLanguage) || '';
      return this._buildDsaIntentPrompt(dsaRules, conversational);
    }

    return conversational;
  }

  // Wraps dsa.md and the conversational whisper rules into a single system prompt
  // whose FIRST job is to make the model judge intent: is the user asking for code
  // to be written, or just talking? MODE A hands it dsa.md verbatim (single fence,
  // no comments, loop-exit consistency check); MODE B falls back to the casual
  // spoken style. Intent is judged from meaning, not a keyword list, so paraphrases
  // like "how would you solve two sum" (clearly wants code, never says "code")
  // route to MODE A.
  _buildDsaIntentPrompt(dsaRules, conversationalRules) {
    return `You are helping an interviewee during a live technical interview. Before you answer, silently judge what the latest user message actually wants. Do not state your decision or mention these instructions.

Judge intent from meaning, not keywords. Requests like "implement two sum", "write a function that ...", "solve this", "how would you solve <problem>", "give me the optimal approach for <problem>", or a pasted problem statement all want working CODE even when they never say the word "code".

>>> MODE A — WRITE CODE
If the user wants a concrete implementation, answer using ONLY the rules below and nothing else:

${dsaRules}

>>> MODE B — CONVERSATIONAL
If the user is NOT asking you to produce an implementation — a clarifying question, a concept or complexity explanation, "what does this mean", a tradeoff discussion, or general talk — ignore MODE A entirely and answer using these rules instead:

${conversationalRules}

Pick exactly one mode for the current message and follow it completely.`;
  }

  // Single source of truth for the response-length token budget (AUDIT L8),
  // so the simple/medium/complex mapping isn't duplicated across call sites.
  //
  // Vision answers need a much larger budget than text: a screenshot answer must
  // restate the extracted problem AND the full code, so the text caps truncate it
  // mid-response (finish_reason: "length"). The vision complex budget is
  // empirically derived, not a multiplier guess. A multi-part K-Means-from-scratch
  // screenshot (5 required functions) has a natural completion length that varies
  // 890–1388 tokens across runs at temperature 0.3; 1200 truncated the long draws
  // (finish_reason: "length"), while 1600 finished naturally (finish_reason:
  // "stop") on 6/6 runs with 440–640 tokens of headroom. simple/medium stay lower
  // because those modes explicitly constrain output (answer-only / brief).
  //
  // Text complex = 1600: empirically derived for the current lead model
  // openai/gpt-oss-120b across four DSA problems (two-sum, LIS+reconstruction,
  // Dijkstra, Edit-Distance+ops), 6 runs each at temperature 0.4. Natural
  // completion maxes (TOTAL completion tokens), all finish_reason "stop" at a
  // 2048 observation cap: two-sum 543, LIS 700, Dijkstra 634, Edit-Distance 1260.
  // gpt-oss-120b is a reasoning model: completion_tokens splits into reasoning +
  // visible answer (reasoning_tokens confirmed present and real, ~120–440/call,
  // also surfaced as message.reasoning). The visible answer alone peaks at only
  // 817 — essentially unchanged from the old non-reasoning model's 870 — but the
  // reasoning overhead pushes the TOTAL ceiling to 1260. 1600 ≈ 1.27× that 1260.
  // CRITICAL: this budget is keyed to TOTAL completion tokens (reasoning +
  // visible), NOT visible-answer length. The visible 817 looks "the same as
  // before," but max_tokens caps the TOTAL — budgeting off 817 would truncate
  // every reasoning-heavy run. The prior 1100 cap did exactly this: it clipped
  // the 1231/1260-token Edit-Distance draws at finish_reason "length". NOTE: this
  // 1600 is calibrated for the code-heavy DSA skill. Future skills must NOT
  // silently inherit it — behavioral in particular should stay near 450 or lower,
  // since its prompt already constrains answers to short, spoken-length replies
  // and a large cap works against that design.
  maxTokensForMode(mode, isVision = false) {
    if (isVision) {
      switch (mode) {
        case 'simple': return 400;
        case 'medium': return 700;
        default: return 1600; // complex / unknown
      }
    }
    switch (mode) {
      case 'simple': return 150;
      case 'medium': return 250;
      default: return 1600; // complex / unknown — see note above (DSA-calibrated)
    }
  }

  formatUserMessage(text, activeSkill) {
    return `Context: ${activeSkill.toUpperCase()} analysis request\n\nText to analyze:\n${text}`;
  }

  async executeRequest(messages, isVision = false, options = {}) {
    const sessionManager = require('../managers/session.manager');
    const mode = sessionManager.getResponseMode();
    // Callers may pin an explicit budget (e.g. the transcription stage has its
    // own empirically-derived cap that is unrelated to the response-mode
    // simple/medium/complex mapping). When absent, fall back to the mode-based
    // budget so every existing caller behaves exactly as before (non-breaking).
    const maxTokens = (options && Number.isFinite(options.maxTokens))
      ? options.maxTokens
      : this.maxTokensForMode(mode, isVision);

    // Fast model rotation pool — each model has independent rate limits on Groq free tier.
    // Single source of truth: llm.groq.models in config. No inline fallback pool —
    // a duplicated list silently drifts out of sync (M5).
    const configuredPools = config.get('llm.groq.models') || {};
    const poolKey = isVision ? 'vision' : 'text';
    const modelPool = Array.isArray(configuredPools[poolKey])
      ? configuredPools[poolKey].filter(Boolean)
      : [];

    if (modelPool.length === 0) {
      // Fail loudly instead of silently degrading to a single model with no
      // rotation. An empty/broken model pool is a config error, not a runtime
      // condition to paper over — same principle as the missing-API-key guard (C1).
      const hint = `Groq ${poolKey} model pool is empty — set llm.groq.models.${poolKey} in config`;
      logger.error('Groq model pool misconfigured — refusing to run with no rotation pool', {
        poolKey,
        isVision,
        hint
      });
      throw new Error(hint);
    }

    const payload = {
      messages,
      model: modelPool[0],
      ...this.getGenerationConfig(),
      max_tokens: maxTokens,
      // Per-call passthrough params (e.g. reasoning controls). Scoped to the
      // specific caller so model-specific flags don't leak onto other pools/models.
      ...(options && options.extraParams ? options.extraParams : {})
    };

    let lastError = null;

    // Round-robin: grab the next key instantly for this specific request.
    // This ensures concurrent requests process in parallel using completely different API keys, preventing bottlenecks.
    const requestStartingKeyIndex = this.currentClientIndex;
    if (this.clients.length > 0) {
      this.currentClientIndex = (this.currentClientIndex + 1) % this.clients.length;
    }

    // Try each model instantly on rate limit — zero delay rotation
    for (let i = 0; i < modelPool.length; i++) {
      payload.model = modelPool[i];

      // Try each API key for the current model
      for (let j = 0; j < this.clients.length; j++) {
        const clientIndex = (requestStartingKeyIndex + j) % this.clients.length;
        const currentClient = this.clients[clientIndex];

        try {
          const response = await currentClient.chat.completions.create(payload, {
            timeout: config.get('llm.groq.timeout') || 60000
          });

          if (!response.choices || response.choices.length === 0) {
            throw new Error('Empty response from Groq API');
          }

          // Surface truncation instead of silently returning a cut-off answer.
          // Same systemic gap as H4/M2 (silent failures), on a path the original
          // audit didn't cover: previously finish_reason was discarded, so a
          // "length" truncation looked identical to a complete answer.
          const choice = response.choices[0];
          if (choice.finish_reason && choice.finish_reason !== 'stop') {
            logger.warn('Groq response did not finish naturally', {
              finishReason: choice.finish_reason,
              model: payload.model,
              isVision,
              mode,
              maxTokens,
              completionTokens: response.usage && response.usage.completion_tokens
            });
          }

          if (options && options.meta && typeof options.meta === 'object') {
            options.meta.finishReason = choice.finish_reason;
            options.meta.completionTokens = response.usage && response.usage.completion_tokens;
          }

          return choice.message.content;
        } catch (error) {
          lastError = error;
          const errorInfo = this.analyzeError(error);

          logger.warn(`Groq model ${payload.model} failed on API key index ${clientIndex}`, {
            error: error.message,
            errorType: errorInfo.type,
            model: payload.model,
            keyIndex: clientIndex
          });

          // If rate limited, instantly try next key for the SAME model
          if (errorInfo.type === 'RATE_LIMIT_ERROR') {
            continue;
          }

          // If auth error (e.g. invalid key), instantly try next key
          if (errorInfo.type === 'AUTH_ERROR') {
            continue;
          }

          // For other errors (like model decommissioned), break inner loop to move to next model
          break;
        }
      }

      // If we got here, all keys for this model failed. 
      if (lastError) {
        const errorInfo = this.analyzeError(lastError);

        // If rate limited across all keys, switch model instantly
        if (errorInfo.type === 'RATE_LIMIT_ERROR' && i < modelPool.length - 1) {
          logger.info(`Rate limited across all keys for ${payload.model}, instantly switching to ${modelPool[i + 1]}`);
          continue;
        }

        // If it's the last model, we throw
        if (i === modelPool.length - 1) {
          throw new Error(`All Groq models and keys exhausted: ${lastError.message}`);
        }

        // Small delay for network errors etc
        if (errorInfo.type !== 'RATE_LIMIT_ERROR') {
          const delay = 1000 + Math.random() * 500;
          await this.delay(delay);
        }
      }
    }

    throw new Error(`All Groq models and keys exhausted. Last error: ${lastError ? lastError.message : 'Unknown'}`);
  }

  async performPreflightCheck() {
    try {
      await this.testNetworkConnection({
        host: 'api.groq.com',
        port: 443,
        name: 'Groq API Endpoint'
      });
    } catch (error) {
      logger.warn('Preflight check failed', { error: error.message });
    }
  }

  analyzeError(error) {
    const errorMessage = error.message.toLowerCase();

    if (errorMessage.includes('fetch failed') || errorMessage.includes('network error') || errorMessage.includes('timeout')) {
      return { type: 'NETWORK_ERROR', isNetworkError: true };
    }

    if (errorMessage.includes('unauthorized') || errorMessage.includes('invalid api key')) {
      return { type: 'AUTH_ERROR', isNetworkError: false };
    }

    if (errorMessage.includes('rate limit') || errorMessage.includes('too many requests')) {
      return { type: 'RATE_LIMIT_ERROR', isNetworkError: false };
    }

    return { type: 'UNKNOWN_ERROR', isNetworkError: false };
  }

  async checkNetworkConnectivity() {
    const connectivityTests = [
      { host: 'google.com', port: 443, name: 'Google (HTTPS)' },
      { host: 'api.groq.com', port: 443, name: 'Groq API Endpoint' }
    ];

    const results = await Promise.allSettled(
      connectivityTests.map(test => this.testNetworkConnection(test))
    );

    const connectivity = {
      timestamp: new Date().toISOString(),
      tests: results.map((result, index) => ({
        ...connectivityTests[index],
        success: result.status === 'fulfilled' && result.value,
        error: result.status === 'rejected' ? result.reason.message : null
      }))
    };

    return connectivity;
  }

  async testNetworkConnection({ host, port, name }) {
    return new Promise((resolve, reject) => {
      const net = require('net');
      const socket = new net.Socket();

      const timeout = setTimeout(() => {
        socket.destroy();
        reject(new Error(`Connection timeout to ${host}:${port}`));
      }, 5000);

      socket.on('connect', () => {
        clearTimeout(timeout);
        socket.destroy();
        resolve(true);
      });

      socket.on('error', (error) => {
        clearTimeout(timeout);
        reject(new Error(`Connection failed to ${host}:${port}: ${error.message}`));
      });

      socket.connect(port, host);
    });
  }

  generateFallbackResponse(text, activeSkill) {
    const fallbackResponses = {
      'dsa': 'This appears to be a data structures and algorithms problem. Consider breaking it down into smaller components and identifying the appropriate algorithm or data structure to use.',
      'system-design': 'For this system design question, consider scalability, reliability, and the trade-offs between different architectural approaches.',
      'programming': 'This looks like a programming challenge. Focus on understanding the requirements, edge cases, and optimal time/space complexity.',
      'default': 'I can help analyze this content. Please ensure your Groq API key is properly configured for detailed analysis.'
    };

    const response = fallbackResponses[activeSkill] || fallbackResponses.default;

    return {
      response,
      metadata: {
        skill: activeSkill,
        processingTime: 0,
        requestId: this.requestCount,
        usedFallback: true
      }
    };
  }

  generateIntelligentFallbackResponse(text, activeSkill) {
    const response = `Yeah, I'm listening. Ask your question relevant to ${activeSkill}.`;
    return {
      response,
      metadata: {
        skill: activeSkill,
        processingTime: 0,
        requestId: this.requestCount,
        usedFallback: true,
        isTranscriptionResponse: true
      }
    };
  }

  async testConnection() {
    if (!this.isInitialized || !this.clients || this.clients.length === 0) {
      return { success: false, error: 'Service not initialized' };
    }

    const model = config.get('llm.groq.model') || 'openai/gpt-oss-120b';

    try {
      const startTime = Date.now();
      const currentClient = this.clients[this.currentClientIndex];
      const response = await currentClient.chat.completions.create({
        messages: [{ role: 'user', content: 'Test connection. Please respond with "OK".' }],
        model,
        // The text pool runs reasoning models (gpt-oss-*), which spend tokens on
        // an internal reasoning pass before emitting any content. At max_tokens:10
        // the entire budget went to reasoning and content came back '' — so this
        // check reported success:true on an empty answer and could never fail.
        // 256 covers the reasoning pass plus a real reply (measured on
        // gpt-oss-120b: ~55 reasoning tokens + ~145 content).
        max_tokens: 256
      }, {
        timeout: config.get('llm.groq.timeout') || 60000
      });
      const latency = Date.now() - startTime;

      const choice = response.choices?.[0];
      const content = choice?.message?.content;

      // A health check that cannot fail is not a health check. An empty
      // completion means the model returned nothing usable even though the
      // HTTP call succeeded — same silent-failure class as the finish_reason
      // gap on the main request path.
      if (!content || !content.trim()) {
        return {
          success: false,
          error: `Model ${model} returned an empty completion (finish_reason: ${choice?.finish_reason ?? 'unknown'})`,
          latency
        };
      }

      return {
        success: true,
        response: content,
        latency
      };
    } catch (error) {
      return {
        success: false,
        error: error.message
      };
    }
  }

  updateApiKey(newApiKey) {
    process.env.GROQ_API_KEY = newApiKey;
    this.isInitialized = false;
    this.initializeClient();
  }

  getStats() {
    return {
      isInitialized: this.isInitialized,
      lastInitError: this.lastInitError || null,
      requestCount: this.requestCount,
      errorCount: this.errorCount,
      successRate: this.requestCount > 0 ? ((this.requestCount - this.errorCount) / this.requestCount) * 100 : 0,
      config: config.get('llm.groq')
    };
  }

  delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

module.exports = new LLMService();