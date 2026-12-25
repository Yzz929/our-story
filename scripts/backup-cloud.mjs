#!/usr/bin/env node
/**
 * our-story 云端只读完整备份。
 *
 * 用法：node scripts/backup-cloud.mjs [--out <dir>] [--no-storage]
 *
 * - 读取 src/data/cloud-config.json（url / anonKey / table / bucket），
 *   只读导出 site 表 id=1 的整行，以及 photos 存储桶的全部对象（含 music/ 等目录）。
 * - 先在隐藏的 .partial-* 目录落盘，全部成功后再重命名为最终备份目录。
 * - 不修改云端；不把 key 写入备份或打印到输出；Node 内置模块，无第三方依赖。
 */
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_PATH);
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '..');
const DEFAULT_CONFIG_PATH = path.join(PROJECT_ROOT, 'src', 'data', 'cloud-config.json');

const BACKUP_FORMAT = 'our-story-cloud-backup';
const BACKUP_FORMAT_VERSION = 1;
const DEFAULT_TABLE = 'site';
const DEFAULT_BUCKET = 'photos';
const COUNT_FIELDS = ['milestones', 'gallery', 'anniversaries', 'quotes'];

const LIST_PAGE_SIZE = 1000;
const MAX_LIST_PAGES_PER_PREFIX = 10_000;
const MAX_STORAGE_DEPTH = 64;
const DOWNLOAD_CONCURRENCY = 5;
const MAX_ATTEMPTS = 3;
const API_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;
const RETRY_BASE_DELAY_MS = 500;
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

const USAGE = `用法：
  node scripts/backup-cloud.mjs [--out <dir>] [--no-storage]

默认（推荐，一条命令完成全量只读备份）：
  node scripts/backup-cloud.mjs
  读取 src/data/cloud-config.json，导出 site 表 id=1 的整行和存储桶的全部对象，
  成功后在项目 backups/ 下生成 our-story-YYYYMMDD-HHmmss/。
  默认输出位置按脚本所在目录解析，因此在任何当前目录执行都一样。

选项：
  --out <dir>    指定输出目录（相对路径按当前目录解析；已存在时拒绝覆盖）
  --no-storage   只备份站点数据，跳过存储桶对象（不完整备份，manifest 会带警告）
  -h, --help     显示本帮助

说明：
  - 只读导出，不修改云端；失败时退出码为 1，并清理本次的 .partial-* 临时目录。
  - stdout 只输出计数、文件数、总大小、警告数和备份目录；不输出 key 或站点内容。
  - 存储文件逐个校验 HTTP 状态、字节数（元数据有 size 时）和 SHA-256。
`;

// 只在出错信息里做兜底净化，正常输出永远不拼接 key。
let configuredSecrets = [];

function redact(value) {
  let text = String(value ?? '');
  for (const secret of [...configuredSecrets].sort((a, b) => b.length - a.length)) {
    if (secret) text = text.split(secret).join('[REDACTED]');
  }
  text = text.replace(/sb_(?:publishable|secret)_[A-Za-z0-9_-]+/g, '[REDACTED]');
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]');
  return text;
}

function errorMessage(err) {
  if (err instanceof Error) return redact(err.message || err.name);
  return redact(String(err));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pathExists(target) {
  try {
    await access(target);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

function defaultLog(message) {
  process.stderr.write(`${message}\n`);
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function formatTimestamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function formatMegabytes(bytes) {
  return (bytes / 1024 / 1024).toFixed(2);
}

async function chooseUniqueOutputDir(baseDir, baseName) {
  for (let i = 1; i <= 9999; i += 1) {
    const candidate = path.join(baseDir, i === 1 ? baseName : `${baseName}-${i}`);
    if (!(await pathExists(candidate))) return candidate;
  }
  throw new Error('无法在备份目录中选择唯一的输出目录');
}

// ---------------------------------------------------------------------------
// 配置与请求
// ---------------------------------------------------------------------------

export async function loadConfig(configPath = DEFAULT_CONFIG_PATH) {
  let text;
  try {
    text = await readFile(configPath, 'utf8');
  } catch (err) {
    throw new Error(`无法读取 Supabase 配置（${configPath}）：${err?.code || errorMessage(err)}`);
  }

  let cfg;
  try {
    cfg = JSON.parse(text);
  } catch {
    throw new Error(`Supabase 配置不是合法 JSON：${configPath}`);
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new Error('Supabase 配置必须是 JSON 对象');
  }

  const url = typeof cfg.url === 'string' ? cfg.url.trim() : '';
  const anonKey = typeof cfg.anonKey === 'string' ? cfg.anonKey.trim() : '';
  if (!url || !anonKey) {
    throw new Error('Supabase 配置缺少 url 或 anonKey（请检查 src/data/cloud-config.json）');
  }

  // 先登记待脱敏的 key，再继续校验/发起请求。
  configuredSecrets = [...new Set([anonKey, encodeURIComponent(anonKey)])].filter(Boolean);

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error('Supabase 配置里的 url 不是合法地址');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('Supabase 配置里的 url 只支持 http/https');
  }
  if (parsedUrl.search || parsedUrl.hash) {
    throw new Error('Supabase 配置里的 url 不应带有查询参数或锚点');
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error('Supabase 配置里的 url 不应包含账号密码');
  }

  const pickName = (value, fallback, field) => {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value !== 'string' || !value.trim()) throw new Error(`Supabase 配置字段 ${field} 无效`);
    const picked = value.trim();
    if (/[\\/?#]/.test(picked)) throw new Error(`Supabase 配置字段 ${field} 不能包含斜杠、问号或井号`);
    return picked;
  };
  const table = pickName(cfg.table, DEFAULT_TABLE, 'table');
  const bucket = pickName(cfg.bucket, DEFAULT_BUCKET, 'bucket');
  const normalizedUrl = url.replace(/\/+$/, '');
  const baseUrl = new URL(normalizedUrl);
  const refMatch = baseUrl.hostname.match(/^([a-z0-9-]+)\.supabase\.(?:co|in)$/i);

  return {
    url: normalizedUrl,
    anonKey,
    table,
    bucket,
    projectRef: refMatch ? refMatch[1] : null,
  };
}

/** 与 src/data/cloud.ts 一致：apikey 必带；只有旧版 eyJ 开头的 JWT 才加 Bearer。 */
function authHeaders(config, extra = {}) {
  const headers = { apikey: config.anonKey, ...extra };
  if (config.anonKey.startsWith('eyJ')) headers.Authorization = `Bearer ${config.anonKey}`;
  return headers;
}

class HttpStatusError extends Error {
  constructor(message, status, retryable) {
    super(message);
    this.name = 'HttpStatusError';
    this.status = status;
    this.retryable = retryable;
  }
}

function isRetryableStatus(status) {
  return RETRYABLE_STATUS.has(status) || (status >= 500 && status <= 599);
}

async function readErrorSnippet(res, maxBytes = 2048, maxChars = 400) {
  try {
    if (!res.body) return '';
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      chunks.push(chunk);
      total += chunk.length;
    }
    await reader.cancel().catch(() => {});
    const text = redact(Buffer.concat(chunks).toString('utf8')).replace(/\s+/g, ' ').trim();
    return text.slice(0, maxChars);
  } catch {
    // 错误响应体只是诊断辅助，读不到不影响主流程/错误码。
    return '';
  }
}

/**
 * 执行请求；超时覆盖“拿到响应 + onResponse 消费响应体”的全过程。
 * 网络错误与 408/425/429/5xx 做有限重试；4xx（除少数）和业务校验错误不重试。
 */
async function fetchWithRetry(url, init, { label, timeoutMs = API_TIMEOUT_MS, attempts = MAX_ATTEMPTS }, onResponse) {
  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...init, signal: controller.signal });
      if (!res.ok) {
        const snippet = await readErrorSnippet(res);
        const retryable = isRetryableStatus(res.status);
        const detail = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}${snippet ? `（${snippet}）` : ''}`;
        const err = new HttpStatusError(redact(`${label}失败：${detail}`), res.status, retryable);
        if (retryable && attempt < attempts) {
          lastError = err;
          await sleep(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
          continue;
        }
        throw err;
      }
      return await onResponse(res);
    } catch (err) {
      if (err instanceof HttpStatusError) throw err;

      const detail = controller.signal.aborted
        ? `请求超时（超过 ${timeoutMs} ms）`
        : errorMessage(err);
      lastError = new Error(redact(`${label}失败：${detail}`));
      if (attempt < attempts) {
        await sleep(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
        continue;
      }
      throw new Error(redact(`${label}失败（已尝试 ${attempts} 次）：${detail}`));
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError ?? new Error(redact(`${label}失败`));
}

async function fetchSiteRow(config) {
  const url = `${config.url}/rest/v1/${encodeURIComponent(config.table)}?id=eq.1&select=*`;
  const payload = await fetchWithRetry(
    url,
    { headers: authHeaders(config, { Accept: 'application/json' }) },
    { label: `读取站点行（${config.table}，id=1）`, timeoutMs: API_TIMEOUT_MS },
    async (res) => {
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch {
        throw new Error('PostgREST 返回的不是合法 JSON');
      }
    }
  );

  if (!Array.isArray(payload)) throw new Error('PostgREST 返回格式异常：期望是行数组');
  if (payload.length === 0) throw new Error(`站点表 ${config.table} 中没有 id=1 的行`);
  if (payload.length > 1) throw new Error(`站点表 ${config.table} 的 id=1 返回了 ${payload.length} 行，无法确定要备份哪一行`);

  const row = payload[0];
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('PostgREST 返回的站点行格式异常');
  if (row.id !== 1 && row.id !== '1') throw new Error('PostgREST 返回的站点行 id 不是 1');
  if (!row.data || typeof row.data !== 'object' || Array.isArray(row.data)) throw new Error('站点行缺少 data 对象');
  return row;
}

async function listStoragePage(config, prefix, offset) {
  const url = `${config.url}/storage/v1/object/list/${encodeURIComponent(config.bucket)}`;
  const body = JSON.stringify({
    prefix,
    limit: LIST_PAGE_SIZE,
    offset,
    sortBy: { column: 'name', order: 'asc' },
  });
  const label = prefix ? `列出存储目录 ${prefix}` : '列出存储桶根目录';
  const payload = await fetchWithRetry(
    url,
    {
      method: 'POST',
      headers: authHeaders(config, { 'Content-Type': 'application/json', Accept: 'application/json' }),
      body,
    },
    { label, timeoutMs: API_TIMEOUT_MS },
    async (res) => {
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch {
        throw new Error('Storage list 返回的不是合法 JSON');
      }
    }
  );

  if (!Array.isArray(payload)) {
    throw new Error(`Storage list 返回格式异常（prefix="${prefix}"）：期望数组`);
  }
  return payload;
}

// ---------------------------------------------------------------------------
// 存储桶递归枚举与下载
// ---------------------------------------------------------------------------

function validateLeafName(name, parentPrefix) {
  const where = parentPrefix ? `目录 ${parentPrefix}` : '根目录';
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error(`${where} 中存在空文件名条目`);
  }
  const shown = JSON.stringify(name).slice(0, 120);
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) {
    throw new Error(`${where} 中存在不安全的条目名：${shown}`);
  }
  // Node 在 Windows 上无法原样写出这些名字，遇到时宁可明确失败也不要漏备份或覆盖。
  if (process.platform === 'win32') {
    if (/[<>:"|?*\u0000-\u001f]/.test(name)) {
      throw new Error(`${where} 中的条目名含 Windows 不支持写出的字符：${shown}`);
    }
    if (/[. ]$/.test(name)) {
      throw new Error(`${where} 中的条目名以点或空格结尾，Windows 无法原样保存：${shown}`);
    }
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) {
      throw new Error(`${where} 中的条目名是 Windows 保留名：${shown}`);
    }
  }
  return name;
}

/** 当前 Storage API 的目录伪条目：id 为 null（metadata 也为 null，偶尔可能是空对象）。 */
function isFolderEntry(item) {
  if (item.id !== null && item.id !== undefined) return false;
  const meta = item.metadata;
  return meta === null || meta === undefined || (typeof meta === 'object' && !Array.isArray(meta) && Object.keys(meta).length === 0);
}

function parseObjectSize(metadata, fullPath) {
  for (const raw of [metadata?.size, metadata?.contentLength]) {
    if (raw === undefined || raw === null || raw === '') continue;
    const n = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new Error(`对象大小元数据无效：storage/${fullPath}`);
    }
    return n;
  }
  return null;
}

/**
 * 递归列出桶内全部对象。
 * - 每层用 limit=1000 的 list API 分页，直到返回空页（即使服务端把单页压到更小也不会漏）。
 * - 目录（id 为 null）用 prefix="music"、prefix="music/sub" 继续递归。
 * - 记录已访问目录与对象路径，重复条目去重，但同一路径出现冲突信息时明确失败，避免死循环或静默漏数据。
 */
export async function listStorageObjects(config) {
  const filesByPath = new Map();
  const folderPrefixes = new Set();
  const visitedPrefixes = new Set();
  const queue = [{ prefix: '', depth: 0 }];

  while (queue.length > 0) {
    const { prefix, depth } = queue.shift();
    if (visitedPrefixes.has(prefix)) continue;
    visitedPrefixes.add(prefix);

    const seenEntries = new Set();
    let offset = 0;
    for (let pageNumber = 1; ; pageNumber += 1) {
      if (pageNumber > MAX_LIST_PAGES_PER_PREFIX) {
        throw new Error(`列出存储目录 ${prefix || '/'} 时分页次数超过上限，已中止`);
      }
      const page = await listStoragePage(config, prefix, offset);
      if (page.length === 0) break;

      let fresh = 0;
      for (const item of page) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          throw new Error(`Storage list 返回了无效条目（prefix="${prefix}"）`);
        }
        validateLeafName(item.name, prefix);
        const fullPath = prefix ? `${prefix}/${item.name}` : item.name;
        const isFolder = isFolderEntry(item);

        if (isFolder) {
          const entryKey = `d\0${item.id ?? ''}\0${item.name}`;
          if (seenEntries.has(entryKey)) continue;
          seenEntries.add(entryKey);
          fresh += 1;

          if (filesByPath.has(fullPath)) {
            throw new Error(`存储桶中同一路径同时出现文件和目录：storage/${fullPath}`);
          }
          if (folderPrefixes.has(fullPath)) continue;
          if (depth + 1 > MAX_STORAGE_DEPTH) {
            throw new Error(`存储目录嵌套超过 ${MAX_STORAGE_DEPTH} 层：storage/${fullPath}`);
          }
          folderPrefixes.add(fullPath);
          queue.push({ prefix: fullPath, depth: depth + 1 });
          continue;
        }

        if (typeof item.id !== 'string' || item.id.length === 0) {
          throw new Error(`存储文件条目的 id 无效：storage/${fullPath}`);
        }
        if (!item.metadata || typeof item.metadata !== 'object' || Array.isArray(item.metadata)) {
          throw new Error(`存储文件条目缺少 metadata：storage/${fullPath}`);
        }
        const expectedSize = parseObjectSize(item.metadata, fullPath);
        const entryKey = `f\0${item.id}\0${item.name}\0${expectedSize ?? ''}`;
        if (seenEntries.has(entryKey)) continue;
        seenEntries.add(entryKey);
        fresh += 1;

        if (folderPrefixes.has(fullPath)) {
          throw new Error(`存储桶中同一路径同时出现文件和目录：storage/${fullPath}`);
        }
        const existing = filesByPath.get(fullPath);
        if (existing) {
          if (existing.id === item.id && existing.expectedSize === expectedSize) continue;
          throw new Error(`存储桶中同一路径出现不一致的重复文件条目：storage/${fullPath}`);
        }
        filesByPath.set(fullPath, { path: fullPath, id: item.id, expectedSize });
      }

      if (fresh === 0) {
        throw new Error(`列出存储目录 ${prefix || '/'} 时分页没有前进（offset=${offset}），已中止以免死循环`);
      }
      offset += page.length;
    }
  }

  return [...filesByPath.values()].sort((a, b) => compareText(a.path, b.path));
}

function encodePathSegment(segment) {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function publicObjectUrl(config, objectPath) {
  const encodedPath = objectPath.split('/').map(encodePathSegment).join('/');
  return `${config.url}/storage/v1/object/public/${encodeURIComponent(config.bucket)}/${encodedPath}`;
}

function resolveStorageTarget(partialDir, objectPath) {
  const storageRoot = path.resolve(partialDir, 'storage');
  const target = path.resolve(storageRoot, ...objectPath.split('/'));
  if (!target.startsWith(storageRoot + path.sep)) {
    throw new Error(`存储对象路径越界：storage/${objectPath}`);
  }
  return target;
}

async function downloadObject(config, item, partialDir) {
  const url = publicObjectUrl(config, item.path);
  const target = resolveStorageTarget(partialDir, item.path);
  await mkdir(path.dirname(target), { recursive: true });

  return fetchWithRetry(
    url,
    { headers: { Accept: '*/*' } },
    { label: `下载 storage/${item.path}`, timeoutMs: DOWNLOAD_TIMEOUT_MS, attempts: MAX_ATTEMPTS },
    async (res) => {
      await rm(target, { force: true }).catch(() => {});
      if (!res.body) throw new Error('存储响应没有 body');

      let expectedSize = item.expectedSize;
      if (expectedSize === null) {
        const contentLength = res.headers.get('content-length');
        if (contentLength && /^\d+$/.test(contentLength)) expectedSize = Number(contentLength);
      }

      let bytes = 0;
      const hash = createHash('sha256');
      const out = createWriteStream(target);
      try {
        await pipeline(
          Readable.fromWeb(res.body),
          async function* (source) {
            for await (const chunk of source) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              bytes += buf.length;
              hash.update(buf);
              yield buf;
            }
          },
          out
        );
      } catch (err) {
        await rm(target, { force: true }).catch(() => {});
        throw err;
      }

      if (expectedSize !== null && bytes !== expectedSize) {
        await rm(target, { force: true }).catch(() => {});
        throw new Error(`字节数校验失败（metadata 期望 ${expectedSize}，实际 ${bytes}）`);
      }
      return { path: `storage/${item.path}`, size: bytes, sha256: hash.digest('hex') };
    }
  );
}

/** 小并发池；首个错误后不再派发新任务，等在途任务结束，再抛错，便于安全清理 partial 目录。 */
async function mapWithConcurrency(items, limit, worker, onProgress) {
  const results = new Array(items.length);
  let next = 0;
  let firstError = null;
  let completed = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);

  async function run() {
    while (firstError === null) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index], index);
        completed += 1;
        onProgress?.(completed, items.length);
      } catch (err) {
        if (firstError === null) firstError = err;
        return;
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => run()));
  if (firstError) throw firstError;
  return results;
}

// ---------------------------------------------------------------------------
// 引用检查、manifest、README
// ---------------------------------------------------------------------------

function collectStorageReferences(data, config) {
  const base = new URL(config.url);
  const basePath = base.pathname.replace(/\/+$/, '');
  const prefix = `${basePath}/storage/v1/object/public/${encodeURIComponent(config.bucket)}/`;
  const references = [];

  function visit(value, field) {
    if (typeof value === 'string') {
      if (!/^https?:\/\//i.test(value)) return;
      let u;
      try {
        u = new URL(value);
      } catch {
        return;
      }
      if (u.origin !== base.origin || !u.pathname.startsWith(prefix)) return;
      const encoded = u.pathname.slice(prefix.length);
      if (!encoded) return;
      let objectPath;
      try {
        objectPath = encoded.split('/').map(decodeURIComponent).join('/');
      } catch {
        objectPath = encoded;
      }
      references.push({ field: field || '(data)', objectPath });
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((entry, index) => visit(entry, `${field}[${index}]`));
      return;
    }
    if (value && typeof value === 'object') {
      for (const [key, entry] of Object.entries(value)) visit(entry, field ? `${field}.${key}` : key);
    }
  }

  visit(data, 'data');
  return references;
}

function countSiteData(data, warnings) {
  const counts = {};
  for (const field of COUNT_FIELDS) {
    const value = data[field];
    if (Array.isArray(value)) {
      counts[field] = value.length;
    } else {
      counts[field] = 0;
      warnings.push({
        type: 'invalid-site-field',
        field: `data.${field}`,
        message: '字段不是数组，计数按 0 记录；原文仍完整保存在 site-row.json / site-data.json',
      });
    }
  }
  return counts;
}

function buildReadme({ table, bucket, includeStorage }) {
  const storageLine = includeStorage
    ? `  storage/        存储桶 ${bucket} 全部对象的原样镜像（保留相对路径和目录结构）`
    : '  （本次使用了 --no-storage：没有下载 storage/，不是完整备份；请另行备份存储桶。）';
  const restoreFiles = includeStorage
    ? `  1. 文件：在 Supabase Dashboard → Storage → ${bucket} 中，按 storage/ 下的相同相对路径重新上传
     所有对象，保持文件名、目录结构与 public 访问不变（可用 Dashboard 或项目脚本）。`
    : `  1. 文件：本备份未包含 storage/；请先另行备份或恢复存储桶 ${bucket} 的全部对象，
     恢复时同样保持相对路径、文件名与 public 访问不变。`;
  return [
    'our-story 云端备份（私密内容，请妥善保管）',
    '',
    '⚠ 本备份包含站点原文、照片、音频等私密内容，可能涉及姓名和个人回忆。',
    '  请勿提交到公开 Git 仓库，也不要上传到公开网盘、公开站点或任何公开位置。',
    '  建议只保存在自己的电脑或加密的私有存储中。备份文件不包含 Supabase key。',
    '',
    '目录内容：',
    `  site-row.json   ${table} 表 id=1 的完整原始行（id / data / updated_at），用于精确恢复`,
    '  site-data.json  仅站点内容（SiteData），方便应用导入或合并',
    '  manifest.json   备份格式版本、导出时间、计数、总字节数及每个文件的 SHA-256',
    storageLine,
    '',
    '恢复思路（先另存当前云端，再在测试环境演练；不要直接覆盖尚未备份的数据）：',
    restoreFiles,
    `  2. 数据：把 site-row.json 里的 data 原样写回 ${table} 表 id=1 这一行（upsert/更新），`,
    '     可用 Supabase Dashboard 的 Table Editor，或项目脚本 / PostgREST；updated_at 可改为恢复时间。',
    '  3. 校验：对照 manifest.json 的 counts、fileCount、totalBytes 与 files[].sha256，随后打开站点检查。',
    '',
  ].join('\n');
}

async function writeJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
}

function printSummary(result, write = (text) => process.stdout.write(text)) {
  const { outputDir, manifest: m } = result;
  write(
    [
      '备份完成',
      `  milestones: ${m.counts.milestones}`,
      `  gallery: ${m.counts.gallery}`,
      `  anniversaries: ${m.counts.anniversaries}`,
      `  quotes: ${m.counts.quotes}`,
      `  fileCount: ${m.fileCount}`,
      `  totalBytes: ${m.totalBytes}`,
      `  totalMB: ${formatMegabytes(m.totalBytes)}`,
      `  warnings: ${m.warnings.length}`,
      `  output: ${outputDir}`,
      '',
    ].join('\n')
  );
}

// ---------------------------------------------------------------------------
// 主备份流程
// ---------------------------------------------------------------------------

export async function runBackup({
  configPath = DEFAULT_CONFIG_PATH,
  outArg = null,
  includeStorage = true,
  cwd = process.cwd(),
  projectRoot = PROJECT_ROOT,
  now = new Date(),
  log = defaultLog,
} = {}) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error('内部错误：无效的备份时间');
  const config = await loadConfig(configPath);

  let finalDir;
  if (outArg !== null && outArg !== undefined) {
    if (typeof outArg !== 'string' || outArg.trim() === '') throw new Error('--out 需要非空目录');
    finalDir = path.resolve(cwd, outArg);
    if (finalDir === path.parse(finalDir).root) throw new Error('--out 不能指向磁盘根目录');
    if (await pathExists(finalDir)) throw new Error(`输出目录已存在，拒绝覆盖：${finalDir}`);
  } else {
    const backupRoot = path.join(projectRoot, 'backups');
    try {
      await mkdir(backupRoot, { recursive: true });
    } catch (err) {
      throw new Error(`无法创建备份目录 ${backupRoot}：${errorMessage(err)}`);
    }
    finalDir = await chooseUniqueOutputDir(backupRoot, `our-story-${formatTimestamp(now)}`);
  }

  const parentDir = path.dirname(finalDir);
  try {
    await mkdir(parentDir, { recursive: true });
  } catch (err) {
    throw new Error(`无法创建输出父目录 ${parentDir}：${errorMessage(err)}`);
  }
  if (await pathExists(finalDir)) throw new Error(`输出目录已存在，拒绝覆盖：${finalDir}`);

  // 与最终目录同盘、同父目录，成功后再 rename；失败/被杀时留下带 .partial- 标记的目录。
  const partialDir = path.join(
    parentDir,
    `.${path.basename(finalDir)}.partial-${process.pid}-${randomBytes(4).toString('hex')}`
  );
  let partialCreated = false;
  let committed = false;

  try {
    log(`读取站点行（${config.table}，id=1）...`);
    const row = await fetchSiteRow(config);

    const warnings = [];
    if (!includeStorage) {
      warnings.push({
        type: 'storage-skipped',
        message: '使用了 --no-storage，未备份存储桶对象；本备份不是完整备份。',
      });
    }
    const counts = countSiteData(row.data, warnings);

    let objects = [];
    if (includeStorage) {
      log(`递归列出存储桶 ${config.bucket} ...`);
      objects = await listStorageObjects(config);
      log(`发现 ${objects.length} 个存储对象。`);
    }

    await mkdir(partialDir, { recursive: false });
    partialCreated = true;
    if (includeStorage) await mkdir(path.join(partialDir, 'storage'), { recursive: true });

    await writeJson(path.join(partialDir, 'site-row.json'), row);
    await writeJson(path.join(partialDir, 'site-data.json'), row.data);

    let fileResults = [];
    if (includeStorage) {
      if (objects.length > 0) {
        log(`下载并校验 ${objects.length} 个对象（并发 ${DOWNLOAD_CONCURRENCY}）...`);
      }
      fileResults = await mapWithConcurrency(
        objects,
        DOWNLOAD_CONCURRENCY,
        (item) => downloadObject(config, item, partialDir),
        (done, total) => {
          if (done === total || done % 25 === 0) log(`  已校验 ${done}/${total}`);
        }
      );
      fileResults.sort((a, b) => compareText(a.path, b.path));

      const objectPaths = new Set(objects.map((item) => item.path));
      for (const ref of collectStorageReferences(row.data, config)) {
        if (!objectPaths.has(ref.objectPath)) {
          warnings.push({
            type: 'missing-storage-reference',
            field: ref.field,
            path: ref.objectPath,
          });
        }
      }
    }

    const totalBytes = fileResults.reduce((sum, file) => sum + file.size, 0);
    const manifest = {
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      exportedAt: now.toISOString(),
      source: {
        url: config.url,
        ref: config.projectRef,
        table: config.table,
        bucket: config.bucket,
      },
      storageIncluded: includeStorage,
      rowUpdatedAt: row.updated_at ?? null,
      counts,
      fileCount: fileResults.length,
      totalBytes,
      files: fileResults,
      warnings,
    };

    log('写入 manifest.json 与 README.txt ...');
    await writeJson(path.join(partialDir, 'manifest.json'), manifest);
    await writeFile(
      path.join(partialDir, 'README.txt'),
      buildReadme({ table: config.table, bucket: config.bucket, includeStorage }),
      { encoding: 'utf8', flag: 'wx' }
    );

    if (await pathExists(finalDir)) throw new Error(`输出目录已存在，拒绝覆盖：${finalDir}`);
    log(`提交备份目录 ${finalDir} ...`);
    await rename(partialDir, finalDir);
    committed = true;
    return { outputDir: finalDir, manifest };
  } catch (err) {
    if (partialCreated && !committed) {
      try {
        await rm(partialDir, { recursive: true, force: true });
      } catch (cleanupErr) {
        const note = `；临时目录未能清理（已标记为 partial）：${partialDir}（${errorMessage(cleanupErr)}）`;
        if (err instanceof Error) {
          err.message = redact(err.message + note);
        } else {
          throw new Error(redact(`${errorMessage(err)}${note}`));
        }
      }
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function parseArgs(argv) {
  let out = null;
  let includeStorage = true;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--no-storage') {
      includeStorage = false;
    } else if (arg === '--out' || arg.startsWith('--out=')) {
      if (out !== null) throw new Error('--out 只能指定一次');
      let value;
      if (arg === '--out') {
        value = argv[i + 1];
        i += 1;
        if (value === undefined || value === '' || value.startsWith('-')) {
          throw new Error('--out 缺少目录参数');
        }
      } else {
        value = arg.slice('--out='.length);
      }
      if (!value) throw new Error('--out 缺少目录参数');
      out = value;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  return { out, includeStorage, help };
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`备份失败：${errorMessage(err)}（用 --help 查看用法）\n`);
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }
  const result = await runBackup({ outArg: args.out, includeStorage: args.includeStorage });
  printSummary(result);
}

const invokedDirectly = (() => {
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  if (!process.argv[1]) return false;
  const entry = path.resolve(process.argv[1]);
  return process.platform === 'win32'
    ? entry.toLowerCase() === SCRIPT_PATH.toLowerCase()
    : entry === SCRIPT_PATH;
})();

if (invokedDirectly) {
  main().catch((err) => {
    process.stderr.write(`备份失败：${errorMessage(err)}\n`);
    process.exitCode = 1;
  });
}
