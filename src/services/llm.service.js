const Groq = require('groq-sdk');
const logger = require('../core/logger').createServiceLogger('LLM');
const config = require('../core/config');
const { promptLoader } = require('../../prompt-loader');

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
   * Process an image directly with Groq (using vision model)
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

  async processTranscriptionWithIntelligentResponse(text, activeSkill, sessionMemory = [], programmingLanguage = null) {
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

      const messages = this.buildIntelligentTranscriptionRequest(text, activeSkill, sessionMemory, programmingLanguage);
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

      // Only fill in the language tag for UNTAGGED fences. Leave explicitly
      // tagged blocks (json, bash, diff, etc.) alone so we don't mislabel
      // legitimate non-solution snippets (AUDIT M7).
      const replacedBackticks = text.replace(/```([^\n]*)\n/g, (match, info) => {
        const current = (info || '').trim();
        if (current.length === 0) return '```' + fenceTag + '\n';
        return match;
      });

      const normalizedTildes = replacedBackticks.replace(/~~~([^\n]*)\n/g, (match, info) => {
        const current = (info || '').trim();
        if (current.length === 0) return '```' + fenceTag + '\n';
        return match;
      });
      return normalizedTildes;
    } catch (_) {
      return text;
    }
  }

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

  /**
   * Single source of truth for the screenshot/vision request messages.
   * Prepends the gated application-context block to the skill-prompt system
   * message (same gating as buildGroqRequestWithHistory). When no context is
   * set, output is byte-identical to the previous inline assembly.
   */
  buildImageMessages(activeSkill, programmingLanguage, imageDataUrl) {
    const { promptLoader } = require('../../prompt-loader');
    const skillPrompt = promptLoader.getSkillPrompt(activeSkill, programmingLanguage) || '';
    const appContextBlock = this.buildApplicationContextBlock();
    const messages = [];
    if (skillPrompt && skillPrompt.trim().length > 0) {
      const systemContent = appContextBlock
        ? `${appContextBlock}\n\n${skillPrompt}`
        : skillPrompt;
      messages.push({ role: 'system', content: systemContent });
    } else if (appContextBlock) {
      messages.push({ role: 'system', content: appContextBlock });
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

    const appContextBlock = this.buildApplicationContextBlock();
    if (skillContext.skillPrompt) {
      const systemContent = appContextBlock
        ? `${appContextBlock}\n\n${skillContext.skillPrompt}`
        : skillContext.skillPrompt;
      messages.push({ role: 'system', content: systemContent });
    } else if (appContextBlock) {
      messages.push({ role: 'system', content: appContextBlock });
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

  buildIntelligentTranscriptionRequest(text, activeSkill, sessionMemory, programmingLanguage) {
    const cleanText = text && typeof text === 'string' ? text.trim() : '';
    if (!cleanText) {
      throw new Error('Empty or invalid transcription text provided');
    }

    const sessionManager = require('../managers/session.manager');

    if (sessionManager && typeof sessionManager.getConversationHistory === 'function') {
      const conversationHistory = sessionManager.getConversationHistory(4);
      const skillContext = sessionManager.getSkillContext(activeSkill, programmingLanguage);
      return this.buildIntelligentTranscriptionRequestWithHistory(cleanText, activeSkill, conversationHistory, skillContext, programmingLanguage);
    }

    const messages = [];
    const documentContext = sessionManager ? sessionManager.getDocumentContext() : null;
    const intelligentPrompt = this.getIntelligentTranscriptionPrompt(activeSkill, programmingLanguage, documentContext);

    if (intelligentPrompt) {
      messages.push({ role: 'system', content: intelligentPrompt });
    }

    messages.push({ role: 'user', content: cleanText });
    return messages;
  }

  buildIntelligentTranscriptionRequestWithHistory(text, activeSkill, conversationHistory, skillContext, programmingLanguage) {
    const messages = [];
    const sessionManager = require('../managers/session.manager');
    const documentContext = sessionManager.getDocumentContext();
    const intelligentPrompt = this.getIntelligentTranscriptionPrompt(activeSkill, programmingLanguage, documentContext);

    if (intelligentPrompt) {
      messages.push({ role: 'system', content: intelligentPrompt });
    }

    const conversationContents = conversationHistory
      .filter(event => event.role !== 'system' && event.content && typeof event.content === 'string' && event.content.trim().length > 0)
      .slice(-4)
      .map(event => ({
        role: event.role === 'model' ? 'assistant' : 'user',
        content: event.content.trim()
      }));

    messages.push(...conversationContents);

    const cleanText = text && typeof text === 'string' ? text.trim() : '';
    if (!cleanText) {
      throw new Error('Empty or invalid transcription text provided');
    }

    messages.push({ role: 'user', content: cleanText });
    return messages;
  }

  getIntelligentTranscriptionPrompt(activeSkill, programmingLanguage, documentContext = null) {
    const sessionManager = require('../managers/session.manager');
    const mode = sessionManager.getResponseMode();
    const appContextBlock = this.buildApplicationContextBlock();
    let prompt = `${appContextBlock ? appContextBlock + '\n\n' : ''}You are whispering answers to an interviewee during a live interview. The transcription has both the interviewer and interviewee's voice — ONLY answer the interviewer's questions. Ignore anything the interviewee says.

ABSOLUTE RULES:`;

    if (mode === 'simple') {
      prompt += `
- Answer in 1-2 sentences only. Be extremely concise.
- NEVER use bullet points, numbered lists, headers, bold, markdown, or any formatting. Only plain flowing sentences.
- NEVER include code.
- Sound like a confident person speaking casually.`;
    } else if (mode === 'medium') {
      prompt += `
- Your answer must be 1-2 short paragraphs.
- NEVER use bullet points, numbered lists, headers, bold, markdown, or any formatting. Only plain flowing sentences.
- NEVER include code.
- Sound like a confident person speaking casually.`;
    } else {
      prompt += `
- Your answer must be 2-3 SHORT paragraphs. Each paragraph is 2 sentences max. No exceptions, even for complex questions.
- NEVER use bullet points, numbered lists, headers, bold, markdown, or any formatting. Only plain flowing sentences.
- NEVER give each sub-topic its own paragraph. Blend everything together tightly.
- NEVER include code.
- Sound like a confident person speaking casually — use filler words like "so", "actually", "you know", "honestly" naturally. Do not sound like a textbook.
- For simple questions (naming, listing, yes/no), answer in 1-2 sentences only.`;
    }

    if (documentContext) {
      prompt += `\n\nSpeak as the person described below. Use "I", "me", "my". Stay in character.\n\n${documentContext}`;
    }

    return prompt;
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
  // Text complex = 1100: empirically derived across four DSA problems (temperature
  // 0.4). Natural completion maxes: two-sum 520, LIS+reconstruction 527,
  // Dijkstra 550, Edit-Distance+ops 870 — all finish_reason "stop" at a 1100/900
  // observation cap. The prior 450 truncated heavier answers (Edit Distance hit
  // "length" even with NO application-context block — a pre-existing bug, not
  // caused by that feature); the block adds only ~+41 output tokens. 1100 ≈ 1.26×
  // the observed 870 ceiling. NOTE: this 1100 is calibrated for the code-heavy
  // DSA skill. Future skills must NOT silently inherit it — behavioral in
  // particular should stay near the original 450 or lower, since its prompt already
  // constrains answers to short, spoken-length replies and a large cap works
  // against that design.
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
      default: return 1100; // complex / unknown — see note above (DSA-calibrated)
    }
  }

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

    // Empirically derived (6 same-method temperature draws on a representative
    // JD+resume): completion_tokens ranged 70–130, all finish_reason "stop".
    // 384 ≈ 3× the observed max — comfortable headroom for richer real-world
    // inputs (more keyStack entries / longer experience sentences) while staying
    // small. The output JSON is structurally bounded (role, seniority, keyStack,
    // 3–5 one-sentence experience items), so 384 is safe without being loose.
    const APP_CONTEXT_MAX_TOKENS = 384;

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

  formatUserMessage(text, activeSkill) {
    return `Context: ${activeSkill.toUpperCase()} analysis request\n\nText to analyze:\n${text}`;
  }

  async executeRequest(messages, isVision = false, options = {}) {
    const sessionManager = require('../managers/session.manager');
    const mode = sessionManager.getResponseMode();
    const maxTokens = options.maxTokensOverride != null
      ? options.maxTokensOverride
      : this.maxTokensForMode(mode, isVision);

    // Fast model rotation pool — each model has independent rate limits on Groq free tier.
    // Driven by config so model ids live in one place; fall back to sane defaults.
    const configuredPools = config.get('llm.groq.models') || {};
    const modelPool = isVision
      ? (configuredPools.vision && configuredPools.vision.length
          ? configuredPools.vision
          : ['meta-llama/llama-4-scout-17b-16e-instruct'])
      : (configuredPools.text && configuredPools.text.length
          ? configuredPools.text
          : ['llama-3.1-8b-instant', 'llama3-8b-8192', 'gemma2-9b-it', 'llama-3.3-70b-versatile']);

    const payload = {
      messages,
      model: modelPool[0],
      ...this.getGenerationConfig(),
      max_tokens: maxTokens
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

    try {
      const startTime = Date.now();
      const currentClient = this.clients[this.currentClientIndex];
      const response = await currentClient.chat.completions.create({
        messages: [{ role: 'user', content: 'Test connection. Please respond with "OK".' }],
        model: config.get('llm.groq.model') || 'llama-3.3-70b-versatile',
        max_tokens: 10
      }, {
        timeout: config.get('llm.groq.timeout') || 60000
      });
      const latency = Date.now() - startTime;

      return {
        success: true,
        response: response.choices[0].message.content,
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