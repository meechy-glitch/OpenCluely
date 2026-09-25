/**
 * speech.service.js — Thin IPC wrapper that delegates all speech-to-text work
 * to speech-worker.js (a forked child process) which records via `sox` and
 * transcribes via Groq Whisper.
 *
 * Why a child process: running transcription in a pure Node process keeps the
 * audio capture/upload loop off Electron's main thread and isolates its native
 * networking from Chromium's socket/TLS stack.
 */

const { fork } = require('child_process');
const path = require('path');
const { app } = require('electron');
const { EventEmitter } = require('events');
const logger = require('../core/logger').createServiceLogger('SPEECH');
const config = require('../core/config');

class SpeechService extends EventEmitter {
  constructor() {
    super();
    this.worker = null;
    this.isRecording = false;
    this._systemSessionActive = false;
    this.available = false;
    this._workerReady = false;
    this._pendingStatusCallbacks = [];
    this._lastStatus = {
      isRecording: false,
      isInitialized: false,
      sessionDuration: 0,
      retryCount: 0
    };

    this._spawnWorker();
  }

  // ── Worker lifecycle ──────────────────────────────────────────────────

  _spawnWorker() {
    const workerPath = path.join(__dirname, '../../speech-worker.js');

    try {
      this.worker = fork(workerPath, [], {
        // No special env manipulation — pure Node TLS
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        // Ensure the worker doesn't inherit Electron's altered env
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1'  // Forces pure Node.js mode
        }
      });

      this.worker.on('message', (msg) => this._handleWorkerMessage(msg));

      this.worker.on('error', (err) => {
        logger.error('Speech worker process error', { error: err.message });
        this.available = false;
        this.isRecording = false;
        this.emit('error', `Speech worker error: ${err.message}`);
      });

      this.worker.on('exit', (code, signal) => {
        logger.warn('Speech worker exited', { code, signal });
        this._workerReady = false;

        // If we were recording when the worker died, tell everyone so the UI
        // indicator can't get stuck "on" with no audio flowing (AUDIT M6).
        const wasRecording = this.isRecording;
        this.isRecording = false;
        if (wasRecording) {
          this._wantRecording = true; // remember intent for auto-resume
          this.emit('recording-stopped');
        }

        // Auto-restart the worker after a short delay (unless the app is quitting)
        if (!this._shuttingDown) {
          setTimeout(() => {
            logger.info('Restarting speech worker');
            this._spawnWorker();
          }, 2000);
        }
      });

      // Capture worker stdout/stderr for logging
      if (this.worker.stdout) {
        this.worker.stdout.on('data', (data) => {
          logger.debug('Worker stdout: ' + data.toString().trim());
        });
      }
      if (this.worker.stderr) {
        this.worker.stderr.on('data', (data) => {
          logger.warn('Worker stderr: ' + data.toString().trim());
        });
      }

      // Send init message with credentials and config
      const groqKeyRaw = process.env.GROQ_API_KEY || '';
      const groqKeys = groqKeyRaw.split(',').map(k => k.trim()).filter(k => k);

      // Resolve a writable temp dir for the worker's capture WAV. app.getPath
      // requires Electron's app to be available; fall back gracefully if not.
      let tempDir;
      try {
        tempDir = app && typeof app.getPath === 'function' ? app.getPath('temp') : undefined;
      } catch (e) {
        tempDir = undefined;
      }

      this.worker.send({
        type: 'init',
        config: {
          groqKeys,
          tempDir
        }
      });

      logger.info('Speech worker spawned', { pid: this.worker.pid });
    } catch (error) {
      logger.error('Failed to spawn speech worker', { error: error.message, stack: error.stack });
      this.available = false;
      this.emit('status', 'Speech recognition unavailable (worker failed to start)');
    }
  }

  _sendToWorker(message) {
    if (!this.worker || !this.worker.connected) {
      logger.warn('Cannot send to worker — not connected', { type: message.type });
      return false;
    }
    try {
      this.worker.send(message);
      return true;
    } catch (error) {
      logger.error('Error sending message to worker', { error: error.message, type: message.type });
      return false;
    }
  }

  // ── Handle messages from worker ───────────────────────────────────────

  _handleWorkerMessage(msg) {
    switch (msg.type) {
      case 'init-result':
        this.available = !!msg.available;
        this._workerReady = true;
        if (msg.available) {
          logger.info('Speech service initialized in worker');
          this.emit('status', 'Speech recognition ready');
          // If the worker had crashed mid-session, resume recording (AUDIT M6).
          if (this._wantRecording && !this.isRecording) {
            this._wantRecording = false;
            logger.info('Auto-resuming recording after worker restart');
            this.startRecording();
          }
        } else {
          logger.warn('Speech service unavailable', { reason: msg.reason });
          this.emit('status', msg.reason || 'Speech recognition unavailable');
        }
        break;

      case 'recording-started':
        this.isRecording = true;
        this.emit('recording-started');
        break;

      case 'recording-stopped':
        this.isRecording = false;
        this.emit('recording-stopped');
        this.emit('status', 'Recording stopped');
        break;

      case 'transcription':
        this.emit('transcription', msg.text);
        break;

      case 'interim-transcription':
        this.emit('interim-transcription', msg.text);
        break;

      case 'error':
        logger.error('Speech worker reported error', { error: msg.error });
        this.emit('error', msg.error);
        break;

      case 'fatal-error':
        logger.error('Speech worker reported FATAL error — stopping gracefully', { error: msg.error });
        this.isRecording = false;
        this.emit('error', msg.error);
        this.emit('recording-stopped');
        break;

      case 'session-started':
        logger.info('Recognition session started', { sessionId: msg.sessionId });
        break;

      case 'session-stopped':
        logger.info('Recognition session ended', { sessionId: msg.sessionId });
        break;

      case 'status':
        this._lastStatus = msg.status || this._lastStatus;
        // Resolve any pending status callbacks
        while (this._pendingStatusCallbacks.length > 0) {
          const cb = this._pendingStatusCallbacks.shift();
          cb(this._lastStatus);
        }
        break;

      case 'test-result':
        // Handled by testConnection promise
        if (this._testResolve) {
          this._testResolve(msg);
          this._testResolve = null;
        }
        break;

      case 'log':
        // Forward worker logs through the service logger
        {
          const level = msg.level || 'debug';
          const logMsg = msg.message || '';
          const logData = msg.data || {};
          if (logger[level]) {
            logger[level](`[worker] ${logMsg}`, logData);
          } else {
            logger.debug(`[worker] ${logMsg}`, logData);
          }
        }
        break;

      default:
        logger.debug('Unknown worker message type', { type: msg.type });
    }
  }

  // ── Public API (matches the old SpeechService interface) ──────────────

  startRecording() {
    if (!this.available) {
      const errorMsg = 'Azure Speech client not initialized';
      logger.error(errorMsg);
      this.emit('error', errorMsg);
      return;
    }
    // No `this.isRecording` gate here: it's a lagging mirror, only updated when
    // the worker acks, and it's also set by a system-audio session. When a
    // system-capture failure falls back to mic, stopSystemSession() + this call
    // run in the same tick, the stale `true` from the session being torn down
    // dropped the start, and NOTHING recorded. The worker processes commands
    // in order and ignores a duplicate start itself (speech-worker.js).
    this._sendToWorker({ type: 'start' });
  }

  stopRecording() {
    // An explicit stop clears any crash-resume intent (AUDIT M6).
    this._wantRecording = false;
    // In system mode the worker's own isRecording is false (it only gates the
    // sox loop), so a plain 'stop' was ignored and loopback kept running. This
    // service owns whether a system session is live: end it and have main stop
    // the renderer's capture. 'stop' is still sent, as before, in case sox is
    // also running; the worker ignores it otherwise.
    if (this._systemSessionActive) {
      this.stopSystemSession();
      this.emit('system-capture-stop');
      this._sendToWorker({ type: 'stop' });
      return;
    }
    if (!this.isRecording) return;
    this._sendToWorker({ type: 'stop' });
  }

  // ── System-audio mode (loopback capture happens in the renderer) ──────
  // These forward to the worker so system mode reuses the exact same Groq
  // upload/rotation/error path as mic mode (worker.transcribeWav). The worker
  // does NOT run sox in this mode.

  startSystemSession() {
    if (!this.available) {
      this.emit('error', 'Speech service not initialized');
      return;
    }
    this._systemSessionActive = true;
    this._sendToWorker({ type: 'system-start' });
  }

  stopSystemSession() {
    this._wantRecording = false;
    if (!this._systemSessionActive) return;
    this._systemSessionActive = false;
    // Nothing runs in the worker for this session, so clear the mirror now
    // rather than waiting on its 'recording-stopped' ack (which still drives
    // the UI event).
    this.isRecording = false;
    this._sendToWorker({ type: 'system-stop' });
  }

  // Route one finalized-utterance WAV (written to disk by main) through the
  // worker's shared transcribeWav. The worker unlinks the file when done.
  transcribeSystemWav(wavPath) {
    if (!this.available) {
      this.emit('error', 'Speech service not initialized');
      return;
    }
    this._sendToWorker({ type: 'transcribe-file', wavPath });
  }

  getStatus() {
    // Return the last known status synchronously (for backward compat)
    return {
      isRecording: this.isRecording,
      isInitialized: this.available,
      sessionDuration: this._lastStatus.sessionDuration || 0,
      retryCount: this._lastStatus.retryCount || 0,
      config: config.get('speech') || {}
    };
  }

  async testConnection() {
    if (!this.available) {
      return { success: false, message: 'Speech service not initialized' };
    }
    return new Promise((resolve) => {
      this._testResolve = resolve;
      const sent = this._sendToWorker({ type: 'test' });
      if (!sent) {
        resolve({ success: false, message: 'Worker not connected' });
      }
      // Timeout after 5 seconds
      setTimeout(() => {
        if (this._testResolve === resolve) {
          this._testResolve = null;
          resolve({ success: false, message: 'Test timed out' });
        }
      }, 5000);
    });
  }

  isAvailable() {
    return this.available;
  }

  // ── Shutdown ──────────────────────────────────────────────────────────

  shutdown() {
    this._shuttingDown = true;
    if (this.worker && this.worker.connected) {
      this._sendToWorker({ type: 'shutdown' });
      // Give the worker a moment, then force-kill
      setTimeout(() => {
        if (this.worker && !this.worker.killed) {
          this.worker.kill();
        }
      }, 2000);
    }
  }
}

module.exports = new SpeechService();