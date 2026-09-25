require("dotenv").config();

const { app, BrowserWindow, globalShortcut, session, ipcMain, dialog, desktopCapturer } = require("electron");
const fs = require('fs');

// Polyfills for pdf-parse in Electron's Main process
if (typeof global.DOMMatrix === 'undefined') {
  global.DOMMatrix = class DOMMatrix {};
  global.ImageData = class ImageData {};
  global.Path2D = class Path2D {};
}
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
// Prefer system certificate store for TLS to avoid Chromium-only cert issues
try {
  app.commandLine.appendSwitch('enable-features', 'UseSystemTrustStore');
} catch (e) {
  // If appendSwitch is not available yet, ignore — this is best-effort
}
const logger = require("./src/core/logger").createServiceLogger("MAIN");
const config = require("./src/core/config");

// Services
// Screen capture (image-based)
const captureService = require("./src/services/capture.service");
const speechService = require("./src/services/speech.service");
const llmService = require("./src/services/llm.service");

// Managers
const windowManager = require("./src/managers/window.manager");
const sessionManager = require("./src/managers/session.manager");

class ApplicationController {
  // activeSkill is backed by sessionManager so the two can't desync (AUDIT M5).
  get activeSkill() { return sessionManager.getActiveSkill(); }
  set activeSkill(skill) { sessionManager.setCurrentSkill(skill); }

  constructor() {
    this.isReady = false;
    this.activeSkill = "dsa";
  // Default to Auto-Detect so language is inferred naturally
  this.codingLanguage = "auto";
    this.speechAvailable = false;
    // Persisted audio-source preference: 'mic' (default, sox captures the mic and
    // hears everyone) or 'system' (getDisplayMedia loopback captures only the
    // interviewer). The *effective* mode lives in config.speech.audioSource and
    // only becomes 'system' once loopback capture is confirmed live.
    this.audioSource = "mic";
    // The candidate's own behavioral stories, pasted verbatim in settings and
    // stored/injected as-is (no summarization). Persisted like codingLanguage.
    this.storyBank = "";

    // Window configurations for reference
    this.windowConfigs = {
      main: { title: "OpenCluely" },
      chat: { title: "Chat" },
      llmResponse: { title: "AI Response" },
      settings: { title: "Settings" },
    };

    this.setupStealth();
    this.setupEventHandlers();
  }

  setupStealth() {
    if (config.get("stealth.disguiseProcess")) {
      process.title = config.get("app.processTitle");
    }

    // Set default stealth app name early
    app.setName("Terminal "); // Default to Terminal stealth mode
    process.title = "Terminal ";

    if (
      process.platform === "darwin" &&
      config.get("stealth.noAttachConsole")
    ) {
      process.env.ELECTRON_NO_ATTACH_CONSOLE = "1";
      process.env.ELECTRON_NO_ASAR = "1";
    }
  }

  setupEventHandlers() {
    app.whenReady().then(() => this.onAppReady());
    app.on("window-all-closed", () => this.onWindowAllClosed());
    app.on("activate", () => this.onActivate());
    app.on("will-quit", () => this.onWillQuit());

    this.setupIPCHandlers();
    this.setupServiceEventHandlers();
  }

  async onAppReady() {
    // Force stealth mode IMMEDIATELY when app is ready
    app.setName("Terminal ");
    process.title = "Terminal ";

    logger.info("Application starting", {
      version: config.get("app.version"),
      environment: config.get("app.isDevelopment")
        ? "development"
        : "production",
      platform: process.platform,
    });

    try {
      // Restore persisted settings before anything reads them (AUDIT M4).
      this.loadPersistedSettings();
      this.setupPermissions();

      // Small delay to ensure desktop/space detection is accurate
      await new Promise((resolve) => setTimeout(resolve, 200));

      await windowManager.initializeWindows();
      this.setupGlobalShortcuts();
      
      // Auto-start transcription in the persisted mode and show chat window.
      // 'mic' -> sox loop (unchanged legacy path). 'system' -> renderer loopback
      // capture; the main-window renderer self-starts from its own getSettings()
      // check, and setAudioSourceMode marks the worker session + sends a start
      // signal (deduped by the renderer's `capturing` guard).
      this.setAudioSourceMode(this.audioSource, { initial: true });
      if (typeof windowManager.showChatWindow === 'function') {
        windowManager.showChatWindow();
      }

      // Initialize default stealth mode with terminal icon
      this.updateAppIcon("terminal");

      this.isReady = true;

      logger.info("Application initialized successfully", {
        windowCount: Object.keys(windowManager.getWindowStats().windows).length,
        currentDesktop: "detected",
      });

      sessionManager.addConversationEvent({ role: 'system', content: 'Application started', action: 'app_start' });
    } catch (error) {
      logger.error("Application initialization failed", {
        error: error.message,
      });
      app.quit();
    }
  }

  setupPermissions() {
    // Only our own bundled (file://) windows may request capture permissions,
    // and only the ones we actually use. Camera is never used, so it's omitted
    // (AUDIT H6). This blocks any injected/remote content from grabbing mic or
    // screen even if a renderer were compromised.
    // getDisplayMedia (system-audio loopback) and any getUserMedia flow through
    // these gates. Electron reports the capture permission as 'media' here (NOT
    // 'microphone'/'camera'), and setPermissionCheckHandler runs SYNCHRONOUSLY —
    // before setDisplayMediaRequestHandler. So if 'media' isn't allowed, the check
    // returns false and getDisplayMedia rejects (NotAllowedError) before the
    // display-media handler can fire (handlerInvokedDuringCall:false). The standalone
    // PoC "worked" precisely because it registered NO permission handlers (Electron
    // then defaults to allow). 'media' is added here; still gated to our own file://
    // windows so injected/remote content can't grab capture (AUDIT H6 intent kept).
    const allowedPermissions = ["media", "display-capture", "microphone"];
    const isLocal = (webContents) => {
      try {
        const url = (webContents && webContents.getURL && webContents.getURL()) || "";
        return url.startsWith("file://");
      } catch (e) {
        return false;
      }
    };

    session.defaultSession.setPermissionRequestHandler(
      (webContents, permission, callback, details) => {
        const granted = isLocal(webContents) && allowedPermissions.includes(permission);
        // warn-level so it persists to the log file for this diagnosis.
        logger.warn("Permission REQUEST", {
          permission, granted, local: isLocal(webContents),
          mediaTypes: details && details.mediaTypes,
        });
        callback(granted);
      }
    );

    // Synchronous check — runs before the request handler AND before the display
    // media handler; a false here rejects getDisplayMedia before it can fire.
    session.defaultSession.setPermissionCheckHandler(
      (webContents, permission, requestingOrigin, details) => {
        const ok = isLocal(webContents) && allowedPermissions.includes(permission);
        logger.warn("Permission CHECK", {
          permission, ok, requestingOrigin,
          mediaType: details && details.mediaType,
        });
        return ok;
      }
    );

    // System-audio mode: when a renderer calls getDisplayMedia we auto-supply a
    // screen source + loopback audio (no picker) so we capture the OS audio OUTPUT
    // — the interviewer's voice — instead of the mic. Guarded because
    // setDisplayMediaRequestHandler only exists on newer Electron; if it's absent
    // getDisplayMedia rejects, the renderer reports failure, and we fall back to mic.
    // Diagnostics the renderer can read to confirm the handler is registered and
    // whether it actually fired for a given getDisplayMedia call.
    this._displayMediaDiag = { registered: false, invokeCount: 0, lastInvokedAt: null, lastResult: null, lastSourceCount: null };

    if (typeof session.defaultSession.setDisplayMediaRequestHandler === "function") {
      this._displayMediaDiag.registered = true;
      logger.warn("setDisplayMediaRequestHandler REGISTERED for system-audio loopback");
      session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
        this._displayMediaDiag.invokeCount++;
        this._displayMediaDiag.lastInvokedAt = Date.now();
        logger.warn("setDisplayMediaRequestHandler INVOKED", {
          invokeCount: this._displayMediaDiag.invokeCount,
        });

        // Answer exactly once, and never let the answer throw out of this async
        // handler: Electron ignores the handler's promise, so a throw here becomes
        // an unhandled rejection, which the winston logger (exitOnError) turns into
        // process.exit(1) — killing window init on startup when Screen Recording
        // is unavailable. Deny with null: Electron treats null/undefined as a clean
        // "no stream" (renderer's getDisplayMedia rejects -> startCapture's mic
        // fallback). callback({}) is NOT a denial on Electron 43 — with video
        // requested it throws "Video was requested, but no video stream was provided".
        let answered = false;
        const answer = (streams) => {
          if (answered) return;
          answered = true;
          try {
            callback(streams);
          } catch (e) {
            this._displayMediaDiag.lastResult = "callback-threw:" + ((e && e.message) || String(e));
            logger.error("display-media callback threw — request denied", { message: (e && e.message) || String(e) });
          }
        };

        try {
          const sources = await desktopCapturer.getSources({ types: ["screen"] });
          this._displayMediaDiag.lastSourceCount = sources ? sources.length : 0;
          logger.warn("desktopCapturer.getSources returned", {
            count: sources ? sources.length : 0,
            ids: (sources || []).map((s) => s.id),
            names: (sources || []).map((s) => s.name),
          });
          if (!sources || sources.length === 0) {
            this._displayMediaDiag.lastResult = "no-screen-sources";
            logger.warn("No screen source available for loopback capture — denying (mic fallback)");
            answer(null);
            return;
          }
          this._displayMediaDiag.lastResult = "granted-loopback";
          logger.warn("Granting loopback audio", { videoSource: sources[0].name });
          answer({ video: sources[0], audio: "loopback" });
        } catch (e) {
          // Missing Screen Recording permission lands here: getSources rejects with
          // a bare string ("Failed to get sources."), so read message OR the value.
          const message = (e && e.message) || String(e);
          this._displayMediaDiag.lastResult = "error:" + message;
          logger.error("setDisplayMediaRequestHandler threw — denying (mic fallback)", { name: e && e.name, message, stack: e && e.stack });
          answer(null);
        }
      });
    } else {
      this._displayMediaDiag.lastResult = "handler-api-unavailable";
      logger.warn("setDisplayMediaRequestHandler unavailable — system-audio mode will fall back to mic");
    }
  }

  setupGlobalShortcuts() {
    const shortcuts = {
      "CommandOrControl+Shift+S": () => this.triggerScreenshotOCR(),
      "CommandOrControl+Shift+V": () => windowManager.toggleVisibility(),
      "CommandOrControl+Shift+I": () => windowManager.toggleInteraction(),
      "CommandOrControl+Shift+C": () => windowManager.switchToWindow("chat"),
      "CommandOrControl+Shift+\\": () => this.clearSessionMemory(),
      "CommandOrControl+,": () => windowManager.showSettings(),
      "Alt+A": () => windowManager.toggleInteraction(),
      "Alt+R": () => this.toggleSpeechRecognition(),
      "CommandOrControl+Shift+T": () => windowManager.forceAlwaysOnTopForAllWindows(),
      "CommandOrControl+Shift+Alt+T": () => {
        const results = windowManager.testAlwaysOnTopForAllWindows();
        logger.info('Always-on-top test triggered via shortcut', results);
      },
      // Context-sensitive shortcuts based on interaction mode
      "CommandOrControl+Up": () => this.handleUpArrow(),
      "CommandOrControl+Down": () => this.handleDownArrow(),
      "CommandOrControl+Left": () => this.handleLeftArrow(),
      "CommandOrControl+Right": () => this.handleRightArrow(),
      // Cycle response mode: Simple -> Medium -> Complex -> Simple
      "CommandOrControl+Shift+X": () => this.cycleResponseMode(),
      // Show all shortcuts help overlay
      "CommandOrControl+Shift+Z": () => this.toggleShortcutHelp(),
    };

    Object.entries(shortcuts).forEach(([accelerator, handler]) => {
      const success = globalShortcut.register(accelerator, handler);
      logger.debug("Global shortcut registered", { accelerator, success });
    });
  }

  setupServiceEventHandlers() {
    speechService.on("recording-started", () => {
      BrowserWindow.getAllWindows().forEach((window) => {
        window.webContents.send("recording-started");
      });
    });

    // A stop (mic button, Alt+R) during a system-audio session: the capture
    // itself lives in the main-window renderer, so tell it to tear down.
    speechService.on("system-capture-stop", () => {
      this._sendToMainWindow("stop-system-capture");
    });

    speechService.on("recording-stopped", () => {
      BrowserWindow.getAllWindows().forEach((window) => {
        window.webContents.send("recording-stopped");
      });
    });

    speechService.on("transcription", (text) => {      
      // Add transcription to session memory
      sessionManager.addUserInput(text, 'speech');
      
      const windows = BrowserWindow.getAllWindows();
      
      windows.forEach((window) => {
        window.webContents.send("transcription-received", { text });
      });
      
      // Accumulate text for LLM processing to avoid rate limits
      if (!this.accumulatedTranscription) {
        this.accumulatedTranscription = "";
      }
      this.accumulatedTranscription += " " + text;

      if (this.transcriptionDebounceTimeout) {
        clearTimeout(this.transcriptionDebounceTimeout);
      }

      // Process transcription with LLM only after 600ms of silence
      this.transcriptionDebounceTimeout = setTimeout(async () => {
        const fullText = this.accumulatedTranscription.trim();
        this.accumulatedTranscription = ""; // reset for next batch
        
        if (fullText.length > 0) {
          try {
            await this.processTranscriptionWithLLM(fullText);
          } catch (error) {
            logger.error("Failed to process transcription with LLM", {
              error: error.message,
              text: fullText.substring(0, 100)
            });
          }
        }
      }, 600);
    });

    speechService.on("interim-transcription", (text) => {
      BrowserWindow.getAllWindows().forEach((window) => {
        window.webContents.send("interim-transcription", { text });
      });
    });

    speechService.on("status", (status) => {
      this.speechAvailable = speechService.isAvailable ? speechService.isAvailable() : false;
      BrowserWindow.getAllWindows().forEach((window) => {
        window.webContents.send("speech-status", { status, available: this.speechAvailable });
      });
      // Also broadcast availability specifically
      BrowserWindow.getAllWindows().forEach((window) => {
        window.webContents.send("speech-availability", { available: this.speechAvailable });
      });
    });

    speechService.on("error", (error) => {
      // In error, still compute availability
      this.speechAvailable = speechService.isAvailable ? speechService.isAvailable() : false;
      BrowserWindow.getAllWindows().forEach((window) => {
        window.webContents.send("speech-error", { error, available: this.speechAvailable });
      });
    });
  }

  setupIPCHandlers() {
  ipcMain.handle("take-screenshot", () => this.triggerScreenshotOCR());
  ipcMain.handle("list-displays", () => captureService.listDisplays());
  ipcMain.handle("capture-area", (event, options) => captureService.captureAndProcess(options));
  
  ipcMain.handle("upload-document", async () => {
    try {
      const result = await dialog.showOpenDialog({
        properties: ['openFile'],
        filters: [
          { name: 'Documents', extensions: ['pdf', 'docx'] }
        ]
      });

      if (result.canceled || result.filePaths.length === 0) {
        return { canceled: true };
      }

      const filePath = result.filePaths[0];
      const extension = filePath.split('.').pop().toLowerCase();
      let textContent = '';

      if (extension === 'pdf') {
        const dataBuffer = fs.readFileSync(filePath);
        const data = await pdfParse(dataBuffer);
        textContent = data.text;
      } else if (extension === 'docx') {
        const docResult = await mammoth.extractRawText({ path: filePath });
        textContent = docResult.value;
      } else {
        throw new Error('Unsupported file format');
      }

      // Add the extracted text to the session context
      sessionManager.setDocumentContext(textContent);
      
      return { success: true, length: textContent.length };
    } catch (error) {
      logger.error('Failed to parse document', { error: error.message });
      return { success: false, error: error.message };
    }
  });
    
    // Provide reliable clipboard write via main process
    ipcMain.handle("copy-to-clipboard", (event, text) => {
      try {
        const { clipboard } = require("electron");
        clipboard.writeText(String(text ?? ""));
        return true;
      } catch (e) {
        logger.error("Failed to write to clipboard", { error: e.message });
        return false;
      }
    });
    
    ipcMain.handle("get-speech-availability", () => {
      return speechService.isAvailable ? speechService.isAvailable() : false;
    });

    // Read-only: lets a (re)loaded window show the real capture state.
    ipcMain.handle("get-speech-status", () => speechService.getStatus());

    ipcMain.handle("start-speech-recognition", () => {
      this.startSpeechCapture();
      return speechService.getStatus();
    });

    ipcMain.handle("stop-speech-recognition", () => {
      speechService.stopRecording();
      return speechService.getStatus();
    });

    // Also handle direct send events for fallback
    ipcMain.on("start-speech-recognition", () => {
      this.startSpeechCapture();
    });

    ipcMain.on("stop-speech-recognition", () => {
      speechService.stopRecording();
    });

    // Diagnostics: renderer reads handler registration/invocation state around its
    // getDisplayMedia call to prove whether the request path reached the OS.
    ipcMain.handle("get-system-audio-diagnostics", () => {
      return this._displayMediaDiag || { registered: false, invokeCount: 0, lastResult: "diag-uninitialized" };
    });

    // Diagnostics: pipe renderer capture logs into the main winston log so they're
    // readable from the app log file/console without opening renderer DevTools.
    ipcMain.on("system-audio-log", (event, entry) => {
      const level = (entry && entry.level) || "info";
      const fn = typeof logger[level] === "function" ? logger[level] : logger.info;
      fn.call(logger, `[system-audio-capture] ${entry && entry.msg}`, (entry && entry.data) || {});
    });

    // ── System-audio (loopback) capture bridge ────────────────────────────
    // The main-window renderer VADs system audio and sends one WAV per utterance.
    // We write it to a unique temp file (same collision-safe pattern as the sox
    // worker) and route it through the SAME worker.transcribeWav via the service.
    ipcMain.handle("system-audio-utterance", (event, wav) => {
      try {
        const buf = Buffer.from(wav); // ArrayBuffer/TypedArray -> Buffer
        if (buf.length <= 2000) {
          logger.debug("Ignoring undersized system-audio utterance", { bytes: buf.length });
          return { ok: false };
        }
        const path = require("path");
        let tempDir;
        try { tempDir = app.getPath("temp"); } catch (_) { tempDir = require("os").tmpdir(); }
        const wavPath = path.join(tempDir, `opencluely_sys_${process.pid}_${Date.now()}.wav`);
        fs.writeFileSync(wavPath, buf);
        speechService.transcribeSystemWav(wavPath); // worker unlinks when done
        return { ok: true };
      } catch (e) {
        logger.error("Failed to handle system-audio utterance", { error: e.message });
        return { ok: false, error: e.message };
      }
    });

    // Renderer confirms loopback capture is live -> flip the EFFECTIVE mode so the
    // LLM prompt drops the mixed-voice hedge (audio is now interviewer-only).
    ipcMain.on("system-capture-started", () => {
      config.set("speech.audioSource", "system");
      logger.info("System-audio capture confirmed live");
      windowManager.broadcastToAllWindows("speech-status", {
        status: "System audio active (interviewer only)",
        available: true,
      });
    });

    // The OS ended the loopback track (e.g. sharing stopped from the system UI).
    // The renderer has already torn down its capture; end the session so status
    // and the UI stop reporting "recording".
    ipcMain.on("system-capture-ended", () => {
      logger.warn("System-audio capture ended by the OS");
      speechService.stopSystemSession();
    });

    // Renderer couldn't start loopback (permission denied / unavailable). Never
    // leave the app producing no audio: fall back to the mic path immediately and
    // surface a clear message. Effective mode stays 'mic' so the hedge is kept.
    ipcMain.on("system-capture-failed", (event, reason) => {
      logger.warn("System-audio capture failed — falling back to microphone", { reason });
      config.set("speech.audioSource", "mic");
      try { speechService.stopSystemSession(); } catch (_) {}
      try { speechService.startRecording(); } catch (_) {}
      windowManager.broadcastToAllWindows("speech-status", {
        status: "System audio unavailable — using microphone",
        available: speechService.isAvailable ? speechService.isAvailable() : false,
      });
    });

    ipcMain.on("chat-window-ready", () => {
      // Send a test message to confirm communication
      setTimeout(() => {
        windowManager.broadcastToAllWindows("transcription-received", {
          text: "Test message from main process - chat window communication is working!",
        });
      }, 1000);
    });

    ipcMain.on("test-chat-window", () => {
      windowManager.broadcastToAllWindows("transcription-received", {
        text: "🧪 IMMEDIATE TEST: Chat window IPC communication test successful!",
      });
    });

    ipcMain.handle("show-all-windows", () => {
      windowManager.showAllWindows();
      return windowManager.getWindowStats();
    });

    ipcMain.handle("hide-all-windows", () => {
      windowManager.hideAllWindows();
      return windowManager.getWindowStats();
    });

    ipcMain.handle("enable-window-interaction", () => {
      windowManager.setInteractive(true);
      return windowManager.getWindowStats();
    });

    ipcMain.handle("disable-window-interaction", () => {
      windowManager.setInteractive(false);
      return windowManager.getWindowStats();
    });

    ipcMain.handle("switch-to-chat", () => {
      windowManager.switchToWindow("chat");
      return windowManager.getWindowStats();
    });

    ipcMain.handle("switch-to-skills", () => {
      windowManager.switchToWindow("skills");
      return windowManager.getWindowStats();
    });

    ipcMain.handle("resize-window", (event, { width, height }) => {
      const mainWindow = windowManager.getWindow("main");
      if (mainWindow) {
        // Enforce horizontal constraints: min ~one icon, max original width
        const minW = 60;
        const maxW = windowManager.windowConfigs?.main?.width || 520;
        const clampedWidth = Math.max(minW, Math.min(maxW, Math.round(width || minW)));
        try {
          // Match content size to the DOM so no extra transparent area remains
          mainWindow.setContentSize(Math.max(1, clampedWidth), Math.max(1, Math.round(height)));
        } catch (e) {
          // Fallback in case setContentSize isn’t available on some platform
          mainWindow.setSize(Math.max(1, clampedWidth), Math.max(1, Math.round(height)));
        }
        logger.debug("Main window resized (content)", { width: clampedWidth, height });
      }
      return { success: true };
    });

    ipcMain.handle("move-window", (event, { deltaX, deltaY }) => {
      const mainWindow = windowManager.getWindow("main");
      if (mainWindow) {
        const [currentX, currentY] = mainWindow.getPosition();
        const newX = currentX + deltaX;
        const newY = currentY + deltaY;
        mainWindow.setPosition(newX, newY);
        logger.debug("Main window moved", {
          deltaX,
          deltaY,
          from: { x: currentX, y: currentY },
          to: { x: newX, y: newY },
        });
      }
      return { success: true };
    });

    ipcMain.handle("get-session-history", () => {
      return sessionManager.getConversationHistory();
    });

    ipcMain.handle("clear-session-memory", () => {
      sessionManager.clear();
      windowManager.broadcastToAllWindows("session-cleared");
      return { success: true };
    });

    ipcMain.handle("force-always-on-top", () => {
      windowManager.forceAlwaysOnTopForAllWindows();
      return { success: true };
    });

    ipcMain.handle("test-always-on-top", () => {
      const results = windowManager.testAlwaysOnTopForAllWindows();
      return { success: true, results };
    });

    ipcMain.handle("send-chat-message", async (event, text) => {
      // Add chat message to session memory
      sessionManager.addUserInput(text, 'chat');
      logger.debug('Chat message added to session memory', { textLength: text.length });

      // Process typed message with LLM in the same way as transcribed text
      setTimeout(async () => {
        try {
          await this.processTranscriptionWithLLM(text, 'chat');
        } catch (error) {
          logger.error("Failed to process chat message with LLM", {
            error: error.message,
            text: text.substring(0, 100)
          });
        }
      }, 500);

      return { success: true };
    });

    ipcMain.handle("get-skill-prompt", (event, skillName) => {
      try {
        const { promptLoader } = require('./prompt-loader');
        const skillPrompt = promptLoader.getSkillPrompt(skillName);
        return skillPrompt;
      } catch (error) {
        logger.error('Failed to get skill prompt', { skillName, error: error.message });
        return null;
      }
    });

    ipcMain.handle("set-gemini-api-key", (event, apiKey) => {
      llmService.updateApiKey(apiKey);
      return llmService.getStats();
    });

    ipcMain.handle("get-gemini-status", () => {
      return llmService.getStats();
    });

    // Window binding IPC handlers
    ipcMain.handle("set-window-binding", (event, enabled) => {
      return windowManager.setWindowBinding(enabled);
    });

    ipcMain.handle("toggle-window-binding", () => {
      return windowManager.toggleWindowBinding();
    });

    ipcMain.handle("get-window-binding-status", () => {
      return windowManager.getWindowBindingStatus();
    });

    ipcMain.handle("get-window-stats", () => {
      return windowManager.getWindowStats();
    });

    ipcMain.handle("set-window-gap", (event, gap) => {
      return windowManager.setWindowGap(gap);
    });

    ipcMain.handle("move-bound-windows", (event, { deltaX, deltaY }) => {
      windowManager.moveBoundWindows(deltaX, deltaY);
      return windowManager.getWindowBindingStatus();
    });

    ipcMain.handle("test-gemini-connection", async () => {
      return await llmService.testConnection();
    });

    ipcMain.handle("run-gemini-diagnostics", async () => {
      try {
        const connectivity = await llmService.checkNetworkConnectivity();
        const apiTest = await llmService.testConnection();
        
        return {
          success: true,
          connectivity,
          apiTest,
          timestamp: new Date().toISOString()
        };
      } catch (error) {
        return {
          success: false,
          error: error.message,
          timestamp: new Date().toISOString()
        };
      }
    });

    // Settings handlers
    ipcMain.handle("show-settings", () => {
      windowManager.showSettings();

      // Send current settings to the settings window
      const settingsWindow = windowManager.getWindow("settings");
      if (settingsWindow) {
        const currentSettings = this.getSettings();
        setTimeout(() => {
          settingsWindow.webContents.send("load-settings", currentSettings);
        }, 100);
      }

      return { success: true };
    });

    ipcMain.handle("get-settings", () => {
      return this.getSettings();
    });

    ipcMain.handle("save-settings", (event, settings) => {
      return this.saveSettings(settings);
    });

    ipcMain.handle("update-app-icon", (event, iconKey) => {
      return this.updateAppIcon(iconKey);
    });

    ipcMain.handle("update-active-skill", (event, skill) => {
      this.activeSkill = skill;
      windowManager.broadcastToAllWindows("skill-changed", { skill });
      return { success: true };
    });

    ipcMain.handle("restart-app-for-stealth", () => {
      // Force restart the app to ensure stealth name changes take effect
      const { app } = require("electron");
      app.relaunch();
      app.exit();
    });

    ipcMain.handle("close-window", (event) => {
      const webContents = event.sender;
      for (const [, win] of windowManager.windows) {
        if (win.webContents === webContents) {
          win.hide();
          break;
        }
      }
      return { success: true };
    });

    // LLM window specific handlers
    ipcMain.handle("expand-llm-window", (event, contentMetrics) => {
      windowManager.expandLLMWindow(contentMetrics);
      return { success: true, contentMetrics };
    });

    ipcMain.handle("resize-llm-window-for-content", (event, contentMetrics) => {
      // Use the same expansion logic for now, can be enhanced later
      windowManager.expandLLMWindow(contentMetrics);
      return { success: true, contentMetrics };
    });

    ipcMain.handle("quit-app", () => {
      logger.info("Quit app requested via IPC");
      try {
        // Force quit the application
        const { app } = require("electron");

        // Close all windows first
        windowManager.destroyAllWindows();

        // Unregister shortcuts
        globalShortcut.unregisterAll();

        // Force quit
        app.quit();

        // If the above doesn't work, force exit
        setTimeout(() => {
          process.exit(0);
        }, 2000);
      } catch (error) {
        logger.error("Error during quit:", error);
        process.exit(1);
      }
    });

    // Handle close settings
    ipcMain.on("close-settings", () => {
      const settingsWindow = windowManager.getWindow("settings");
      if (settingsWindow) {
        settingsWindow.hide();
      }
    });

    // Handle save settings (synchronous)
    ipcMain.on("save-settings", (event, settings) => {
      this.saveSettings(settings);
    });

    // Handle update skill
    ipcMain.on("update-skill", (event, skill) => {
      this.activeSkill = skill;
      windowManager.broadcastToAllWindows("skill-updated", { skill });
    });

    // Handle response mode change
    ipcMain.on("set-response-mode", (event, mode) => {
      sessionManager.setResponseMode(mode);
    });

    // Handle Ctrl+Click screenshot trigger from renderer
    ipcMain.on("trigger-screenshot", () => {
      this.triggerScreenshotOCR();
    });

    // Handle quit app (alternative method)
    ipcMain.on("quit-app", () => {
      logger.info("Quit app requested via IPC (on method)");
      try {
        const { app } = require("electron");
        windowManager.destroyAllWindows();
        globalShortcut.unregisterAll();
        app.quit();
        setTimeout(() => process.exit(0), 1000);
      } catch (error) {
        logger.error("Error during quit (on method):", error);
        process.exit(1);
      }
    });
  }

  toggleSpeechRecognition() {
    try {
      const isAvailable = typeof speechService.isAvailable === 'function' ? speechService.isAvailable() : !!speechService.getStatus?.().isInitialized;
      if (!isAvailable) {
        logger.warn("Speech recognition unavailable; toggle ignored");
        try {
          windowManager.broadcastToAllWindows("speech-status", { status: 'Speech recognition unavailable', available: false });
          windowManager.broadcastToAllWindows("speech-availability", { available: false });
        } catch (e) {}
        return;
      }
      const currentStatus = speechService.getStatus();
      if (currentStatus.isRecording) {
        try {
          speechService.stopRecording();
          // We intentionally do not hide the chat window here so the user can still read it.
          logger.info("Speech recognition stopped via global shortcut");
        } catch (error) {
          logger.error("Error stopping speech recognition:", error);
        }
      } else {
        try {
          this.startSpeechCapture();
          if (typeof windowManager.showChatWindow === 'function') {
            windowManager.showChatWindow();
          }
          logger.info("Speech recognition started via global shortcut");
        } catch (error) {
          logger.error("Error starting speech recognition:", error);
        }
      }
    } catch (outerError) {
      logger.error("Critical error in toggleSpeechRecognition", { error: outerError.message, stack: outerError.stack });
    }
  }

  // Switch the live transcription source between the mic (sox) and system-audio
  // (renderer loopback) paths. Only ONE path runs at a time. The effective mode
  // (config.speech.audioSource, which the LLM prompt keys off) stays 'mic' until
  // loopback capture confirms it's actually live (onSystemCaptureStarted), so the
  // mixed-voice hedge is only dropped when system audio is genuinely flowing.
  setAudioSourceMode(source, { initial = false } = {}) {
    const target = source === "system" ? "system" : "mic";
    logger.info("Setting audio source mode", { target, initial });

    if (target === "system") {
      // Stop the mic loop (no-op if it wasn't running), then hand off to the
      // renderer's loopback capture. Effective mode stays 'mic' until confirmed.
      try { speechService.stopRecording(); } catch (_) {}
      config.set("speech.audioSource", "mic");
      speechService.startSystemSession();
      this._sendToMainWindow("start-system-capture");
    } else {
      // Back to mic: stop system capture in the renderer + worker session, then
      // resume the sox loop exactly as the legacy path does.
      this._sendToMainWindow("stop-system-capture");
      try { speechService.stopSystemSession(); } catch (_) {}
      config.set("speech.audioSource", "mic");
      speechService.startRecording();
    }
  }

  // User-initiated start (mic button, Alt+R): restart whichever source is
  // selected. startRecording() alone always meant sox, so restarting after a
  // stop in system mode would have recorded the mic instead of the loopback.
  startSpeechCapture() {
    if (this.audioSource === "system") {
      this.setAudioSourceMode("system");
    } else {
      speechService.startRecording();
    }
  }

  // Send an event to the always-alive main window renderer (host of the loopback
  // capture module). No-op if it isn't ready yet — the renderer also self-starts
  // from its own getSettings() check, so the initial launch can't miss the signal.
  _sendToMainWindow(channel, payload) {
    try {
      const win = windowManager.windows && windowManager.windows.get("main");
      if (win && !win.isDestroyed()) {
        win.webContents.send(channel, payload);
      }
    } catch (e) {
      logger.warn("Failed to message main window", { channel, error: e.message });
    }
  }

  clearSessionMemory() {
    try {
      sessionManager.clear();
      windowManager.broadcastToAllWindows("session-cleared");
      logger.info("Session memory cleared via global shortcut");
    } catch (error) {
      logger.error("Error clearing session memory:", error);
    }
  }

  handleUpArrow() {
    const isInteractive = windowManager.getWindowStats().isInteractive;

    if (isInteractive) {
      // Interactive mode: Navigate to previous skill
      this.navigateSkill(-1);
    } else {
      // Non-interactive mode: Move window up
      windowManager.moveBoundWindows(0, -20);
    }
  }

  handleDownArrow() {
    const isInteractive = windowManager.getWindowStats().isInteractive;

    if (isInteractive) {
      // Interactive mode: Navigate to next skill
      this.navigateSkill(1);
    } else {
      // Non-interactive mode: Move window down
      windowManager.moveBoundWindows(0, 20);
    }
  }

  handleLeftArrow() {
    const isInteractive = windowManager.getWindowStats().isInteractive;

    if (!isInteractive) {
      // Non-interactive mode: Move window left
      windowManager.moveBoundWindows(-20, 0);
    }
    // Interactive mode: Left arrow does nothing
  }

  handleRightArrow() {
    const isInteractive = windowManager.getWindowStats().isInteractive;

    if (!isInteractive) {
      // Non-interactive mode: Move window right
      windowManager.moveBoundWindows(20, 0);
    }
    // Interactive mode: Right arrow does nothing
  }

  navigateSkill(direction) {
    // Single source of truth: the prompt loader's allowlist (dsa, system-design,
    // behavioral). Keeps the cycle shortcut in sync with the settings dropdown.
    const { promptLoader } = require('./prompt-loader');
    const availableSkills = promptLoader.getAvailableSkills();
    if (availableSkills.length === 0) return;

    const currentIndex = availableSkills.indexOf(this.activeSkill);
    if (currentIndex === -1) {
      logger.warn("Current skill not found in available skills", {
        currentSkill: this.activeSkill,
        availableSkills,
      });
      return;
    }

    // Calculate new index with wrapping
    let newIndex = currentIndex + direction;
    if (newIndex >= availableSkills.length) {
      newIndex = 0; // Wrap to beginning
    } else if (newIndex < 0) {
      newIndex = availableSkills.length - 1; // Wrap to end
    }

    const newSkill = availableSkills[newIndex];
    this.activeSkill = newSkill;

    // Update session manager with the new skill
    sessionManager.setActiveSkill(newSkill);

    logger.info("Skill navigated via global shortcut", {
      from: availableSkills[currentIndex],
      to: newSkill,
      direction: direction > 0 ? "down" : "up",
    });

    // Broadcast the skill change to all windows
    windowManager.broadcastToAllWindows("skill-updated", { skill: newSkill });
  }
  cycleResponseMode() {
    const modes = ['simple', 'medium', 'complex'];
    const current = sessionManager.getResponseMode();
    const currentIndex = modes.indexOf(current);
    const nextIndex = (currentIndex + 1) % modes.length;
    const nextMode = modes[nextIndex];

    sessionManager.setResponseMode(nextMode);

    // Broadcast to all windows so the custom dropdown updates its label
    windowManager.broadcastToAllWindows('response-mode-changed', { mode: nextMode });

    logger.info('Response mode cycled via shortcut', { from: current, to: nextMode });
  }

  toggleShortcutHelp() {
    // Broadcast to all windows to toggle the help overlay
    windowManager.broadcastToAllWindows('toggle-shortcut-help', {});
  }

  async triggerScreenshotOCR() {
    if (!this.isReady) {
      logger.warn("Screenshot requested before application ready");
      return;
    }

    const startTime = Date.now();

    try {
      // Temporarily hide all windows so native dropdowns and the app are not in
      // the screenshot. Await each window's actual 'hide' event instead of a
      // blind delay, so the overlay can't leak into the capture on a slow
      // compositor (AUDIT M1). Fall back to a short timeout per window.
      const hidePromises = [];
      windowManager.windows.forEach(win => {
        if (!win.isDestroyed() && win.isVisible()) {
          win._wasVisible = true;
          hidePromises.push(new Promise(resolve => {
            let settled = false;
            const done = () => { if (!settled) { settled = true; resolve(); } };
            win.once('hide', done);
            setTimeout(done, 400); // safety net if 'hide' doesn't fire
            win.hide();
          }));
        }
      });
      await Promise.all(hidePromises);
      // Brief extra settle for native (non-BrowserWindow) dropdowns the OS draws.
      await new Promise(resolve => setTimeout(resolve, 50));

      const capture = await captureService.captureAndProcess();

      // Restore windows
      windowManager.windows.forEach(win => {
        if (!win.isDestroyed() && win._wasVisible) {
          windowManager.showOnCurrentDesktop(win);
          win._wasVisible = false;
        }
      });

      windowManager.showLLMLoading();

      if (!capture || !capture.imageBuffer || !capture.imageBuffer.length) {
        windowManager.hideLLMResponse();
        this.broadcastOCRError("Failed to capture screenshot image");
        return;
      }

      // Use image directly with LLM and active skill; do not send chat messages here.
      // (Conversation context is pulled from sessionManager inside the service.)
      const skillsRequiringProgrammingLanguage = ['dsa'];
      const needsProgrammingLanguage = skillsRequiringProgrammingLanguage.includes(this.activeSkill);

      const lang = this.codingLanguage === 'auto' ? null : this.codingLanguage;

      // Two-stage pipeline (replaces the single processImageWithSkill call):
      //   Stage 1 — llama-4-scout transcribes the image to plain problem text.
      //   Stage 2 — gpt-oss-120b reasons + solves that text with full dsa.md.
      // Separating reading from reasoning fixes the vision-path desync where the
      // weaker vision model's combined load broke multi-step self-verification.
      // If stage 1 throws (unreadable/garbage), it propagates to the catch below
      // and surfaces via broadcastOCRError — never silently proceed to stage 2
      // with bad input (audit C1/H4).
      const transcribedText = await llmService.transcribeImageToText(
        capture.imageBuffer,
        capture.mimeType || 'image/png'
      );

      const llmResult = await llmService.solveTextWithSkill(
        transcribedText,
        this.activeSkill,
        needsProgrammingLanguage ? lang : null,
        []
      );

      // Record model response in session
      sessionManager.addModelResponse(llmResult.response, {
        skill: this.activeSkill,
        processingTime: llmResult.metadata.processingTime,
        usedFallback: llmResult.metadata.usedFallback,
        isImageAnalysis: true
      });

      // Send the response directly to the chat window instead of opening the popup
      windowManager.hideLLMResponse();
      
      const chatWin = windowManager.windows.get('chat');
      if (chatWin) {
        windowManager.showOnCurrentDesktop(chatWin);
      }

      windowManager.broadcastToAllWindows('llm-response', {
        response: llmResult.response,
        skill: this.activeSkill,
        processingTime: llmResult.metadata.processingTime,
        usedFallback: llmResult.metadata.usedFallback,
        isImageAnalysis: true
      });

      this.broadcastLLMSuccess(llmResult);
    } catch (error) {
      logger.error("Screenshot OCR process failed", {
        error: error.message,
        duration: Date.now() - startTime,
      });

      windowManager.hideLLMResponse();
      this.broadcastOCRError(error.message);
      
      sessionManager.addConversationEvent({
        role: 'system',
        content: `Screenshot OCR failed: ${error.message}`,
        action: 'ocr_error',
        metadata: {
          error: error.message
        }
      });
    }
  }

  async processTranscriptionWithLLM(text, inputSource = 'speech') {
    try {
      // Validate input text
      if (!text || typeof text !== 'string' || text.trim().length === 0) {
        logger.warn("Skipping LLM processing for empty or invalid transcription", {
          textType: typeof text,
          textLength: text ? text.length : 0
        });
        return;
      }

      const cleanText = text.trim();
      if (cleanText.length < 2) {
        logger.debug("Skipping LLM processing for very short transcription", {
          text: cleanText
        });
        return;
      }

      logger.info("Processing transcription with intelligent LLM response", {
        skill: this.activeSkill,
        textLength: cleanText.length,
        textPreview: cleanText.substring(0, 100) + "..."
      });

      // Check if current skill needs programming language context
      const skillsRequiringProgrammingLanguage = ['dsa'];
      const needsProgrammingLanguage = skillsRequiringProgrammingLanguage.includes(this.activeSkill);
      // 'auto' means "let the model choose" — pass null so dsa.md isn't injected
      // with a bogus "LANGUAGE: AUTO" block and enforceProgrammingLanguage doesn't
      // tag fences ```auto (mirrors the screenshot path near the top of this file).
      const lang = this.codingLanguage === 'auto' ? null : this.codingLanguage;

      const llmResult = await llmService.processTranscriptionWithIntelligentResponse(
        cleanText,
        this.activeSkill,
        [],
        needsProgrammingLanguage ? lang : null,
        inputSource
      );

      // Add LLM response to session memory
      sessionManager.addModelResponse(llmResult.response, {
        skill: this.activeSkill,
        processingTime: llmResult.metadata.processingTime,
        usedFallback: llmResult.metadata.usedFallback,
        isTranscriptionResponse: true
      });

      // Send response to chat windows
      this.broadcastTranscriptionLLMResponse(llmResult);

      logger.info("Transcription LLM response completed", {
        responseLength: llmResult.response.length,
        skill: this.activeSkill,
        programmingLanguage: needsProgrammingLanguage ? this.codingLanguage : 'not applicable',
        processingTime: llmResult.metadata.processingTime
      });

    } catch (error) {
      logger.error("Transcription LLM processing failed", {
        error: error.message,
        errorStack: error.stack,
        skill: this.activeSkill,
        text: text ? text.substring(0, 100) : 'undefined'
      });

      // Try to provide a fallback response
      try {
        const fallbackResult = llmService.generateIntelligentFallbackResponse(text, this.activeSkill);
        
        sessionManager.addModelResponse(fallbackResult.response, {
          skill: this.activeSkill,
          processingTime: fallbackResult.metadata.processingTime,
          usedFallback: true,
          isTranscriptionResponse: true,
          fallbackReason: error.message
        });

        this.broadcastTranscriptionLLMResponse(fallbackResult);
        
        logger.info("Used fallback response for transcription", {
          skill: this.activeSkill,
          fallbackResponse: fallbackResult.response
        });
        
      } catch (fallbackError) {
        logger.error("Fallback response also failed", {
          fallbackError: fallbackError.message
        });

        sessionManager.addConversationEvent({
          role: 'system',
          content: `Transcription LLM processing failed: ${error.message}`,
          action: 'transcription_llm_error',
          metadata: {
            error: error.message,
            skill: this.activeSkill
          }
        });
      }
    }
  }

  broadcastOCRSuccess(ocrResult) {
    windowManager.broadcastToAllWindows("ocr-completed", {
      text: ocrResult.text,
      metadata: ocrResult.metadata,
    });
  }

  broadcastOCRError(errorMessage) {
    windowManager.broadcastToAllWindows("ocr-error", {
      error: errorMessage,
      timestamp: new Date().toISOString(),
    });
  }

  broadcastLLMSuccess(llmResult) {
    const broadcastData = {
      response: llmResult.response,
      metadata: llmResult.metadata,
      skill: this.activeSkill, // Add the current active skill to the top level
    };

    logger.info("Broadcasting LLM success to all windows", {
      responseLength: llmResult.response.length,
      skill: this.activeSkill,
      dataKeys: Object.keys(broadcastData),
      responsePreview: llmResult.response.substring(0, 100) + "...",
    });

    windowManager.broadcastToAllWindows("llm-response", broadcastData);
  }

  broadcastLLMError(errorMessage) {
    windowManager.broadcastToAllWindows("llm-error", {
      error: errorMessage,
      timestamp: new Date().toISOString(),
    });
  }

  broadcastTranscriptionLLMResponse(llmResult) {
    const broadcastData = {
      response: llmResult.response,
      metadata: llmResult.metadata,
      skill: this.activeSkill,
      isTranscriptionResponse: true
    };

    logger.info("Broadcasting transcription LLM response to all windows", {
      responseLength: llmResult.response.length,
      skill: this.activeSkill,
      responsePreview: llmResult.response.substring(0, 100) + "..."
    });

    windowManager.broadcastToAllWindows("transcription-llm-response", broadcastData);
  }

  onWindowAllClosed() {
    if (process.platform !== "darwin") {
      app.quit();
    }
  }

  onActivate() {
    if (!this.isReady) {
      this.onAppReady();
    } else {
      // When app is activated, ensure windows appear on current desktop
      const mainWindow = windowManager.getWindow("main");
      if (mainWindow && mainWindow.isVisible()) {
        windowManager.showOnCurrentDesktop(mainWindow);
      }

      // Also handle other visible windows
      windowManager.windows.forEach((window, type) => {
        if (window.isVisible()) {
          windowManager.showOnCurrentDesktop(window);
        }
      });

      logger.debug("App activated - ensured windows appear on current desktop");
    }
  }

  onWillQuit() {
    globalShortcut.unregisterAll();

    // Cleanly shut down the speech worker process
    try {
      if (typeof speechService.shutdown === 'function') {
        speechService.shutdown();
      }
    } catch (e) {
      logger.error('Error shutting down speech worker', { error: e.message });
    }

    windowManager.destroyAllWindows();

    const sessionStats = sessionManager.getMemoryUsage();
    logger.info("Application shutting down", {
      sessionEvents: sessionStats.eventCount,
      sessionSize: sessionStats.approximateSize,
    });
  }

  getSettings() {
    return {
      codingLanguage: this.codingLanguage || "cpp", // Default to C++
      activeSkill: this.activeSkill || "dsa",
      audioSource: this.audioSource || "mic",
      storyBank: this.storyBank || "",
      appIcon: this.appIcon || "terminal",
      selectedIcon: this.appIcon || "terminal",
      // pass through env-derived settings for UI convenience (masked)
      azureConfigured: !!process.env.AZURE_SPEECH_KEY && !!process.env.AZURE_SPEECH_REGION,
      speechAvailable: this.speechAvailable
    };
  }
  
  saveSettings(settings) {
    try {
      // Update application settings
      if (settings.codingLanguage) {
        this.codingLanguage = settings.codingLanguage;
        // Broadcast language change to all windows for sync
        windowManager.broadcastToAllWindows("coding-language-changed", {
          language: settings.codingLanguage,
        });
      }
      if (settings.activeSkill) {
        this.activeSkill = settings.activeSkill;
        // Broadcast skill change to all windows
        windowManager.broadcastToAllWindows("skill-updated", {
          skill: settings.activeSkill,
        });
      }
      // Story bank: store and inject verbatim. Use `!== undefined` (not truthy)
      // so the user can clear it to empty. No transformation of the raw text.
      if (settings.storyBank !== undefined) {
        this.storyBank = settings.storyBank;
        sessionManager.setStoryBank(this.storyBank);
      }
      // Live-switch the capture path when the audio source actually changes.
      if (settings.audioSource && settings.audioSource !== this.audioSource) {
        this.audioSource = settings.audioSource;
        if (this.isReady) {
          this.setAudioSourceMode(this.audioSource);
        }
      }
      if (settings.appIcon) {
        this.appIcon = settings.appIcon;
      }

      // Handle icon change specifically
      if (settings.selectedIcon) {
        this.appIcon = settings.selectedIcon;
        // Immediately update the app icon
        this.updateAppIcon(settings.selectedIcon);
      }

      // Persist settings to file or config
      this.persistSettings(settings);

      logger.info("Settings saved successfully", settings);
      return { success: true };
    } catch (error) {
      logger.error("Failed to save settings", { error: error.message });
      return { success: false, error: error.message };
    }
  }

  _settingsFilePath() {
    const path = require("path");
    return path.join(config.get("app.dataDir"), "settings.json");
  }

  persistSettings(settings) {
    // Persist settings to disk so they survive restarts (AUDIT M4).
    try {
      const fs = require("fs");
      const path = require("path");
      const file = this._settingsFilePath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const current = fs.existsSync(file)
        ? JSON.parse(fs.readFileSync(file, "utf8"))
        : {};
      const merged = { ...current, ...settings };
      fs.writeFileSync(file, JSON.stringify(merged, null, 2));
      logger.debug("Settings persisted to disk", { file });
    } catch (error) {
      logger.error("Failed to persist settings", { error: error.message });
    }
  }

  loadPersistedSettings() {
    try {
      const fs = require("fs");
      const file = this._settingsFilePath();
      if (!fs.existsSync(file)) return;
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      if (saved.codingLanguage) this.codingLanguage = saved.codingLanguage;
      if (saved.activeSkill) this.activeSkill = saved.activeSkill;
      if (saved.audioSource) this.audioSource = saved.audioSource;
      if (typeof saved.storyBank === 'string') {
        this.storyBank = saved.storyBank;
        sessionManager.setStoryBank(this.storyBank);
      }
      if (saved.appIcon || saved.selectedIcon) this.appIcon = saved.appIcon || saved.selectedIcon;
      logger.info("Loaded persisted settings", { file, ...saved });
    } catch (error) {
      logger.error("Failed to load persisted settings", { error: error.message });
    }
  }

  updateAppIcon(iconKey) {
    try {
      const { app } = require("electron");
      const path = require("path");
      const fs = require("fs");

      // Icon mapping for available icons in assests/icons folder
      const iconPaths = {
        terminal: "assests/icons/terminal.png",
        activity: "assests/icons/activity.png",
        settings: "assests/icons/settings.png",
      };

      // App name mapping for stealth mode
      const appNames = {
        terminal: "Terminal ",
        activity: "Activity Monitor ",
        settings: "System Settings ",
      };

      const iconPath = iconPaths[iconKey];
      const appName = appNames[iconKey];

      if (!iconPath) {
        logger.error("Invalid icon key", { iconKey });
        return { success: false, error: "Invalid icon key" };
      }

      const fullIconPath = path.resolve(iconPath);

      if (!fs.existsSync(fullIconPath)) {
        logger.error("Icon file not found", {
          iconKey,
          iconPath: fullIconPath,
        });
        return { success: false, error: "Icon file not found" };
      }

      // Set app icon for dock/taskbar
      if (process.platform === "darwin") {
        // macOS - update dock icon
        app.dock.setIcon(fullIconPath);

        // Force dock refresh with multiple attempts
        setTimeout(() => {
          app.dock.setIcon(fullIconPath);
        }, 100);

        setTimeout(() => {
          app.dock.setIcon(fullIconPath);
        }, 500);
      } else {
        // Windows/Linux - update window icons
        windowManager.windows.forEach((window, type) => {
          if (window && !window.isDestroyed()) {
            window.setIcon(fullIconPath);
          }
        });
      }

      // Update app name for stealth mode
      this.updateAppName(appName, iconKey);

      logger.info("App icon and name updated successfully", {
        iconKey,
        appName,
        iconPath: fullIconPath,
        platform: process.platform,
        fileExists: fs.existsSync(fullIconPath),
      });

      this.appIcon = iconKey;
      return { success: true };
    } catch (error) {
      logger.error("Failed to update app icon", {
        error: error.message,
        stack: error.stack,
      });
      return { success: false, error: error.message };
    }
  }

  updateAppName(appName, iconKey) {
    try {
      const { app } = require("electron");

      // Force update process title for Activity Monitor stealth - CRITICAL
      process.title = appName;

      // Set app name in dock (macOS) - this affects the dock and Activity Monitor
      if (process.platform === "darwin") {
        // Multiple attempts to ensure the name sticks
        app.setName(appName);

        // Force update the bundle name for macOS stealth
        const { execSync } = require("child_process");
        try {
          // Update the app's Info.plist CFBundleName in memory
          if (process.mainModule && process.mainModule.filename) {
            const appPath = process.mainModule.filename;
            // Force set the bundle name directly
            process.env.CFBundleName = appName.trim();
          }
        } catch (e) {
          // Silently fail if we can't modify bundle info
        }

        // Clear dock badge and reset
        if (app.dock) {
          app.dock.setBadge("");
          // Force dock refresh
          setTimeout(() => {
            app.dock.setIcon(
              require("path").resolve(`assests/icons/${iconKey}.png`)
            );
          }, 50);
        }
      }

      // Set app user model ID for Windows taskbar grouping
      app.setAppUserModelId(`${appName.trim()}-${iconKey}`);

      // Update all window titles to match the new app name
      const windows = windowManager.windows;
      windows.forEach((window, type) => {
        if (window && !window.isDestroyed()) {
          // Use stealth name for all windows
          const stealthTitle = appName.trim();
          window.setTitle(stealthTitle);
        }
      });

      // Multiple force refreshes with increasing delays
      const refreshTimes = [50, 100, 200, 500];
      refreshTimes.forEach((delay) => {
        setTimeout(() => {
          process.title = appName;
          if (process.platform === "darwin") {
            app.setName(appName);
            // Force update bundle display name
            if (app.getName() !== appName) {
              app.setName(appName);
            }
          }
        }, delay);
      });

      logger.info("App name updated for stealth mode", {
        appName,
        processTitle: process.title,
        appGetName: app.getName(),
        iconKey,
        platform: process.platform,
      });
    } catch (error) {
      logger.error("Failed to update app name", { error: error.message });
    }
  }
}

new ApplicationController();
