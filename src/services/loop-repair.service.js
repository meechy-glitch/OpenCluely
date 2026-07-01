const { spawn } = require('child_process');
const path = require('path');
const logger = require('../core/logger').createServiceLogger('LoopRepair');

// Deterministic post-generation repair for the K-Means loop-exit desync (the
// stale-derived-variable-on-loop-exit bug, confirmed 0/6 fixable by prompt
// wording on gpt-oss-120b). The detection/repair itself lives in loop_repair.py
// and uses Python's own `ast` module — the only parser that can be trusted to
// agree with how CPython reads the generated code. This module is the Node side:
// it shells out to python3 and, on ANY failure, returns the input code
// UNCHANGED. Failing safe here means "don't touch it", never "throw" — a repair
// step must not be able to corrupt correct code or crash a solve.
const PY_SCRIPT = path.join(__dirname, 'loop_repair.py');
const PYTHON_BIN = process.env.PYTHON_BIN || 'python3';
const TIMEOUT_MS = 5000;

/**
 * Recompute a stale returned variable right before the return, using the loop's
 * own logic, when the K-Means loop-exit desync pattern is detected. Returns the
 * (possibly repaired) code. Returns the input UNCHANGED on non-python language,
 * non-zero exit, unparseable/absent JSON, spawn error, or timeout.
 *
 * @param {string} code      Source code to inspect/repair.
 * @param {string} language  Programming language; only 'python' is processed.
 * @returns {Promise<string>} The code to use downstream (never throws).
 */
function repairLoopExitConsistency(code, language) {
  // Non-python (or missing input) is a no-op — leave it exactly as-is.
  if (typeof code !== 'string' || code.length === 0) return Promise.resolve(code);
  if (!language || String(language).toLowerCase() !== 'python') return Promise.resolve(code);

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(PYTHON_BIN, [PY_SCRIPT]);
    } catch (err) {
      // e.g. python3 not on PATH — fail safe.
      logger.warn('loop-repair spawn failed; returning code unchanged', { error: err.message });
      return resolve(code);
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      logger.warn('loop-repair timed out; returning code unchanged', { timeoutMs: TIMEOUT_MS });
      try { child.kill('SIGKILL'); } catch (_) { /* already gone */ }
      finish(code);
    }, TIMEOUT_MS);

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });

    child.on('error', (err) => {
      logger.warn('loop-repair process error; returning code unchanged', { error: err.message });
      finish(code);
    });

    child.on('close', (exitCode) => {
      if (exitCode !== 0) {
        logger.warn('loop-repair exited non-zero; returning code unchanged', { exitCode, stderr: stderr.slice(0, 500) });
        return finish(code);
      }
      let parsed;
      try {
        parsed = JSON.parse(stdout);
      } catch (_) {
        logger.warn('loop-repair emitted unparseable JSON; returning code unchanged', { stdout: stdout.slice(0, 200) });
        return finish(code);
      }
      // Contract: `code` is ALWAYS the source to use (input when not detected,
      // repaired when detected). Anything unexpected -> fall back to input.
      if (!parsed || typeof parsed.code !== 'string') {
        logger.warn('loop-repair JSON missing code field; returning code unchanged');
        return finish(code);
      }
      if (parsed.detected) {
        logger.info('loop-repair applied', { reason: parsed.reason });
      }
      finish(parsed.code);
    });

    child.stdin.on('error', () => { /* EPIPE if child died early; close handler covers it */ });
    child.stdin.write(code);
    child.stdin.end();
  });
}

// Fenced-block boundary: an opening ```python line, its body, and the closing
// ```. enforceProgrammingLanguage runs first, so python solution blocks are
// already tagged ```python. Non-python blocks are never matched, so json/bash/
// diff snippets are left untouched.
const PYTHON_FENCE = /(```python[^\n]*\n)([\s\S]*?)(```)/g;

/**
 * Repair every python code block inside a markdown solve response. Each block is
 * run through repairLoopExitConsistency independently; a block that isn't the
 * target pattern comes back byte-identical, so untouched blocks stay untouched.
 * Non-markdown / no python block -> returned unchanged.
 *
 * @param {string} markdown  The model's (fence-normalized) response.
 * @returns {Promise<string>}
 */
async function repairPythonInResponse(markdown) {
  if (typeof markdown !== 'string' || markdown.indexOf('```python') === -1) return markdown;

  // Collect matches first (regex state + async don't mix in one pass).
  const matches = [];
  let m;
  PYTHON_FENCE.lastIndex = 0;
  while ((m = PYTHON_FENCE.exec(markdown)) !== null) {
    matches.push({ index: m.index, length: m[0].length, open: m[1], body: m[2], close: m[3] });
  }
  if (matches.length === 0) return markdown;

  let result = '';
  let cursor = 0;
  for (const block of matches) {
    result += markdown.slice(cursor, block.index);
    const repairedBody = await repairLoopExitConsistency(block.body, 'python');
    result += block.open + repairedBody + block.close;
    cursor = block.index + block.length;
  }
  result += markdown.slice(cursor);
  return result;
}

module.exports = { repairLoopExitConsistency, repairPythonInResponse };
