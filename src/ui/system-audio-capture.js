/**
 * system-audio-capture.js — Renderer-side system-audio (loopback) capture + VAD.
 *
 * Runs in the always-alive main window. When the app is in system-audio mode it
 * captures the OS audio OUTPUT via getDisplayMedia({audio:'loopback'}) — i.e. the
 * interviewer's voice from the meeting app, never the local mic — segments it into
 * natural utterances with an RMS + silence-hang VAD (validated in the loopback
 * test harness), encodes each utterance to a 16kHz mono WAV, and ships the bytes
 * to the main process over IPC. Main writes the WAV to a temp file and routes it
 * through the SAME worker.transcribeWav() used by mic mode.
 *
 * This file writes NO files itself (context-isolated renderer, no fs). The main
 * process owns disk + the Groq upload; this module owns capture + segmentation.
 */
(() => {
  'use strict';

  const log = (...a) => console.log('[SysAudioCapture]', ...a);
  const warn = (...a) => console.warn('[SysAudioCapture]', ...a);

  const api = window.electronAPI;
  if (!api) { warn('electronAPI unavailable — system-audio capture disabled'); return; }

  // Diagnostic logger: prints to renderer console AND forwards to the main winston
  // log (file + console) so capture failures are readable without DevTools.
  const sysLog = (level, msg, data) => {
    const line = data !== undefined ? `${msg} ${JSON.stringify(data)}` : msg;
    (level === 'error' ? console.error : console.log)('[SysAudioCapture]', line);
    try { if (api.systemAudioLog) api.systemAudioLog({ level, msg, data: data || {} }); } catch (_) {}
  };

  const TARGET_RATE = 16000;            // Whisper / transcribeWav target
  const FRAME = 1024;                   // ScriptProcessor buffer @16kHz = 64ms/frame
  const FRAME_MS = (FRAME / TARGET_RATE) * 1000;

  // ── VAD KNOBS (validated against conversational audio; mirror sox `silence 1 0.1 1% 1 0.99 1%`) ──
  const RMS_THRESHOLD   = 0.01;   // ~sox "1%": frame RMS >= this = speech, below = silence
  const START_FRAMES    = 2;      // consecutive speech frames to BEGIN an utterance (~128ms)
  const SILENCE_HANG_MS = 700;    // continuous silence that ENDS an utterance
  const PREROLL_MS      = 200;    // audio kept BEFORE the detected onset, so attacks aren't clipped
  const MIN_UTTER_MS    = 300;    // utterances shorter than this are discarded as noise/clicks
  const PREROLL_FRAMES  = Math.max(1, Math.round(PREROLL_MS / FRAME_MS));
  const KEEP_TAIL_FRAMES = 2;     // trailing-silence frames to keep on finalize (~128ms), rest trimmed

  function rmsOf(frame) { let s = 0; for (let i = 0; i < frame.length; i++) s += frame[i] * frame[i]; return Math.sqrt(s / frame.length); }

  // Encode Float32 PCM to a 16-bit mono WAV ArrayBuffer (RIFF/WAVE/fmt/data).
  function encodeWav16Mono(float32, sampleRate) {
    const n = float32.length, buf = new ArrayBuffer(44 + n * 2), dv = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); str(8, 'WAVE');
    str(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, sampleRate, true); dv.setUint32(28, sampleRate * 2, true);
    dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    str(36, 'data'); dv.setUint32(40, n * 2, true);
    let off = 44;
    for (let i = 0; i < n; i++) { let v = Math.max(-1, Math.min(1, float32[i])); dv.setInt16(off, v < 0 ? v * 0x8000 : v * 0x7FFF, true); off += 2; }
    return buf;
  }

  // ── capture + VAD state ──────────────────────────────────────────────
  let ctx, srcNode, proc, muteNode, stream;
  let capturing = false;
  let state = 'idle';       // 'idle' | 'recording'
  let aboveCount = 0;       // consecutive speech frames while idle
  let silenceMs = 0;        // accumulated trailing silence while recording
  let uttFrames = [];       // frames of the current utterance
  let preroll = [];         // recent-frames ring buffer while idle

  function resetVad() { state = 'idle'; aboveCount = 0; silenceMs = 0; uttFrames = []; preroll = []; }

  function onFrame(frame) {
    const speech = rmsOf(frame) >= RMS_THRESHOLD;
    if (state === 'idle') {
      preroll.push(frame); if (preroll.length > PREROLL_FRAMES) preroll.shift();
      if (speech) {
        if (++aboveCount >= START_FRAMES) {
          state = 'recording'; uttFrames = preroll.slice(); preroll = []; silenceMs = 0; aboveCount = 0;
        }
      } else { aboveCount = 0; }
    } else { // recording
      uttFrames.push(frame);
      if (speech) silenceMs = 0;
      else { silenceMs += FRAME_MS; if (silenceMs >= SILENCE_HANG_MS) finalize(); }
    }
  }

  function finalize() {
    // Trim trailing silence (keep a short tail), measure duration.
    let frames = uttFrames;
    const trailingSilenceFrames = Math.round(silenceMs / FRAME_MS);
    const trim = Math.max(0, trailingSilenceFrames - KEEP_TAIL_FRAMES);
    if (trim > 0) frames = frames.slice(0, frames.length - trim);
    let total = 0; frames.forEach(f => total += f.length);
    const durMs = (total / TARGET_RATE) * 1000;

    resetVad();

    if (durMs < MIN_UTTER_MS) return; // drop noise blips
    const merged = new Float32Array(total); let o = 0; frames.forEach(f => { merged.set(f, o); o += f.length; });
    const wav = encodeWav16Mono(merged, TARGET_RATE);
    log(`utterance ${(durMs / 1000).toFixed(2)}s -> main (${wav.byteLength} bytes)`);
    try { api.sendSystemAudioUtterance(wav); } catch (e) { warn('send failed', e); }
  }

  async function startCapture() {
    if (capturing) { log('already capturing'); return; }
    capturing = true;
    let ok = false;
    let failReason = 'unknown';

    // Snapshot the main-process handler state BEFORE the call so we can prove
    // whether setDisplayMediaRequestHandler is registered and fires for THIS call.
    let diagBefore = null;
    try { diagBefore = api.getSystemAudioDiagnostics ? await api.getSystemAudioDiagnostics() : null; } catch (e) { sysLog('error', 'getSystemAudioDiagnostics failed (before)', { message: e && e.message }); }
    sysLog('info', 'getDisplayMedia: ABOUT TO CALL', {
      handlerRegistered: diagBefore ? diagBefore.registered : 'unknown',
      handlerInvokeCountBefore: diagBefore ? diagBefore.invokeCount : 'unknown',
      lastResult: diagBefore ? diagBefore.lastResult : 'unknown'
    });

    try {
      // getDisplayMedia mandates a video source; main's setDisplayMediaRequestHandler
      // supplies a screen source + audio:'loopback'. We keep only the audio track.
      let at;
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      } catch (gdmErr) {
        // Dump the RAW rejected object — every own property (incl. legacy DOMException
        // `code`, `constraint`, and any vendor field), the real constructor, and
        // whether it's genuinely a DOMException — so we can tell a true TCC denial
        // (NotAllowedError) from something Chromium mislabels as "Permission denied".
        const safe = (v) => {
          const t = typeof v;
          if (v === null || t === 'string' || t === 'number' || t === 'boolean') return v;
          try { return String(v); } catch (_) { return '[unstringifiable]'; }
        };
        const detail = {
          name: gdmErr && gdmErr.name,
          message: gdmErr && gdmErr.message,
          code: gdmErr && gdmErr.code,                 // DOMException legacy code (NotAllowedError => 0)
          constraint: gdmErr && gdmErr.constraint,     // set for OverconstrainedError
          type: gdmErr && gdmErr.constructor && gdmErr.constructor.name,
          isDOMException: (typeof DOMException !== 'undefined') && (gdmErr instanceof DOMException),
          toStringValue: safe(gdmErr),
          stack: gdmErr && gdmErr.stack
        };
        try {
          // Any additional own properties the error carries (non-standard included).
          for (const k of Object.getOwnPropertyNames(gdmErr || {})) {
            if (!(k in detail)) detail['own_' + k] = safe(gdmErr[k]);
          }
        } catch (_) {}
        let diagAfter = null;
        try { diagAfter = api.getSystemAudioDiagnostics ? await api.getSystemAudioDiagnostics() : null; } catch (_) {}
        detail.handlerRegistered = diagAfter ? diagAfter.registered : (diagBefore ? diagBefore.registered : 'unknown');
        detail.handlerInvokedDuringCall = (diagAfter && diagBefore) ? (diagAfter.invokeCount > diagBefore.invokeCount) : 'unknown';
        detail.handlerInvokeCountAfter = diagAfter ? diagAfter.invokeCount : 'unknown';
        detail.handlerLastResult = diagAfter ? diagAfter.lastResult : 'unknown';
        detail.handlerLastSourceCount = diagAfter ? diagAfter.lastSourceCount : 'unknown';
        sysLog('error', 'getDisplayMedia REJECTED', detail);
        failReason = `getDisplayMedia rejected: ${detail.name}: ${detail.message}`;
        throw gdmErr;
      }

      at = stream.getAudioTracks();
      // Confirm the main handler actually fired for THIS call, and dump track info.
      let diagAfter = null;
      try { diagAfter = api.getSystemAudioDiagnostics ? await api.getSystemAudioDiagnostics() : null; } catch (_) {}
      sysLog('info', 'getDisplayMedia RESOLVED', {
        audioTracks: at.length,
        videoTracks: stream.getVideoTracks().length,
        audioTrackLabel: at[0] && at[0].label,
        audioTrackSettings: (at[0] && at[0].getSettings) ? at[0].getSettings() : undefined,
        handlerInvokedDuringCall: (diagAfter && diagBefore) ? (diagAfter.invokeCount > diagBefore.invokeCount) : 'unknown',
        handlerLastResult: diagAfter ? diagAfter.lastResult : 'unknown',
        handlerLastSourceCount: diagAfter ? diagAfter.lastSourceCount : 'unknown'
      });

      if (at.length === 0) { failReason = 'stream resolved but audioTracks is empty (handler likely returned no loopback audio)'; throw new Error(failReason); }
      stream.getVideoTracks().forEach(t => t.stop());

      ctx = new AudioContext({ sampleRate: TARGET_RATE }); // Web Audio resamples 48k -> 16k
      srcNode = ctx.createMediaStreamSource(new MediaStream([at[0]]));
      proc = ctx.createScriptProcessor(FRAME, 1, 1);
      muteNode = ctx.createGain(); muteNode.gain.value = 0; // pull graph without echoing to speakers
      resetVad();
      proc.onaudioprocess = (ev) => onFrame(new Float32Array(ev.inputBuffer.getChannelData(0)));
      srcNode.connect(proc); proc.connect(muteNode); muteNode.connect(ctx.destination);

      // If the user stops sharing from the OS UI, treat it as a capture end.
      // Tell main too, so the session ends and the UI stops showing "recording".
      at[0].addEventListener('ended', () => {
        warn('loopback track ended');
        stopCapture();
        try { api.systemCaptureEnded(); } catch (_) {}
      });

      ok = true;
      sysLog('info', 'capturing system audio', { sampleRate: ctx.sampleRate });
      try { api.systemCaptureStarted(); } catch (_) {}
    } catch (e) {
      // failReason is already set with specifics at the point of failure above;
      // fall back to the raw error if some later step threw.
      if (failReason === 'unknown') failReason = `${e && e.name}: ${e && e.message}`;
      sysLog('error', 'startCapture FAILED', { name: e && e.name, message: e && e.message, failReason });
    } finally {
      if (!ok) {
        // Never leave the app in a silent "system mode with no audio" state — tell
        // main so it can fall back to mic (requirement: fall back, don't break).
        capturing = false;
        try { if (stream) stream.getTracks().forEach(t => t.stop()); } catch (_) {}
        try { if (ctx) await ctx.close(); } catch (_) {}
        ctx = srcNode = proc = muteNode = stream = undefined;
        // Pass the REAL reason (not a generic string) so it lands in the main log.
        try { api.systemCaptureFailed(failReason); } catch (_) {}
      }
    }
  }

  async function stopCapture() {
    if (!capturing) return;
    capturing = false;
    if (state === 'recording') { silenceMs = SILENCE_HANG_MS; finalize(); } // flush in-progress utterance
    try { proc && proc.disconnect(); muteNode && muteNode.disconnect(); srcNode && srcNode.disconnect(); } catch (_) {}
    try { stream && stream.getTracks().forEach(t => t.stop()); if (ctx) await ctx.close(); } catch (_) {}
    ctx = srcNode = proc = muteNode = stream = undefined;
    resetVad();
    log('stopped system-audio capture');
  }

  // ── wiring ────────────────────────────────────────────────────────────
  // Runtime toggles from main (Settings change) drive start/stop explicitly.
  if (api.onStartSystemCapture) api.onStartSystemCapture(() => startCapture());
  if (api.onStopSystemCapture) api.onStopSystemCapture(() => stopCapture());

  // On load, self-start if the app is already in system mode. This covers the
  // initial launch (no race with main's start signal) and window recreation; the
  // `capturing` guard dedupes against an explicit start signal.
  if (api.getSettings) {
    api.getSettings()
      .then(s => { if (s && s.audioSource === 'system') startCapture(); })
      .catch(() => {});
  }
})();
