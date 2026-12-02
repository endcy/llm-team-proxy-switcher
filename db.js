/**
 * SQLite Statistics Module for LLM Team Proxy Switcher
 * Tracks request metrics with batched writes for performance.
 *
 * @module db
 * @author endcy
 */

'use strict';

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

// ─── Module State ─────────────────────────────────────────────────
let db = null;
let requestQueue = [];
let flushTimer = null;
let isInitialized = false;

const FLUSH_INTERVAL_MS = 5000; // Flush every 5 seconds
const FLUSH_THRESHOLD = 100;    // Flush when queue reaches 100 items

// ─── Prepared Statements ──────────────────────────────────────────
let stmtUpsertDaily = null;
let stmtUpsertIp = null;
let stmtUpsertKey = null;
let stmtUpsertModel = null;
let stmtSelectDaily = null;
let stmtSelectIp = null;
let stmtSelectKey = null;
let stmtSelectModel = null;
let stmtSelectSummary = null;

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

// ─── Database Initialization ──────────────────────────────────────

/**
 * Initialize the database and create tables
 * @param {string} dbPath - Path to SQLite database file
 */
function init(dbPath) {
  if (isInitialized) {
    console.log('[db] Already initialized');
    return;
  }

  try {
    // Ensure data directory exists
    const dbDir = path.dirname(dbPath);
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
      console.log(`[db] Created data directory: ${dbDir}`);
    }

    // Open database
    db = new Database(dbPath);
    db.pragma('journal_mode = WAL'); // Better concurrent read performance
    db.pragma('synchronous = NORMAL'); // Balance between safety and performance

    // Create tables
    db.exec(`
      CREATE TABLE IF NOT EXISTS daily_stats (
        date TEXT PRIMARY KEY,
        total_requests INTEGER DEFAULT 0,
        success_count INTEGER DEFAULT 0,
        error_count INTEGER DEFAULT 0,
        total_latency_ms REAL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS ip_daily_stats (
        date TEXT NOT NULL,
        ip TEXT NOT NULL,
        requests INTEGER DEFAULT 0,
        errors INTEGER DEFAULT 0,
        total_latency_ms REAL DEFAULT 0,
        PRIMARY KEY (date, ip)
      );

      CREATE TABLE IF NOT EXISTS key_daily_stats (
        date TEXT NOT NULL,
        key_masked TEXT NOT NULL,
        requests INTEGER DEFAULT 0,
        errors INTEGER DEFAULT 0,
        PRIMARY KEY (date, key_masked)
      );

      CREATE TABLE IF NOT EXISTS model_daily_stats (
        date TEXT NOT NULL,
        model TEXT NOT NULL,
        requests INTEGER DEFAULT 0,
        errors INTEGER DEFAULT 0,
        PRIMARY KEY (date, model)
      );

      -- Covering composite indexes for range aggregation queries
      -- idx_daily_date removed: date is PRIMARY KEY, SQLite auto-indexes it
      CREATE INDEX IF NOT EXISTS idx_ip_date ON ip_daily_stats(date, ip, requests, errors, total_latency_ms);
      CREATE INDEX IF NOT EXISTS idx_key_date ON key_daily_stats(date, key_masked, requests, errors);
      CREATE INDEX IF NOT EXISTS idx_model_date ON model_daily_stats(date, model, requests, errors);
    `);

    // Performance pragmas (set after tables exist, to avoid being overridden)
    db.pragma('cache_size = -64000'); // 64MB page cache (better-sqlite3 default is 16MB)
    db.pragma('temp_store = MEMORY'); // Temp tables/indices in memory

    // Prepare statements for performance
    stmtUpsertDaily = db.prepare(`
      INSERT INTO daily_stats (date, total_requests, success_count, error_count, total_latency_ms)
      VALUES (@date, 1, @success, @error, @latency)
      ON CONFLICT(date) DO UPDATE SET
        total_requests = total_requests + 1,
        success_count = success_count + @success,
        error_count = error_count + @error,
        total_latency_ms = total_latency_ms + @latency
    `);

    stmtUpsertIp = db.prepare(`
      INSERT INTO ip_daily_stats (date, ip, requests, errors, total_latency_ms)
      VALUES (@date, @ip, 1, @error, @latency)
      ON CONFLICT(date, ip) DO UPDATE SET
        requests = requests + 1,
        errors = errors + @error,
        total_latency_ms = total_latency_ms + @latency
    `);

    stmtUpsertKey = db.prepare(`
      INSERT INTO key_daily_stats (date, key_masked, requests, errors)
      VALUES (@date, @key_masked, 1, @error)
      ON CONFLICT(date, key_masked) DO UPDATE SET
        requests = requests + 1,
        errors = errors + @error
    `);

    stmtUpsertModel = db.prepare(`
      INSERT INTO model_daily_stats (date, model, requests, errors)
      VALUES (@date, @model, 1, @error)
      ON CONFLICT(date, model) DO UPDATE SET
        requests = requests + 1,
        errors = errors + @error
    `);

    stmtSelectDaily = db.prepare(`
      SELECT
        date,
        total_requests as total,
        success_count as success,
        error_count as error,
        CASE WHEN total_requests > 0 THEN total_latency_ms / total_requests ELSE 0 END as avgLatency
      FROM daily_stats
      WHERE date BETWEEN @start AND @end
      ORDER BY date
    `);

    stmtSelectIp = db.prepare(`
      SELECT
        ip,
        SUM(requests) as requests,
        SUM(errors) as errors,
        CASE WHEN SUM(requests) > 0 THEN SUM(total_latency_ms) / SUM(requests) ELSE 0 END as avgLatency
      FROM ip_daily_stats
      WHERE date BETWEEN @start AND @end
      GROUP BY ip
      ORDER BY requests DESC
    `);

    stmtSelectKey = db.prepare(`
      SELECT
        key_masked as key,
        SUM(requests) as requests,
        SUM(errors) as errors
      FROM key_daily_stats
      WHERE date BETWEEN @start AND @end
      GROUP BY key_masked
      ORDER BY requests DESC
    `);

    stmtSelectModel = db.prepare(`
      SELECT
        model,
        SUM(requests) as requests,
        SUM(errors) as errors
      FROM model_daily_stats
      WHERE date BETWEEN @start AND @end
      GROUP BY model
      ORDER BY requests DESC
    `);

    stmtSelectSummary = db.prepare(`
      SELECT
        SUM(total_requests) as total,
        SUM(success_count) as success,
        SUM(error_count) as error,
        CASE WHEN SUM(total_requests) > 0 THEN SUM(total_latency_ms) / SUM(total_requests) ELSE 0 END as avgLatency
      FROM daily_stats
      WHERE date BETWEEN @start AND @end
    `);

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
 * Flush queued requests to database
 */
function flush() {
  if (!isInitialized || requestQueue.length === 0) {
    return;
  }

  const batch = requestQueue.splice(0, requestQueue.length);

  try {
    // Use transaction for atomic batch write
    const transaction = db.transaction((items) => {
      for (const item of items) {
        stmtUpsertDaily.run({
          date: item.date,
          success: item.success,
          error: item.error,
          latency: item.latency
        });

        stmtUpsertIp.run({
          date: item.date,
          ip: item.ip,
          error: item.error,
          latency: item.latency
        });

        stmtUpsertKey.run({
          date: item.date,
          key_masked: item.key_masked,
          error: item.error
        });

        stmtUpsertModel.run({
          date: item.date,
          model: item.model,
          error: item.error
        });
      }
    });

    transaction(batch);
    console.log(`[db] Flushed ${batch.length} requests to database`);
  } catch (err) {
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
    return stmtSelectDaily.all({ start: range.start, end: range.end });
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
    return stmtSelectIp.all({ start: range.start, end: range.end });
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
    return stmtSelectKey.all({ start: range.start, end: range.end });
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
    return stmtSelectModel.all({ start: range.start, end: range.end });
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
    const result = stmtSelectSummary.get({ start: range.start, end: range.end });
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
 * Close the database connection
 * Flushes pending writes before closing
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

    // Flush remaining requests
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
  flush,
  getDailyStats,
  getIpStats,
  getKeyStats,
  getModelStats,
  getSummary,
  close
};
