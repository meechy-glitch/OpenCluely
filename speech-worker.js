'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const Groq = require('groq-sdk');

let groqClients = [];
let currentClientIndex = 0;
let isRecording = false;
let sessionStartTime = null;
let recordingProcess = null;
let available = false;
let retryCount = 0;
// Tracks consecutive non-rate-limit transcription failures so we can escalate a
// persistent outage to the UI instead of silently looping forever (AUDIT H4).
let consecutiveSttErrors = 0;
// Writable directory for the transient capture WAV. Defaults to the OS temp dir
// so the worker never tries to write inside a read-only packaged app bundle.
// The parent process overrides this with app.getPath('temp') on init.
let tempDir = os.tmpdir();

function log(level, message, data) {
  try {
    process.send({ type: 'log', level, message, data: data || {} });
  } catch (_) {
    process.stderr.write(`[speech-worker] ${level}: ${message} ${JSON.stringify(data || {})}\n`);
  }
}

function initialize(config) {
  try {
    if (config.tempDir) {
      tempDir = config.tempDir;
    }
    if (!config.groqKeys || config.groqKeys.length === 0) {
      available = false;
      process.send({ type: 'init-result', available: false, reason: 'Missing GROQ_API_KEY' });
      return;
    }

    groqClients = config.groqKeys.map(key => new Groq({ apiKey: key }));

    // Auto-select Key 2 (index 1) for voice if available, else fallback to index 0
    currentClientIndex = groqClients.length > 1 ? 1 : 0;

    available = true;
    log('info', 'Groq SDK initialized in worker', { keyCount: groqClients.length, startingIndex: currentClientIndex });
    process.send({ type: 'init-result', available: true });
  } catch (error) {
    available = false;
    log('error', 'Failed to initialize Groq SDK', { error: error.message });
    process.send({ type: 'init-result', available: false, reason: error.message });
  }
}

function cleanup() {
  if (recordingProcess) {
    try { recordingProcess.kill('SIGKILL'); } catch (_) { }
    recordingProcess = null;
  }
}

// Shared Whisper transcription step: upload a WAV to Groq Whisper, rotating API
// keys on 429 and escalating a consecutive-failure streak to the UI. Extracted
// VERBATIM from the sox worker's close handler (pure extraction, no behavior
// change) so the future getDisplayMedia path -- which produces its own WAV -- can
// call the exact same, tested upload/rotation/error-handling logic. Reads and
// mutates the same module state (currentClientIndex, consecutiveSttErrors,
// sessionStartTime) exactly as the inline version did.
async function transcribeWav(wavPath) {
  try {
    if (fs.existsSync(wavPath)) {
      const stats = fs.statSync(wavPath);
      if (stats.size > 2000) { // Check if it's not basically empty (WAV headers are ~44 bytes)
        log('debug', 'Uploading audio to Groq Whisper...', { size: stats.size });

        process.send({ type: 'interim-transcription', text: 'Transcribing...' });

        const transcription = await groqClients[currentClientIndex].audio.transcriptions.create({
          file: fs.createReadStream(wavPath),
          model: 'whisper-large-v3-turbo',
          response_format: 'text',
          language: 'en'
        }, {
          // Bound the request so a hung connection can't wedge the serial
          // recording loop forever (AUDIT M9).
          timeout: 60000
        });

        if (transcription && transcription.trim().length > 0) {
          const dur = Date.now() - sessionStartTime;
          log('info', 'Final transcription', { text: transcription.trim(), sessionDuration: `${dur}ms` });
          process.send({ type: 'transcription', text: transcription.trim() });
        }
        // A completed transcription request (even an empty result) means STT
        // is healthy again — clear the failure streak.
        consecutiveSttErrors = 0;
      }
    }
  } catch (err) {
    log('error', 'Groq transcription failed', { error: err.message });

    // If we hit a rate limit, rotate to the next key automatically. Rate limits
    // are transient, so they don't count toward the outage streak.
    if (err.status === 429 || (err.message && err.message.includes('429'))) {
      currentClientIndex = (currentClientIndex + 1) % groqClients.length;
      log('warn', `Rate limit hit! Rotating to API Key Index ${currentClientIndex}`);
    } else {
      consecutiveSttErrors++;
      if (consecutiveSttErrors >= 3) {
        // Persistent failure (bad key, network down, model gone): tell the
        // service so the UI can show a "not transcribing" state.
        process.send({ type: 'error', error: `Transcription failing: ${err.message}` });
      }
    }

    // We don't stop recording on API error, we just keep looping unless it's fatal
  } finally {
    // Always remove the transient capture file so the temp dir doesn't grow.
    try { fs.unlinkSync(wavPath); } catch (_) {}
  }
}

async function runRecordingLoop() {
  if (!isRecording) return;

  // Unique filename per capture in a writable dir, so overlapping/retried loops
  // can't collide and so this works inside a read-only packaged app bundle.
  const tempWavPath = path.join(tempDir, `opencluely_${process.pid}_${Date.now()}.wav`);
  const isWindows = process.platform === 'win32';
  const cmd = 'sox';
  let args = [];

  // sox format arguments: raw PCM, 16kHz, 16-bit, mono
  // we wait for 0.1s of sound > 1%, then stop after 0.9s of silence < 1%
  const formatArgs = ['-b', '16', '-e', 'signed', '-c', '1', '-r', '16000', tempWavPath, 'silence', '1', '0.1', '1%', '1', '0.99', '1%'];

  if (isWindows) {
    args = ['-t', 'waveaudio', 'default', '-q', ...formatArgs];
  } else {
    args = ['-d', '-q', ...formatArgs];
  }

  recordingProcess = spawn(cmd, args);

  recordingProcess.on('error', (error) => {
    log('error', 'Failed to spawn sox', { error: error.message });
    if (isRecording) {
      process.send({ type: 'error', error: `Microphone capture failed (sox error): ${error.message}` });
      stopRecording();
    }
  });

  recordingProcess.on('close', async (code) => {
    recordingProcess = null;

    if (!isRecording) {
      try { fs.unlinkSync(tempWavPath); } catch (_) {}
      return;
    }

    if (code !== 0 && code !== null) {
      log('warn', `sox exited with code ${code}`);
    }

    // Upload + transcribe this capture via the shared Whisper step. Extracted
    // verbatim (see transcribeWav) so the future getDisplayMedia path can reuse it.
    await transcribeWav(tempWavPath);

    // Loop!
    if (isRecording) {
      setTimeout(() => runRecordingLoop(), 10);
    }
  });
}

function startRecording() {
  if (!available) {
    process.send({ type: 'error', error: 'Groq API not initialized' });
    return;
  }
  if (isRecording) {
    log('warn', 'Recording already in progress');
    return;
  }
  isRecording = true;
  sessionStartTime = Date.now();
  retryCount = 0;
  process.send({ type: 'recording-started' });
  process.send({ type: 'session-started', sessionId: 'groq-' + Date.now() });

  cleanup();
  runRecordingLoop();
}

function stopRecording() {
  if (!isRecording) return;
  isRecording = false;
  cleanup();

  const dur = sessionStartTime ? Date.now() - sessionStartTime : 0;
  log('info', 'Stopping speech recognition', { sessionDuration: `${dur}ms` });

  process.send({ type: 'recording-stopped' });
  process.send({ type: 'session-stopped', sessionId: 'groq-' + Date.now() });
}

// ── System-audio mode ─────────────────────────────────────────────────────
// In system mode the renderer captures loopback audio + runs VAD and hands us
// a finished WAV per utterance, so sox never runs here. These handlers only mark
// the session (for the UI indicator + duration logging) and route each WAV
// through the SAME transcribeWav() the sox path uses — no duplicated upload logic.
function startSystemSession() {
  if (!available) {
    process.send({ type: 'error', error: 'Groq API not initialized' });
    return;
  }
  // Deliberately do NOT set isRecording (that gates the sox loop). We only need a
  // session start time for duration logs and a UI "recording" signal.
  sessionStartTime = Date.now();
  consecutiveSttErrors = 0;
  process.send({ type: 'recording-started' });
  process.send({ type: 'session-started', sessionId: 'groq-sys-' + Date.now() });
  log('info', 'System-audio session started (loopback capture in renderer)');
}

function stopSystemSession() {
  const dur = sessionStartTime ? Date.now() - sessionStartTime : 0;
  log('info', 'Stopping system-audio session', { sessionDuration: `${dur}ms` });
  process.send({ type: 'recording-stopped' });
  process.send({ type: 'session-stopped', sessionId: 'groq-sys-' + Date.now() });
}

function transcribeSystemFile(wavPath) {
  if (!available) {
    process.send({ type: 'error', error: 'Groq API not initialized' });
    return;
  }
  if (!wavPath) return;
  // Guard: if a WAV arrives before an explicit session start, still stamp a start
  // time so transcribeWav's duration log is sane.
  if (!sessionStartTime) sessionStartTime = Date.now();
  // Fire-and-forget: transcribeWav emits interim/transcription/error itself and
  // always unlinks the file in its finally block.
  transcribeWav(wavPath);
}

function getStatus() {
  return {
    isRecording,
    isInitialized: available,
    available,
    sessionDuration: sessionStartTime ? Date.now() - sessionStartTime : 0,
    retryCount
  };
}

function testConnection() {
  if (!available) {
    process.send({ type: 'test-result', success: false, message: 'Groq not initialized' });
    return;
  }
  process.send({ type: 'test-result', success: true, message: 'Connection test successful' });
}

process.on('message', (msg) => {
  try {
    switch (msg.type) {
      case 'init': initialize(msg.config); break;
      case 'start': startRecording(); break;
      case 'stop': stopRecording(); break;
      case 'system-start': startSystemSession(); break;
      case 'system-stop': stopSystemSession(); break;
      case 'transcribe-file': transcribeSystemFile(msg.wavPath); break;
      case 'test': testConnection(); break;
      case 'status': process.send({ type: 'status', status: getStatus() }); break;
      case 'shutdown':
        stopRecording();
        log('info', 'Worker shutting down');
        setTimeout(() => process.exit(0), 500);
        break;
      default: log('warn', `Unknown message type: ${msg.type}`);
    }
  } catch (error) {
    log('error', `Error handling message ${msg.type}`, { error: error.message });
    process.send({ type: 'error', error: `Worker error: ${error.message}` });
  }
});

process.on('SIGTERM', () => {
  stopRecording();
  process.exit(0);
});
process.on('uncaughtException', (error) => {
  log('error', 'Uncaught exception in speech worker', { error: error.message });
});
process.on('unhandledRejection', (reason) => {
  log('error', 'Unhandled rejection in speech worker', { error: String(reason) });
});
log('info', 'Speech worker process started (Groq Whisper)', { pid: process.pid });
