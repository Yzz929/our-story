// 验收：云端不可达时的缓存兜底、明确提示、编辑拦截、恢复重连
// 用法（口令不写进仓库）：$env:GATE_PASS="你的口令"; node scripts/check-resilience.mjs
// 注意：测试只在浏览器里拦截 Supabase REST 请求，不会改云端数据。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(ROOT);

const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = Number(process.env.TEST_PORT || 5192);
const CDP_PORT = Number(process.env.CDP_PORT || 9678);
const PROFILE = path.join(ROOT, '_tmp', 'edge-resilience');
const LIVE_URL = process.env.APP_URL?.trim();
const APP = LIVE_URL ? LIVE_URL.replace(/[?#].*$/, '') : `http://127.0.0.1:${PORT}/`;
const SHOT_DIR = path.join(ROOT, 'docs', 'preview');
const GATE_PASS = process.env.GATE_PASS;
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/data/cloud-config.json'), 'utf8'));

if (!GATE_PASS) throw new Error('请先设置 GATE_PASS 环境变量（口令不写进仓库）');

fs.rmSync(PROFILE, { recursive: true, force: true });
fs.mkdirSync(SHOT_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { target: APP, steps: {}, errors: [] };

// 先读一次真实云端，作为数量基准（只读）
const cloudRes = await fetch(`${cfg.url}/rest/v1/${cfg.table || 'site'}?id=eq.1&select=data`, {
  headers: { apikey: cfg.anonKey },
});
if (!cloudRes.ok) throw new Error(`读取云端失败：${cloudRes.status}`);
const cloudData = (await cloudRes.json())[0]?.data;
const expected = cloudData?.milestones?.length ?? 0;
out.cloudMilestones = expected;
if (!expected) throw new Error('云端没有回忆数据，无法验收');

const server = LIVE_URL ? null : spawn(process.execPath, ['scripts/serve.mjs', 'dist', String(PORT), '127.0.0.1'], { stdio: 'ignore' });
const proc = spawn(
  EDGE,
  ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--autoplay-policy=no-user-gesture-required',
    `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${PROFILE}`, 'about:blank'],
  { stdio: 'ignore' }
);

let ws;
try {
  if (server) {
    for (let i = 0; i < 80; i++) {
      try {
        const r = await fetch(APP);
        if (r.ok) break;
      } catch {}
      await sleep(150);
    }
  }

  async function target() {
    for (let i = 0; i < 80; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
        const p = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (p) return p;
      } catch {}
      await sleep(200);
    }
    throw new Error('devtools 未就绪');
  }

  ws = new WebSocket((await target()).webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  let failApi = false;
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
      return;
    }
    if (m.method === 'Runtime.exceptionThrown') {
      out.errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    }
    if (m.method === 'Fetch.requestPaused') {
      const req = m.params.request;
      if (failApi && req.url.includes('supabase.co/rest/')) {
        send('Fetch.failRequest', { requestId: m.params.requestId, errorReason: 'ConnectionRefused' }).catch(() => {});
      } else {
        send('Fetch.continueRequest', { requestId: m.params.requestId }).catch(() => {});
      }
    }
  };
  const send = (method, params = {}) =>
    new Promise((res) => {
      const i = ++id;
      pending.set(i, res);
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  const ev = async (expr) =>
    (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value;

  async function waitFor(expr, timeout = 12000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (await ev(expr)) return true;
      await sleep(150);
    }
    return false;
  }

  async function shot(name) {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOT_DIR, name), Buffer.from(r.result.data, 'base64'));
  }

  async function setMobile() {
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  }

  async function unlock() {
    if (!(await ev(`!!document.querySelector('.gate')`))) return;
    await ev(`(() => {
      const i = document.querySelector('.gate-input');
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      set.call(i, ${JSON.stringify(GATE_PASS)});
      i.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('.gate-btn').click();
    })()`);
    await waitFor(`!document.querySelector('.gate')`, 4000);
  }

  const presence = async () => ({
    gate: await ev(`!!document.querySelector('.gate')`),
    hero: await ev(`!!document.querySelector('.hero')`),
    timeline: await ev(`document.querySelectorAll('.tl-item').length`),
    banner: await ev(`!!document.querySelector('.cloud-banner')`),
    outage: await ev(`!!document.querySelector('.cloud-outage')`),
    editor: await ev(`!!document.querySelector('.editor')`),
    boot: await ev(`!!document.querySelector('.boot')`),
  });

  await new Promise((r) => (ws.onopen = r));
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Network.enable');
  await send('Fetch.enable', { patterns: [{ urlPattern: '*supabase.co/rest/*' }] });
  await setMobile();

  // ---------- 1) 正常加载：真实云端 → 页面 + 本地快照 ----------
  await send('Page.navigate', { url: APP });
  await waitFor(`!!document.querySelector('.gate')`, 10000);
  await unlock();
  await waitFor(`!!document.querySelector('.hero')`, 12000);
  await sleep(1200);
  out.steps.normal = await presence();
  out.steps.normal.cache = await ev(`(() => {
    const c = JSON.parse(localStorage.getItem('our-story:cloud-cache:v1') || 'null');
    return c ? { milestones: c.data.milestones.length, cachedAt: c.cachedAt } : null;
  })()`);
  out.steps.normal.pass =
    out.steps.normal.hero && !out.steps.normal.banner && !out.steps.normal.outage &&
    out.steps.normal.timeline === expected && out.steps.normal.cache?.milestones === expected;

  // ---------- 2) 有缓存 + 云端断：继续显示缓存，并明确提示 ----------
  failApi = true;
  await send('Page.reload');
  const bannerShown = await waitFor(`!!document.querySelector('.cloud-banner')`, 12000);
  await sleep(800);
  out.steps.cached = await presence();
  out.steps.cached.bannerShown = bannerShown;
  out.steps.cached.bannerText = await ev(`document.querySelector('.cloud-banner')?.innerText?.replace(/\\s+/g, ' ').trim() || ''`);
  out.steps.cached.title = await ev(`document.title`);
  await shot('24-cache-banner-mobile.png');
  out.steps.cached.pass = bannerShown && out.steps.cached.hero && out.steps.cached.timeline === expected && !out.steps.cached.outage;

  // 旧版本可能在云端失败时把示例写进本机草稿；有真实云端快照时不能被它带偏
  const sample = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/data/sample.json'), 'utf8'));
  await ev(`localStorage.setItem('our-story:draft', ${JSON.stringify(JSON.stringify({ data: sample, savedAt: Date.now(), dirty: false }))})`);
  await send('Page.reload');
  await waitFor(`!!document.querySelector('.cloud-banner')`, 12000);
  await sleep(700);
  out.steps.cached.pollutedDraft = await presence();
  out.steps.cached.pollutedDraft.pass =
    out.steps.cached.pollutedDraft.hero && out.steps.cached.pollutedDraft.timeline === expected;

  // 桌面宽度也看一眼
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.reload');
  await waitFor(`!!document.querySelector('.cloud-banner')`, 12000);
  await sleep(1000);
  await shot('27-cache-banner-desktop.png');
  out.steps.cached.desktop = await presence();
  out.steps.cached.desktop.pass = out.steps.cached.desktop.banner && out.steps.cached.desktop.timeline === expected;
  await setMobile();
  await send('Page.reload');
  await waitFor(`!!document.querySelector('.cloud-banner')`, 12000);

  // ---------- 3) 离线时不允许进编辑页 ----------
  await ev(`location.hash = '#/edit'`);
  const editBlocked = await waitFor(`!!document.querySelector('.cloud-outage')`, 5000);
  await sleep(500);
  out.steps.editBlocked = await presence();
  out.steps.editBlocked.editBlocked = editBlocked;
  out.steps.editBlocked.text = await ev(`document.querySelector('.cloud-outage')?.innerText?.replace(/\\s+/g, ' ').trim().slice(0, 220) || ''`);
  await shot('25-edit-blocked-mobile.png');
  out.steps.editBlocked.pass = editBlocked && out.steps.editBlocked.outage && !out.steps.editBlocked.editor;

  // 回首页 + 点击重新连接恢复
  await ev(`location.hash = '#/'`);
  await waitFor(`!!document.querySelector('.cloud-banner')`, 5000);
  failApi = false;
  await ev(`document.querySelector('.cloud-retry')?.click()`);
  const recoveredFromCache = await waitFor(`!document.querySelector('.cloud-banner') && !!document.querySelector('.hero')`, 12000);
  await sleep(800);
  out.steps.cachedRecovered = await presence();
  out.steps.cachedRecovered.recovered = recoveredFromCache;
  out.steps.cachedRecovered.pass = recoveredFromCache && !out.steps.cachedRecovered.banner && out.steps.cachedRecovered.timeline === expected;

  // ---------- 4) 全新设备（无缓存）+ 云端断：不显示示例，明确提示 ----------
  await ev(`localStorage.clear()`);
  failApi = true;
  await send('Page.navigate', { url: APP + '?fresh=1' });
  await waitFor(`!!document.querySelector('.gate')`, 10000);
  await unlock();
  const outageShown = await waitFor(`!!document.querySelector('.cloud-outage')`, 10000);
  await sleep(600);
  out.steps.noCacheOutage = await presence();
  out.steps.noCacheOutage.outageShown = outageShown;
  out.steps.noCacheOutage.title = await ev(`document.title`);
  out.steps.noCacheOutage.text = await ev(`document.querySelector('.cloud-outage')?.innerText?.replace(/\\s+/g, ' ').trim().slice(0, 260) || ''`);
  await shot('26-cloud-outage-mobile.png');
  // 再刷新一次：此时本机已有旧逻辑写下的示例草稿，也不能因此把示例当缓存展示
  await send('Page.reload');
  await waitFor(`!!document.querySelector('.cloud-outage')`, 10000);
  await sleep(500);
  out.steps.noCacheOutage.afterReload = await presence();
  out.steps.noCacheOutage.pass =
    outageShown && out.steps.noCacheOutage.outage && !out.steps.noCacheOutage.hero && out.steps.noCacheOutage.timeline === 0 &&
    out.steps.noCacheOutage.afterReload.outage && !out.steps.noCacheOutage.afterReload.hero &&
    out.steps.noCacheOutage.afterReload.timeline === 0;

  // 云端恢复后点“重新连接” → 正常加载
  failApi = false;
  await ev(`document.querySelector('.cloud-outage .btn-primary')?.click()`);
  const recoveredFromOutage = await waitFor(`!!document.querySelector('.hero') && !document.querySelector('.cloud-outage')`, 12000);
  await sleep(800);
  out.steps.outageRecovered = await presence();
  out.steps.outageRecovered.recovered = recoveredFromOutage;
  out.steps.outageRecovered.pass = recoveredFromOutage && out.steps.outageRecovered.timeline === expected;

  out.pass = Object.values(out.steps).every((s) => s.pass === true) && out.errors.length === 0;
  console.log(JSON.stringify(out, null, 2));
  await send('Browser.close').catch(() => {});
} finally {
  try { ws?.close(); } catch {}
  try { proc.kill(); } catch {}
  try { server?.kill(); } catch {}
  await sleep(500);
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch {}
}

if (!out.pass) process.exit(1);
