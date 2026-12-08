const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const { inferChannel } = require('./claude-code');
const settings = require('./settings');

const source = 'deepseek-harness';
const defaultDir = path.join(os.homedir(), '.dsh', 'sessions');
const logName = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/;
const maxArchiveBytes = 128 * 1024 * 1024;
const maxFrameBytes = 64 * 1024 * 1024;
const scanConcurrency = 8;
const decompressFrame = zlib.zstdDecompress && promisify(zlib.zstdDecompress);
const frameBoundaryProbe = decompressFrame && zlib.zstdCompressSync(Buffer.alloc(0));
const files = new Map();
let scannedRoot = '';
let scannedSessionFileCount = 0;
let scanReason = '';

function resolveDir() {
  const custom = settings.getDeepSeekHarnessDir();
  if (custom) return path.resolve(custom);
  const sessions = process.env.DSH_SESSIONS_DIR?.trim();
  if (sessions) return path.resolve(sessions);
  const home = process.env.DSH_HOME?.trim();
  return home ? path.resolve(home, 'sessions') : defaultDir;
}

function directoryExists(dir) {
  return !!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory();
}

function status() {
  const dir = resolveDir();
  let reason = scannedRoot === dir ? scanReason : '';
  try {
    if (!directoryExists(dir)) reason = '未找到 DeepSeek Harness 会话目录';
    else if (scannedRoot === dir && !scannedSessionFileCount && !reason && path.basename(dir).toLowerCase() !== 'sessions') {
      reason = '未找到可识别的会话文件，请检查 sessions 目录';
    }
  } catch {
    reason = '无法读取 DeepSeek Harness 会话目录';
  }
  return { dir, dir_setting: settings.getDeepSeekHarnessDir(), healthy: !reason, reason };
}

async function* sessionDirectories(root, onReadError) {
  const projects = await fs.promises.readdir(root, { withFileTypes: true });
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const projectDir = path.join(root, project.name);
    try {
      for (const session of await fs.promises.readdir(projectDir, { withFileTypes: true })) {
        if (session.isDirectory()) yield path.join(projectDir, session.name);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') onReadError(projectDir);
    }
  }
}

async function selectSessionFile(dir) {
  let latest;
  for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
    const match = entry.isFile() && logName.exec(entry.name);
    if (!match) continue;
    const version = Number(match[1] || 0);
    const compressed = !!match[2];
    if (!latest || version > latest.version || (version === latest.version && compressed)) {
      latest = { file: path.join(dir, entry.name), version, compressed };
    }
  }
  return latest;
}

async function* chunks(file, compressed, size, onPartial = () => {}) {
  if (!size) return;
  if (!compressed) {
    yield* fs.createReadStream(file, { end: size - 1 });
    return;
  }
  if (!decompressFrame) throw new Error('当前运行环境不支持 Zstandard 解压');
  if (size > maxArchiveBytes) throw new Error('Zstandard 归档超过读取上限');

  // 按打开时的文件大小读取，运行中的 Harness 可能同时追加下一帧。
  // Node 可能把用尽输入的截断帧当成成功。让解码器看到后续帧，
  // 完整帧会在归档边界内结束，截断帧会报错或消耗探测帧的字节。
  const archiveWithProbe = Buffer.allocUnsafe(size + frameBoundaryProbe.length);
  const input = archiveWithProbe.subarray(0, size);
  frameBoundaryProbe.copy(archiveWithProbe, size);
  const handle = await fs.promises.open(file, 'r');
  try {
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(input, offset, size - offset, offset);
      if (!bytesRead) throw new Error('读取期间会话文件发生变化');
      offset += bytesRead;
    }
  } finally {
    await handle.close();
  }
  // Node 的一次解压调用只消费一帧，下一次从实际消费的字节之后开始。
  let offset = 0;
  while (offset < size) {
    let result;
    try {
      result = await decompressFrame(archiveWithProbe.subarray(offset), {
        info: true,
        maxOutputLength: maxFrameBytes
      });
    } catch (error) {
      // 当前帧可能正由 Harness 写入；保留此前完整帧，不让尾帧损坏抹掉整会话。
      onPartial(error);
      return;
    }
    const { buffer, engine } = result;
    if (!engine.bytesWritten) {
      onPartial(new Error('Zstandard 解压未消耗输入'));
      return;
    }
    if (offset + engine.bytesWritten > size) {
      onPartial(new Error('Zstandard 归档尾帧不完整'));
      return;
    }
    offset += engine.bytesWritten;
    yield buffer;
  }
}

function sampleOf(type, data) {
  if (type === 'compaction/summary') return data.usage;
  if (type === 'assistant/message' && data.usage != null) return data.usage;
  if (!Array.isArray(data.stream)) return null;
  return data.stream.findLast((entry) => entry?.type === 'chunk' && entry.chunk?.type === 'usage')?.chunk.usage;
}

const tokens = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const text = (value) => typeof value === 'string' ? value : '';

async function readSession({ file, compressed, version }, size) {
  if (version !== 4) throw new Error('不支持的 DeepSeek Harness 会话版本');
  const rows = [];
  const decoder = new TextDecoder();
  let pending = '';
  let header;
  let seeded = false;
  let route = {};
  let last = null;
  let title = '';
  let malformedLines = 0;
  let incompleteArchive = false;

  function readLine(line) {
    if (!line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      malformedLines++;
      return;
    }
    if (!header) {
      if (event?.type !== 'session' || event.version !== version) throw new Error('无效的 DeepSeek Harness 会话头');
      header = event;
      seeded = header.isSeeded === true;
      return;
    }
    const data = event?.data;
    if (!data || typeof data !== 'object') return;
    if (event.type === 'session/title') title = text(data.title);
    if (event.type === 'request/header') route = data.header?.config || {};
    if (event.type === 'request/context') {
      route = { provider: text(data.provider) || route.provider, model: text(data.model) || route.model };
    }
    if (event.type === 'session/end-seed') seeded = false;
    if (seeded) return; // 派生会话的历史已在原会话中计入。

    const isCompaction = event.type === 'compaction/summary';
    const isMessage = event.type === 'assistant/message';
    const replacesLast = !isCompaction && last && Number.isInteger(data.turn) && Number.isInteger(data.step)
      && last.turn === data.turn && last.step === data.step;
    if (event.type === 'llm/retry-started') {
      if (replacesLast) last = null;
      return;
    }
    if (!isCompaction && !isMessage && event.type !== 'assistant/attempt') return;
    const usage = sampleOf(event.type, data);
    if (!usage || !Number.isSafeInteger(event.time) || event.time <= 0) return;
    const sessionId = text(header.id) || path.basename(path.dirname(file));
    const promptTokens = tokens(usage.inputTokens);
    const completionTokens = tokens(usage.outputTokens);
    const cacheReadTokens = tokens(usage.cacheReadTokens);
    const cacheWriteTokens = tokens(usage.cacheWriteTokens);
    const model = text(isCompaction ? data.model : route.model) || 'unknown';
    const provider = text(isCompaction ? data.provider : route.provider);
    const interrupted = isMessage && data.interrupted === true;
    let requestId = replacesLast ? rows[last.index].requestId : `${source}:${sessionId}:${event.seq}`;
    if (isMessage && text(data.id)) requestId = `${source}:message:${data.id}`;
    if (isCompaction && text(data.compactionId)) requestId = `${source}:compaction:${data.compactionId}`;
    const row = {
      requestId,
      channel: provider || inferChannel(model),
      channelKind: '',
      model,
      source,
      promptTokens,
      completionTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens: promptTokens + completionTokens + cacheReadTokens + cacheWriteTokens,
      project: path.basename(text(header.cwd)),
      latencyMs: 0,
      status: (isMessage || isCompaction) && !interrupted ? 1 : 0,
      cancelled: interrupted ? 1 : 0,
      sessionId,
      isSubagent: header.delegationDepth > 0 ? 1 : 0,
      createdAt: event.time
    };
    const index = replacesLast ? last.index : rows.length;
    rows[index] = row;
    if (!isCompaction) last = { index, turn: data.turn, step: data.step };
  }

  for await (const chunk of chunks(file, compressed, size, () => { incompleteArchive = true; })) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n');
    pending = lines.pop();
    for (const line of lines) readLine(line);
    if (pending.length > maxFrameBytes) throw new Error('会话记录超过读取上限');
  }
  // 持久日志每条记录以换行结尾，末尾未写完的记录留到下一次刷新。
  if (!header && size) throw new Error('DeepSeek Harness 会话头尚未写完');
  for (const row of rows) row.sessionTitle = title;
  return { rows, partial: incompleteArchive || malformedLines > 0 || !!pending.trim() };
}

async function getRows(startMs = 0, endMs = Infinity) {
  const root = resolveDir();
  if (scannedRoot !== root) {
    files.clear();
    scannedSessionFileCount = 0;
  }
  scannedRoot = root;
  const seen = new Set();
  const unreadProjects = new Set();
  const reasons = new Set();
  const partialReason = '部分会话记录不完整或格式损坏，已保留可读取记录';
  const readErrors = new Map();
  let sessionFileCount = 0;
  let archiveRead = Promise.resolve();
  let batch = [];

  async function readDirectory(dir) {
    seen.add(dir);
    try {
      const session = await selectSessionFile(dir);
      if (!session) {
        files.delete(dir);
        readErrors.delete(dir);
        return;
      }
      const { file } = session;
      sessionFileCount++;
      const previous = files.get(dir);
      const { size, mtimeMs, ctimeMs } = await fs.promises.stat(file);
      if (previous?.file === file && previous.size === size && previous.mtimeMs === mtimeMs && previous.ctimeMs === ctimeMs) {
        if (previous.partial) reasons.add(partialReason);
        readErrors.delete(dir);
        return;
      }
      // 同时只读取一个压缩归档，限制整轮扫描的解压内存。
      const read = session.compressed
        ? (archiveRead = archiveRead.catch(() => {}).then(() => readSession(session, size)))
        : readSession(session, size);
      const result = await read;
      files.set(dir, { file, size, mtimeMs, ctimeMs, ...result });
      readErrors.delete(dir);
      if (result.partial) reasons.add(partialReason);
    } catch (error) {
      if (error.code === 'ENOENT') {
        files.delete(dir);
        readErrors.delete(dir);
      } else {
        readErrors.set(dir, error instanceof SyntaxError ? '会话记录格式无效' : error.code ? '无法读取会话文件' : error.message);
      }
    }
  }

  try {
    for await (const dir of sessionDirectories(root, (project) => unreadProjects.add(project))) {
      batch.push(dir);
      if (batch.length === scanConcurrency) {
        await Promise.all(batch.map(readDirectory));
        batch = [];
      }
    }
    await Promise.all(batch.map(readDirectory));
    for (const dir of files.keys()) {
      if (!seen.has(dir) && !unreadProjects.has(path.dirname(dir))) files.delete(dir);
    }
    for (const [dir, reason] of readErrors) {
      if (!seen.has(dir) && !unreadProjects.has(path.dirname(dir))) readErrors.delete(dir);
      else reasons.add(reason);
    }
    if (unreadProjects.size) reasons.add('部分项目目录无法读取');
    scanReason = [...reasons].join('；');
  } catch (error) {
    if (error.code === 'ENOENT' && !seen.size) files.clear();
    scanReason = '无法完整扫描 DeepSeek Harness 会话目录';
  }
  scannedSessionFileCount = sessionFileCount;
  const rows = new Map();
  for (const entry of files.values()) {
    for (const row of entry.rows) {
      if (!rows.has(row.requestId)) rows.set(row.requestId, row);
    }
  }
  return [...rows.values()].filter((row) => row.createdAt >= startMs && row.createdAt <= endMs);
}

async function validateDir(dir) {
  const root = path.resolve(dir);
  const entries = await fs.promises.readdir(root, { withFileTypes: true });
  if (entries.some((entry) => entry.isDirectory() && entry.name.toLowerCase() === 'sessions')) {
    return { valid: false, reason: '请选择 sessions 子目录，而不是其上级目录' };
  }
  let hasUnsupportedFile = false;
  for (const project of entries) {
    if (!project.isDirectory()) continue;
    const projectDir = path.join(root, project.name);
    for (const session of await fs.promises.readdir(projectDir, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      const file = await selectSessionFile(path.join(projectDir, session.name));
      if (file?.version === 4) return { valid: true, reason: '' };
      if (file) hasUnsupportedFile = true;
    }
  }
  if (hasUnsupportedFile) return { valid: false, reason: '目录中没有受支持的 DeepSeek Harness v4 会话文件' };
  if (path.basename(root).toLowerCase() !== 'sessions') {
    return { valid: false, reason: '目录中未找到 DeepSeek Harness 会话文件，请选择 sessions 目录' };
  }
  return { valid: true, reason: '' };
}

module.exports = { source, getRows, status, validateDir };
