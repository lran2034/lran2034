#!/usr/bin/env node
/**
 * Zero-touch auto-sync script for lran2034/lran2034 profile overview cards.
 * Fetches catalog.json, avatar, and WenKai woff2 directly from https://lran2034.com/
 * (zero local machine paths, zero npm dependencies).
 *
 * Flags:
 *   --check-only  Fast fingerprint check only (no Chrome/Pillow needed). Writes changed=true|false to GITHUB_OUTPUT if set.
 *   --force       Re-render all 4 2x WebP cards even if fingerprint matches.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const ASSETS_DIR = path.join(REPO_ROOT, 'assets');
const CONFIG_PATH = path.join(__dirname, 'en-titles.json');
const STATE_PATH = path.join(__dirname, '.last-sync.json');

const CATALOG_URL = 'https://lran2034.com/data/catalog.json';
const AVATAR_URL = 'https://lran2034.com/assets/img/lran2034-avatar.jpg';
const WOFF2_URL = 'https://lran2034.com/assets/fonts/lran2034-wenkai.woff2';
const CDN_BASE = 'https://cdn.jsdelivr.net/gh/lran2034/lran2034@main/assets/';

const THEMES = {
  light: {
    pageBg: '#ffffff',
    bgGradA: '#fcf8ef',
    bgGradB: '#f3ebdc',
    cardBg: '#fbf7ee',
    borderHex: '#d5cbb8',
    ink: '#24211c',
    ink2: '#575148',
    ink3: '#665e52',
    seal: '#d9362b',
    neon: '#0d8290',
    neonSoft: 'rgba(13, 130, 144, 0.10)',
    neonBorder: 'rgba(13, 130, 144, 0.36)',
    grid: 'rgba(102, 94, 82, 0.085)',
    pillBg: 'rgba(36, 33, 28, 0.05)',
    avatarRing: 'rgba(13, 130, 144, 0.55)',
    avatarInner: 'rgba(255, 255, 255, 0.90)',
    amber: '#b8891d',
    terracotta: '#b5573b',
    sage: '#4f8a6e',
    highlight: 'rgba(255, 255, 255, 0.72)',
  },
  dark: {
    pageBg: '#0d1117',
    bgGradA: '#171c27',
    bgGradB: '#10141d',
    cardBg: '#161b26',
    borderHex: '#2c3545',
    ink: '#eee6d5',
    ink2: '#c0b8a6',
    ink3: '#959da8',
    seal: '#e2473c',
    neon: '#3fd8e6',
    neonSoft: 'rgba(63, 216, 230, 0.11)',
    neonBorder: 'rgba(63, 216, 230, 0.42)',
    grid: 'rgba(63, 216, 230, 0.055)',
    pillBg: 'rgba(238, 230, 213, 0.06)',
    avatarRing: 'rgba(63, 216, 230, 0.65)',
    avatarInner: 'rgba(16, 20, 29, 0.90)',
    amber: '#e8bb4a',
    terracotta: '#e07a55',
    sage: '#6fc29a',
    highlight: 'rgba(180, 210, 255, 0.09)',
  },
};

const SANS = `-apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, "Noto Sans CJK SC", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`;
const MONO = `ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace`;

function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function sha8(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
}

function formatSlug(slug) {
  return String(slug || 'New Work')
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function writeGhOutput(key, val) {
  const outFile = process.env.GITHUB_OUTPUT;
  if (outFile) fs.appendFileSync(outFile, `${key}=${val}\n`, 'utf8');
}

function detectChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error(`No Chrome/Chromium binary found. Checked: ${candidates.join(', ')}`);
}

function buildModel(catalog, cfg) {
  const lands = catalog.lands.map((l) => {
    const meta = cfg.lands[l.id] || {};
    const primaryCount = catalog.works.filter((w) => w.primaryLand === l.id).length;
    const relatedCount = catalog.works.filter((w) => (w.relatedLands || []).includes(l.id)).length;
    return {
      id: l.id,
      nameEn: meta.nameEn || l.name,
      shortEn: meta.shortEn || meta.nameEn || l.name,
      nameZh: meta.nameZh || l.name,
      dirEn: meta.dirEn || l.dir,
      dirZh: meta.dirZh || l.dir,
      lightColor: meta.light || '#4f8a6e',
      darkColor: meta.dark || '#6fc29a',
      totalCount: primaryCount + relatedCount,
    };
  });
  const landById = Object.fromEntries(lands.map((l) => [l.id, l]));

  const latestWorks = [...catalog.works]
    .sort((a, b) => (b.date || '').localeCompare(a.date || ''))
    .slice(0, 3)
    .map((w) => ({
      id: w.id,
      date: w.date || '',
      titleEn: cfg.enTitles[w.id] || w.titleEn || formatSlug(w.id),
      titleZh: cfg.zhTitles[w.id] || w.shortTitle || w.title,
      land: landById[w.primaryLand] || lands[0],
    }));

  const fpPayload = {
    totalWorks: catalog.works.length,
    landCounts: lands.map((l) => [l.id, l.totalCount]),
    latest3: latestWorks.map((w) => [w.id, w.date, w.titleEn, w.titleZh, w.land.id]),
    metrics: cfg.metrics,
  };
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify(fpPayload)).digest('hex').slice(0, 16);

  return {
    totalWorks: catalog.works.length,
    totalLands: lands.length,
    metrics: cfg.metrics,
    lands,
    latestWorks,
    fingerprint,
  };
}

function buildOverviewHtml(model, avatarUri, lang, themeKey) {
  const isZh = lang === 'zh';
  const t = THEMES[themeKey];
  const W = 846;
  const H = 348;
  const lc = (land) => (themeKey === 'dark' ? land.darkColor : land.lightColor);

  const brandBlock = isZh
    ? `<span class="wk" style="font-size:21px;font-weight:500;color:${t.ink};letter-spacing:0.3px;">林然2034</span>
       <i style="width:4.5px;height:4.5px;border-radius:50%;background:${t.seal};display:inline-block;"></i>
       <span style="font-size:14.5px;font-weight:650;color:${t.ink2};letter-spacing:0.1px;">Lran2034</span>
       <span style="width:1px;height:18px;background:${t.borderHex};display:inline-block;margin:0 2px;"></span>
       <span style="font-size:12.5px;font-weight:500;color:${t.ink3};">AI 探险家</span>`
    : `<span style="font-size:20.5px;font-weight:750;color:${t.ink};letter-spacing:-0.3px;">Lran2034</span>
       <i style="width:4.5px;height:4.5px;border-radius:50%;background:${t.seal};display:inline-block;"></i>
       <span class="wk" style="font-size:17px;font-weight:500;color:${t.ink2};letter-spacing:0.2px;">林然2034</span>
       <span style="width:1px;height:18px;background:${t.borderHex};display:inline-block;margin:0 2px;"></span>
       <span class="mono" style="font-size:11px;font-weight:650;color:${t.ink3};letter-spacing:0.55px;">AI EXPLORER</span>`;

  const pillsBlock = isZh
    ? `<span style="display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 12px;border-radius:999px;background:${t.pillBg};border:1px solid ${t.borderHex};font-size:11px;font-weight:600;color:${t.ink};">
         <i style="width:6.5px;height:6.5px;border-radius:50%;background:${t.neon};display:inline-block;"></i>${model.totalWorks} 件作品 · 五块大陆
       </span>
       <span style="display:inline-flex;align-items:center;height:28px;padding:0 14px;border-radius:999px;background:${t.neonSoft};border:1.2px solid ${t.neonBorder};font-size:11px;font-weight:650;color:${t.neon};">
         访问官网 lran2034.com &#8599;
       </span>`
    : `<span class="mono" style="display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 12px;border-radius:999px;background:${t.pillBg};border:1px solid ${t.borderHex};font-size:10.3px;font-weight:700;letter-spacing:0.3px;color:${t.ink};">
         <i style="width:6.5px;height:6.5px;border-radius:50%;background:${t.neon};display:inline-block;"></i>${model.totalWorks} WORKS &#183; ${model.totalLands} LANDS
       </span>
       <span class="mono" style="display:inline-flex;align-items:center;height:28px;padding:0 14px;border-radius:999px;background:${t.neonSoft};border:1.2px solid ${t.neonBorder};font-size:10.4px;font-weight:700;letter-spacing:0.15px;color:${t.neon};">
         Explore lran2034.com &#8599;
       </span>`;

  const stats = isZh
    ? [
        { val: String(model.totalWorks), lbl: '已上线作品', sub: '官网 lran2034.com 可赏', col: t.neon },
        { val: String(model.metrics.stickersTotal), lbl: '免费手绘表情', sub: `常青 ${model.metrics.stickersEvergreen} + 十二生肖 ${model.metrics.stickersZodiac}`, col: t.amber },
        { val: String(model.metrics.events2026), lbl: '2026 核验大事', sub: `${model.metrics.events2026Sourced} 条附公开实证`, col: t.terracotta },
        { val: String(model.metrics.atlasEntries), lbl: '四象限出处', sub: '论文与官方文档直链', col: t.sage },
      ]
    : [
        { val: String(model.totalWorks), lbl: 'PUBLISHED WORKS', sub: 'live on lran2034.com', col: t.neon },
        { val: String(model.metrics.stickersTotal), lbl: 'FREE STICKERS', sub: `${model.metrics.stickersEvergreen} evergreen + ${model.metrics.stickersZodiac} zodiac`, col: t.amber },
        { val: String(model.metrics.events2026), lbl: '2026 AI EVENTS', sub: `${model.metrics.events2026Sourced} sourced records`, col: t.terracotta },
        { val: String(model.metrics.atlasEntries), lbl: 'ATLAS ENTRIES', sub: 'Science, PNAS & docs', col: t.sage },
      ];

  const statTiles = stats.map((s) => `
    <div style="position:relative;height:68px;border-radius:9px;background:${t.cardBg};border:1px solid ${t.borderHex};padding:9px 12px 8px 14px;display:flex;flex-direction:column;justify-content:space-between;">
      <div style="position:absolute;left:0;top:14px;bottom:14px;width:3px;border-radius:2px;background:${s.col};"></div>
      <div class="mono" style="font-size:25px;font-weight:700;line-height:1;color:${t.ink};letter-spacing:-0.4px;">${escHtml(s.val)}</div>
      <div>
        <div class="${isZh ? '' : 'mono'}" style="font-size:${isZh ? '10.4px' : '9.4px'};font-weight:700;letter-spacing:${isZh ? '0.2px' : '0.8px'};color:${s.col};line-height:1.15;">${escHtml(s.lbl)}</div>
        <div style="font-size:9.8px;color:${t.ink3};line-height:1.2;margin-top:2px;">${escHtml(s.sub)}</div>
      </div>
    </div>`).join('');

  const logRows = model.latestWorks.map((w, idx) => {
    const title = isZh ? w.titleZh : w.titleEn;
    const tag = isZh ? w.land.dirZh : w.land.dirEn.toUpperCase();
    return `
      <div style="display:flex;align-items:center;gap:10px;height:33px;${idx < 2 ? `border-bottom:1px solid ${t.borderHex};` : ''}">
        <span class="mono" style="width:40px;font-size:10.5px;color:${t.ink3};flex-shrink:0;">${escHtml(w.date.slice(5))}</span>
        <i style="width:7.5px;height:7.5px;border-radius:50%;background:${lc(w.land)};flex-shrink:0;display:inline-block;"></i>
        <span style="flex:1;font-size:12.5px;font-weight:600;color:${t.ink};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escHtml(title)}</span>
        <span class="${isZh ? '' : 'mono'}" style="font-size:${isZh ? '10.5px' : '9.5px'};color:${t.ink3};flex-shrink:0;">${escHtml(tag)}</span>
      </div>`;
  }).join('');

  const totalSpectrum = model.lands.reduce((a, l) => a + l.totalCount, 0);
  const segs = model.lands.map((l) => {
    const pct = (l.totalCount / totalSpectrum) * 100;
    return `<div style="flex:${pct.toFixed(3)};height:10px;border-radius:999px;background:${lc(l)};"></div>`;
  }).join('');

  const legends = model.lands.map((l) => {
    const c = lc(l);
    return isZh
      ? `<div style="display:flex;align-items:flex-start;gap:7px;">
           <i style="width:8px;height:8px;border-radius:50%;background:${c};margin-top:4px;flex-shrink:0;display:inline-block;"></i>
           <div>
             <div class="wk" style="font-size:13.5px;font-weight:500;color:${t.ink};line-height:1.15;">${escHtml(l.nameZh)}</div>
             <div style="font-size:10.5px;color:${t.ink3};margin-top:2px;">${escHtml(l.dirZh)} (${l.totalCount})</div>
           </div>
         </div>`
      : `<div style="display:flex;align-items:flex-start;gap:7px;">
           <i style="width:8px;height:8px;border-radius:50%;background:${c};margin-top:3.5px;flex-shrink:0;display:inline-block;"></i>
           <div>
             <div class="mono" style="font-size:10.8px;font-weight:700;color:${t.ink};line-height:1.2;">${escHtml(l.dirEn)} (${l.totalCount})</div>
             <div style="font-size:10.5px;color:${t.ink3};margin-top:2px;">${escHtml(l.shortEn)}</div>
           </div>
         </div>`;
  }).join('');

  return `<!doctype html>
<html lang="${isZh ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8">
<style>
  @font-face {
    font-family: "LXGW WenKai";
    src: url("/__font__/wenkai.woff2") format("woff2");
    font-weight: 400 700;
    font-display: block;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${W}px; height: ${H}px; overflow: hidden;
    background: ${t.pageBg};
    font-family: ${SANS}; color: ${t.ink};
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }
  .wk { font-family: "LXGW WenKai", "Noto Sans CJK SC", "PingFang SC", sans-serif; }
  .mono { font-family: ${MONO}; }
</style>
</head>
<body>
  <div style="position:relative;width:${W}px;height:${H}px;border-radius:14px;border:1.2px solid ${t.borderHex};background-color:${t.bgGradB};background-image:linear-gradient(${t.grid} 1px, transparent 1px),linear-gradient(90deg, ${t.grid} 1px, transparent 1px),linear-gradient(180deg, ${t.bgGradA}, ${t.bgGradB});background-size:24px 24px,24px 24px,100% 100%;box-shadow:inset 0 1px 0 ${t.highlight};padding:0 22px;display:flex;flex-direction:column;">
    <div style="position:absolute;top:8px;left:8px;width:10px;height:10px;border-top:1.3px solid ${t.neon};border-left:1.3px solid ${t.neon};opacity:0.45;"></div>
    <div style="position:absolute;top:8px;right:8px;width:10px;height:10px;border-top:1.3px solid ${t.neon};border-right:1.3px solid ${t.neon};opacity:0.45;"></div>
    <div style="position:absolute;bottom:8px;left:8px;width:10px;height:10px;border-bottom:1.3px solid ${t.neon};border-left:1.3px solid ${t.neon};opacity:0.45;"></div>
    <div style="position:absolute;bottom:8px;right:8px;width:10px;height:10px;border-bottom:1.3px solid ${t.neon};border-right:1.3px solid ${t.neon};opacity:0.45;"></div>

    <div style="height:60px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid ${t.borderHex};">
      <div style="display:flex;align-items:center;gap:10px;">
        <div style="width:39px;height:39px;border-radius:50%;border:1.6px solid ${t.avatarRing};padding:1.5px;background:${t.avatarInner};flex-shrink:0;">
          <img src="${avatarUri}" style="width:100%;height:100%;border-radius:50%;object-fit:cover;display:block;">
        </div>
        <div style="display:flex;align-items:center;gap:8px;">${brandBlock}</div>
      </div>
      <div style="display:flex;align-items:center;gap:10px;">${pillsBlock}</div>
    </div>

    <div style="display:flex;gap:16px;margin-top:16px;height:145px;">
      <div style="width:338px;display:grid;grid-template-columns:1fr 1fr;gap:9px 10px;flex-shrink:0;">
        ${statTiles}
      </div>
      <div style="flex:1;border-radius:9px;background:${t.cardBg};border:1px solid ${t.borderHex};padding:11px 16px 9px;display:flex;flex-direction:column;justify-content:space-between;">
        <div>
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px;">
            <span class="${isZh ? '' : 'mono'}" style="font-size:${isZh ? '10.6px' : '9.8px'};font-weight:700;letter-spacing:${isZh ? '0.4px' : '1.05px'};color:${t.neon};">${isZh ? '最新更新 // 自动同步官网目录' : 'LATEST SHIPPED // AUTO-SYNCED'}</span>
            <span class="${isZh ? '' : 'mono'}" style="font-size:${isZh ? '10px' : '9.5px'};color:${t.ink3};">${isZh ? '现行版' : 'CURRENT'}</span>
          </div>
          ${logRows}
        </div>
        <div style="display:flex;align-items:center;gap:6px;padding-top:3px;">
          <span class="mono" style="font-size:10.5px;color:${t.ink3};">$ open lran2034.com/works/</span>
          <span class="${isZh ? '' : 'mono'}" style="font-size:10.5px;font-weight:600;color:${t.neon};">&#8594; ${isZh ? `${model.totalWorks} 件作品就绪` : `${model.totalWorks} works ready`}</span>
          <span style="width:6px;height:11.5px;border-radius:1px;background:${t.neon};display:inline-block;margin-left:2px;"></span>
        </div>
      </div>
    </div>

    <div style="margin-top:16px;padding-top:12px;border-top:1px solid ${t.borderHex};flex:1;">
      <div style="display:flex;align-items:baseline;justify-content:space-between;margin-bottom:9px;">
        <span class="${isZh ? 'wk' : 'mono'}" style="font-size:${isZh ? '13px' : '9.8px'};font-weight:${isZh ? '500' : '700'};letter-spacing:${isZh ? '0.5px' : '1.1px'};color:${t.ink2};">${isZh ? '五块大陆' : 'FIVE LANDS SPECTRUM'}</span>
        <span class="${isZh ? '' : 'mono'}" style="font-size:${isZh ? '10px' : '9.6px'};color:${t.ink3};">${isZh ? '含主场与跨陆协力作品' : 'PRIMARY + CROSS-LAND ARCHIVE'}</span>
      </div>
      <div style="display:flex;gap:3px;width:100%;margin-bottom:13px;">${segs}</div>
      <div style="display:grid;grid-template-columns:repeat(5, 1fr);gap:8px;">${legends}</div>
    </div>
  </div>
</body>
</html>`;
}

async function launchChrome(chromeBin, port) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lran-sync-chrome-'));
  const proc = spawn(
    chromeBin,
    [
      '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
      '--no-first-run', '--no-default-browser-check',
      '--use-mock-keychain', '--password-store=basic',
      `--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`, 'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (r.ok) {
        const page = (await r.json()).find((t) => t.type === 'page');
        if (page?.webSocketDebuggerUrl) return { proc, wsUrl: page.webSocketDebuggerUrl, userDataDir };
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill('SIGKILL');
  throw new Error('Chrome CDP failed to start');
}

class CDP {
  constructor(wsUrl) { this.ws = new WebSocket(wsUrl); this.seq = 0; this.pending = new Map(); }
  async connect() {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise((res, rej) => { this.ws.addEventListener('open', res, { once: true }); this.ws.addEventListener('error', rej, { once: true }); });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { res, rej } = this.pending.get(msg.id); this.pending.delete(msg.id);
        msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })); });
  }
  close() { try { this.ws.close(); } catch {} }
}

function convertPngsToWebp(pairs) {
  const py = `
import json, sys
from pathlib import Path
from PIL import Image
for it in json.loads(sys.argv[1]):
    im = Image.open(it["png"]).convert("RGB")
    im.save(it["webp"], "WEBP", quality=92, method=6)
    p = Path(it["webp"])
    print(f"Rendered {p.name}: {im.size[0]}x{im.size[1]} ({p.stat().st_size/1000:.1f} KB)")
`;
  const hasPil = spawnSync('python3', ['-c', 'import PIL'], { stdio: 'ignore' }).status === 0;
  const res = hasPil
    ? spawnSync('python3', ['-c', py, JSON.stringify(pairs)], { stdio: 'inherit' })
    : spawnSync('uv', ['run', '--with', 'pillow', 'python3', '-c', py, JSON.stringify(pairs)], { stdio: 'inherit' });
  if (res.status !== 0) throw new Error('Pillow WebP conversion failed');
}

function updateReadme(mdPath, model, hashes) {
  let txt = fs.readFileSync(mdPath, 'utf8');
  for (const [file, hash] of Object.entries(hashes)) {
    const esc = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    txt = txt.replace(new RegExp(`(${CDN_BASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${esc})(\\?v=[0-9a-f]{8})?`, 'g'), `$1?v=${hash}`);
  }
  txt = txt
    .replace(/\d+ published works/g, `${model.totalWorks} published works`)
    .replace(/已上线 \d+ 件作品/g, `已上线 ${model.totalWorks} 件作品`);
  fs.writeFileSync(mdPath, txt, 'utf8');
}

async function main() {
  const checkOnly = process.argv.includes('--check-only');
  const force = process.argv.includes('--force');
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

  const cRes = await fetch(CATALOG_URL);
  if (!cRes.ok) throw new Error(`Failed to fetch catalog.json: ${cRes.status}`);
  const catalog = await cRes.json();
  const model = buildModel(catalog, cfg);

  let prevState = null;
  if (fs.existsSync(STATE_PATH)) {
    try { prevState = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch {}
  }

  const changed = !prevState || prevState.fingerprint !== model.fingerprint;
  console.log(`Catalog check: ${model.totalWorks} works | fingerprint=${model.fingerprint} | prev=${prevState?.fingerprint || 'none'} | changed=${changed}`);

  if (checkOnly) {
    writeGhOutput('changed', changed ? 'true' : 'false');
    console.log(changed ? 'Changes detected — full render required.' : 'Up to date — skipping render.');
    return;
  }

  if (!changed && !force) {
    writeGhOutput('changed', 'false');
    console.log('No catalog changes detected — skipping render.');
    return;
  }

  // Fetch live official avatar & WenKai woff2 from lran2034.com
  const [avRes, fontRes] = await Promise.all([fetch(AVATAR_URL), fetch(WOFF2_URL)]);
  if (!avRes.ok || !fontRes.ok) {
    throw new Error(`Failed to fetch remote brand assets: avatar=${avRes.status}, font=${fontRes.status}`);
  }
  const avatarUri = `data:image/jpeg;base64,${Buffer.from(await avRes.arrayBuffer()).toString('base64')}`;
  const fontBuf = Buffer.from(await fontRes.arrayBuffer());
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lran-sync-png-'));
  const chromeBin = detectChrome();

  let activeHtml = '';
  const server = await new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      if (req.url === '/__font__/wenkai.woff2') {
        res.writeHead(200, { 'Content-Type': 'font/woff2', 'Cache-Control': 'public, max-age=3600' });
        res.end(fontBuf); return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(activeHtml);
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const { proc, wsUrl, userDataDir } = await launchChrome(chromeBin, 19880 + Math.floor(Math.random() * 100));
  const cdp = new CDP(wsUrl);
  await cdp.connect();
  await cdp.send('Page.enable');

  const pairs = [];
  const hashes = {};
  try {
    for (const lang of ['en', 'zh']) {
      for (const tk of ['light', 'dark']) {
        activeHtml = buildOverviewHtml(model, avatarUri, lang, tk);
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 846, height: 348, deviceScaleFactor: 2, mobile: false });
        await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/card?l=${lang}&t=${tk}` });
        await cdp.send('Runtime.evaluate', {
          expression: `(async () => {
            await document.fonts.ready;
            await Promise.all(Array.from(document.querySelectorAll('img')).map(i => i.decode ? i.decode().catch(() => {}) : Promise.resolve()));
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          })()`,
          awaitPromise: true,
        });
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 846, height: 348, scale: 1 } });
        const name = `overview-${lang}-${tk}.webp`;
        const pngPath = path.join(tmpDir, `overview-${lang}-${tk}.png`);
        const webpPath = path.join(ASSETS_DIR, name);
        fs.writeFileSync(pngPath, Buffer.from(shot.data, 'base64'));
        pairs.push({ png: pngPath, webp: webpPath, name });
      }
    }
  } finally {
    cdp.close();
    proc.kill('SIGKILL');
    server.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }

  convertPngsToWebp(pairs);
  fs.rmSync(tmpDir, { recursive: true, force: true });

  for (const p of pairs) {
    hashes[p.name] = sha8(fs.readFileSync(p.webp));
  }
  updateReadme(path.join(REPO_ROOT, 'README.md'), model, hashes);
  updateReadme(path.join(REPO_ROOT, 'README.zh.md'), model, hashes);
  fs.writeFileSync(STATE_PATH, `${JSON.stringify({ fingerprint: model.fingerprint, totalWorks: model.totalWorks }, null, 2)}\n`, 'utf8');
  writeGhOutput('changed', 'true');
  console.log(`Sync complete: ${model.totalWorks} works, 4 overview WebP cards & both READMEs updated.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
