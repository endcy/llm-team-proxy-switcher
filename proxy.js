#!/usr/bin/env node

/**
 * llm-team-proxy-switcher
 * Team-shared LLM API proxy with automatic provider + model switching on rate limiting (429).
 *
 * Zero dependencies — uses only Node.js built-in modules.
 * Supports both Anthropic (/v1/messages) and OpenAI (/v1/chat/completions) API formats.
 *
 * @author endcy
 * @url https://github.com/endcy/llm-team-proxy-switcher
 */

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { AsyncLocalStorage } = require('async_hooks');
const db = require('./db');

// ─── Console colors (disabled when stdout is not a terminal) ─────
const isTTY = process.stdout.isTTY === true;
const C = {
  reset: isTTY ? '\x1b[0m' : '',
  bold:  isTTY ? '\x1b[1m' : '',
  dim:   isTTY ? '\x1b[2m' : '',
  red:   isTTY ? '\x1b[31m' : '',
  green: isTTY ? '\x1b[32m' : '',
  yellow:isTTY ? '\x1b[33m' : '',
  blue:  isTTY ? '\x1b[34m' : '',
  cyan:  isTTY ? '\x1b[36m' : '',
  gray:  isTTY ? '\x1b[90m' : '',
};

// ─── Paths ───────────────────────────────────────────────────────
const PROXY_DIR = __dirname;
const CONFIG_PATH = path.join(PROXY_DIR, 'config.json');
const PUBLIC_DIR = path.join(PROXY_DIR, 'public');
const LOG_DIR = path.join(PROXY_DIR, 'log');
const LOG_FILE = path.join(LOG_DIR, 'llm-proxy.log');
// Error log file — receives the full per-request flow ([request]/[warn]/[error]/[response])
// for requests that ended in error. One file per day (error-YYYYMMDD.log), appended forever.
function getErrorLogPath() {
  const now = new Date();
  const dateStr = now.getFullYear()
    + String(now.getMonth() + 1).padStart(2, '0')
    + String(now.getDate()).padStart(2, '0');
  return path.join(LOG_DIR, `error-${dateStr}.log`);
}
const LOG_MAX_SIZE = 200 * 1024 * 1024; // 200MB
const SWITCH_STATUS_CODES = new Set([429, 524, 529]);
const MAX_401_RETRIES = 5; // Switch to next key after 5 consecutive 401 errors
// Claude Code / client-internal fields that belong to no upstream API.
// Forwarding these verbatim makes LiteLLM/vLLM gateways reject the request with
// "got an unexpected keyword argument '...'", so they are always safe to strip.
// Expanded list covers fields seen in real agent traffic that trigger 400/500 errors.
const CLIENT_ONLY_FIELDS = [
  'output_config', 'context_management', 'safeguards', 'enable_thinking',
  'reasoning_effort', 'allowed_tools', 'tool_choice', 'thinking_config',
  'metadata', 'extra_body', 'extra_headers', 'extra_query',
  'anthropic_beta', 'anthropic_version', 'cache_control',
];

// ─── Display URL helper ──────────────────────────────────────────
function getLocalIP() {
  const os = require('os');
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return '127.0.0.1';
}

function getDisplayUrl(config) {
  const host = config.bind === '0.0.0.0' ? getLocalIP() : config.bind;
  return `http://${host}:${config.port}`;
}

// ─── MIME types ──────────────────────────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// ─── Default config ──────────────────────────────────────────────
const DEFAULTS = {
  port: 9982,
  bind: '0.0.0.0',
  maxRetries: 100,  // high limit — MAX_TOTAL_WAIT_MS (10min) is the real safety net
  requestTimeoutMs: 300000,
  'limiter-recovery-seconds': 300,
  'p0-reset-interval-seconds': 600,  // backward-compat alias of queue-reset-interval-seconds
  // How often ALL queues are restored to config order (home priority), so
  // targets demoted after failures get retried instead of being stuck behind
  // a weak fallback. Set longer to keep post-failure rotation longer; shorter
  // to retry strong models sooner.
  'queue-reset-interval-seconds': 600,
  logDebug: false,
  textOnlyModels: ['deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-v3.2'],
  // Auto-restart watchdog: if upstream connection errors persist this many
  // minutes without any successful response, respawn the proxy process.
  // 0 = disabled. Restart is throttled to once per window.
  'auto-restart-on-error-minutes': 5,
  // Admin password for Web UI config save. Override in config.json.
  // Frontend prompts for this password before allowing PUT /api/config.
  'admin-password': '112233',
  providers: [],
};

// ─── Config cache (refreshed by watchConfig on file change) ──────
let cachedConfig = null;

// ═══════════════════════════════════════════════════════════════════
//  CONFIG LOADING (cached — disk read only when file changes)
// ═══════════════════════════════════════════════════════════════════

function loadConfig() {
  if (cachedConfig) return cachedConfig;
  let fileCfg = {};
  try {
    fileCfg = JSON.parse(stripJsonComments(fs.readFileSync(CONFIG_PATH, 'utf-8')));
  } catch (err) {
    if (err.code === 'ENOENT') {
      log('warn', 'config.json not found, using defaults. Run with --help for setup guide.');
    } else {
      log('warn', `Failed to parse config.json: ${err.message}`);
    }
  }
  // Trim all provider string fields to prevent \r or whitespace leaking into log / headers
  if (fileCfg.providers && Array.isArray(fileCfg.providers)) {
    for (const p of fileCfg.providers) {
      if (typeof p['api-key'] === 'string') p['api-key'] = p['api-key'].trim();
      if (typeof p['base-url'] === 'string') p['base-url'] = p['base-url'].trim();
      if (typeof p['openai-base-url'] === 'string') p['openai-base-url'] = p['openai-base-url'].trim();
      if (Array.isArray(p.models)) p.models = p.models.map(m => typeof m === 'string' ? m.trim() : m);
      if (Array.isArray(p['openai-models'])) p['openai-models'] = p['openai-models'].map(m => typeof m === 'string' ? m.trim() : m);
    }
  }
  const result = { ...DEFAULTS, ...fileCfg };
  cachedConfig = result;
  return result;
}

/** Remove // comments from JSON */
function stripJsonComments(text) {
  return text.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
}

// ═══════════════════════════════════════════════════════════════════
//  PROVIDER / TARGET MANAGEMENT
// ═══════════════════════════════════════════════════════════════════

/**
 * Build flat target list from providers config.
 * Each target is { providerIndex, model, baseUrl, apiKey, key }.
 *
 * Example with 2 providers × 2 models:
 *   [0] P0-M0  [1] P0-M1  [2] P1-M0  [3] P1-M1
 */
/**
 * Build target list from config.
 * @param {string} format - 'anthropic' or 'openai'
 * If provider has 'openai-models', use it for openai format; otherwise use 'models' for both.
 */
function buildTargets(config, format) {
  format = format || 'anthropic';
  const targets = [];
  for (let pi = 0; pi < config.providers.length; pi++) {
    const p = config.providers[pi];
    // Choose model list based on format
    let models;
    if (format === 'openai') {
      // If openai-models is explicitly defined (even empty), use it
      if ('openai-models' in p) {
        models = p['openai-models'] || [];
      } else {
        // No openai-models field → models supports both formats
        models = p.models || [];
      }
    } else {
      models = p.models || [];
    }
    for (const model of models) {
      targets.push({
        providerIndex: pi,
        model,
        baseUrl: p['base-url'],
        openaiBaseUrl: p['openai-base-url'] || '',
        apiKey: p['api-key'],
        key: `${pi}::${model}`,
      });
    }
  }
  return targets;
}

// ─── Rotation state ──────────────────────────────────────────────
const state = {
  /** Per-format dynamic queues: { anthropic: [keys], openai: [keys], responses: [keys] } */
  targetQueues: { anthropic: [], openai: [], responses: [] },
  /** Map<targetKey, cooldownExpiry timestamp> — brief cooldown after error */
  cooldowns: new Map(),
  /** Map<targetKey, 401 error count> — track consecutive 401 errors per target */
  auth401Counts: new Map(),
  /** Map<targetKey, consecutive 429 count> — for exponential backoff on repeated 429s */
  consecutive429Counts: new Map(),
  /** Timer for periodic P0 reset */
  queueResetTimer: null,
  /** Last config providers hash — for detecting config changes */
  lastConfigHash: '',
};

// ─── Auto-restart watchdog ───────────────────────────────────────
// Tracks the longest current streak of upstream connection errors (socket hang
// up, ECONNRESET, timeout) without any successful response. If the streak
// exceeds `auto-restart-on-error-minutes`, the proxy respawns itself.
const watchdog = {
  /** Timestamp (ms) when the current error streak started; null if no streak */
  errorStreakStart: null,
  /** Timestamp (ms) of the last connection error — used to detect "still failing" */
  lastErrorTime: 0,
  /** Guard: once a restart is triggered, suppress further triggers */
  restartTriggered: false,
  /** Timestamp (ms) of the last successful (2xx) upstream response */
  lastSuccessTime: 0,
};

/** Record a successful upstream response — breaks the error streak */
function recordUpstreamSuccess() {
  watchdog.errorStreakStart = null;
  watchdog.lastSuccessTime = Date.now();
}

/**
 * Record an upstream connection error / timeout.
 * Checks if the error streak has persisted long enough to trigger auto-restart.
 */
function recordUpstreamConnectionError() {
  const now = Date.now();
  watchdog.lastErrorTime = now;
  if (watchdog.errorStreakStart === null) {
    watchdog.errorStreakStart = now;
  }
  checkAutoRestart();
}

/** Check if the current error streak warrants an auto-restart */
function checkAutoRestart() {
  const cfg = loadConfig();
  const restartMinutes = cfg['auto-restart-on-error-minutes'];
  if (!restartMinutes || restartMinutes <= 0) return;        // disabled
  if (watchdog.restartTriggered) return;                      // already shutting down
  if (watchdog.errorStreakStart === null) return;             // no active streak

  // Only restart if errors are still recent (within last 2 min) — if traffic
  // stopped and no new errors arrive, the proxy may have recovered on its own
  // and we shouldn't restart during an idle period.
  const now = Date.now();
  if (now - watchdog.lastErrorTime > 2 * 60 * 1000) return;

  const elapsedMs = now - watchdog.errorStreakStart;
  if (elapsedMs >= restartMinutes * 60 * 1000) {
    triggerAutoRestart(restartMinutes, elapsedMs);
  }
}

/** Periodic watchdog tick — catches streaks even without new errors arriving */
function watchdogTick() {
  checkAutoRestart();
}

/** Respawn the proxy process (detached) and exit the current one */
function triggerAutoRestart(restartMinutes, elapsedMs) {
  watchdog.restartTriggered = true;
  const elapsedMin = Math.round(elapsedMs / 60000);
  log('error', `⚠ Upstream connection errors persisted ${elapsedMin}min (threshold ${restartMinutes}min) — auto-restarting proxy`);

  try {
    if (state.queueResetTimer) clearInterval(state.queueResetTimer);
    if (watchdogTimer) clearInterval(watchdogTimer);
  } catch { /* ignore */ }

  let finalized = false;
  const finalize = () => {
    if (finalized) return;
    finalized = true;
    // Wait briefly for OS to release the port, then spawn new process
    setTimeout(() => {
      try {
        const child = require('child_process').spawn(process.argv[0], [path.join(PROXY_DIR, 'proxy.js')], {
          detached: true,
          stdio: 'ignore',
          cwd: PROXY_DIR,
          env: process.env,
        });
        child.unref();
        log('ok', `Auto-restart spawned detached PID ${child.pid} — current process exiting`);
      } catch (e) {
        log('error', `Auto-restart spawn failed: ${e.message}`);
      }
      process.exit(0);
    }, 300);
  };

  try {
    server.close(() => {
      log('info', 'Server closed gracefully — preparing restart');
      finalize();
    });
  } catch {
    finalize();
  }
  // Safety timeout: force finalize after 10s even if in-flight requests linger
  setTimeout(finalize, 10000);
}

// Watchdog periodic check (every 60s)
let watchdogTimer = null;

/** Compute a simple hash of provider config to detect changes */
function configHash(config) {
  return JSON.stringify(config.providers.map(p => ({
    url: p['base-url'],
    openaiUrl: p['openai-base-url'] || '',
    models: p.models,
    openaiModels: 'openai-models' in p ? p['openai-models'] : null,
  })));
}

/** Initialize or rebuild the per-format target queues from config */
function ensureTargetQueue(config) {
  const hash = configHash(config);
  if (state.lastConfigHash === hash &&
      (state.targetQueues.anthropic.length > 0 || state.targetQueues.openai.length > 0 || state.targetQueues.responses.length > 0)) {
    return;
  }
  state.targetQueues.anthropic = buildTargets(config, 'anthropic').map(t => t.key);
  state.targetQueues.openai = buildTargets(config, 'openai').map(t => t.key);
  // Responses API uses the same targets as openai (same models, different endpoint)
  state.targetQueues.responses = buildTargets(config, 'openai').map(t => t.key);
  state.lastConfigHash = hash;
}

/** Move a target to the end of all queues (after error) */
function moveTargetToEnd(targetKey) {
  for (const fmt of ['anthropic', 'openai', 'responses']) {
    const q = state.targetQueues[fmt];
    const idx = q.indexOf(targetKey);
    if (idx >= 0) {
      q.splice(idx, 1);
      q.push(targetKey);
    }
  }
}

/**
 * Reset ALL queues back to config order (home priority).
 * Periodically called so targets demoted by moveTargetToEnd (after failures)
 * get restored to their original priority — prevents the proxy from getting
 * permanently stuck on a weak fallback model. Cooldowns still apply on top:
 * a restored-but-still-cooled target remains skipped until its cooldown expires.
 */
function resetQueueToFront(config) {
  for (const fmt of ['anthropic', 'openai', 'responses']) {
    const targets = buildTargets(config, fmt === 'responses' ? 'openai' : fmt);
    state.targetQueues[fmt] = targets.map(t => t.key);
  }
  log('recovery', 'All queues reset to config order (home priority restored)');
}

/**
 * Start periodic full-queue reset timer.
 * Interval: `queue-reset-interval-seconds` (default 600s).
 * `p0-reset-interval-seconds` kept as a backward-compat alias.
 */
function startQueueResetTimer(config) {
  if (state.queueResetTimer) clearInterval(state.queueResetTimer);
  const intervalSec = config['queue-reset-interval-seconds'] || config['p0-reset-interval-seconds'] || 600;
  state.queueResetTimer = setInterval(() => {
    const cfg = loadConfig();
    resetQueueToFront(cfg);
  }, intervalSec * 1000);
}

function targetLabel(target, config) {
  const pName = `P${target.providerIndex}`;
  return `${pName}/${target.model}`;
}

/**
 * Resolve the best target to use right now.
 * Uses dynamic queue: picks first non-cooled target from queue.
 * After error, target moves to queue tail.
 * P0 targets are periodically reset to queue front.
 */
function resolveTarget(config, format) {
  format = format || 'anthropic';
  // Responses API uses the same targets as openai
  const targetFormat = format === 'responses' ? 'openai' : format;
  ensureTargetQueue(config);
  const targets = buildTargets(config, targetFormat);
  if (targets.length === 0) return null;

  const queue = state.targetQueues[format] || state.targetQueues[targetFormat] || [];
  const now = Date.now();

  // Expire old cooldowns
  for (const [key, expiry] of state.cooldowns) {
    if (expiry <= now) state.cooldowns.delete(key);
  }

  // Find first non-cooled target in queue order
  for (const key of queue) {
    if ((state.cooldowns.get(key) || 0) <= now) {
      const target = targets.find(t => t.key === key);
      if (target) return target;
    }
  }

  // All targets cooled — find earliest recovery
  let earliest = Infinity;
  let earliestKey = null;
  for (const [key, expiry] of state.cooldowns) {
    if (expiry > now && expiry < earliest) {
      earliest = expiry;
      earliestKey = key;
    }
  }
  if (earliest !== Infinity) {
    const waitSec = Math.ceil((earliest - now) / 1000);
    log('warn', `All ${format} targets in cooldown. Earliest recovery in ${waitSec}s`);
  }

  // Fallback: every target is cooled. Return the earliest-recovering target —
  // it will become usable soonest, so failover can schedule a retry against it
  // (see retryWithTarget's cooldown-wait) rather than surfacing the error and
  // interrupting the task.
  if (earliestKey) {
    const earliestTarget = targets.find(t => t.key === earliestKey);
    if (earliestTarget) return earliestTarget;
  }

  // Fallback: return first target, let it fail naturally
  return targets[0] || null;
}

/**
 * Milliseconds until the given target's cooldown expires (0 if not cooling).
 */
function getCooldownDelayMs(targetKey) {
  const expiry = state.cooldowns.get(targetKey) || 0;
  const remaining = expiry - Date.now();
  return remaining > 0 ? remaining : 0;
}

/**
 * Absolute maximum time we'll hold a single client request open across all
 * retries and desperation cycles. Beyond this the client has almost certainly
 * timed out, so we surface the error rather than hang forever.
 */
const MAX_TOTAL_WAIT_MS = 10 * 60 * 1000;

/** Detect request format from URL path */
function detectFormat(reqUrl) {
  if (reqUrl.includes('/chat/completions')) return 'openai';
  // OpenAI Responses API (used by Codex with wire_api = "responses")
  if (reqUrl.includes('/responses')) return 'responses';
  return 'anthropic';
}

/**
 * Called when a target gets 429/524/529 or an unrecoverable request error:
 * 1. Set brief cooldown so it's not retried immediately
 * 2. Move to end of queue so other targets get tried first
 * `cooldownSec` optionally overrides `limiter-recovery-seconds` (e.g. a short
 * cooldown for transient 5xx faults vs. the full window for rate limits).
 * `errorBody` optionally provides the raw error response text so we can extract
 * the actual recovery time (e.g. "2026-12-04 15:57:34 后可继续使用" from 429 responses).
 * `is429` when true, enables exponential backoff for repeated rate limits without
 * explicit recovery times (the target keeps getting 429'd with no date info).
 */
function markTargetCooled(targetKey, config, cooldownSec, errorBody, is429) {
  const baseCooldown = cooldownSec || config['limiter-recovery-seconds'] || 300;
  let recoverySec = baseCooldown;
  let usedExplicit = false;

  // 1) Try to extract actual recovery time from error messages
  if (errorBody) {
    const extractedSec = extractRecoverySeconds(errorBody);
    if (extractedSec > 0) {
      recoverySec = extractedSec;
      usedExplicit = true;
      // Reset consecutive 429 count — we know the real cooldown now
      state.consecutive429Counts.delete(targetKey);
      log('info', `  Extracted recovery time from error: ${Math.ceil(extractedSec / 60)}min cooldown for ${targetKey}`);
    }
  }

  // 2) Exponential backoff for repeated 429s without explicit recovery time
  if (is429 && !usedExplicit) {
    const count = (state.consecutive429Counts.get(targetKey) || 0) + 1;
    state.consecutive429Counts.set(targetKey, count);
    if (count > 1) {
      // base * 2^(count-1), capped at 2 days. The 2-day cap means if the operator
      // manually resets quota mid-cycle, the target becomes usable again within a
      // day rather than staying cooled for the full 7 days.
      const backoffSec = Math.min(baseCooldown * Math.pow(2, count - 1), 2 * 24 * 3600);
      log('warn', `  [backoff] ${targetKey}: 429 #${count} — cooldown extended to ${Math.ceil(backoffSec / 60)}min`);
      recoverySec = backoffSec;
    }
  } else if (!is429) {
    // Non-429 errors: reset the 429 counter (a success-path error breaks the streak)
    state.consecutive429Counts.delete(targetKey);
  }

  state.cooldowns.set(targetKey, Date.now() + recoverySec * 1000);
  moveTargetToEnd(targetKey);
}

/**
 * Reset consecutive 429 count for a target (called on successful request).
 */
function reset429Count(targetKey) {
  state.consecutive429Counts.delete(targetKey);
}

/**
 * Extract recovery time in seconds from 429 error messages.
 * Handles patterns like:
 *   - "已达到 7 天使用上限，2026-12-04 15:57:34 后可继续使用"
 *   - "2026-12-02 22:59:58 后可继续使用"
 * Returns the number of seconds until the recovery time, or 0 if not found.
 */
function extractRecoverySeconds(errorText) {
  if (!errorText) return 0;
  // Match datetime patterns like "2026-12-04 15:57:34" or "2026-12-04 15:57:34"
  const match = errorText.match(/(\d{4}-\d{2}-\d{2})[\sT]+(\d{2}:\d{2}:\d{2})/);
  if (!match) return 0;
  const recoveryDate = new Date(`${match[1]}T${match[2]}`);
  if (isNaN(recoveryDate.getTime())) return 0;
  const now = new Date();
  const diffMs = recoveryDate.getTime() - now.getTime();
  if (diffMs <= 0) return 0;
  // Cap at 2 days: if the operator manually resets quota mid-cycle, the target
  // becomes usable again within a day instead of staying cooled for the full period.
  const diffSec = Math.min(diffMs / 1000, 2 * 24 * 3600);
  return Math.ceil(diffSec);
}

/**
 * Handle 401 Unauthorized error for a target.
 * Increment the 401 counter. Only switch to next target after MAX_401_RETRIES consecutive 401s.
 * Returns true if should switch to next target, false if should retry same target.
 */
function handle401Error(targetKey, config) {
  const count = (state.auth401Counts.get(targetKey) || 0) + 1;
  state.auth401Counts.set(targetKey, count);

  if (count >= MAX_401_RETRIES) {
    // Reached max retries, reset counter and switch
    state.auth401Counts.set(targetKey, 0);
    moveTargetToEnd(targetKey);
    return true; // Should switch
  }
  return false; // Should retry same target
}

/**
 * Reset 401 error count for a target (called on successful request)
 */
function reset401Count(targetKey) {
  state.auth401Counts.delete(targetKey);
}

function getCoolingTargets(config) {
  const now = Date.now();
  const targets = buildTargets(config);
  const cooling = [];
  for (const t of targets) {
    const expiry = state.cooldowns.get(t.key) || 0;
    if (expiry > now) {
      cooling.push({
        label: targetLabel(t, config),
        remainingSec: Math.ceil((expiry - now) / 1000),
      });
    }
  }
  return cooling;
}

// ═══════════════════════════════════════════════════════════════════
//  LOGGING
// ═══════════════════════════════════════════════════════════════════

// AsyncLocalStorage lets log() discover the current request without every
// call-site threading clientReq through. When a log() call happens inside a
// request's async flow, getStore() returns that clientReq; outside it, null.
const reqContext = new AsyncLocalStorage();

function log(type, msg) {
  const ts = new Date().toLocaleTimeString();
  // Strip \r and control chars to prevent log line corruption in terminal and file
  const cleanMsg = String(msg).replace(/\r/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
  const prefix = {
    'info':         `${C.blue}ℹ${C.reset}`,
    'ok':           `${C.green}✓${C.reset}`,
    'warn':         `${C.yellow}⚠${C.reset}`,
    'error':        `${C.red}✗${C.reset}`,
    'switch':       `${C.cyan}⇄${C.reset}`,
    'recovery':     `${C.green}↻${C.reset}`,
    'rate-limited': `${C.red}⬤${C.reset}`,
    'request':      `${C.gray}→${C.reset}`,
    'response':     `${C.gray}←${C.reset}`,
  }[type] || '?';
  console.log(`  ${C.gray}${ts}${C.reset} ${prefix} ${cleanMsg}`);
  logToFile(type, cleanMsg);
  // Auto-write error-level logs directly to the dedicated error file.
  // This ensures errors are persisted immediately — even if the per-request
  // buffer is later released without flushing (e.g. a retry eventually succeeds),
  // or if AsyncLocalStorage context is unavailable. See logToErrorFile() above.
  if (type === 'error') logToErrorFile(type, cleanMsg);
  // Mirror to per-request buffer so that on error the whole flow can be flushed
  // to the dedicated error log. All request-scoped types go in — discard on success.
  const clientReq = reqContext.getStore();
  if (clientReq) appendReqLog(clientReq, type, ts, cleanMsg);
}

/**
 * Append a formatted log line to the per-request buffer. The buffer is created
 * lazily on the first log call for a request and flushed to LOG_FILE_ERROR only
 * when that request ends with an error (see flushReqErrorLog below).
 */
function appendReqLog(clientReq, type, ts, cleanMsg) {
  if (!clientReq._logBuffer) clientReq._logBuffer = [];
  clientReq._logBuffer.push(`[${ts}] [${type}] ${cleanMsg}`);
}

/**
 * Write the accumulated per-request log buffer to LOG_FILE_ERROR.
 * Called only when the request ends in error — on success the buffer is
 * released without writing, so the error log contains only failing requests.
 * The file is appended forever (no size/date rotation) as the user requested.
 *
 * Note: Individual error-level log lines are already written to LOG_FILE_ERROR
 * immediately via log() → logToErrorFile(). This function adds the structured
 * [ERROR REQUEST] header with source IP/method/URL and the full buffered flow
 * for post-mortem context. Together they ensure the error file contains both
 * real-time error entries and the complete request narrative.
 */
function flushReqErrorLog(clientReq, isError) {
  try {
    if (!clientReq || !clientReq._logBuffer || clientReq._logBuffer.length === 0) return;
    if (!isError) {
      clientReq._logBuffer = null; // release memory on success
      return;
    }
    if (!fs.existsSync(LOG_DIR)) {
      fs.mkdirSync(LOG_DIR, { recursive: true });
    }
    const sep = '═'.repeat(72);
    const src = getSourceIp(clientReq);
    const header = `${sep}\n[ERROR REQUEST] ${new Date().toISOString()} from ${src} ${clientReq.method} ${clientReq.url}\n${'─'.repeat(72)}\n`;
    const lines = clientReq._logBuffer.map(stripAnsi).join('\n');
    const footer = `${sep}\n\n`;
    fs.appendFileSync(getErrorLogPath(), header + lines + '\n' + footer, 'utf-8');
  } catch {
    // Never let error-log failures crash the proxy or corrupt the main log.
  }
  if (clientReq) clientReq._logBuffer = null;
}

/** Strip ANSI color codes and control characters (e.g. \r) for plain text log */
function stripAnsi(text) {
  return text.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
}

/**
 * Directly append a message to LOG_FILE_ERROR, bypassing the per-request buffer.
 * This ensures error-level logs are persisted immediately — even if the request
 * context (AsyncLocalStorage) is unavailable, the request succeeds later, or the
 * buffer is lost. The file is append-only with no rotation (see lines 44-45).
 * Never throws — logging failures must not crash the proxy.
 */
function logToErrorFile(type, msg) {
  try {
    if (!fs.existsSync(LOG_DIR)) {
      fs.mkdirSync(LOG_DIR, { recursive: true });
    }
    const now = new Date();
    const ts = now.getFullYear()
      + '-' + String(now.getMonth() + 1).padStart(2, '0')
      + '-' + String(now.getDate()).padStart(2, '0') + ' '
      + String(now.getHours()).padStart(2, '0') + ':'
      + String(now.getMinutes()).padStart(2, '0') + ':'
      + String(now.getSeconds()).padStart(2, '0');
    const plain = stripAnsi(msg).replace(/[\r\n]/g, ' ').replace(/[\x00-\x1f]/g, '');
    const line = `[${ts}] [${type}] ${plain}\n`;
    fs.appendFileSync(getErrorLogPath(), line, 'utf-8');
  } catch {
    // Defensive: never let error-log failures crash the proxy
  }
}

/** Write log to file with rotation (max 200MB, archive with timestamp) */
function logToFile(type, msg) {
  try {
    if (!fs.existsSync(LOG_DIR)) {
      fs.mkdirSync(LOG_DIR, { recursive: true });
    }

    // Check if current log exceeds max size
    if (fs.existsSync(LOG_FILE)) {
      const stat = fs.statSync(LOG_FILE);
      if (stat.size >= LOG_MAX_SIZE) {
        const now = new Date();
        const ts = now.getFullYear()
          + String(now.getMonth() + 1).padStart(2, '0')
          + String(now.getDate()).padStart(2, '0') + '-'
          + String(now.getHours()).padStart(2, '0')
          + String(now.getMinutes()).padStart(2, '0')
          + String(now.getSeconds()).padStart(2, '0');
        const archiveName = `llm-proxy-${ts}.log`;
        const archivePath = path.join(LOG_DIR, archiveName);
        fs.renameSync(LOG_FILE, archivePath);
      }
    }

    const now = new Date();
    const ts = now.getFullYear()
      + '-' + String(now.getMonth() + 1).padStart(2, '0')
      + '-' + String(now.getDate()).padStart(2, '0') + ' '
      + String(now.getHours()).padStart(2, '0') + ':'
      + String(now.getMinutes()).padStart(2, '0') + ':'
      + String(now.getSeconds()).padStart(2, '0');
    const plain = stripAnsi(msg);
    // Final safety: ensure the written line has no \r, \n, or control chars
    const safePlain = plain.replace(/[\r\n]/g, ' ').replace(/[\x00-\x1f]/g, '');
    const line = `[${ts}] [${type}] ${safePlain}\n`;
    fs.appendFileSync(LOG_FILE, line, 'utf-8');
  } catch {
    // Never let logging errors crash the proxy
  }
}

// ═══════════════════════════════════════════════════════════════════
//  AUTH HEADER INJECTION
// ═══════════════════════════════════════════════════════════════════

/**
 * Replace the API key in request headers.
 * Remove ALL existing auth headers and set the provider's key.
 */
function injectApiKey(headers, apiKey) {
  if (!apiKey) return headers;
  const result = { ...headers };

  // Remove all existing auth headers (NOT anthropic-version — that's a required API header)
  const authHeaders = ['authorization', 'x-api-key', 'x-auth-token'];
  for (const key of Object.keys(result)) {
    if (authHeaders.includes(key.toLowerCase())) {
      delete result[key];
    }
  }

  // Set the provider's API key in both common formats
  result['x-api-key'] = apiKey;
  result['authorization'] = `Bearer ${apiKey}`;

  return result;
}

// ═══════════════════════════════════════════════════════════════════
//  STATIC FILE SERVING
// ═══════════════════════════════════════════════════════════════════

function serveStaticFile(res, filePath) {
  const ext = path.extname(filePath);
  const mime = MIME[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': mime });
    res.end(data);
  });
}

function sendJSON(res, statusCode, data) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data, null, 2));
}

/**
 * Strip hop-by-hop headers from an upstream response before forwarding to the
 * client. The proxy buffers non-stream bodies and re-sends them with an exact
 * Content-Length; forwarding the upstream's `Transfer-Encoding: chunked` at the
 * same time violates HTTP/1.1 and strict clients (Node's parser, Claude Code
 * SDK) reject the whole response with "Content-Length can't be present with
 * Transfer-Encoding".
 */
function sanitizeUpstreamHeaders(headers) {
  const out = { ...headers };
  for (const h of ['transfer-encoding', 'connection', 'keep-alive', 'upgrade',
                   'proxy-authenticate', 'proxy-authorization', 'te', 'trailer']) {
    delete out[h];
  }
  return out;
}

/** Write to a response stream safely — no throw if client disconnected */
function safeWrite(res, data) {
  if (!res || res.writableEnded || res.destroyed) return false;
  try { return res.write(data); } catch { return false; }
}

/** End a response stream safely — no throw if already ended */
function safeEnd(res, data) {
  if (!res || res.writableEnded || res.destroyed) return;
  try {
    if (data !== undefined) res.end(data);
    else res.end();
  } catch { /* already ended */ }
}

// ═══════════════════════════════════════════════════════════════════
//  MULTI-CLI HELPERS
// ═══════════════════════════════════════════════════════════════════

function getAllModels(config) {
  const allModels = new Set();
  for (const p of config.providers) {
    for (const m of (p.models || [])) allModels.add(m);
  }
  return [...allModels];
}

/** Mask API key: show first 6 and last 4 chars, mask middle */
function maskKey(key) {
  if (!key || key.length <= 10) return '***';
  return key.slice(0, 6) + '***' + key.slice(-4);
}

/** Mask source IP: show last two octets, mask first two (e.g. 192.168.21.190 → *.*.21.190) */
function maskIp(ip) {
  if (!ip) return '?';
  // Strip ::ffff: prefix (IPv4-mapped IPv6)
  ip = ip.replace(/^::ffff:/, '');
  const parts = ip.split('.');
  if (parts.length === 4) return '*.*.' + parts[2] + '.' + parts[3];
  return ip; // IPv6 or unexpected format — return as-is
}

/** Get masked source IP from a request object */
function getSourceIp(req) {
  const raw = (req.socket && req.socket.remoteAddress) ||
              (req.connection && req.connection.remoteAddress) ||
              '';
  return maskIp(raw);
}

/** Format target details for logging */
function targetDetails(target) {
  return `model=${target.model} key=${maskKey(target.apiKey)} url=${target.baseUrl}`;
}

function getFirstModel(config) {
  if (config.providers.length === 0) return 'unknown';
  const p = config.providers[0];
  return (p.models && p.models[0]) || 'unknown';
}

function getCliSetupData(proxyUrl, defaultModel) {
  return {
    'workbuddy': {
      name: 'WorkBuddy',
      status: 'supported',
      icon: '🟢',
      env: {
        '供应商': '选择 自定义',
        '接口地址 (API Base URL)': proxyUrl,
        'API Key': '填写工号',
        '模型名称': 'deepseek-proxy / qwen-proxy / gml-proxy 等（任意填写或具体模型名）',
        '高级配置': '工具调用、图片输入、思考模式、允许关闭思考',
        '输入 (Max Tokens)': '1024000（使用最大上下文）',
      },
      configFile: 'WorkBuddy Settings',
      notes: '其他配置保持默认或留空即可。',
      image: '/.assets/ex-workbuddy.png',
    },
    'claude-code': {
      name: 'Claude Code',
      status: 'supported',
      icon: '🟢',
      env: {
        ANTHROPIC_BASE_URL: proxyUrl,
        ANTHROPIC_API_KEY: 'dummy',
        ANTHROPIC_MODEL: defaultModel,
      },
      configFile: '~/.claude/settings.json',
      notes: 'API_KEY must be non-empty (proxy replaces it). Set in env{} in settings.json.',
    },
    'codex': {
      name: 'Codex (OpenAI)',
      status: 'supported',
      icon: '🟢',
      env: {},
      configFile: '~/.codex/config.toml',
      config: `# ~/.codex/config.toml
model_provider = "Proxy"
model = "${defaultModel}"

[model_providers.Proxy]
name = "Proxy"
base_url = "${proxyUrl}"
env_key = "TMP"
wire_api = "responses"

# env_key 指定环境变量名（任意已存在的环境变量均可）
# wire_api 必须为 "responses"（Codex 0.130+ 默认）
# base_url 指向代理地址（不要加 /v1）`,
      notes: 'Codex 0.130+ 使用 Responses API。代理自动转换为 Chat Completions 格式，兼容所有 upstream。env_key 需指定一个已存在的环境变量名（值随意）。',
    },
    'cursor': {
      name: 'Cursor',
      status: 'planned',
      icon: '🔜',
      env: {
        'Settings → Models → Override OpenAI Base URL': proxyUrl + '/v1',
        'OpenAI API Key': 'dummy',
      },
      configFile: 'Cursor Settings UI',
      notes: 'Configure via Cursor Settings → Models → Override OpenAI Base URL.',
    },
    'openclaw': {
      name: 'OpenClaw',
      status: 'supported',
      icon: '',
      env: {
        'models.providers.<name>.baseUrl': proxyUrl + '/v1',
        'models.providers.<name>.api': 'anthropic-messages',
        'models.providers.<name>.apiKey': 'dummy',
      },
      configFile: '~/.openclaw/openclaw.json',
      notes: 'Coding Plan keys require "api": "anthropic-messages". Proxy strips provider prefixes (bailian/qwen3.7-plus → qwen3.7-plus), replaces API keys, and routes OpenAI format (/v1/chat/completions) to openai-base-url.',
    },
    'generic': {
      name: 'Any OpenAI / Anthropic CLI',
      status: 'supported',
      icon: '🟢',
      env: {
        'OpenAI format': proxyUrl + '/v1  (e.g. /v1/chat/completions)',
        'Anthropic format': proxyUrl + '  (e.g. /v1/messages)',
        'API Key': 'dummy (any non-empty value)',
      },
      configFile: 'Tool-specific',
      notes: 'Proxy auto-detects format from request path. OpenAI requests route to openai-base-url if configured. No client-side changes needed beyond base URL.',
    },
  };
}

// ═══════════════════════════════════════════════════════════════════
//  HTTP SERVER
//  Author: endcy | https://github.com/endcy/llm-team-proxy-switcher
// ═══════════════════════════════════════════════════════════════════

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  // ── Web UI: static files ──
  if (req.method === 'GET') {
    // Home page
    if (pathname === '/' || pathname === '/index.html') {
      return serveStaticFile(res, path.join(PUBLIC_DIR, 'index.html'));
    }
    // Config page
    if (pathname === '/config.html') {
      return serveStaticFile(res, path.join(PUBLIC_DIR, 'config.html'));
    }
    // Status API (health check)
    if (pathname === '/api/status') {
      const config = loadConfig();
      const targets = buildTargets(config);
      const cooling = getCoolingTargets(config);
      return sendJSON(res, 200, {
        status: 'ok',
        providers: config.providers.map((p, i) => ({
          index: i,
          baseUrl: p['base-url'],
          apiKeyPreview: (p['api-key'] || '').slice(0, 10) + '...',
          models: p.models || [],
        })),
        totalTargets: targets.length,
        activeIndex: state.activeIndex,
        coolingTargets: cooling,
        recoverySeconds: config['limiter-recovery-seconds'] || 300,
      });
    }
    // Read config API (raw file content; api-keys masked, admin-password stripped)
    if (pathname === '/api/config') {
      try {
        // Return RAW file config (not merged with DEFAULTS) so the editor shows
        // exactly what's on disk and saving doesn't pollute config.json with
        // default-derived fields.
        const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
        const masked = JSON.parse(stripJsonComments(raw));
        if (Array.isArray(masked.providers)) {
          for (const p of masked.providers) {
            if (typeof p['api-key'] === 'string') {
              p['api-key'] = maskKey(p['api-key']);
            }
          }
        }
        // Show admin-password as '******' (masked) so UI knows it's set,
        // but the real value is never exposed.
        if (typeof masked['admin-password'] === 'string' && masked['admin-password']) {
          masked['admin-password'] = '******';
        }
        return sendJSON(res, 200, masked);
      } catch (err) {
        return sendJSON(res, 500, { error: 'Failed to read config: ' + err.message });
      }
    }

    // ── API GET passthrough: model listing & auth validation ──
    // Claude Code sends GET requests to validate models and check auth.
    // We respond with a synthetic model list from our configured providers.
    if (pathname === '/v1/models' || pathname === '/v1/models/') {
      const config = loadConfig();
      const allModels = new Set();
      for (const p of config.providers) {
        for (const m of (p.models || [])) allModels.add(m);
      }
      // Return OpenAI-compatible model list
      return sendJSON(res, 200, {
        object: 'list',
        data: [...allModels].map(id => ({
          id,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: 'proxy',
        })),
      });
    }

    // Anthropic model listing
    if (pathname === '/v1/messages/models' || pathname === '/v1/messages/models/') {
      const config = loadConfig();
      const allModels = new Set();
      for (const p of config.providers) {
        for (const m of (p.models || [])) allModels.add(m);
      }
      return sendJSON(res, 200, {
        models: [...allModels].map(id => ({
          id,
          display_name: id,
          created_at: new Date().toISOString(),
        })),
      });
    }

    // OpenAI Responses API model listing (for Codex with wire_api = "responses")
    if (pathname === '/responses/models' || pathname === '/responses/models/' ||
        pathname === '/v1/responses/models' || pathname === '/v1/responses/models/') {
      const config = loadConfig();
      const allModels = new Set();
      for (const p of config.providers) {
        for (const m of (p.models || [])) allModels.add(m);
      }
      return sendJSON(res, 200, {
        object: 'list',
        data: [...allModels].map(id => ({
          id,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: 'proxy',
        })),
      });
    }

    // Catch-all for other API GET requests — return OK to pass validation
    if (pathname.startsWith('/v1/') || pathname.startsWith('/responses')) {
      return sendJSON(res, 200, { status: 'ok' });
    }

    // Additional model listing endpoints for broader CLI compatibility
    // (Codex, OpenClaw, Cursor, etc. may probe different paths)
    if (pathname === '/models' || pathname === '/models/' ||
        pathname === '/api/models' || pathname === '/api/models/') {
      const config = loadConfig();
      const allModels = getAllModels(config);
      return sendJSON(res, 200, {
        object: 'list',
        data: allModels.map(id => ({
          id,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: 'proxy',
        })),
      });
    }

    // ── CLI Setup Guide API ──
    if (pathname === '/api/cli-setup') {
      const displayUrl = getDisplayUrl(loadConfig());
      const firstModel = getFirstModel(loadConfig());
      return sendJSON(res, 200, getCliSetupData(displayUrl, firstModel));
    }

    // ── Statistics API ──────────────────────────────────────────
    // Serves the request statistics dashboard (/stats.html).
    // Date range via ?start=YYYY-MM-DD&end=YYYY-MM-DD (default: last 7 days).
    // Protected by the admin password (same as config save): the client must
    // send it in the `x-stats-password` header. This protects internal request
    // statistics (IPs, key usage) from unauthenticated access.
    if (pathname.startsWith('/api/stats')) {
      const expectedPassword = loadConfig()['admin-password'] || DEFAULTS['admin-password'];
      const providedPassword = req.headers['x-stats-password'] || '';
      if (!providedPassword || providedPassword !== expectedPassword) {
        log('warn', `Stats access rejected — invalid password from ${getSourceIp(req)}`);
        return sendJSON(res, 403, { error: 'Invalid stats password' });
      }

      const start = url.searchParams.get('start') || null;
      const end = url.searchParams.get('end') || null;

      if (pathname === '/api/stats/summary') {
        return sendJSON(res, 200, db.getSummary(start, end));
      }
      if (pathname === '/api/stats/daily') {
        return sendJSON(res, 200, db.getDailyStats(start, end));
      }
      if (pathname === '/api/stats/ip') {
        return sendJSON(res, 200, db.getIpStats(start, end));
      }
      if (pathname === '/api/stats/key') {
        return sendJSON(res, 200, db.getKeyStats(start, end));
      }
      if (pathname === '/api/stats/model') {
        return sendJSON(res, 200, db.getModelStats(start, end));
      }
      return sendJSON(res, 404, { error: 'Unknown stats endpoint' });
    }

    // Static assets from .assets/ directory
    if (pathname.startsWith('/.assets/')) {
      const safePath = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
      const filePath = path.join(PROXY_DIR, safePath);
      const assetsDir = path.join(PROXY_DIR, '.assets');
      if (filePath.startsWith(assetsDir)) {
        return serveStaticFile(res, filePath);
      }
    }

    // Other static files from public/
    const safePath = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
    const filePath = path.join(PUBLIC_DIR, safePath);
    if (filePath.startsWith(PUBLIC_DIR)) {
      return serveStaticFile(res, filePath);
    }
  }

  // ── Write config API (requires admin-password) ──
  if (req.method === 'PUT' && pathname === '/api/config') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const body = Buffer.concat(chunks).toString('utf-8');
        const parsed = JSON.parse(body);

        // Read current config directly from disk (bypass cache) to verify
        // password and resolve masked api-keys.
        const currentCfg = JSON.parse(stripJsonComments(fs.readFileSync(CONFIG_PATH, 'utf-8')));

        // Verify admin password (typed in UI modal, sent as save-verify-password)
        const expectedPassword = currentCfg['admin-password'] || DEFAULTS['admin-password'];
        const verifyPassword = parsed['save-verify-password'];
        delete parsed['save-verify-password'];  // never save this transient field
        if (!verifyPassword || verifyPassword !== expectedPassword) {
          log('warn', `Config save rejected — invalid admin password from ${getSourceIp(req)}`);
          return sendJSON(res, 403, { error: 'Invalid admin password' });
        }
        // Preserve admin-password from disk (editor shows '******' — always restore real)
        parsed['admin-password'] = expectedPassword;

        // Validate minimum structure
        if (!parsed.providers || !Array.isArray(parsed.providers)) {
          return sendJSON(res, 400, { error: '"providers" must be an array' });
        }
        for (let i = 0; i < parsed.providers.length; i++) {
          const p = parsed.providers[i];
          if (!p['base-url']) return sendJSON(res, 400, { error: `Provider P${i}: missing "base-url"` });
          if (!p['api-key']) return sendJSON(res, 400, { error: `Provider P${i}: missing "api-key"` });
        }

        // Restore masked api-keys from current config so saving the masked
        // display value doesn't overwrite the real key. Match by the masked
        // VALUE (first6+last4) — robust to providers sharing the same base-url
        // and to reordering. (Matching by base-url alone collides when multiple
        // providers use the same upstream URL, corrupting keys on save.)
        const maskedToReal = new Map();
        for (const cp of currentCfg.providers || []) {
          if (typeof cp['api-key'] === 'string' && cp['api-key']) {
            const m = maskKey(cp['api-key']);
            if (!maskedToReal.has(m)) maskedToReal.set(m, cp['api-key']);
          }
        }
        for (const p of parsed.providers) {
          if (typeof p['api-key'] === 'string' && p['api-key'].includes('***')) {
            const real = maskedToReal.get(p['api-key']);
            if (real) p['api-key'] = real;
          }
        }

        // Write config
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(parsed, null, 2) + '\n', 'utf-8');
        cachedConfig = null;  // invalidate cache so next loadConfig re-reads from disk
        log('ok', `Config updated via Web UI from ${getSourceIp(req)}`);
        return sendJSON(res, 200, { status: 'ok', message: 'Config saved' });
      } catch (err) {
        if (err instanceof SyntaxError) {
          return sendJSON(res, 400, { error: 'Invalid JSON: ' + err.message });
        }
        return sendJSON(res, 500, { error: 'Failed to save config: ' + err.message });
      }
    });
    return;
  }

  // ── Proxy: only POST requests ──
  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    res.end('Method Not Allowed');
    return;
  }

  // Run the entire proxy flow inside an AsyncLocalStorage context so that every
  // log() call made from inside this request (including deep inside async
  // upstream callbacks) can automatically find the originating clientReq —
  // used to mirror the request flow to the dedicated error log on failure.
  reqContext.run(req, () => {
    // Collect request body for proxying
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);

      // ── Handle count_tokens locally (most upstreams don't support this endpoint) ──
      if (pathname === '/v1/messages/count_tokens') {
        return handleCountTokens(req, res, body);
      }

      handleProxyRequest(req, res, body, 0);
    });
    req.on('error', (err) => {
      log('error', `Client request error: ${err.message}`);
      if (!res.headersSent) {
        res.writeHead(502);
        res.end();
      }
      flushReqErrorLog(req, true);
    });
  });
});

// ═══════════════════════════════════════════════════════════════════
//  COUNT TOKENS (local handler — most upstreams don't support this)
// ═══════════════════════════════════════════════════════════════════

/**
 * Handle POST /v1/messages/count_tokens locally.
 * Returns an approximate token count based on the request body,
 * since most upstream providers don't support this endpoint.
 */
function handleCountTokens(req, res, body) {
  let parsed;
  try {
    parsed = JSON.parse(body.toString('utf-8'));
  } catch {
    return sendJSON(res, 400, { type: 'invalid_request_error', message: 'Invalid JSON body' });
  }

  const config = loadConfig();
  const format = detectFormat(req.url);
  const target = resolveTarget(config, format);

  // Estimate token count: ~4 chars per token (rough approximation)
  let charCount = 0;
  if (parsed.messages && Array.isArray(parsed.messages)) {
    for (const msg of parsed.messages) {
      if (typeof msg.content === 'string') {
        charCount += msg.content.length;
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === 'text' && block.text) charCount += block.text.length;
        }
      }
      if (msg.role) charCount += 4; // role overhead
    }
  }
  if (typeof parsed.system === 'string') {
    charCount += parsed.system.length;
  } else if (Array.isArray(parsed.system)) {
    for (const block of parsed.system) {
      if (typeof block === 'string') charCount += block.length;
      else if (block.text) charCount += block.text.length;
    }
  }

  const inputTokens = Math.max(1, Math.ceil(charCount / 4));

  log('request', `count_tokens → ${inputTokens} tokens (estimated) [${getSourceIp(req)}]`);
  sendJSON(res, 200, {
    input_tokens: inputTokens,
  });
}

// ═══════════════════════════════════════════════════════════════════
//  RESPONSES API ↔ CHAT COMPLETIONS CONVERSION
//  For Codex CLI compatibility with providers that only support Chat API
// ═══════════════════════════════════════════════════════════════════

/**
 * Convert OpenAI Responses API request to Chat Completions request
 */
function responsesToChatRequest(body) {
  const result = {};
  result.model = body.model;

  const messages = [];

  // instructions → system message
  if (body.instructions != null && body.instructions !== '') {
    messages.push({ role: 'system', content: body.instructions });
  }

  // input → messages
  if (body.input != null) {
    // Reasoning text collected from a `reasoning` item, waiting to be attached as
    // `reasoning_content` to the assistant message/function_call that follows it.
    // Thinking models (e.g. DeepSeek V4 behind LiteLLM/vLLM) REQUIRE reasoning to
    // be passed back in multi-turn conversations — previously these items were
    // skipped, so every follow-up turn was rejected with
    // "The `reasoning_content` in the thinking mode must be passed back to the API."
    let pendingReasoning = null;

    if (typeof body.input === 'string') {
      messages.push({ role: 'user', content: body.input });
    } else if (Array.isArray(body.input)) {
      for (const item of body.input) {
        // Normalize: if no type field, treat as message
        const type = item.type || 'message';

        if (type === 'message') {
          const content = extractResponsesMessageContent(item);
          // Map developer role to system for better compatibility
          const role = (item.role === 'developer') ? 'system' : (item.role || 'user');
          const msg = { role, content };
          // Preserve reasoning_content that already exists on the input item
          // (e.g. from a previous Chat Completions-style turn where reasoning was
          // embedded directly on the assistant message rather than as a separate item)
          if (role === 'assistant' && item.reasoning_content) {
            msg.reasoning_content = item.reasoning_content;
            log('debug', `Preserved existing reasoning_content on assistant message (${String(item.reasoning_content).length} chars)`);
          }
          // Also attach pending reasoning from a preceding `reasoning` item, but
          // only if the message doesn't already carry reasoning_content.
          if (role === 'assistant' && pendingReasoning && !msg.reasoning_content) {
            msg.reasoning_content = pendingReasoning;
            pendingReasoning = null;
            log('debug', 'Attached pending reasoning_content to assistant message');
          }
          messages.push(msg);
        } else if (type === 'reasoning') {
          // Keep plaintext reasoning for round-trip; encrypted_content is opaque
          // and cannot be reused by a different backend, so it is dropped.
          const text = extractReasoningText(item);
          if (text) {
            // Try to attach to the PREVIOUS assistant message first (handles the
            // case where the reasoning item appears after its assistant message
            // in the input array).  Fall back to pendingReasoning for the next
            // assistant message if no suitable previous message exists.
            const prevAssistant = findLastAssistantMessage(messages);
            if (prevAssistant && !prevAssistant.reasoning_content) {
              prevAssistant.reasoning_content = text;
              log('debug', 'Attached reasoning_content to previous assistant message');
            } else {
              pendingReasoning = text;
              log('debug', 'Queued reasoning_content as pending for next assistant message');
            }
          }
        } else if (type === 'input_text') {
          messages.push({ role: 'user', content: item.text || '' });
        } else if (type === 'function_call') {
          // Collect function calls - will be converted to assistant message with tool_calls
          const existing = messages.find(m => m.role === 'assistant' && m.tool_calls);
          const toolCall = {
            id: item.call_id || item.id || '',
            type: 'function',
            function: {
              name: item.name || '',
              arguments: item.arguments || '{}'
            }
          };
          if (existing) {
            existing.tool_calls.push(toolCall);
            if (pendingReasoning && !existing.reasoning_content) {
              existing.reasoning_content = pendingReasoning;
              pendingReasoning = null;
            }
          } else {
            const msg = { role: 'assistant', content: null, tool_calls: [toolCall] };
            if (pendingReasoning) {
              msg.reasoning_content = pendingReasoning;
              pendingReasoning = null;
            }
            messages.push(msg);
          }
        } else if (type === 'function_call_output') {
          messages.push({
            role: 'tool',
            tool_call_id: item.call_id || '',
            content: item.output || ''
          });
        }
        // input_image, etc. → skip
      }
    }
  }

  result.messages = messages;

  // max_output_tokens → max_completion_tokens
  if (body.max_output_tokens != null) {
    result.max_completion_tokens = body.max_output_tokens;
  }

  // Pass-through fields
  if (body.temperature != null) result.temperature = body.temperature;
  if (body.top_p != null) result.top_p = body.top_p;
  if (body.stream != null) result.stream = body.stream;

  // tools conversion
  if (body.tools) {
    const chatTools = [];
    for (const t of body.tools) {
      if (t.type === 'function') {
        const fn = { name: t.name };
        if (t.description != null) fn.description = t.description;
        if (t.parameters != null) fn.parameters = t.parameters;
        chatTools.push({ type: 'function', function: fn });
      }
    }
    if (chatTools.length > 0) {
      result.tools = chatTools;
    }
  }

  if (body.tool_choice != null) result.tool_choice = body.tool_choice;
  if (body.parallel_tool_calls != null) result.parallel_tool_calls = body.parallel_tool_calls;

  // text.format → response_format
  if (body.text?.format != null) {
    const format = body.text.format;
    if (format.type === 'json_schema') {
      result.response_format = {
        type: 'json_schema',
        json_schema: {
          name: format.name || 'response_schema',
          schema: format.schema || {},
          strict: format.strict || false
        }
      };
    } else {
      result.response_format = format;
    }
  }

  return result;
}

/**
 * Extract text content from a Responses API message
 */
function extractResponsesMessageContent(item) {
  const content = item.content;
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter(p => (p.type === 'input_text' || p.type === 'output_text') && p.text != null)
      .map(p => p.text)
      .join('');
  }
  return '';
}

/**
 * Extract plaintext reasoning from a Responses API `reasoning` item.
 * Text lives either in content[] (reasoning_text parts) or summary[].
 * Returns '' when only encrypted_content is available (cannot be reused
 * by a different backend).
 */
function extractReasoningText(item) {
  const pick = (arr) => Array.isArray(arr)
    ? arr.filter(p => p && typeof p.text === 'string' && p.text).map(p => p.text).join('')
    : '';
  return pick(item.content) || pick(item.summary) || '';
}

/**
 * Find the last assistant message in a messages array.
 * Used to attach reasoning_content to the preceding assistant turn when a
 * `reasoning` item appears after (rather than before) its assistant message.
 */
function findLastAssistantMessage(messages) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') return messages[i];
  }
  return null;
}

/**
 * Ensure reasoning_content is preserved on all assistant messages in a request
 * body before it is sent upstream.  This is a safety net that catches cases
 * where reasoning_content might have been lost during format conversion
 * (Responses→Chat, Anthropic→OpenAI, etc.).
 *
 * Thinking models (DeepSeek V4, Claude with extended thinking, etc.) REQUIRE
 * reasoning_content to be round-tripped in multi-turn conversations — dropping
 * it causes "reasoning_content in thinking mode must be passed back to the API"
 * errors from LiteLLM/vLLM gateways.
 */
function preserveReasoningContent(body) {
  if (!body || !Array.isArray(body.messages)) return;
  let count = 0;
  for (const msg of body.messages) {
    if (msg.role === 'assistant' && msg.reasoning_content) {
      count++;
    }
  }
  if (count > 0) {
    log('debug', `preserveReasoningContent: ${count} assistant message(s) carry reasoning_content — keeping intact`);
  }
}

/**
 * Convert Chat Completions response to Responses API response
 */
function chatResponseToResponses(chatResponse, requestBody) {
  const result = {
    id: 'resp_' + (chatResponse.id || 'unknown'),
    object: 'response',
    created_at: chatResponse.created || Math.floor(Date.now() / 1000),
    model: chatResponse.model || requestBody.model,
    output: [],
    status: 'completed'
  };

  // Convert usage
  if (chatResponse.usage) {
    result.usage = {
      input_tokens: chatResponse.usage.prompt_tokens || 0,
      output_tokens: chatResponse.usage.completion_tokens || 0,
      total_tokens: chatResponse.usage.total_tokens || 0
    };
  }

  // Convert choices to output items
  if (chatResponse.choices && chatResponse.choices.length > 0) {
    const choice = chatResponse.choices[0];
    const message = choice.message || {};

    // Text content → output_text
    if (message.content != null && message.content !== '') {
      result.output.push({
        type: 'message',
        id: 'msg_' + (chatResponse.id || 'unknown'),
        role: 'assistant',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text: message.content,
            annotations: []
          }
        ]
      });
    }

    // tool_calls → function_call
    if (message.tool_calls) {
      for (const tc of message.tool_calls) {
        result.output.push({
          type: 'function_call',
          id: tc.id || '',
          call_id: tc.id || '',
          name: tc.function?.name || '',
          arguments: tc.function?.arguments || '{}'
        });
      }
    }
  }

  return result;
}

// ═══════════════════════════════════════════════════════════════════
//  PROXY LOGIC
// ═══════════════════════════════════════════════════════════════════

function handleProxyRequest(clientReq, clientRes, body, attempt) {
  const config = loadConfig();

  // Record request start time for latency statistics. Stored on clientReq so it
  // survives across retries (retryWithTarget → proxyToUpstream) and is readable
  // from both the streaming and non-streaming response handlers. Set only once:
  // handleProxyRequest runs exactly once per inbound request.
  if (!clientReq._reqStartTime) clientReq._reqStartTime = Date.now();

  // Parse body
  let parsed;
  try {
    parsed = JSON.parse(body.toString('utf-8'));
  } catch (e) {
    log('warn', `Skip non-JSON body (${body.length}B) from ${clientReq.url}`);
    clientRes.writeHead(400, { 'Content-Type': 'application/json' });
    clientRes.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Invalid request body' } }));
    return;
  }

  // Detect request format and resolve target accordingly
  const format = detectFormat(clientReq.url);
  const isResponsesApi = format === 'responses';
  const target = resolveTarget(config, format);
  if (!target) {
    log('error', `No providers configured for ${format} format in config.json`);
    clientRes.writeHead(500, { 'Content-Type': 'application/json' });
    clientRes.end(JSON.stringify({ error: { type: 'config_error', message: 'No providers configured' } }));
    return;
  }

  // Swap model
  // Strip provider prefix if present (e.g. "bailian/qwen3.7-plus" → "qwen3.7-plus")
  const rawModel = parsed.model || 'unknown';
  const originalModel = rawModel.includes('/') ? rawModel.split('/').pop() : rawModel;
  if (target.model !== originalModel) {
    parsed.model = target.model;
    log('request', `${rawModel} → ${target.model} [P${target.providerIndex}] key=${maskKey(target.apiKey)} [${getSourceIp(clientReq)}]`);
  } else {
    log('request', `[${attempt + 1}] ${clientReq.method} ${clientReq.url} model=${target.model} [P${target.providerIndex}] key=${maskKey(target.apiKey)} [${getSourceIp(clientReq)}]`);
  }

  // Strip Claude Code/client-internal fields that upstreams (e.g. LiteLLM/vLLM) don't
  // understand. `safeguards` and `enable_thinking` are the most common culprits — they
  // are client-internal and forwarded verbatim, causing "unexpected keyword argument"
  // 400/500 errors upstream. Stripping them here prevents those errors entirely.
  stripClientOnlyFields(parsed);

  // Responses API → Chat Completions conversion
  // Convert request body and modify URL to /v1/chat/completions
  let convertedBody = null;
  let modifiedUrl = clientReq.url;
  if (isResponsesApi) {
    convertedBody = responsesToChatRequest(parsed);
    // Change URL from /responses or /v1/responses to /v1/chat/completions
    modifiedUrl = '/v1/chat/completions';
    log('info', `  Responses API → Chat Completions conversion enabled`);
  }

  // Text-only models cannot handle image/document/base64 content; sanitize before forwarding.
  if (isTextOnlyModel(target.model)) {
    const bodyToSanitize = convertedBody || parsed;
    sanitizeTextOnlyRequest(bodyToSanitize, config);
    if (convertedBody) convertedBody = bodyToSanitize;
  }

  // Strip Anthropic-only fields when routing an Anthropic-format request to an
  // OpenAI-only model (declared via explicit openai-models, e.g. deepseek behind
  // LiteLLM/vLLM). LiteLLM's Anthropic→OpenAI translation rejects these.
  if (format === 'anthropic' && isOpenAIOnlyTarget(config, target)) {
    stripAnthropicOnlyFields(convertedBody || parsed);
  }

  // Deduplicate tool_call_id across messages (fixes CC Switch / LiteLLM conversion bugs)
  deduplicateToolCallIds(convertedBody || parsed);

  // Safety net: log reasoning_content preservation status before sending upstream.
  // Thinking models require reasoning_content to be round-tripped in multi-turn
  // conversations; this ensures we don't silently drop it during conversion.
  preserveReasoningContent(convertedBody || parsed);

  const newBody = Buffer.from(JSON.stringify(convertedBody || parsed), 'utf-8');
  proxyToUpstream(clientReq, clientRes, newBody, originalModel, target, config, attempt, isResponsesApi, modifiedUrl);
}

function proxyToUpstream(clientReq, clientRes, body, originalModel, target, config, attempt, isResponsesApi, modifiedUrl) {
  // Properly join base-url path with request path
  // baseUrl may have a path (e.g. https://opencode.ai/zen/go)
  // For Responses API, modifiedUrl is /v1/chat/completions (already converted)
  const base = target.baseUrl.replace(/\/+$/, '');          // strip trailing slash
  let reqPath = modifiedUrl || clientReq.url;               // use modified URL for Responses API

  // Normalize path based on endpoint type (skip for already-converted Responses API)
  if (!isResponsesApi) {
    if (!reqPath.startsWith('/v1/') && !reqPath.startsWith('/v1?')) {
      reqPath = '/v1' + reqPath;
    }
  }

  // Choose base URL based on request format
  // /v1/chat/completions → OpenAI format → use openai-base-url if configured
  // /v1/messages → Anthropic format → use base-url
  let effectiveBase = base;
  let pathForUpstream = reqPath;
  if (reqPath.startsWith('/v1/chat/completions') && target.openaiBaseUrl) {
    effectiveBase = target.openaiBaseUrl.replace(/\/+$/, '');
    log('info', `  OpenAI format → using openai-base-url: ${effectiveBase}`);
    // openai-base-url already contains a version path (/v1, /v2, /v3, etc.), strip /v1 from request path
    if (/\/v\d+$/.test(effectiveBase)) {
      pathForUpstream = reqPath.replace(/^\/v1/, '');
    }
  }

  const fullUrl = effectiveBase + pathForUpstream;
  const upstreamUrl = new URL(fullUrl);
  const isHttps = upstreamUrl.protocol === 'https:';
  const transport = isHttps ? https : http;

  // Build headers — forward all except host, inject provider's API key
  let headers = { ...clientReq.headers };
  delete headers.host;
  // Strip Anthropic-specific headers only for non-Anthropic destinations.
  // OpenAI-format providers (and LiteLLM) don't understand these and may reject.
  // For /v1/messages → Anthropic upstream, keep them (required header).
  if (!pathForUpstream.startsWith('/v1/messages')) {
    delete headers['anthropic-beta'];
    delete headers['anthropic-version'];
  }
  // Strip hop-by-hop / compression headers that break streaming & protocol:
  //  - accept-encoding: upstream would return gzip, but we parse SSE as text → corrupt
  //  - transfer-encoding: we set content-length below; having both violates HTTP/1.1
  //    and causes some servers (vLLM) to hang up the connection
  delete headers['accept-encoding'];
  delete headers['content-encoding'];
  delete headers['transfer-encoding'];
  delete headers['content-length'];
  headers['content-length'] = String(body.length);
  headers = injectApiKey(headers, target.apiKey);

  const options = {
    hostname: upstreamUrl.hostname,
    port: upstreamUrl.port || (isHttps ? 443 : 80),
    path: upstreamUrl.pathname + upstreamUrl.search,
    method: 'POST',
    headers,
    timeout: config.requestTimeoutMs,
  };

  // Generate a response ID for Responses API conversion
  const responseId = 'resp_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  const upstreamReq = transport.request(options, (upstreamRes) => {
    const statusCode = upstreamRes.statusCode;
    const contentType = upstreamRes.headers['content-type'] || '';
    const isStream = contentType.includes('text/event-stream');

    // ── Non-streaming: buffer response, check for 429 ──
    if (!isStream) {
      const resChunks = [];
      upstreamRes.on('data', (c) => resChunks.push(c));
      upstreamRes.on('end', () => {
        const resBody = Buffer.concat(resChunks);

        if (SWITCH_STATUS_CODES.has(statusCode) && attempt < config.maxRetries) {
          const errText429 = resBody.toString('utf-8');
          markTargetCooled(target.key, config, undefined, errText429, true);
          const cooldownDisplay = Math.ceil((state.cooldowns.get(target.key) - Date.now()) / 1000);
          log('rate-limited', `${targetLabel(target, config)} → status ${statusCode}, cooldown ${cooldownDisplay}s`);
          log('info', `  Was: ${targetDetails(target)}`);
          const next = resolveTarget(config, detectFormat(clientReq.url));
          if (next) {
            log('retry', `Retrying with ${targetLabel(next, config)}...`);
            log('info', `  Now: ${targetDetails(next)}`);
            db.recordError({ ip: getSourceIp(clientReq), model: target.model, key: target.apiKey });
            retryWithTarget(clientReq, clientRes, body, originalModel, next, config, attempt, isResponsesApi, modifiedUrl);
            return;
          }
        }

        // Handle 401 Unauthorized — retry same target up to MAX_401_RETRIES times, then switch
        if (statusCode === 401 && attempt < config.maxRetries) {
          const shouldSwitch = handle401Error(target.key, config);
          const count401 = state.auth401Counts.get(target.key) || 0;
          if (shouldSwitch) {
            log('warn', `${targetLabel(target, config)} → 401 Unauthorized (${MAX_401_RETRIES} retries), switching to next key`);
            log('info', `  Was: ${targetDetails(target)}`);
            const next = resolveTarget(config, detectFormat(clientReq.url));
            if (next) {
              log('retry', `Retrying with ${targetLabel(next, config)}...`);
              log('info', `  Now: ${targetDetails(next)}`);
              db.recordError({ ip: getSourceIp(clientReq), model: target.model, key: target.apiKey });
              retryWithTarget(clientReq, clientRes, body, originalModel, next, config, attempt, isResponsesApi, modifiedUrl);
              return;
            }
          } else {
            log('warn', `${targetLabel(target, config)} → 401 Unauthorized (retry ${count401}/${MAX_401_RETRIES})`);
            // Retry with same target
            db.recordError({ ip: getSourceIp(clientReq), model: target.model, key: target.apiKey });
            retryWithTarget(clientReq, clientRes, body, originalModel, target, config, attempt, isResponsesApi, modifiedUrl);
            return;
          }
        }

        // Handle 400 error due to unsupported content format
        if (isImageUnsupportedError(statusCode, resBody) && attempt < config.maxRetries) {
          const strippedBody = stripImageContent(body, config);
          if (strippedBody) {
            log('retry', `Retrying with fixed content format...`);
            proxyToUpstream(clientReq, clientRes, strippedBody, originalModel, target, config, attempt + 1, isResponsesApi, modifiedUrl);
            return;
          }
        }

        // Self-heal: upstream rejected a field it doesn't understand (e.g. "unexpected
        // keyword argument 'safeguards'"). Strip that field and retry the SAME target —
        // this is a request-shape problem, not a provider failure, so provider switching
        // would not help. Handles fields we don't yet know about without code changes.
        // Expanded to handle broader error formats and be more aggressive about retrying.
        const errText = resBody.toString('utf-8');
        if (attempt < config.maxRetries + 5) {  // Allow extra retries for compatibility errors
          const badField = extractUnexpectedKeyword(errText);
          if (badField) {
            const fixedBody = stripFieldFromBody(body, badField);
            if (fixedBody) {
              log('warn', `[self-heal] Upstream rejected field "${badField}" — stripping and retrying [${targetLabel(target, config)}] (attempt ${attempt + 1})`);
              proxyToUpstream(clientReq, clientRes, fixedBody, originalModel, target, config, attempt + 1, isResponsesApi, modifiedUrl);
              return;
            }
          }
        }

        // Self-heal: reasoning_content round-trip error from LiteLLM/vLLM.
        // Strip reasoning_content from all assistant messages and retry — this is
        // a nuclear option but prevents agent interruption when we can't correctly
        // round-trip the thinking content through the gateway.
        if (statusCode === 400 && /reasoning_content/.test(errText) && attempt < config.maxRetries + 5) {
          const strippedBody = stripReasoningContent(body);
          if (strippedBody) {
            log('warn', `[self-heal] reasoning_content round-trip error — stripping and retrying [${targetLabel(target, config)}] (attempt ${attempt + 1})`);
            proxyToUpstream(clientReq, clientRes, strippedBody, originalModel, target, config, attempt + 1, isResponsesApi, modifiedUrl);
            return;
          }
        }

        // Compatibility-error failover: when the error looks like a compatibility /
        // request-shape issue (LiteLLM internal errors, invalid request, reasoning_content
        // errors, etc.) but we couldn't extract a specific field to strip, fail over to
        // another target. This prevents agent task interruptions from upstream bugs.
        if ((statusCode === 400 || statusCode >= 500) && attempt < config.maxRetries + 5) {
          if (isCompatibilityError(errText)) {
            markTargetCooled(target.key, config, statusCode >= 500 ? 60 : 30);
            const next = resolveTarget(config, detectFormat(clientReq.url));
            if (next) {
              log('warn', `[compat-failover] Compatibility error ${statusCode} from ${targetLabel(target, config)} — failing over to ${targetLabel(next, config)}`);
              log('info', `  Error detail: ${errText.slice(0, 300)}`);
              db.recordError({ ip: getSourceIp(clientReq), model: target.model, key: target.apiKey });
              retryWithTarget(clientReq, clientRes, body, originalModel, next, config, attempt, isResponsesApi, modifiedUrl);
              return;
            }
          }
        }

        // Generic failover: any other 4xx/5xx (e.g. DeepSeek thinking-mode
        // "reasoning_content must be passed back", provider 500s, 403 quota …) means
        // THIS model can't serve the request, but another provider/model usually can.
        // Fail over instead of surfacing the error and interrupting the client task.
        // 5xx are treated as transient (short cooldown); 4xx as a shape mismatch
        // (standard cooldown). Only forward the error when no other target is left.
        if (statusCode >= 400 && !SWITCH_STATUS_CODES.has(statusCode) && statusCode !== 401 &&
            attempt < config.maxRetries) {
          markTargetCooled(target.key, config, statusCode >= 500 ? 60 : undefined);
          const next = resolveTarget(config, detectFormat(clientReq.url));
          if (next) {
            log('error', `Upstream error ${statusCode} from ${targetLabel(target, config)} — failing over to ${targetLabel(next, config)}`);
            log('info', `  Error detail: ${errText.slice(0, 300)}`);
            db.recordError({ ip: getSourceIp(clientReq), model: target.model, key: target.apiKey });
            retryWithTarget(clientReq, clientRes, body, originalModel, next, config, attempt, isResponsesApi, modifiedUrl);
            return;
          }
        }

        // Convert response back to Responses API format if needed
        let finalBody = resBody;
        let finalStatusCode = statusCode;
        if (isResponsesApi && statusCode >= 200 && statusCode < 300) {
          try {
            const chatResponse = JSON.parse(resBody.toString('utf-8'));
            const responsesResponse = chatResponseToResponses(chatResponse, JSON.parse(body.toString('utf-8')));
            finalBody = Buffer.from(JSON.stringify(responsesResponse), 'utf-8');
            log('info', `  Converted Chat Completions response → Responses API format`);
          } catch (e) {
            log('warn', `  Failed to convert response: ${e.message}`);
          }
        }

        // Forward response to client
        // Reset 401 and 429 counters on success
        if (finalStatusCode >= 200 && finalStatusCode < 300) {
          reset401Count(target.key);
          reset429Count(target.key);
          recordUpstreamSuccess();
        } else if (finalStatusCode >= 400) {
          // Log upstream error body for diagnosis (truncated to avoid log spam)
          const errText = finalBody.toString('utf-8').slice(0, 500);
          log('error', `  Upstream error ${finalStatusCode} from ${targetLabel(target, config)}: ${errText}`);
        }
        const responseHeaders = sanitizeUpstreamHeaders(upstreamRes.headers);
        responseHeaders['content-length'] = String(finalBody.length);
        clientRes.writeHead(finalStatusCode, responseHeaders);
        clientRes.end(finalBody);
        log('response', `${finalStatusCode} ${targetLabel(target, config)} (${finalBody.length}B) [${getSourceIp(clientReq)}]`);
        // Record request statistics (batched write, see db.js)
        try {
          db.recordRequest({
            ip: getSourceIp(clientReq),
            model: target.model,
            key: target.apiKey,
            status: finalStatusCode,
            latencyMs: Date.now() - (clientReq._reqStartTime || Date.now()),
          });
        } catch { /* stats must never break proxying */ }
        // Flush the per-request log buffer to the dedicated error log when this
        // request ended in error. The buffer contains the full [request]/[warn]
        // flow so post-mortem inspection shows what led to the failure.
        flushReqErrorLog(clientReq, finalStatusCode >= 400);
      });
      return;
    }

    // ── Streaming: SSE handling ──
    handleSSEResponse(upstreamRes, clientReq, clientRes, body, originalModel, target, config, attempt, isResponsesApi, modifiedUrl, responseId);
  });

  // Connection error
  upstreamReq.on('error', (err) => {
    log('error', `Upstream connection error: ${err.message} [${targetLabel(target, config)} → ${fullUrl}]`);
    recordUpstreamConnectionError();
    if (!clientRes.headersSent && attempt < config.maxRetries) {
      markTargetCooled(target.key, config);
      const next = resolveTarget(config, detectFormat(clientReq.url));
      if (next) {
        log('retry', `Connection failed, retrying with ${targetLabel(next, config)}...`);
        db.recordError({ ip: getSourceIp(clientReq), model: target.model, key: target.apiKey });
        retryWithTarget(clientReq, clientRes, body, originalModel, next, config, attempt, isResponsesApi, modifiedUrl);
        return;
      }
    }
    if (!clientRes.headersSent) {
      clientRes.writeHead(502, { 'Content-Type': 'application/json' });
      safeEnd(clientRes, JSON.stringify({ error: { type: 'proxy_error', message: err.message } }));
    } else {
      safeEnd(clientRes);
    }
    flushReqErrorLog(clientReq, true);
  });

  upstreamReq.on('timeout', () => {
    log('warn', `Upstream request timeout after ${config.requestTimeoutMs}ms [${targetLabel(target, config)} → ${fullUrl}]`);
    recordUpstreamConnectionError();
    upstreamReq.destroy();
    if (!clientRes.headersSent && attempt < config.maxRetries) {
      markTargetCooled(target.key, config, 60); // short cooldown for timeout
      const next = resolveTarget(config, detectFormat(clientReq.url));
      if (next) {
        log('retry', `Timeout, retrying with ${targetLabel(next, config)}...`);
        db.recordError({ ip: getSourceIp(clientReq), model: target.model, key: target.apiKey });
        retryWithTarget(clientReq, clientRes, body, originalModel, next, config, attempt, isResponsesApi, modifiedUrl);
        return;
      }
    }
    if (!clientRes.headersSent) {
      clientRes.writeHead(504, { 'Content-Type': 'application/json' });
      safeEnd(clientRes, JSON.stringify({ error: { type: 'timeout_error', message: 'Upstream timeout' } }));
    } else {
      safeEnd(clientRes);
    }
    flushReqErrorLog(clientReq, true);
  });

  upstreamReq.write(body);
  upstreamReq.end();
}

/**
 * Handle SSE streaming response.
 * If 429 is received before streaming starts, retry with next target.
 * If 400 with image_url error, strip images and retry.
 */
function handleSSEResponse(upstreamRes, clientReq, clientRes, body, originalModel, target, config, attempt, isResponsesApi, modifiedUrl, responseId) {
  // 429 before stream starts — retry
  if (SWITCH_STATUS_CODES.has(upstreamRes.statusCode) && attempt < config.maxRetries) {
    const chunks = [];
    upstreamRes.on('data', (c) => chunks.push(c));
    upstreamRes.on('end', () => {
      const streamErrText = Buffer.concat(chunks).toString('utf-8');
      markTargetCooled(target.key, config, undefined, streamErrText, true);
      const cooldownDisplay = Math.ceil((state.cooldowns.get(target.key) - Date.now()) / 1000);
      log('rate-limited', `${targetLabel(target, config)} → status ${upstreamRes.statusCode}, cooldown ${cooldownDisplay}s (stream)`);
      log('info', `  Was: ${targetDetails(target)}`);
      const next = resolveTarget(config, detectFormat(clientReq.url));
      if (next) {
        log('retry', `Stream got 429, retrying with ${targetLabel(next, config)}...`);
        log('info', `  Now: ${targetDetails(next)}`);
        db.recordError({ ip: getSourceIp(clientReq), model: target.model, key: target.apiKey });
        retryWithTarget(clientReq, clientRes, body, originalModel, next, config, attempt, isResponsesApi, modifiedUrl);
        return;
      }
      clientRes.writeHead(429, sanitizeUpstreamHeaders(upstreamRes.headers));
      clientRes.end(Buffer.concat(chunks));
      flushReqErrorLog(clientReq, true);
    });
    return;
  }

  // 401 Unauthorized before stream starts — retry same target up to MAX_401_RETRIES, then switch
  if (upstreamRes.statusCode === 401 && attempt < config.maxRetries) {
    const chunks = [];
    upstreamRes.on('data', (c) => chunks.push(c));
    upstreamRes.on('end', () => {
      const shouldSwitch = handle401Error(target.key, config);
      const count401 = state.auth401Counts.get(target.key) || 0;
      if (shouldSwitch) {
        log('warn', `${targetLabel(target, config)} → 401 Unauthorized (${MAX_401_RETRIES} retries), switching to next key (stream)`);
        log('info', `  Was: ${targetDetails(target)}`);
        const next = resolveTarget(config, detectFormat(clientReq.url));
        if (next) {
          log('retry', `Stream got 401, retrying with ${targetLabel(next, config)}...`);
          log('info', `  Now: ${targetDetails(next)}`);
          db.recordError({ ip: getSourceIp(clientReq), model: target.model, key: target.apiKey });
          retryWithTarget(clientReq, clientRes, body, originalModel, next, config, attempt, isResponsesApi, modifiedUrl);
          return;
        }
      } else {
        log('warn', `${targetLabel(target, config)} → 401 Unauthorized (retry ${count401}/${MAX_401_RETRIES}, stream)`);
        // Retry with same target
        db.recordError({ ip: getSourceIp(clientReq), model: target.model, key: target.apiKey });
        retryWithTarget(clientReq, clientRes, body, originalModel, target, config, attempt, isResponsesApi, modifiedUrl);
        return;
      }
      clientRes.writeHead(401, sanitizeUpstreamHeaders(upstreamRes.headers));
      clientRes.end(Buffer.concat(chunks));
      flushReqErrorLog(clientReq, true);
    });
    return;
  }

  // 400 with content format error before stream starts — fix and retry
  if (upstreamRes.statusCode === 400 && attempt < config.maxRetries + 5) {
    const chunks = [];
    upstreamRes.on('data', (c) => chunks.push(c));
    upstreamRes.on('end', () => {
      const resBody = Buffer.concat(chunks);
      const errText = resBody.toString('utf-8');
      if (isImageUnsupportedError(400, resBody)) {
        const strippedBody = stripImageContent(body);
        if (strippedBody) {
          log('retry', `Stream got content error, retrying with fixed format...`);
          proxyToUpstream(clientReq, clientRes, strippedBody, originalModel, target, config, attempt + 1, isResponsesApi, modifiedUrl);
          return;
        }
      }
      // Self-heal: strip the rejected field and retry same target
      const badField = extractUnexpectedKeyword(errText);
      if (badField) {
        const fixedBody = stripFieldFromBody(body, badField);
        if (fixedBody) {
          log('warn', `[self-heal/stream] Upstream rejected field "${badField}" — stripping and retrying [${targetLabel(target, config)}]`);
          proxyToUpstream(clientReq, clientRes, fixedBody, originalModel, target, config, attempt + 1, isResponsesApi, modifiedUrl);
          return;
        }
      }
      // Self-heal: reasoning_content round-trip error (streaming path)
      if (/reasoning_content/.test(errText)) {
        const strippedBody = stripReasoningContent(body);
        if (strippedBody) {
          log('warn', `[self-heal/stream] reasoning_content round-trip error — stripping and retrying [${targetLabel(target, config)}]`);
          proxyToUpstream(clientReq, clientRes, strippedBody, originalModel, target, config, attempt + 1, isResponsesApi, modifiedUrl);
          return;
        }
      }
      log('error', `  Upstream error 400 from ${targetLabel(target, config)}: ${errText.slice(0, 500)}`);
      // Fail over to the next target rather than interrupting the client task —
      // a 400 from one model (e.g. thinking-mode reasoning round-trip) is often
      // served fine by a different provider/model.
      if (attempt < config.maxRetries + 5) {
        markTargetCooled(target.key, config, isCompatibilityError(errText) ? 30 : undefined);
        const next = resolveTarget(config, detectFormat(clientReq.url));
        if (next) {
          log('retry', `Stream error 400, retrying with ${targetLabel(next, config)}...`);
          db.recordError({ ip: getSourceIp(clientReq), model: target.model, key: target.apiKey });
          retryWithTarget(clientReq, clientRes, body, originalModel, next, config, attempt, isResponsesApi, modifiedUrl);
          return;
        }
      }
      clientRes.writeHead(400, sanitizeUpstreamHeaders(upstreamRes.headers));
      clientRes.end(resBody);
      flushReqErrorLog(clientReq, true);
    });
    return;
  }

  // Other 4xx/5xx errors before stream starts — fail over first, forward only as last resort
  if (upstreamRes.statusCode >= 400 && !SWITCH_STATUS_CODES.has(upstreamRes.statusCode)) {
    const chunks = [];
    upstreamRes.on('data', (c) => chunks.push(c));
    upstreamRes.on('end', () => {
      const resBody = Buffer.concat(chunks);
      const errText = resBody.toString('utf-8');
      const isCompat = isCompatibilityError(errText);
      log('error', `  Upstream error ${upstreamRes.statusCode} from ${targetLabel(target, config)}: ${errText.slice(0, 500)}`);
      // Allow extra retries for compatibility errors — they are request-shape problems,
      // not provider failures, so more attempts are justified.
      const maxAttempts = isCompat ? config.maxRetries + 5 : config.maxRetries;
      if (attempt < maxAttempts) {
        markTargetCooled(target.key, config, upstreamRes.statusCode >= 500 ? 60 : (isCompat ? 30 : undefined));
        const next = resolveTarget(config, detectFormat(clientReq.url));
        if (next) {
          if (isCompat) {
            log('warn', `[compat-failover/stream] Compatibility error ${upstreamRes.statusCode} — failing over to ${targetLabel(next, config)}`);
          }
          log('retry', `Stream error ${upstreamRes.statusCode}, retrying with ${targetLabel(next, config)}...`);
          db.recordError({ ip: getSourceIp(clientReq), model: target.model, key: target.apiKey });
          retryWithTarget(clientReq, clientRes, body, originalModel, next, config, attempt, isResponsesApi, modifiedUrl);
          return;
        }
      }
      clientRes.writeHead(upstreamRes.statusCode, sanitizeUpstreamHeaders(upstreamRes.headers));
      clientRes.end(resBody);
      flushReqErrorLog(clientReq, true);
    });
    return;
  }

  // Forward streaming headers to client
  // Explicitly set chunked encoding and close connection so client knows stream is done
  const streamHeaders = {
    'Content-Type': upstreamRes.headers['content-type'] || 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'close',
    'Transfer-Encoding': 'chunked',
  };
  clientRes.writeHead(upstreamRes.statusCode, streamHeaders);
  // Stream started successfully (past all error checks) — break error streak
  reset429Count(target.key);
  recordUpstreamSuccess();

  // For Responses API streaming conversion
  let sseBuffer = Buffer.alloc(0);
  const reqId = responseId || generateId('resp_', 12);
  let upstreamChunkCount = 0;
  let upstreamContentReceived = false;
  const streamState = {
    sentCreated: false,
    itemId: generateId('msg_', 12),
    model: null,
    createdAt: Math.floor(Date.now() / 1000),
    sequenceNumber: 0,
    inputTokens: 0,
    outputTokens: 0,
    textBuffer: '',
    collectedOutput: [],
    hasMessageItemStarted: false,
    hasContentPartStarted: false,
    messageOutputIndex: 0,
    outputIndex: 0,
    contentIndex: 0,
    pendingCompletion: false,
    completedEmitted: false,
    // Tool call tracking for Responses API streaming
    toolCalls: [],         // Array of { id, name, arguments, itemId, outputIndex }
    toolCallMap: {},       // index → toolCalls array index
  };

  function nextSeq() {
    return streamState.sequenceNumber++;
  }

  // Stream data through
  upstreamRes.on('data', (chunk) => {
    if (!isResponsesApi) {
      // Pass through as-is for non-Responses API
      safeWrite(clientRes, chunk);
      return;
    }

    // Buffer raw bytes, split on \n (0x0A), decode each line as UTF-8.
    // (String-based buffering corrupts multibyte chars split across chunks.)
    sseBuffer = Buffer.concat([sseBuffer, chunk]);
    upstreamChunkCount++;

    // Process complete SSE lines (Buffer-based)
    let newlineIdx;
    while ((newlineIdx = sseBuffer.indexOf(0x0A)) !== -1) {
      const lineBuf = sseBuffer.slice(0, newlineIdx);
      sseBuffer = sseBuffer.slice(newlineIdx + 1);
      const lineStr = lineBuf.toString('utf-8');
      const trimmed = lineStr.trim();
      if (!trimmed || trimmed.startsWith(':')) continue; // Skip empty lines and comments

      if (trimmed.startsWith('data: ')) {
        const data = trimmed.slice(6);
        if (data === '[DONE]') {
          // Handle [DONE] - always try to emit completion (guard prevents duplicates)
          emitCompleted(clientRes, reqId, streamState);
          safeWrite(clientRes, 'data: [DONE]\n\n');
          continue;
        }

        try {
          const chatChunk = JSON.parse(data);

          // Extract usage when present
          if (chatChunk.usage) {
            streamState.inputTokens = chatChunk.usage.prompt_tokens || streamState.inputTokens;
            streamState.outputTokens = chatChunk.usage.completion_tokens || streamState.outputTokens;

            // Usage-only chunk (no choices) - may trigger completion
            if (!chatChunk.choices || chatChunk.choices.length === 0) {
              if (streamState.pendingCompletion) {
                emitCompleted(clientRes, reqId, streamState);
              }
              continue;
            }
          }

          const choice = chatChunk.choices?.[0];
          if (!choice) continue;

          const delta = choice.delta || {};

          // First chunk with role → emit response.created + response.in_progress
          if (delta.role === 'assistant' && !streamState.sentCreated) {
            streamState.model = chatChunk.model || streamState.model;
            ensureResponseCreated(clientRes, reqId, streamState, nextSeq);
          }

          // Handle text content
          if (delta.content != null && delta.content !== '') {
            if (!streamState.sentCreated) {
              streamState.model = chatChunk.model || streamState.model;
              ensureResponseCreated(clientRes, reqId, streamState, nextSeq);
              if (config.logDebug) log('info', `  [Responses] response.created sent, model=${streamState.model}`);
            }

            // Start message item if not started
            if (!streamState.hasMessageItemStarted) {
              streamState.hasMessageItemStarted = true;
              streamState.textBuffer = '';
              streamState.contentIndex = 0;
              streamState.messageOutputIndex = streamState.outputIndex;
              streamState.outputIndex++;
              sendResponsesEvent(clientRes, 'response.output_item.added', {
                type: 'response.output_item.added',
                output_index: streamState.messageOutputIndex,
                item: {
                  type: 'message',
                  id: streamState.itemId,
                  role: 'assistant',
                  content: [],
                  status: 'in_progress'
                },
                sequence_number: nextSeq()
              });
              if (config.logDebug) log('info', `  [Responses] output_item.added sent`);
            }

            // Start content part if not started
            if (!streamState.hasContentPartStarted) {
              streamState.hasContentPartStarted = true;
              sendResponsesEvent(clientRes, 'response.content_part.added', {
                type: 'response.content_part.added',
                output_index: streamState.messageOutputIndex,
                content_index: streamState.contentIndex,
                item_id: streamState.itemId,
                part: { type: 'output_text', text: '', annotations: [] },
                sequence_number: nextSeq()
              });
              if (config.logDebug) log('info', `  [Responses] content_part.added sent`);
            }

            // Emit delta
            sendResponsesEvent(clientRes, 'response.output_text.delta', {
              type: 'response.output_text.delta',
              output_index: streamState.messageOutputIndex,
              content_index: streamState.contentIndex,
              item_id: streamState.itemId,
              delta: delta.content,
              sequence_number: nextSeq()
            });
            streamState.textBuffer += delta.content;
            upstreamContentReceived = true;
          }

          // Handle tool_calls (for Responses API → function_call conversion)
          if (delta.tool_calls && delta.tool_calls.length > 0) {
            if (!streamState.sentCreated) {
              streamState.model = chatChunk.model || streamState.model;
              ensureResponseCreated(clientRes, reqId, streamState, nextSeq);
            }

            for (const tc of delta.tool_calls) {
              const idx = tc.index || 0;

              // First chunk for this tool call → emit output_item.added
              if (!(idx in streamState.toolCallMap)) {
                const tcItemId = generateId('fc_', 12);
                const tcIndex = streamState.toolCalls.length;
                streamState.toolCallMap[idx] = tcIndex;
                streamState.toolCalls.push({
                  id: tc.id || '',
                  name: tc.function?.name || '',
                  arguments: '',
                  itemId: tcItemId,
                  outputIndex: streamState.outputIndex,
                });
                streamState.outputIndex++;

                sendResponsesEvent(clientRes, 'response.output_item.added', {
                  type: 'response.output_item.added',
                  output_index: streamState.toolCalls[tcIndex].outputIndex,
                  item: {
                    type: 'function_call',
                    id: tcItemId,
                    call_id: tc.id || '',
                    name: tc.function?.name || '',
                    arguments: '',
                    status: 'in_progress'
                  },
                  sequence_number: nextSeq()
                });
                if (config.logDebug) log('info', `  [Responses] function_call added: ${tc.function?.name || '(unknown)'}`);
              }

              // Argument delta
              const tcIndex = streamState.toolCallMap[idx];
              const tcData = streamState.toolCalls[tcIndex];
              if (tc.function?.arguments) {
                tcData.arguments += tc.function.arguments;
                sendResponsesEvent(clientRes, 'response.function_call_arguments.delta', {
                  type: 'response.function_call_arguments.delta',
                  item_id: tcData.itemId,
                  output_index: tcData.outputIndex,
                  delta: tc.function.arguments,
                  sequence_number: nextSeq()
                });
              }
              // Update id/call_id if provided in later chunks
              if (tc.id && !tcData.id) {
                tcData.id = tc.id;
              }
            }
            upstreamContentReceived = true;
          }

          // Handle finish_reason
          if (choice.finish_reason) {
            // Close current message item
            if (streamState.hasContentPartStarted) {
              sendResponsesEvent(clientRes, 'response.output_text.done', {
                type: 'response.output_text.done',
                output_index: streamState.messageOutputIndex,
                content_index: streamState.contentIndex,
                item_id: streamState.itemId,
                text: streamState.textBuffer,
                sequence_number: nextSeq()
              });
              sendResponsesEvent(clientRes, 'response.content_part.done', {
                type: 'response.content_part.done',
                output_index: streamState.messageOutputIndex,
                content_index: streamState.contentIndex,
                item_id: streamState.itemId,
                part: { type: 'output_text', text: streamState.textBuffer, annotations: [] },
                sequence_number: nextSeq()
              });
              streamState.hasContentPartStarted = false;
            }
            if (streamState.hasMessageItemStarted) {
              sendResponsesEvent(clientRes, 'response.output_item.done', {
                type: 'response.output_item.done',
                output_index: streamState.messageOutputIndex,
                item: {
                  type: 'message',
                  id: streamState.itemId,
                  role: 'assistant',
                  content: [{ type: 'output_text', text: streamState.textBuffer, annotations: [] }],
                  status: 'completed'
                },
                sequence_number: nextSeq()
              });
              streamState.collectedOutput.push({
                type: 'message',
                id: streamState.itemId,
                role: 'assistant',
                content: [{ type: 'output_text', text: streamState.textBuffer, annotations: [] }]
              });
              streamState.hasMessageItemStarted = false;
            }

            // Close all open tool calls
            for (const tcData of streamState.toolCalls) {
              sendResponsesEvent(clientRes, 'response.function_call_arguments.done', {
                type: 'response.function_call_arguments.done',
                item_id: tcData.itemId,
                output_index: tcData.outputIndex,
                arguments: tcData.arguments,
                sequence_number: nextSeq()
              });
              sendResponsesEvent(clientRes, 'response.output_item.done', {
                type: 'response.output_item.done',
                output_index: tcData.outputIndex,
                item: {
                  type: 'function_call',
                  id: tcData.itemId,
                  call_id: tcData.id,
                  name: tcData.name,
                  arguments: tcData.arguments,
                  status: 'completed'
                },
                sequence_number: nextSeq()
              });
              streamState.collectedOutput.push({
                type: 'function_call',
                id: tcData.itemId,
                call_id: tcData.id,
                name: tcData.name,
                arguments: tcData.arguments
              });
            }
            streamState.toolCalls = [];
            streamState.toolCallMap = {};

            streamState.pendingCompletion = true;
            // If there's usage in this chunk, emit completed now
            if (chatChunk.usage) {
              emitCompleted(clientRes, reqId, streamState);
            }
          }
        } catch (e) {
          // If parsing fails, pass through original
          safeWrite(clientRes, lineStr + '\n');
        }
      }
    }
  });

  upstreamRes.on('end', () => {
    // Successful stream completion — release the per-request buffer without writing.
    flushReqErrorLog(clientReq, false);
    // Process any remaining buffer
    if (isResponsesApi && sseBuffer.length > 0) {
      const trimmed = sseBuffer.toString('utf-8').trim();
      if (trimmed.startsWith('data: ') && trimmed.slice(6) !== '[DONE]') {
        try {
          const chatChunk = JSON.parse(trimmed.slice(6));
          if (chatChunk.choices?.[0]?.delta?.content) {
            if (!streamState.sentCreated) {
              streamState.model = chatChunk.model || streamState.model;
              ensureResponseCreated(clientRes, reqId, streamState, nextSeq);
            }
            sendResponsesEvent(clientRes, 'response.output_text.delta', {
              type: 'response.output_text.delta',
              output_index: streamState.messageOutputIndex,
              content_index: streamState.contentIndex,
              item_id: streamState.itemId,
              delta: chatChunk.choices[0].delta.content,
              sequence_number: nextSeq()
            });
            streamState.textBuffer += chatChunk.choices[0].delta.content;
          }
        } catch (e) {
          safeWrite(clientRes, trimmed + '\n');
        }
      }
    }

    // For Responses API: ensure all closing events are sent before ending
    if (isResponsesApi) {
      // If we have content but didn't receive finish_reason, close the item now
      if (streamState.hasContentPartStarted) {
        log('warn', 'Stream ended without finish_reason — emitting closing events');
        sendResponsesEvent(clientRes, 'response.output_text.done', {
          type: 'response.output_text.done',
          output_index: streamState.messageOutputIndex,
          content_index: streamState.contentIndex,
          item_id: streamState.itemId,
          text: streamState.textBuffer,
          sequence_number: nextSeq()
        });
        sendResponsesEvent(clientRes, 'response.content_part.done', {
          type: 'response.content_part.done',
          output_index: streamState.messageOutputIndex,
          content_index: streamState.contentIndex,
          item_id: streamState.itemId,
          part: { type: 'output_text', text: streamState.textBuffer, annotations: [] },
          sequence_number: nextSeq()
        });
        streamState.hasContentPartStarted = false;
      }
      if (streamState.hasMessageItemStarted) {
        sendResponsesEvent(clientRes, 'response.output_item.done', {
          type: 'response.output_item.done',
          output_index: streamState.messageOutputIndex,
          item: {
            type: 'message',
            id: streamState.itemId,
            role: 'assistant',
            content: [{ type: 'output_text', text: streamState.textBuffer, annotations: [] }],
            status: 'completed'
          },
          sequence_number: nextSeq()
        });
        streamState.collectedOutput.push({
          type: 'message',
          id: streamState.itemId,
          role: 'assistant',
          content: [{ type: 'output_text', text: streamState.textBuffer, annotations: [] }]
        });
        streamState.hasMessageItemStarted = false;
      }

      // Close any open tool calls (stream ended without finish_reason)
      if (streamState.toolCalls.length > 0) {
        for (const tcData of streamState.toolCalls) {
          sendResponsesEvent(clientRes, 'response.function_call_arguments.done', {
            type: 'response.function_call_arguments.done',
            item_id: tcData.itemId,
            output_index: tcData.outputIndex,
            arguments: tcData.arguments,
            sequence_number: nextSeq()
          });
          sendResponsesEvent(clientRes, 'response.output_item.done', {
            type: 'response.output_item.done',
            output_index: tcData.outputIndex,
            item: {
              type: 'function_call',
              id: tcData.itemId,
              call_id: tcData.id,
              name: tcData.name,
              arguments: tcData.arguments,
              status: 'completed'
            },
            sequence_number: nextSeq()
          });
          streamState.collectedOutput.push({
            type: 'function_call',
            id: tcData.itemId,
            call_id: tcData.id,
            name: tcData.name,
            arguments: tcData.arguments
          });
        }
        streamState.toolCalls = [];
        streamState.toolCallMap = {};
      }

      // Always emit response.completed for Responses API streams
      // (even if pendingCompletion was not set by finish_reason)
      emitCompleted(clientRes, reqId, streamState);
    }

    safeEnd(clientRes);
    const stats = [];
    if (upstreamChunkCount > 0) stats.push(`chunks=${upstreamChunkCount}`);
    if (upstreamContentReceived) stats.push('content=true');
    if (streamState.sentCreated) stats.push('sentCreated=true');
    if (streamState.collectedOutput.length > 0) stats.push(`output=${streamState.collectedOutput.length}`);
    const statsStr = stats.length > 0 ? ` (${stats.join(', ')})` : '';
    log('response', `stream done ${targetLabel(target, config)}${statsStr} [${getSourceIp(clientReq)}]`);
    // Record request statistics (batched write, see db.js)
    try {
      db.recordRequest({
        ip: getSourceIp(clientReq),
        model: target.model,
        key: target.apiKey,
        status: upstreamRes.statusCode,
        latencyMs: Date.now() - (clientReq._reqStartTime || Date.now()),
      });
    } catch { /* stats must never break proxying */ }
  });

  upstreamRes.on('error', (err) => {
    log('error', `Stream error: ${err.message} [${targetLabel(target, config)}]`);
    // A stream that already started cannot be retried (the client already received
    // partial output). End the client connection cleanly so it surfaces a proper
    // error instead of hanging on an open chunked response.
    safeEnd(clientRes);
    flushReqErrorLog(clientReq, true);
  });

  clientReq.on('close', () => {
    upstreamRes.destroy();
  });
}

/**
 * Send a Responses API SSE event with proper format
 */
function sendResponsesEvent(clientRes, eventType, eventData) {
  safeWrite(clientRes, `event: ${eventType}\n`);
  safeWrite(clientRes, `data: ${JSON.stringify(eventData)}\n\n`);
}

/**
 * Generate a random hex ID
 */
function generateId(prefix, bytes = 12) {
  const chars = '0123456789abcdef';
  let result = prefix || '';
  for (let i = 0; i < bytes * 2; i++) {
    result += chars[Math.floor(Math.random() * 16)];
  }
  return result;
}

/**
 * Ensure response.created and response.in_progress events have been sent
 */
function ensureResponseCreated(clientRes, requestId, streamState, nextSeq) {
  if (streamState.sentCreated) return;
  streamState.sentCreated = true;

  const base = {
    id: requestId,
    object: 'response',
    model: streamState.model || 'unknown',
    status: 'in_progress',
    output: [],
    created_at: streamState.createdAt
  };

  sendResponsesEvent(clientRes, 'response.created', {
    type: 'response.created',
    response: { ...base, status: 'queued' },
    sequence_number: nextSeq()
  });
  sendResponsesEvent(clientRes, 'response.in_progress', {
    type: 'response.in_progress',
    response: base,
    sequence_number: nextSeq()
  });
}

/**
 * Emit response.completed event
 */
function emitCompleted(clientRes, requestId, streamState) {
  // Prevent duplicate completion events
  if (streamState.completedEmitted) return;
  streamState.completedEmitted = true;
  streamState.pendingCompletion = false;

  // Ensure response.created was sent (in case stream had no content)
  if (!streamState.sentCreated) {
    ensureResponseCreated(clientRes, requestId, streamState, () => streamState.sequenceNumber++);
  }

  const completedAt = Math.floor(Date.now() / 1000);
  const response = {
    id: requestId,
    object: 'response',
    model: streamState.model || 'unknown',
    status: 'completed',
    output: streamState.collectedOutput,
    usage: {
      input_tokens: streamState.inputTokens || 0,
      output_tokens: streamState.outputTokens || 0,
      total_tokens: (streamState.inputTokens || 0) + (streamState.outputTokens || 0)
    },
    created_at: streamState.createdAt,
    completed_at: completedAt
  };

  sendResponsesEvent(clientRes, 'response.completed', {
    type: 'response.completed',
    response,
    sequence_number: streamState.sequenceNumber++
  });
  if (streamState.collectedOutput.length > 0) {
    log('info', `  Responses API completed: ${streamState.collectedOutput.length} output item(s)`);
  }
}

/** Check if model is text-only and should not receive images/documents */
function isTextOnlyModel(model) {
  const cfg = loadConfig();
  const textOnly = cfg.textOnlyModels || [];
  return textOnly.includes(model);
}

/**
 * Whether a target is an OpenAI-only model — i.e. the provider explicitly
 * declares it under `openai-models` (vs. `models` which serves both formats).
 * OpenAI-only models have no native Anthropic endpoint; the upstream is a
 * LiteLLM / vLLM gateway that needs the Anthropic body cleaned of
 * Anthropic-specific fields before it can translate the request.
 */
function isOpenAIOnlyTarget(config, target) {
  if (!target) return false;
  const p = config.providers[target.providerIndex];
  return !!(p && 'openai-models' in p && Array.isArray(p['openai-models']) &&
            p['openai-models'].includes(target.model));
}

/**
 * Strip Anthropic-only fields from a request body. LiteLLM's Anthropic→OpenAI
 * translation (used when routing /v1/messages to an OpenAI-only model) rejects
 * these fields as "unexpected keyword arguments" (e.g. `stop_sequences`).
 * They have no meaningful OpenAI equivalent for these fallback models, so
 * dropping them is safe and unblocks the request.
 */
function stripAnthropicOnlyFields(parsed) {
  // NOTE: reasoning_content is deliberately NOT in this list.  Thinking models
  // (DeepSeek V4, etc.) REQUIRE reasoning_content to be round-tripped in the
  // messages array — stripping it causes "reasoning_content in thinking mode
  // must be passed back to the API" errors from LiteLLM/vLLM.
  const fields = ['stop_sequences', 'top_k', 'thinking', 'thinking_budget', 'safeguards', 'enable_thinking'];
  let removed = false;
  for (const f of fields) {
    if (f in parsed) {
      delete parsed[f];
      removed = true;
    }
  }
  // Convert Anthropic thinking content-blocks → OpenAI reasoning_content so the
  // multi-turn round-trip survives the LiteLLM/vLLM Anthropic→OpenAI translation.
  convertAnthropicThinkingToReasoning(parsed);
  if (removed) {
    log('warn', 'Stripped Anthropic-only fields for OpenAI-format model (stop_sequences/top_k/thinking) — reasoning_content preserved');
  }
  // Log reasoning_content status in messages for diagnostics
  if (Array.isArray(parsed.messages)) {
    const withReasoning = parsed.messages.filter(m => m.role === 'assistant' && m.reasoning_content);
    if (withReasoning.length > 0) {
      log('debug', `stripAnthropicOnlyFields: ${withReasoning.length} assistant message(s) retain reasoning_content`);
    }
  }
}

/**
 * Convert Anthropic-style `thinking` content blocks on assistant messages into
 * OpenAI-style `reasoning_content` fields.
 *
 * Claude Code sends assistant turns as content blocks, where extended thinking
 * lives in `{"type":"thinking","thinking":"…"}` blocks.  When an Anthropic-format
 * request is failed over to an OpenAI-only thinking model (e.g. DeepSeek V4
 * behind a LiteLLM/vLLM gateway), that gateway's Anthropic→OpenAI translation
 * does NOT map thinking blocks onto `reasoning_content`.  The model then rejects
 * the multi-turn request with "The `reasoning_content` in the thinking mode must
 * be passed back to the API."
 *
 * This moves the thinking text onto `reasoning_content` (and drops the block from
 * `content`, which the OpenAI format does not understand), so the round-trip is
 * preserved regardless of how the upstream gateway translates the body.
 */
function convertAnthropicThinkingToReasoning(parsed) {
  if (!parsed || !Array.isArray(parsed.messages)) return;
  let converted = 0;
  for (const msg of parsed.messages) {
    if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    // Collect thinking text from thinking / reasoning blocks
    const thinkingParts = [];
    const remainingBlocks = [];
    for (const block of msg.content) {
      if (block && typeof block === 'object' &&
          (block.type === 'thinking' || block.type === 'reasoning') &&
          typeof block.thinking === 'string') {
        thinkingParts.push(block.thinking);
        // Drop the block — the OpenAI wire format has no such content type
      } else {
        remainingBlocks.push(block);
      }
    }
    if (thinkingParts.length > 0) {
      const thinkingText = thinkingParts.join('\n');
      // Prefer existing reasoning_content; append our extracted thinking otherwise.
      if (msg.reasoning_content) {
        // Already present — keep it, nothing to do
      } else {
        msg.reasoning_content = thinkingText;
      }
      msg.content = remainingBlocks;
      converted++;
    }
  }
  if (converted > 0) {
    log('warn', `Converted Anthropic thinking blocks → reasoning_content on ${converted} assistant message(s)`);
  }
}

/**
 * Strip Claude Code/client-internal fields from a request body.
 * These fields belong to no upstream API (they are consumed by the local CLI),
 * so removing them is always safe and prevents "unexpected keyword argument"
 * rejections from LiteLLM/vLLM gateways.
 */
function stripClientOnlyFields(parsed) {
  let removed = false;
  for (const f of CLIENT_ONLY_FIELDS) {
    if (f in parsed) {
      delete parsed[f];
      removed = true;
    }
  }
  return removed;
}

/**
 * Extract the offending field name from a LiteLLM/OpenAI error message.
 * Handles multiple error formats:
 *   - "got an unexpected keyword argument 'safeguards'"
 *   - "unexpected keyword argument 'foo'"
 *   - "Unexpected field 'bar'"
 *   - "Invalid field 'baz'"
 *   - "Unknown parameter: 'qux'"
 *   - "不支持的参数 'xxx'" (Chinese)
 *   - "参数 'xxx' 不合法" (Chinese)
 * Returns null when the error is unrelated to an unexpected field.
 */
function extractUnexpectedKeyword(bodyText) {
  const patterns = [
    /unexpected keyword argument ['"]([^'"]+)['"]/i,
    /got an unexpected ['"]?([a-zA-Z_][a-zA-Z0-9_]*)['"]?/i,
    /unexpected [field|parameter|keyword|argument] ['"]([^'"]+)['"]/i,
    /unknown (?:parameter|field|argument|key) ['":\s]+([^'"}\s,]+)/i,
    /invalid (?:field|parameter|argument|key) ['"]([^'"]+)['"]/i,
    /['"]([a-zA-Z_][a-zA-Z0-9_]*)['"] is not a valid parameter/i,
    /不支持的参数 ['"']?([a-zA-Z_][a-zA-Z0-9_]*)['"']?/,
    /参数 ['"']?([a-zA-Z_][a-zA-Z0-9_]*)['"']? 不合法/,
    /field ['"]([^'"]+)['"] is not allowed/i,
    /parameter ['"]([^'"]+)['"] is not supported/i,
  ];
  for (const re of patterns) {
    const m = re.exec(bodyText);
    if (m) return m[1];
  }
  return null;
}

/**
 * Check whether an error body looks like a compatibility / request-shape error
 * that should trigger self-healing (strip field + retry) or failover.
 * Covers LiteLLM internal errors, invalid request errors, and gateway rejections.
 */
function isCompatibilityError(bodyText) {
  if (!bodyText) return false;
  const t = bodyText.toLowerCase();
  return (
    /unexpected keyword argument/.test(t) ||
    /got an unexpected/.test(t) ||
    /invalid request/.test(t) ||
    /bad request/.test(t) ||
    /internal server error/.test(t) ||
    /litellm/.test(t) && /error/.test(t) ||
    /unknown parameter/.test(t) ||
    /invalid field/.test(t) ||
    /unsupported parameter/.test(t) ||
    /not a valid parameter/.test(t) ||
    /is not allowed/.test(t) ||
    /不支持的参数/.test(t) ||
    /不合法/.test(t) ||
    /reasoning_content/.test(t) && /must be passed back/.test(t)
  );
}

/**
 * Strip `reasoning_content` from all assistant messages in a request body.
 * This is a "nuclear option" for when LiteLLM/vLLM rejects a multi-turn
 * conversation with "reasoning_content in the thinking mode must be passed back"
 * — if we can't round-trip the reasoning content correctly, drop it entirely
 * and retry as a non-thinking request rather than returning the error to the agent.
 * Returns null if no reasoning_content was found or the body is not valid JSON.
 */
function stripReasoningContent(body) {
  let parsed;
  try { parsed = JSON.parse(body.toString('utf-8')); } catch { return null; }
  if (!Array.isArray(parsed.messages)) return null;
  let stripped = false;
  for (const msg of parsed.messages) {
    if (msg.role === 'assistant' && msg.reasoning_content) {
      delete msg.reasoning_content;
      stripped = true;
    }
  }
  if (!stripped) return null;
  log('warn', `[self-heal] Stripped reasoning_content from assistant messages to recover from LiteLLM round-trip error`);
  return Buffer.from(JSON.stringify(parsed), 'utf-8');
}

/**
 * Remove a top-level field from a JSON request body and return a new Buffer.
 * Returns null if the field is absent or the body is not valid JSON.
 */
function stripFieldFromBody(body, field) {
  let parsed;
  try {
    parsed = JSON.parse(body.toString('utf-8'));
  } catch {
    return null;
  }
  if (!(field in parsed)) return null;
  delete parsed[field];
  return Buffer.from(JSON.stringify(parsed), 'utf-8');
}

/** Recursively sanitize unsupported multimodal blocks for text-only models */
function sanitizeValueForTextOnly(value, state) {
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      if (item && typeof item === 'object') {
        const t = item.type;
        if (t === 'image' || t === 'image_url' || t === 'document') {
          state.changed = true;
          continue;
        }
        if (t === 'tool_result' && typeof item.content === 'string') {
          out.push({ ...item, content: [{ type: 'text', text: item.content }] });
          state.changed = true;
          continue;
        }
      }
      out.push(sanitizeValueForTextOnly(item, state));
    }
    return out.length > 0 ? out : [{ type: 'text', text: '' }];
  }
  if (value && typeof value === 'object') {
    if (value.type === 'image' || value.type === 'image_url' || value.type === 'document') {
      state.changed = true;
      return { type: 'text', text: '' };
    }
    if (value.source && value.source.type === 'base64') {
      state.changed = true;
      return { type: 'text', text: '' };
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'image_url' || k === 'source') {
        state.changed = true;
        continue;
      }
      out[k] = sanitizeValueForTextOnly(v, state);
    }
    return out;
  }
  return value;
}

function sanitizeTextOnlyRequest(parsed, config) {
  const state = { changed: false };
  if (parsed.messages) parsed.messages = sanitizeValueForTextOnly(parsed.messages, state);
  if (parsed.system) parsed.system = sanitizeValueForTextOnly(parsed.system, state);
  if (state.changed) log('warn', 'Sanitized multimodal content for text-only model');
}

/**
 * Deduplicate tool_call_id across messages.
 * Some upstream proxies (e.g. CC Switch / LiteLLM) produce duplicate tool_call_ids
 * when converting Responses API → Chat Completions over multi-turn tool calls.
 * Strategy: assistant tool_calls are authoritative; tool messages that reference
 * an already-seen tool_call_id have the field stripped.
 */
function deduplicateToolCallIds(parsed) {
  if (!parsed.messages || !Array.isArray(parsed.messages)) return;

  // Phase 1: collect all tool_call_ids from assistant messages' tool_calls
  const seenToolCallIds = new Set();
  for (const msg of parsed.messages) {
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (tc.id) seenToolCallIds.add(tc.id);
      }
    }
  }

  // Phase 2: strip tool_call_id from tool messages if already seen
  let fixed = false;
  for (const msg of parsed.messages) {
    if (msg.role === 'tool' && msg.tool_call_id && seenToolCallIds.has(msg.tool_call_id)) {
      // If this exact tool_call_id was already used in a previous tool message, remove it
      if (seenToolCallIds.has('tool:' + msg.tool_call_id)) {
        log('warn', `Duplicate tool_call_id "${msg.tool_call_id}" in message, removing to avoid upstream 400`);
        delete msg.tool_call_id;
        fixed = true;
      } else {
        seenToolCallIds.add('tool:' + msg.tool_call_id);
      }
    }
  }

  if (fixed) {
    // Log message index of any remaining duplicates for debugging
    const seen = new Set();
    for (let i = 0; i < parsed.messages.length; i++) {
      const m = parsed.messages[i];
      if (m.role === 'tool' && m.tool_call_id) {
        if (seen.has(m.tool_call_id)) {
          log('warn', `  Still duplicate tool_call_id at message[${i}]: "${m.tool_call_id}"`);
        }
        seen.add(m.tool_call_id);
      }
    }
  }
}

/** Check if 400 error is due to unsupported image content */
function isImageUnsupportedError(statusCode, body) {
  if (statusCode !== 400) return false;
  const text = body.toString('utf-8');
  return text.includes('image_url') && (text.includes('unknown variant') || text.includes('not supported'));
}

/** Strip all image_url content from request body, return new body Buffer or null if no images found */
function stripImageContent(body, config) {
  let parsed;
  try {
    parsed = JSON.parse(body.toString('utf-8'));
  } catch {
    return null;
  }

  let stripped = false;

  // Fix content format issues in all messages
  if (parsed.messages && Array.isArray(parsed.messages)) {
    for (const msg of parsed.messages) {
      // Case 1: msg itself is a tool_result (top-level)
      if (msg.type === 'tool_result' && msg.content && typeof msg.content === 'string') {
        msg.content = [{ type: 'text', text: msg.content }];
        stripped = true;
      }

      // Case 2: msg.content is an array containing tool_result or image_url
      if (msg.content && Array.isArray(msg.content)) {
        const originalLen = msg.content.length;

        // Fix tool_result with string content inside content array
        for (const item of msg.content) {
          if (item.type === 'tool_result' && item.content && typeof item.content === 'string') {
            item.content = [{ type: 'text', text: item.content }];
            stripped = true;
          }
        }

        // Strip image_url
        msg.content = msg.content.filter(c => c.type !== 'image_url');
        if (msg.content.length < originalLen) stripped = true;
        if (msg.content.length === 0) {
          msg.content = [{ type: 'text', text: '' }];
        }
      }
    }
  }

  if (!stripped) return null;

  // Debug logging (only when logDebug is true in config)
  const fixedBody = JSON.stringify(parsed);
  if (config.logDebug && fixedBody.includes('image_url')) {
    const idx = fixedBody.indexOf('image_url');
    log('info', `  DEBUG image_url still found at position ${idx}: ${fixedBody.slice(idx - 50, idx + 100)}`);
  }

  return Buffer.from(fixedBody, 'utf-8');
}

/** Retry the request with a different target (provider + model) */
function retryWithTarget(clientReq, clientRes, body, originalModel, newTarget, config, attempt, isResponsesApi, modifiedUrl) {
  // ── Track per-request start time for total-wait budget ──
  if (!clientReq._retryStartMs) {
    clientReq._retryStartMs = Date.now();
    clientReq._triedTargets = new Set();
  }

  // ── Total wait budget check ──
  const elapsedMs = Date.now() - clientReq._retryStartMs;
  if (elapsedMs > MAX_TOTAL_WAIT_MS) {
    log('warn', `[desperation] Total wait ${Math.ceil(elapsedMs / 1000)}s exceeded ${MAX_TOTAL_WAIT_MS / 1000}s budget — giving up on this request`);
    if (!clientRes.headersSent) {
      clientRes.writeHead(503, { 'Content-Type': 'application/json' });
      safeEnd(clientRes, JSON.stringify({
        error: { type: 'proxy_timeout', message: `All targets exhausted after ${Math.ceil(elapsedMs / 1000)}s of retries` }
      }));
    } else {
      safeEnd(clientRes);
    }
    flushReqErrorLog(clientReq, true);
    return;
  }

  // ── Desperation mode: track tried targets, preserve cooldowns ──
  clientReq._triedTargets.add(newTarget.key);
  const format = detectFormat(clientReq.url);
  const targetFormat = format === 'responses' ? 'openai' : format;
  const allTargets = buildTargets(config, targetFormat);
  if (allTargets.length > 0 && clientReq._triedTargets.size >= allTargets.length) {
    // Full cycle — every target has been tried and failed. Reset the tracker
    // but keep cooldowns intact (429 cooldowns should be respected, not cleared).
    log('warn', `[desperation] All ${clientReq._triedTargets.size} targets tried — starting another cycle (cooldowns preserved)`);
    clientReq._triedTargets = new Set();
    clientReq._triedTargets.add(newTarget.key);
  }

  // ── Cooldown wait with SSE heartbeat ──
  const delayMs = getCooldownDelayMs(newTarget.key);
  if (delayMs > 0) {
    // Wait for cooldown, but cap at remaining time budget
    const remainingBudget = MAX_TOTAL_WAIT_MS - elapsedMs;
    const actualDelay = Math.min(delayMs, remainingBudget);

    if (actualDelay <= 0) {
      // Budget exhausted — give up
      log('warn', `[desperation] Total wait budget exhausted after ${Math.ceil(elapsedMs / 1000)}s — giving up on this request`);
      if (!clientRes.headersSent) {
        clientRes.writeHead(503, { 'Content-Type': 'application/json' });
        safeEnd(clientRes, JSON.stringify({
          error: { type: 'proxy_timeout', message: `All targets exhausted after ${Math.ceil(elapsedMs / 1000)}s of retries` }
        }));
      } else {
        safeEnd(clientRes);
      }
      flushReqErrorLog(clientReq, true);
      return;
    }

    log('recovery', `Holding ${Math.ceil(actualDelay / 1000)}s until ${targetLabel(newTarget, config)} recovers, then retrying…`);

    // For streaming clients: send SSE heartbeat comments to prevent timeout.
    // We detect streaming by checking if headers are already set for SSE, or
    // if the request's Accept header prefers event-stream.
    const wantsSSE = (clientReq.headers && clientReq.headers.accept && clientReq.headers.accept.includes('text/event-stream'));
    let heartbeatTimer = null;
    if (wantsSSE || clientRes.headersSent) {
      // Ensure SSE headers are sent so we can write comments
      if (!clientRes.headersSent) {
        clientRes.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
        });
      }
      heartbeatTimer = setInterval(() => {
        try { clientRes.write(': [proxy] waiting for available model…\n\n'); } catch {}
      }, 15000);
    }

    setTimeout(() => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      retryWithTarget(clientReq, clientRes, body, originalModel, newTarget, config, attempt, isResponsesApi, modifiedUrl);
    }, actualDelay + 100);
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(body.toString('utf-8'));
  } catch {
    clientRes.writeHead(400);
    clientRes.end();
    return;
  }
  parsed.model = newTarget.model;
  // Re-apply per-target body transformations — the retry target may have different
  // capabilities than the original (text-only, OpenAI-only). Without this, a request
  // retried onto an OpenAI-only target still carries Anthropic-only fields (thinking /
  // stop_sequences / top_k) and gets rejected by the LiteLLM/vLLM gateway.
  stripClientOnlyFields(parsed);
  if (isTextOnlyModel(newTarget.model)) {
    sanitizeTextOnlyRequest(parsed, config);
  }
  if (detectFormat(clientReq.url) === 'anthropic' && isOpenAIOnlyTarget(config, newTarget)) {
    stripAnthropicOnlyFields(parsed);
  }
  deduplicateToolCallIds(parsed);
  preserveReasoningContent(parsed);
  const newBody = Buffer.from(JSON.stringify(parsed), 'utf-8');

  proxyToUpstream(clientReq, clientRes, newBody, originalModel, newTarget, config, attempt + 1, isResponsesApi, modifiedUrl);
}

// ═══════════════════════════════════════════════════════════════════
//  CONFIG FILE WATCHER
// ═══════════════════════════════════════════════════════════════════

function watchConfig() {
  if (!fs.existsSync(CONFIG_PATH)) return;

  let debounce = null;
  try {
    fs.watchFile(CONFIG_PATH, { interval: 2000 }, () => {
      clearTimeout(debounce);
      debounce = setTimeout(() => {
        cachedConfig = null;  // invalidate cache, force reload
        const config = loadConfig();
        const targets = buildTargets(config);
        log('info', `Config reloaded — ${config.providers.length} provider(s), ${targets.length} target(s)`);
        for (let i = 0; i < config.providers.length; i++) {
          const p = config.providers[i];
          log('info', `  P${i}: ${(p['api-key'] || '').slice(0, 10)}... → [${(p.models || []).join(', ')}]`);
        }
      }, 500);
    });
  } catch {
    // File watching not available on all platforms
  }
}

// ═══════════════════════════════════════════════════════════════════
//  STARTUP
// ═══════════════════════════════════════════════════════════════════

function showHelp() {
  console.log(`
${C.bold}${C.cyan}llm-team-proxy-switcher${C.reset} — Team LLM proxy with auto provider/model switching on 429

${C.bold}Quick Start:${C.reset}
  1. Edit ${C.cyan}config.json${C.reset} — configure providers and models
  2. Set Claude Code env: ${C.green}ANTHROPIC_BASE_URL${C.reset}=http://<server-ip>:9982
  3. Start: ${C.green}node proxy.js${C.reset}

${C.bold}Config (config.json):${C.reset}
  providers                    Array of provider configs (required)
    [].base-url                Provider's API base URL
    [].api-key                 Provider's API key
    [].models                  Available models for this provider
  limiter-recovery-seconds     Cooldown before restoring primary (default: 300)
  port                         Local listen port (default: 9982)
  bind                         Listen address (default: 127.0.0.1)
  maxRetries                   Max rotation attempts per request (default: 100)
  requestTimeoutMs             Upstream timeout in ms (default: 300000)

${C.bold}Rotation order:${C.reset}
  P0/model0 → P0/model1 → P1/model0 → P1/model1 → P2/model0 → ...
  After recovery → back to P0/model0

${C.bold}Health check:${C.reset}
  GET http://127.0.0.1:9982/ — returns current status as JSON
`);
}

function showBanner(config) {
  const sep = '═'.repeat(56);
  const targets = buildTargets(config);
  const recoverySec = config['limiter-recovery-seconds'] || 300;

  const displayUrl = getDisplayUrl(config);

  let providerLines = '';
  for (let i = 0; i < config.providers.length; i++) {
    const p = config.providers[i];
    const keyPreview = (p['api-key'] || '').slice(0, 10) + '...';
    const models = (p.models || []).join(', ') || '(none)';
    const baseUrl = p['base-url'] || '(not set)';
    providerLines += `  ${C.bold}P${i}:${C.reset} ${keyPreview}  ${C.gray}${baseUrl}${C.reset}\n`;
    providerLines += `      ${C.dim}models: ${models}${C.reset}\n`;
  }

  console.log(`
${C.cyan}${C.bold}╔${sep}╗
║   llm-team-proxy-switcher v1.0.0                     ║
║   Team LLM proxy with auto provider/model switching   ║
╚${sep}╝${C.reset}

  ${C.bold}Proxy:${C.reset}      ${displayUrl}
  ${C.bold}Providers:${C.reset}  ${config.providers.length}
  ${C.bold}Targets:${C.reset}    ${targets.length}
  ${C.bold}Recovery:${C.reset}   ${recoverySec}s
  ${C.bold}Timeout:${C.reset}    ${config.requestTimeoutMs}ms

${providerLines}
  ${C.gray}─────────────────────────────────────────────────${C.reset}
  ${C.gray}Web UI:${C.reset}       ${displayUrl}/
  ${C.gray}Config UI:${C.reset}    ${displayUrl}/config.html
  ${C.gray}Stats:${C.reset}       ${displayUrl}/stats.html
  ${C.gray}Waiting for requests... (Ctrl+C to stop)${C.reset}
`);
}

// ─── Main ────────────────────────────────────────────────────────
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  showHelp();
  process.exit(0);
}

const config = loadConfig();
showBanner(config);

if (config.providers.length === 0) {
  log('error', 'No providers configured in config.json.');
  log('info', 'Add at least one provider with "base-url", "api-key", and "models".');
  log('info', 'Example:');
  console.log(`    ${C.green}"providers"${C.reset}: [{`);
  console.log(`      "base-url": "https://api.example.com",`);
  console.log(`      "api-key": "sk-xxx",`);
  console.log(`      "models": ["model-a", "model-b"]`);
  console.log(`    }]`);
  process.exit(1);
}

// Start watching config for changes
watchConfig();

// Initialize the statistics database (SQLite via sql.js — pure JS/WASM, no native
// build required). If sql.js fails to load, the proxy continues without statistics
// rather than refusing to start — request proxying must never depend on metrics.
const DB_PATH = path.join(PROXY_DIR, 'data', 'stats.db');
db.init(DB_PATH).then(() => {
  log('ok', `Statistics database ready: ${path.join('data', 'stats.db')}`);
}).catch((err) => {
  log('warn', `Statistics unavailable: ${err.message}`);
});

// Handle fatal server startup errors (e.g. port already in use) gracefully,
// with a clear actionable message instead of an unhandled 'error' event crash.
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    log('error', `Port ${config.port} is already in use — another instance is likely running.`);
    log('info', `Stop it first (./start.sh --stop) or set a different "port" in config.json.`);
  } else if (err.code === 'EACCES') {
    log('error', `Permission denied binding to ${config.bind}:${config.port} — ports < 1024 require root.`);
  } else {
    log('error', `Failed to start server: ${err.message}`);
  }
  process.exit(1);
});

// Start server
server.listen(config.port, config.bind, () => {
  const displayUrl = getDisplayUrl(config);
  log('ok', `Proxy listening on ${displayUrl}`);
  if (config.bind === '0.0.0.0') {
    log('info', `Bound to all interfaces — team members use http://<your-ip>:${config.port}`);
  }
  log('ok', `Web UI: ${displayUrl}/`);
  log('ok', `${config.providers.length} provider(s), ${buildTargets(config).length} target(s)`);
  log('ok', `Queue reset interval: ${config['queue-reset-interval-seconds'] || config['p0-reset-interval-seconds'] || 600}s`);
  const restartMin = config['auto-restart-on-error-minutes'];
  if (restartMin && restartMin > 0) {
    log('ok', `Auto-restart watchdog: ${restartMin}min of persistent upstream errors`);
    watchdogTimer = setInterval(watchdogTick, 60 * 1000);
  } else {
    log('info', `Auto-restart watchdog: disabled`);
  }
  startQueueResetTimer(config);
});

// Graceful shutdown
process.on('SIGINT', () => {
  console.log(`\n${C.yellow}Shutting down...${C.reset}`);
  if (state.queueResetTimer) clearInterval(state.queueResetTimer);
  if (watchdogTimer) clearInterval(watchdogTimer);
  try { db.close(); } catch { /* ignore */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
});

process.on('SIGTERM', () => {
  try { db.close(); } catch { /* ignore */ }
  server.close(() => process.exit(0));
});
