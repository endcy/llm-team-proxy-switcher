/**
 * SQLite Statistics Module for LLM Team Proxy Switcher
 * Tracks request metrics with batched writes for performance.
 * Uses sql.js (pure JS/WASM) instead of better-sqlite3 — no native build required.
 *
 * @module db
 * @author endcy
 */

'use strict';

const initSqlJs = require('sql.js');
const path = require('path');
const fs = require('fs');

// ─── Module State ─────────────────────────────────────────────────
let SQL = null;   // sql.js factory (loaded once via initSqlJs)
let db = null;    // SQL.Database instance
let dbPath = null;
let requestQueue = [];
let flushTimer = null;
let isInitialized = false;

const FLUSH_INTERVAL_MS = 5000; // Flush every 5 seconds
const FLUSH_THRESHOLD = 100;    // Flush when queue reaches 100 items

// ─── SQL Statements (positional ? params) ─────────────────────────
const SQL_UPSERT_DAILY = `
  INSERT INTO daily_stats (date, total_requests, success_count, error_count, total_latency_ms)
  VALUES (?, 1, ?, ?, ?)
  ON CONFLICT(date) DO UPDATE SET
    total_requests = total_requests + 1,
    success_count = success_count + ?,
    error_count = error_count + ?,
    total_latency_ms = total_latency_ms + ?`;

const SQL_UPSERT_IP = `
  INSERT INTO ip_daily_stats (date, ip, requests, errors, total_latency_ms)
  VALUES (?, ?, 1, ?, ?)
  ON CONFLICT(date, ip) DO UPDATE SET
    requests = requests + 1,
    errors = errors + ?,
    total_latency_ms = total_latency_ms + ?`;

const SQL_UPSERT_KEY = `
  INSERT INTO key_daily_stats (date, key_masked, requests, errors)
  VALUES (?, ?, 1, ?)
  ON CONFLICT(date, key_masked) DO UPDATE SET
    requests = requests + 1,
    errors = errors + ?`;

const SQL_UPSERT_MODEL = `
  INSERT INTO model_daily_stats (date, model, requests, errors)
  VALUES (?, ?, 1, ?)
  ON CONFLICT(date, model) DO UPDATE SET
    requests = requests + 1,
    errors = errors + ?`;

// Error-only upserts: increment errors WITHOUT incrementing requests.
// Used for intermediate retry failures (429, timeout, connection error) where
// the proxy eventually succeeds — we want to track that the upstream error
// happened, but the client request count should reflect the single client call.
const SQL_UPSERT_KEY_ERROR_ONLY = `
  INSERT INTO key_daily_stats (date, key_masked, requests, errors)
  VALUES (?, ?, 0, 1)
  ON CONFLICT(date, key_masked) DO UPDATE SET
    errors = errors + 1`;

const SQL_UPSERT_MODEL_ERROR_ONLY = `
  INSERT INTO model_daily_stats (date, model, requests, errors)
  VALUES (?, ?, 0, 1)
  ON CONFLICT(date, model) DO UPDATE SET
    errors = errors + 1`;

const SQL_UPSERT_IP_ERROR_ONLY = `
  INSERT INTO ip_daily_stats (date, ip, requests, errors, total_latency_ms)
  VALUES (?, ?, 0, 1, 0)
  ON CONFLICT(date, ip) DO UPDATE SET
    errors = errors + 1`;

const SQL_UPSERT_DAILY_ERROR_ONLY = `
  INSERT INTO daily_stats (date, total_requests, success_count, error_count, total_latency_ms)
  VALUES (?, 0, 0, 1, 0)
  ON CONFLICT(date) DO UPDATE SET
    error_count = error_count + 1`;

const SQL_SELECT_DAILY = `
  SELECT
    date,
    total_requests AS total,
    success_count AS success,
    error_count AS error,
    CASE WHEN total_requests > 0 THEN total_latency_ms / total_requests ELSE 0 END AS avgLatency
  FROM daily_stats
  WHERE date BETWEEN ? AND ?
  ORDER BY date`;

const SQL_SELECT_IP = `
  SELECT
    ip,
    SUM(requests) AS requests,
    SUM(errors) AS errors,
    CASE WHEN SUM(requests) > 0 THEN SUM(total_latency_ms) / SUM(requests) ELSE 0 END AS avgLatency
  FROM ip_daily_stats
  WHERE date BETWEEN ? AND ?
  GROUP BY ip
  ORDER BY requests DESC`;

const SQL_SELECT_KEY = `
  SELECT
    key_masked AS key,
    SUM(requests) AS requests,
    SUM(errors) AS errors
  FROM key_daily_stats
  WHERE date BETWEEN ? AND ?
  GROUP BY key_masked
  ORDER BY requests DESC`;

const SQL_SELECT_MODEL = `
  SELECT
    model,
    SUM(requests) AS requests,
    SUM(errors) AS errors
  FROM model_daily_stats
  WHERE date BETWEEN ? AND ?
  GROUP BY model
  ORDER BY requests DESC`;

const SQL_SELECT_SUMMARY = `
  SELECT
    SUM(total_requests) AS total,
    SUM(success_count) AS success,
    SUM(error_count) AS error,
    CASE WHEN SUM(total_requests) > 0 THEN SUM(total_latency_ms) / SUM(total_requests) ELSE 0 END AS avgLatency
  FROM daily_stats
  WHERE date BETWEEN ? AND ?`;

// ─── Helper Functions ─────────────────────────────────────────────

/**
 * Get current date in YYYY-MM-DD format
 * @returns {string}
 */
function getCurrentDate() {
  const now = new Date();
  return now.getFullYear() + '-' +
    String(now.getMonth() + 1).padStart(2, '0') + '-' +
    String(now.getDate()).padStart(2, '0');
}

/**
 * Get date N days ago in YYYY-MM-DD format
 * @param {number} days - Number of days ago
 * @returns {string}
 */
function getDateDaysAgo(days) {
  const now = new Date();
  now.setDate(now.getDate() - days);
  return now.getFullYear() + '-' +
    String(now.getMonth() + 1).padStart(2, '0') + '-' +
    String(now.getDate()).padStart(2, '0');
}

/**
 * Mask API key for storage (show first 3 and last 3 chars)
 * @param {string} key - API key
 * @returns {string}
 */
function maskKey(key) {
  if (!key || key.length < 8) return '***';
  return key.substring(0, 3) + '***' + key.substring(key.length - 3);
}

/**
 * Default date range (last 7 days)
 * @param {string} [startDate] - Start date (YYYY-MM-DD)
 * @param {string} [endDate] - End date (YYYY-MM-DD)
 * @returns {{start: string, end: string}}
 */
function getDefaultDateRange(startDate, endDate) {
  const end = endDate || getCurrentDate();
  const start = startDate || getDateDaysAgo(7);
  return { start, end };
}

/**
 * Convert sql.js exec result (array of {columns, values}) into
 * an array of row objects. Returns [] when there are no rows.
 * @param {Array|null} result
 * @returns {Array<Object>}
 */
function rowsFromExec(result) {
  if (!result || result.length === 0) return [];
  const { columns, values } = result[0];
  return values.map(row => {
    const obj = {};
    for (let i = 0; i < columns.length; i++) obj[columns[i]] = row[i];
    return obj;
  });
}

/**
 * Persist the in-memory database to disk.
 * Called after each flush to make writes durable.
 */
function saveToDisk() {
  if (!db || !dbPath) return;
  try {
    const data = db.export();
    fs.writeFileSync(dbPath, Buffer.from(data));
  } catch (err) {
    console.error('[db] Failed to save database to disk:', err.message);
  }
}

// ─── Database Initialization ──────────────────────────────────────

/**
 * Initialize the database and create tables.
 * Async because sql.js must load its WASM binary before use.
 * Once resolved, all subsequent operations are synchronous.
 * @param {string} pathArg - Path to SQLite database file
 * @returns {Promise<void>}
 */
async function init(pathArg) {
  if (isInitialized) {
    console.log('[db] Already initialized');
    return;
  }

  dbPath = pathArg;

  try {
    // Ensure data directory exists
    const dbDir = path.dirname(dbPath);
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
      console.log(`[db] Created data directory: ${dbDir}`);
    }

    // Load WASM engine once
    SQL = await initSqlJs();

    // Restore existing database file, or create a fresh one
    if (fs.existsSync(dbPath)) {
      const fileBuffer = fs.readFileSync(dbPath);
      db = new SQL.Database(fileBuffer);
    } else {
      db = new SQL.Database();
    }

    // Create tables (idempotent)
    db.run(`
      CREATE TABLE IF NOT EXISTS daily_stats (
        date TEXT PRIMARY KEY,
        total_requests INTEGER DEFAULT 0,
        success_count INTEGER DEFAULT 0,
        error_count INTEGER DEFAULT 0,
        total_latency_ms REAL DEFAULT 0
      )`);

    db.run(`
      CREATE TABLE IF NOT EXISTS ip_daily_stats (
        date TEXT NOT NULL,
        ip TEXT NOT NULL,
        requests INTEGER DEFAULT 0,
        errors INTEGER DEFAULT 0,
        total_latency_ms REAL DEFAULT 0,
        PRIMARY KEY (date, ip)
      )`);

    db.run(`
      CREATE TABLE IF NOT EXISTS key_daily_stats (
        date TEXT NOT NULL,
        key_masked TEXT NOT NULL,
        requests INTEGER DEFAULT 0,
        errors INTEGER DEFAULT 0,
        PRIMARY KEY (date, key_masked)
      )`);

    db.run(`
      CREATE TABLE IF NOT EXISTS model_daily_stats (
        date TEXT NOT NULL,
        model TEXT NOT NULL,
        requests INTEGER DEFAULT 0,
        errors INTEGER DEFAULT 0,
        PRIMARY KEY (date, model)
      )`);

    // Covering composite indexes for range aggregation queries
    db.run('CREATE INDEX IF NOT EXISTS idx_ip_date ON ip_daily_stats(date, ip, requests, errors, total_latency_ms)');
    db.run('CREATE INDEX IF NOT EXISTS idx_key_date ON key_daily_stats(date, key_masked, requests, errors)');
    db.run('CREATE INDEX IF NOT EXISTS idx_model_date ON model_daily_stats(date, model, requests, errors)');

    // Data migration: an earlier bug passed too few params to the key/model
    // upserts, so `errors = errors + NULL` could set the column to NULL on the
    // second+ write for a given key/model. NULL errors break SUM(errors) in the
    // stats queries. Coalesce any lingering NULLs back to 0 (idempotent).
    db.run('UPDATE key_daily_stats SET errors = 0 WHERE errors IS NULL');
    db.run('UPDATE model_daily_stats SET errors = 0 WHERE errors IS NULL');
    db.run('UPDATE ip_daily_stats SET errors = 0 WHERE errors IS NULL');

    // Persist the (possibly newly created) schema so a crash before
    // the first flush doesn't leave the file missing entirely.
    saveToDisk();

    // Start batch flush timer
    flushTimer = setInterval(() => {
      flush();
    }, FLUSH_INTERVAL_MS);

    // Prevent timer from keeping process alive
    if (flushTimer.unref) {
      flushTimer.unref();
    }

    isInitialized = true;
    console.log(`[db] Initialized database at ${dbPath}`);
  } catch (err) {
    console.error('[db] Failed to initialize database:', err.message);
    throw err;
  }
}

// ─── Batch Write Operations ───────────────────────────────────────

/**
 * Queue a request for batch writing
 * @param {Object} params - Request parameters
 * @param {string} params.ip - Client IP address
 * @param {string} params.model - Model name (unused in current schema)
 * @param {string} params.key - API key (will be masked)
 * @param {number} params.status - HTTP status code
 * @param {number} params.latencyMs - Request latency in milliseconds
 */
function recordRequest({ ip, model, key, status, latencyMs }) {
  if (!isInitialized) {
    console.warn('[db] Not initialized, cannot record request');
    return;
  }

  const date = getCurrentDate();
  const isSuccess = status >= 200 && status < 400;
  const keyMasked = maskKey(key);

  requestQueue.push({
    date,
    ip,
    model: model || 'unknown',
    key_masked: keyMasked,
    success: isSuccess ? 1 : 0,
    error: isSuccess ? 0 : 1,
    latency: latencyMs || 0
  });

  // Flush if threshold reached
  if (requestQueue.length >= FLUSH_THRESHOLD) {
    flush();
  }
}

/**
 * Record an upstream error WITHOUT incrementing request counts.
 * Called for intermediate retry failures (429, timeout, connection error) where
 * the proxy may eventually succeed. This ensures errors are visible in stats
 * even when the client request ultimately succeeds.
 * @param {Object} params
 * @param {string} params.ip - Client IP address
 * @param {string} params.model - Model name
 * @param {string} params.key - API key (will be masked)
 */
function recordError({ ip, model, key }) {
  if (!isInitialized) return;

  const date = getCurrentDate();
  const keyMasked = maskKey(key);

  requestQueue.push({
    date,
    ip,
    model: model || 'unknown',
    key_masked: keyMasked,
    success: 0,
    error: 1,
    latency: 0,
    errorOnly: true   // flag for flush to use error-only SQL
  });

  if (requestQueue.length >= FLUSH_THRESHOLD) {
    flush();
  }
}

/**
 * Flush queued requests to database in a single transaction,
 * then persist to disk.
 */
function flush() {
  if (!isInitialized || requestQueue.length === 0) {
    return;
  }

  const batch = requestQueue.splice(0, requestQueue.length);

  try {
    db.run('BEGIN TRANSACTION');

    for (const item of batch) {
      if (item.errorOnly) {
        // Error-only: increment errors WITHOUT incrementing requests
        db.run(SQL_UPSERT_DAILY_ERROR_ONLY, [item.date]);
        db.run(SQL_UPSERT_IP_ERROR_ONLY, [item.date, item.ip]);
        db.run(SQL_UPSERT_KEY_ERROR_ONLY, [item.date, item.key_masked]);
        db.run(SQL_UPSERT_MODEL_ERROR_ONLY, [item.date, item.model]);
      } else {
        db.run(SQL_UPSERT_DAILY, [
          item.date, item.success, item.error, item.latency,
          item.success, item.error, item.latency
        ]);

        db.run(SQL_UPSERT_IP, [
          item.date, item.ip, item.error, item.latency,
          item.error, item.latency
        ]);

        db.run(SQL_UPSERT_KEY, [item.date, item.key_masked, item.error, item.error]);

        db.run(SQL_UPSERT_MODEL, [item.date, item.model, item.error, item.error]);
      }
    }

    db.run('COMMIT');

    // Persist after successful flush
    saveToDisk();

    console.log(`[db] Flushed ${batch.length} requests to database`);
  } catch (err) {
    // Best-effort rollback before re-queuing the batch
    try { db.run('ROLLBACK'); } catch (_) { /* ignore */ }
    console.error('[db] Failed to flush requests:', err.message);
    // Put failed items back at front of queue
    requestQueue.unshift(...batch);
  }
}

// ─── Query Operations ─────────────────────────────────────────────

/**
 * Get daily statistics for a date range
 * @param {string} [startDate] - Start date (YYYY-MM-DD)
 * @param {string} [endDate] - End date (YYYY-MM-DD)
 * @returns {Array<Object>} Array of daily stats
 */
function getDailyStats(startDate, endDate) {
  if (!isInitialized) {
    console.warn('[db] Not initialized, returning empty stats');
    return [];
  }

  try {
    flush(); // Ensure all pending data is written
    const range = getDefaultDateRange(startDate, endDate);
    return rowsFromExec(db.exec(SQL_SELECT_DAILY, [range.start, range.end]));
  } catch (err) {
    console.error('[db] Failed to get daily stats:', err.message);
    return [];
  }
}

/**
 * Get per-IP daily statistics for a date range
 * @param {string} [startDate] - Start date (YYYY-MM-DD)
 * @param {string} [endDate] - End date (YYYY-MM-DD)
 * @returns {Array<Object>} Array of IP stats
 */
function getIpStats(startDate, endDate) {
  if (!isInitialized) {
    console.warn('[db] Not initialized, returning empty stats');
    return [];
  }

  try {
    flush(); // Ensure all pending data is written
    const range = getDefaultDateRange(startDate, endDate);
    return rowsFromExec(db.exec(SQL_SELECT_IP, [range.start, range.end]));
  } catch (err) {
    console.error('[db] Failed to get IP stats:', err.message);
    return [];
  }
}

/**
 * Get per-key daily statistics for a date range
 * @param {string} [startDate] - Start date (YYYY-MM-DD)
 * @param {string} [endDate] - End date (YYYY-MM-DD)
 * @returns {Array<Object>} Array of key stats
 */
function getKeyStats(startDate, endDate) {
  if (!isInitialized) {
    console.warn('[db] Not initialized, returning empty stats');
    return [];
  }

  try {
    flush(); // Ensure all pending data is written
    const range = getDefaultDateRange(startDate, endDate);
    return rowsFromExec(db.exec(SQL_SELECT_KEY, [range.start, range.end]));
  } catch (err) {
    console.error('[db] Failed to get key stats:', err.message);
    return [];
  }
}

/**
 * Get per-model daily statistics for a date range
 * @param {string} [startDate] - Start date (YYYY-MM-DD)
 * @param {string} [endDate] - End date (YYYY-MM-DD)
 * @returns {Array<Object>} Array of model stats
 */
function getModelStats(startDate, endDate) {
  if (!isInitialized) {
    console.warn('[db] Not initialized, returning empty stats');
    return [];
  }

  try {
    flush(); // Ensure all pending data is written
    const range = getDefaultDateRange(startDate, endDate);
    return rowsFromExec(db.exec(SQL_SELECT_MODEL, [range.start, range.end]));
  } catch (err) {
    console.error('[db] Failed to get model stats:', err.message);
    return [];
  }
}

/**
 * Get overall summary statistics for a date range
 * @param {string} [startDate] - Start date (YYYY-MM-DD)
 * @param {string} [endDate] - End date (YYYY-MM-DD)
 * @returns {Object} Summary with total, success, error, avgLatency
 */
function getSummary(startDate, endDate) {
  if (!isInitialized) {
    console.warn('[db] Not initialized, returning empty summary');
    return { total: 0, success: 0, error: 0, avgLatency: 0 };
  }

  try {
    flush(); // Ensure all pending data is written
    const range = getDefaultDateRange(startDate, endDate);
    const rows = rowsFromExec(db.exec(SQL_SELECT_SUMMARY, [range.start, range.end]));
    const result = rows.length > 0 ? rows[0] : {};
    return {
      total: result.total || 0,
      success: result.success || 0,
      error: result.error || 0,
      avgLatency: result.avgLatency || 0
    };
  } catch (err) {
    console.error('[db] Failed to get summary:', err.message);
    return { total: 0, success: 0, error: 0, avgLatency: 0 };
  }
}

// ─── Cleanup ──────────────────────────────────────────────────────

/**
 * Close the database connection.
 * Flushes pending writes and saves to disk before closing.
 */
function close() {
  if (!isInitialized) {
    return;
  }

  try {
    // Stop flush timer
    if (flushTimer) {
      clearInterval(flushTimer);
      flushTimer = null;
    }

    // Flush remaining requests (also saves to disk)
    flush();

    // Close database
    if (db) {
      db.close();
      db = null;
    }

    isInitialized = false;
    console.log('[db] Database closed');
  } catch (err) {
    console.error('[db] Failed to close database:', err.message);
  }
}

// ─── Module Exports ───────────────────────────────────────────────

module.exports = {
  init,
  recordRequest,
  recordError,
  flush,
  getDailyStats,
  getIpStats,
  getKeyStats,
  getModelStats,
  getSummary,
  close
};
