/**
 * 数据源：CC Switch 本地 SQLite（只读直查）
 * 库文件 ~/.cc-switch/cc-switch.db：归档在 usage_daily_rollups，未归档请求在
 * proxy_request_logs。CC Switch 在同一事务内汇总并删除明细，因此两个表要从同一快照读取。
 *
 * 注意：该表数据源自 Claude Code / Codex 等会话日志，与 claude-code、codex
 * 渠道存在重叠；按需求全量导入，重复部分由使用者自行知悉。
 *
 * input_token_semantics 口径（源自 cc-switch schema.rs 注释）：
 *   0 = 旧版未知（旧 Codex 行：input 已含 cache read，不含 cache creation）
 *   1 = total-inclusive（input 已含全部缓存 token）
 *   2 = fresh（input 为纯新增，缓存 read/write 单列）
 *
 * 按 SQLite data_version 检测外部提交，包含行数不变的更新。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { DatabaseSync } = require('node:sqlite');

const DEFAULT_DB = path.resolve(os.homedir(), '.cc-switch', 'cc-switch.db');
const CACHE_INCLUSIVE_APPS = new Set(['codex', 'gemini', 'grokbuild', 'agy']);
const LEGACY_CACHE_INCLUSIVE_APPS = new Set(['codex', 'gemini']);
const SESSION_SOURCES = "'session_log', 'codex_session', 'gemini_session', 'opencode_session'";

/** cc-switch 内部合成 provider_id 的展示别名 */
const PROVIDER_ALIASES = new Map([['_codex_session', 'Codex 会话直连']]);

/** 'YYYY-MM-DD' -> 当地零点 epoch ms；非法值返回 0 */
function dayToMs(date) {
  const parts = String(date || '').split('-');
  if (parts.length !== 3) return 0;
  const y = Number(parts[0]);
  const mo = Number(parts[1]);
  const d = Number(parts[2]);
  // 宽松校验：年月日均为有限数字且月份在 1-12
  if (![y, mo, d].every(Number.isFinite) || mo < 1 || mo > 12) return 0;
  return new Date(y, mo - 1, d).getTime();
}

/** 归档行及请求明细都转成 TokenView 的统一结构。 */
function toRow(r, providers, daily, inclusiveApps) {
  const createdAt = daily ? dayToMs(r.date) : Number(r.created_at) * 1000;
  const output = Number(r.output_tokens) || 0;
  const cacheRead = Number(r.cache_read_tokens) || 0;
  const cacheWrite = Number(r.cache_creation_tokens) || 0;
  const inputRaw = Number(r.input_tokens) || 0;
  const sem = Number(r.input_token_semantics);
  // 对齐 CC Switch 的 fresh_input_sql：Claude 等来源的输入本来就是纯新增。
  const includedCache = inclusiveApps.has(r.app_type)
    ? sem === 1 ? cacheRead + cacheWrite : sem === 0 ? cacheRead : 0
    : 0;
  const prompt = inputRaw >= includedCache ? inputRaw - includedCache : inputRaw;
  const successCount = daily
    ? Math.max(0, Number(r.success_count) || 0)
    : Number(r.status_code >= 200 && r.status_code < 300);
  return {
    requestId: daily
      ? ['cc-switch', r.date, r.app_type, r.provider_id, r.model, r.request_model, r.pricing_model].join(':')
      : `cc-switch:request:${r.request_id}`,
    channel: providers.get(r.app_type)?.get(r.provider_id) || PROVIDER_ALIASES.get(r.provider_id)
      || `渠道-${String(r.provider_id).slice(0, 8)}`,
    channelKind: String(r.app_type || ''),
    model: String(r.model || 'unknown'),
    source: 'cc-switch',
    promptTokens: prompt,
    completionTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    totalTokens: prompt + output + cacheRead + cacheWrite,
    callCount: daily ? Math.max(0, Number(r.request_count) || 0) : 1,
    successCount,
    timeGranularity: daily ? 'day' : 'request',
    project: '',
    latencyMs: Math.round(Number(daily ? r.avg_latency_ms : r.latency_ms) || 0),
    ttftMs: Number(r.first_token_ms) || 0,
    status: successCount > 0 ? 1 : 0,
    remark: (daily ? `app=${r.app_type} reqs=${r.request_count} ok=${r.success_count}`
      : `app=${r.app_type} http=${r.status_code}`).concat(` usd=${Number(r.total_cost_usd || 0).toFixed(4)}`).slice(0, 255),
    createdAt
  };
}

/* ---------- 只读快照与版本缓存 ---------- */

const conn = { db: null, dbPath: '', fileId: '', missingPath: '' };
let state = { version: null, rows: [], prices: Object.create(null) };

function closeDb() {
  try {
    if (conn.db) conn.db.close();
  } catch { /* 已关闭或句柄失效 */ }
  conn.db = null;
  conn.dbPath = '';
  conn.fileId = '';
}

function resetState() {
  state = { version: null, rows: [], prices: Object.create(null) };
}

function columnsOf(table) {
  return new Set(conn.db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map((r) => r.name));
}

function loadProviders() {
  const providers = new Map();
  if (!columnsOf('providers').size) return providers;
  for (const p of conn.db.prepare('SELECT id, app_type, name FROM providers').iterate()) {
    if (!providers.has(p.app_type)) providers.set(p.app_type, new Map());
    providers.get(p.app_type).set(p.id, p.name);
  }
  return providers;
}

function loadRollups(rows, providers) {
  const columns = columnsOf('usage_daily_rollups');
  if (!columns.size) return;
  const hasSemantics = columns.has('input_token_semantics');
  const stmt = conn.db.prepare(`
    SELECT date, app_type, provider_id, model,
           ${columns.has('request_model') ? 'request_model' : "'' AS request_model"},
           ${columns.has('pricing_model') ? 'pricing_model' : "'' AS pricing_model"},
           request_count, success_count, input_tokens, output_tokens,
           cache_read_tokens, cache_creation_tokens,
           ${hasSemantics ? 'input_token_semantics' : '0 AS input_token_semantics'},
           total_cost_usd, avg_latency_ms
    FROM usage_daily_rollups
  `);
  const inclusiveApps = hasSemantics ? CACHE_INCLUSIVE_APPS : LEGACY_CACHE_INCLUSIVE_APPS;
  for (const r of stmt.iterate()) {
    const row = toRow(r, providers, true, inclusiveApps);
    if (row.createdAt) rows.push(row);
  }
}

function modelWithoutPrefix(expr) {
  // 与 CC Switch 使用同一 SQLite 模型名归一化规则。
  const model = `TRIM(${expr})`;
  return `NULLIF(LOWER(REPLACE(${model}, RTRIM(${model}, REPLACE(${model}, '/', '')), '')), '')`;
}

function effectiveLogFilter(columns) {
  if (!columns.has('data_source')) return '1 = 1';
  const source = "COALESCE(l.data_source, 'proxy')";
  const hasSemantics = columns.has('input_token_semantics');
  const sessionModel = modelWithoutPrefix('l.model');
  const requestModel = columns.has('request_model') ? modelWithoutPrefix('p.request_model') : 'NULL';
  const appMatch = hasSemantics
    ? "p.app_type IN (l.app_type, CASE WHEN l.app_type = 'claude' THEN 'claude-desktop' ELSE l.app_type END)"
    : 'p.app_type = l.app_type';
  const modelMatch = hasSemantics ? `
    ${modelWithoutPrefix('p.model')} = ${sessionModel}
    OR LOWER(TRIM(p.model)) = 'unknown' OR LOWER(TRIM(l.model)) = 'unknown'
    OR (
      ((l.app_type = 'codex' AND ${source} = 'codex_session')
        OR (l.app_type = 'claude' AND ${source} = 'session_log' AND p.request_id NOT LIKE 'session:%'))
      AND ${requestModel} <> 'unknown' AND ${requestModel} = ${sessionModel}
    )` : `
    LOWER(p.model) = LOWER(l.model) OR LOWER(p.model) = 'unknown' OR LOWER(l.model) = 'unknown'`;
  // 仅去除 CC Switch 内部与成功代理日志重复的会话记录；不跨 TokenView 数据源去重。
  // 对齐 upstream src-tauri/src/services/usage_stats.rs 的 effective_usage_log_filter。
  return `NOT (${source} IN (${SESSION_SOURCES}) AND EXISTS (
    SELECT 1 FROM proxy_request_logs p
    WHERE COALESCE(p.data_source, 'proxy') = 'proxy'
      AND ${appMatch}
      AND p.status_code BETWEEN 200 AND 299
      AND p.input_tokens = l.input_tokens
      AND p.output_tokens = l.output_tokens
      AND p.cache_read_tokens = l.cache_read_tokens
      AND (
        p.cache_creation_tokens = l.cache_creation_tokens
        OR (l.cache_creation_tokens = 0 AND ${source} IN ('codex_session', 'gemini_session', 'opencode_session'))
        ${hasSemantics ? `OR (p.cache_creation_tokens = 0 AND p.input_token_semantics = 0 AND ${source} = 'codex_session')` : ''}
      )
      AND p.created_at BETWEEN l.created_at - 600 AND l.created_at + 600
      AND (${modelMatch})
  ))`;
}

function loadRequests(rows, providers) {
  const columns = columnsOf('proxy_request_logs');
  if (!columns.size) return;
  const hasSemantics = columns.has('input_token_semantics');
  const stmt = conn.db.prepare(`
    SELECT l.request_id, l.app_type, l.provider_id, l.model, l.created_at, l.status_code,
           l.input_tokens, l.output_tokens, l.cache_read_tokens, l.cache_creation_tokens,
           l.latency_ms, l.total_cost_usd,
           ${columns.has('first_token_ms') ? 'l.first_token_ms' : '0 AS first_token_ms'},
           ${hasSemantics ? 'l.input_token_semantics' : '0 AS input_token_semantics'}
    FROM proxy_request_logs l
    WHERE ${effectiveLogFilter(columns)}
  `);
  const inclusiveApps = hasSemantics ? CACHE_INCLUSIVE_APPS : LEGACY_CACHE_INCLUSIVE_APPS;
  for (const r of stmt.iterate()) {
    const row = toRow(r, providers, false, inclusiveApps);
    if (Number.isFinite(row.createdAt) && row.createdAt > 0) rows.push(row);
  }
}

function ensureSynced() {
  const override = process.env.CC_SWITCH_DB_PATH;
  const dbPath = override ? path.resolve(override) : DEFAULT_DB;
  const file = fs.statSync(dbPath, { throwIfNoEntry: false });
  if (!file?.isFile()) {
    closeDb();
    resetState();
    if (conn.missingPath !== dbPath) console.warn(`[cc-switch] 数据库不存在或不是文件: ${dbPath}`);
    conn.missingPath = dbPath;
    return false;
  }
  conn.missingPath = '';
  const fileId = `${file.dev}:${file.ino}:${file.birthtimeMs}`;
  if (!conn.db || conn.dbPath !== dbPath || conn.fileId !== fileId) {
    closeDb();
    resetState();
    conn.db = new DatabaseSync(dbPath, { readOnly: true });
    conn.dbPath = dbPath;
    conn.fileId = fileId;
  }
  const version = conn.db.prepare('PRAGMA data_version').get().data_version;
  if (state.version === version) return true;
  const rows = [];
  let prices;
  conn.db.exec('BEGIN');
  try {
    const providers = loadProviders();
    loadRollups(rows, providers);
    loadRequests(rows, providers);
    prices = loadModelPricing();
    conn.db.exec('COMMIT');
  } catch (e) {
    if (conn.db.isTransaction) conn.db.exec('ROLLBACK');
    throw e;
  }
  rows.sort((a, b) => a.createdAt - b.createdAt);
  state = { version, rows, prices };
  console.info(`[cc-switch] 已同步用量：${rows.length} 条有效记录（含按日归档及请求明细）`);
  return true;
}

/* ---------- 真实缓存价目（model_pricing 表，USD / 百万 tokens） ---------- */

/** 读 model_pricing 表并换算为元/1K；旧库没有价表时回退到 TokenView 价目。 */
function loadModelPricing() {
  const prices = Object.create(null);
  if (!columnsOf('model_pricing').size) return prices;
  try {
    const fx = require('./modelradar').fxUsdCny();
    for (const r of conn.db.prepare(`
      SELECT model_id, input_cost_per_million, output_cost_per_million,
             cache_read_cost_per_million, cache_creation_cost_per_million
      FROM model_pricing
    `).iterate()) {
      const name = String(r.model_id || '').trim();
      if (!name) continue;
      const num = (v) => {
        const n = Number(v);
        return Number.isFinite(n) && n >= 0 ? n : -1;
      };
      const input = num(r.input_cost_per_million);
      const output = num(r.output_cost_per_million);
      const cacheRead = num(r.cache_read_cost_per_million);
      const cacheWrite = num(r.cache_creation_cost_per_million);
      if (input < 0 && output < 0 && cacheRead < 0 && cacheWrite < 0) continue;
      // USD / 百万 -> 元 / 1K（与 modelradar 在线价同口径）
      prices[name] = {
        input: input >= 0 ? input * fx / 1000 : null,
        output: output >= 0 ? output * fx / 1000 : null,
        cacheRead: cacheRead >= 0 ? cacheRead * fx / 1000 : null,
        cacheWrite: cacheWrite >= 0 ? cacheWrite * fx / 1000 : null
      };
    }
  } catch (e) {
    console.warn('[cc-switch] 价目读取失败，回退到 TokenView 价目:', e.message);
    return Object.create(null);
  }
  return prices;
}

/** 各模型真实价目（元 / 1K，含缓存读写单价；null 表示该档未提供）；无数据返回 {} */
function getCachePrices() {
  return state.prices;
}

module.exports = { getRows, getCachePrices, source: 'cc-switch' };

/** 提取时间范围内全部记录（用于聚合与分页） */
function getRows(startMs = 0, endMs = Infinity) {
  try {
    if (!ensureSynced()) return [];
  } catch (e) {
    // 库文件被替换等异常：重置后重试一次，仍失败则本轮视为无数据
    closeDb();
    resetState();
    try {
      if (!ensureSynced()) return [];
    } catch (e2) {
      console.warn('[cc-switch] 数据读取失败，本轮回退为空:', e2.message);
      return [];
    }
  }
  const end = endMs === Infinity ? Number.MAX_SAFE_INTEGER : endMs;
  return state.rows.filter((r) => r.createdAt >= startMs && r.createdAt <= end);
}
