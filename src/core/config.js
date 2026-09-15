const path = require('path');
const os = require('os');

class ConfigManager {
  constructor() {
    this.env = process.env.NODE_ENV || 'development';
    this.appDataDir = path.join(os.homedir(), '.OpenCluely');
    this.loadConfiguration();
  }

  loadConfiguration() {
    this.config = {
      app: {
        name: 'OpenCluely',
        version: '1.0.0',
        processTitle: 'OpenCluely',
        dataDir: this.appDataDir,
        isDevelopment: this.env === 'development',
        isProduction: this.env === 'production'
      },

      window: {
        defaultWidth: 400,
        defaultHeight: 600,
        minWidth: 300,
        minHeight: 400,
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          enableRemoteModule: false,
          preload: path.join(__dirname, '../../preload.js')
        }
      },

      ocr: {
        language: 'eng',
        tempDir: os.tmpdir(),
        cleanupDelay: 5000
      },

      llm: {
        groq: {
          model: 'openai/gpt-oss-120b',
          // Groq removed meta-llama/llama-4-scout-17b-16e-instruct, then
          // qwen/qwen3.6-27b (404 model_not_found, gone from /models 2026-09-15).
          // qwen/qwen3.8-27b is the only image-capable model left on this account,
          // confirmed via the live Groq /models endpoint: active:true,
          // input_modalities:["text","image"], context 131042, max_output 16384.
          visionModel: 'qwen/qwen3.8-27b',
          // Model rotation pools (each has independent rate limits on Groq).
          models: {
            // Groq removed llama-3.1-8b-instant and llama-3.3-70b-versatile from this
            // account: both are absent from the live /models listing and return 404
            // "does not exist or you do not have access to it" on /chat/completions
            // (verified 2026-09-11). Groq's docs still list them as Production/
            // Enterprise, so this reads as an access-tier removal rather than a
            // global shutdown — either way they are unusable on this key.
            // Replacement openai/gpt-oss-20b: Production per Groq docs, active,
            // 131072 ctx, tools + json_mode + structured_outputs + reasoning.
            // Two entries, not three: gpt-oss-120b is already index 0, so reusing it
            // in a third slot would retry the same model on a 429 and burn a
            // rotation slot instead of reaching a distinct rate limit.
            text: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'],
            vision: ['qwen/qwen3.8-27b']
          },
          maxRetries: 5,
          timeout: 60000,
          fallbackEnabled: true,
          generation: {
            temperature: 0.7,
            max_tokens: 350,
            top_p: 0.95
          }
        }
      },

      speech: {
        // Transcription runs in speech-worker.js via Groq Whisper. No Azure config.
        language: 'en-US',
        // EFFECTIVE audio source currently producing transcription audio:
        //   'mic'    — sox captures the microphone (mixed interviewer+interviewee voices)
        //   'system' — getDisplayMedia loopback captures system output (interviewer only)
        // This is the *effective* mode (what llm.service keys the prompt off), not the
        // user's saved preference; it only becomes 'system' once loopback capture is
        // confirmed live, and reverts to 'mic' on any fallback. Default 'mic' keeps the
        // legacy behavior and the mixed-voice prompt hedge unless system mode succeeds.
        audioSource: 'mic'
      },

      session: {
        maxMemorySize: 1000,
        compressionThreshold: 500,
        clearOnRestart: false
      },

      stealth: {
        hideFromDock: true,
        noAttachConsole: true,
        disguiseProcess: true
      }
    };
  }

  get(keyPath) {
    return keyPath.split('.').reduce((obj, key) => obj?.[key], this.config);
  }

  set(keyPath, value) {
    const keys = keyPath.split('.');
    const lastKey = keys.pop();
    const target = keys.reduce((obj, key) => obj[key] = obj[key] || {}, this.config);
    target[lastKey] = value;
  }

  getApiKey(service) {
    const envKey = `${service.toUpperCase()}_API_KEY`;
    return process.env[envKey];
  }

  isFeatureEnabled(feature) {
    return this.get(`features.${feature}`) !== false;
  }
}

module.exports = new ConfigManager();