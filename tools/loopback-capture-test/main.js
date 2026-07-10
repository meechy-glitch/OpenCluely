'use strict';
// Standalone test harness (NOT wired into the app yet) for the next audio build
// step: prove getDisplayMedia({audio:'loopback'}) can capture SYSTEM audio and
// write a valid 16kHz mono WAV to disk. No VAD, no chunking, no transcribeWav
// integration — a fixed 5-second capture triggered by a button. Run with:
//   ./node_modules/.bin/electron tools/loopback-capture-test/main.js
const { app, BrowserWindow, session, desktopCapturer } = require('electron');
const path = require('path');

app.whenReady().then(async () => {
  // Same mechanism as the confirmed-working PoC: grant a screen video source
  // (getDisplayMedia mandates video) + loopback SYSTEM audio. The renderer keeps
  // only the audio track and stops the video track.
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'] });
      callback({ video: sources[0], audio: 'loopback' });
    } catch (e) {
      callback({});
    }
  });

  const win = new BrowserWindow({
    width: 760, height: 560, show: true, alwaysOnTop: true,
    title: 'Loopback → 16kHz mono WAV capture test',
    // Test-grade: nodeIntegration so the renderer can require('fs') and write the
    // WAV directly. The real app integration will route bytes via IPC instead.
    webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false }
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.focus();
});

app.on('window-all-closed', () => app.quit());
