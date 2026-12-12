// Drives the Grok Bot desktop app (Electron) through the Chrome DevTools Protocol.
// The app has no public API, so this talks to its chat UI: types into the
// prompt box, presses Enter, and reads transcript rows back out of the DOM.
import { spawn, execFileSync, execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Launch Grok Bot with its window hidden unless GROK_HIDDEN=0.
const HIDDEN = process.env.GROK_HIDDEN !== '0';
const WINCTL = path.join(path.dirname(fileURLToPath(import.meta.url)), 'winctl.ps1');

/** Show/hide the Grok Bot window via winctl.ps1. Resolves to its "windows=N visible=M" line. */
export function windowCtl(action, seconds = 30) {
  return new Promise((res, rej) => execFile('powershell',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WINCTL, action, '-Seconds', String(seconds)],
    { windowsHide: true, timeout: (seconds + 15) * 1000 },
    (err, out) => err ? rej(err) : res(out.trim())));
}

const PORT = Number(process.env.GROK_CDP_PORT || 9333);
const CDP = `http://127.0.0.1:${PORT}`;
const EXE = process.env.GROK_BOT_EXE ||
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Grok Bot', 'Grok Bot.exe');

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- app lifecycle ----------

async function cdpUp() {
  try { const r = await fetch(`${CDP}/json/version`, { signal: AbortSignal.timeout(1500) }); return r.ok; }
  catch { return false; }
}

function grokRunning() {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq Grok Bot.exe', '/NH'], { encoding: 'utf8' });
    return out.includes('Grok Bot.exe');
  } catch { return false; }
}

/** Make sure Grok Bot is running with the debug port open. Restarts it if it was started normally. */
export async function ensureApp() {
  if (await cdpUp()) return { restarted: false };
  let restarted = false;
  if (grokRunning()) {
    // Running without the debug flag: restart it with the flag (it keeps you signed in).
    try { execFileSync('taskkill', ['/IM', 'Grok Bot.exe', '/F'], { stdio: 'ignore' }); } catch {}
    restarted = true;
    for (let i = 0; i < 20 && grokRunning(); i++) await sleep(250);
  }
  spawn(EXE, [
    `--remote-debugging-port=${PORT}`, '--remote-debugging-address=127.0.0.1',
    // Keep the page running at full speed while its window is hidden.
    '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
  ], { detached: true, stdio: 'ignore', cwd: path.dirname(EXE), windowsHide: HIDDEN }).unref();
  // Hide the window the moment it appears (runs alongside the readiness wait below).
  if (HIDDEN) windowCtl('hidewait', 30).catch(() => {});
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if (await cdpUp()) {
      // wait for the chat UI to render
      for (let j = 0; j < 40; j++) {
        try { if (await evaluate(`!!document.querySelector('.sand-prompt-field')`)) return { restarted, launched: true, hidden: HIDDEN }; } catch {}
        await sleep(500);
      }
    }
  }
  throw new Error(`Could not start Grok Bot with the debug port (${EXE}).`);
}

// ---------- CDP connection ----------

let ws = null, nextId = 0;
const pending = new Map();

async function connect() {
  if (ws && ws.readyState === WebSocket.OPEN) return;
  const list = await (await fetch(`${CDP}/json/list`)).json();
  const page = list.find(p => p.type === 'page' && p.url.includes('/renderer/index.html')) ||
               list.find(p => p.type === 'page');
  if (!page) throw new Error('Grok Bot window not found.');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP connect failed')); });
  ws.onmessage = m => {
    const d = JSON.parse(m.data);
    const p = pending.get(d.id);
    if (p) { pending.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result); }
  };
  ws.onclose = () => { ws = null; for (const p of pending.values()) p.rej(new Error('CDP closed')); pending.clear(); };
}

async function call(method, params = {}) {
  await connect();
  return new Promise((res, rej) => {
    const id = ++nextId;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expr) {
  const r = await call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('Page script failed: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
}

async function key(k, code, vk, modifiers = 0, text) {
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers, ...(text ? { text } : {}) });
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers });
}

// Serialize all UI actions so two Claude tool calls never type over each other.
let chain = Promise.resolve();
export function exclusive(fn) {
  const run = chain.then(async () => { await ensureApp(); return fn(); });
  chain = run.catch(() => {});
  return run;
}


// ---------- page-side helpers (run inside the Grok Bot window) ----------

const PAGE_HELPERS = String.raw`
  const G = {
    scroller() { return document.querySelector('.sand-virtual-transcript'); },
    scrollBottom() { const v = G.scroller(); if (v) v.scrollTop = v.scrollHeight; },
    codeBlocks(r) {
      return [...r.querySelectorAll('pre')].map(pre => {
        const code = pre.querySelector('code') || pre;
        const m = ((code.className || '') + ' ' + (pre.className || '')).match(/language-([\w+#.-]+)/);
        // filename hint: last non-empty line of text right before the block
        let hint = '', el = pre;
        while (el && !hint) {
          let p = el.previousElementSibling;
          while (p && !p.innerText?.trim()) p = p.previousElementSibling;
          if (p) { const lines = p.innerText.trim().split('\n'); hint = lines[lines.length - 1]; break; }
          el = el.parentElement;
          if (el && el.classList.contains('sand-message-prose')) break;
        }
        return { lang: m ? m[1] : '', code: code.textContent, hint: hint.slice(0, 200) };
      });
    },
    rows(withCode) {
      return [...document.querySelectorAll('.sand-transcript-row')].map(r => {
        const key = r.dataset.rowKey || '';
        // date dividers ("Today 6:26 PM") have keys ending in :timestamp
        const kind = r.dataset.role === 'user' ? 'user' : (key.startsWith('event-') || key.endsWith(':timestamp')) ? 'event' : 'bot';
        const prose = [...r.querySelectorAll('.sand-message-prose')].map(p => p.innerText.trim()).filter(Boolean);
        const time = (r.querySelector('.sand-row-timestamp')?.innerText || '').trim();
        let text = prose.join('\n\n');
        if (!text) {
          const lines = r.innerText.split('\n').map(s => s.trim()).filter(Boolean);
          if (kind !== 'event' && lines.length > 1) lines.shift(); // author name
          if (time && lines[lines.length - 1] === time) lines.pop();
          text = lines.join('\n');
        }
        const row = { index: Number(r.dataset.index), id: key, kind, text, time };
        if (withCode) row.code = G.codeBlocks(r);
        return row;
      }).sort((a, b) => a.index - b.index);
    },
    status() {
      const live = [...document.querySelectorAll('.sand-announce-polite,.sand-announce-assertive')].map(e => e.innerText.trim()).filter(Boolean).join(' / ');
      const bot = document.querySelector('.sand-chat-header__name')?.innerText.trim() || document.querySelector('.sand-agent-item[aria-current="page"]')?.getAttribute('aria-label') || '';
      return { bot, live, working: /\bis working\b/i.test(live) };
    },
    bots() {
      return [...document.querySelectorAll('.sand-agent-item')].map(a => ({
        id: a.dataset.agentId, name: (a.getAttribute('aria-label') || '').replace(/, Main Bot$/, ''),
        main: /, Main Bot$/.test(a.getAttribute('aria-label') || ''), active: a.getAttribute('aria-current') === 'page',
      }));
    },
    // Approval / permission prompts waiting on the user (never clicked by the bridge).
    approvals() {
      const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const btnRe = /^(approve|allow|always allow|allow once|deny|reject|decline|don.t allow|block)\b/i;
      const label = b => (b.getAttribute('aria-label') || b.innerText || '').trim();
      const cards = new Set(document.querySelectorAll('.sand-auto-review-approval-wrap,.sand-permission-request-wrap,[role=dialog],[role=alertdialog]'));
      [...document.querySelectorAll('.sand-transcript-row')].slice(-6).forEach(r => cards.add(r));
      const out = [];
      for (const c of cards) {
        const btns = [...c.querySelectorAll('button')].filter(b => vis(b) && !b.disabled && btnRe.test(label(b)));
        if (btns.length) out.push({ text: c.innerText.trim().slice(0, 1500), buttons: btns.map(label) });
      }
      return out;
    },
    // Activity tracker: lives in the page, so it survives bridge restarts. Updated every second.
    track() {
      const V = 2;  // bump when the tracker logic changes; replaces an older one still running in the page
      const old = window.__gbTrack;
      if (old && old.v === V) return old;
      if (old && old.timer) clearInterval(old.timer);
      const T = window.__gbTrack = { v: V, installedAt: Date.now(), bots: {}, lastBot: null, pauseUntil: old?.pauseUntil };
      T.timer = setInterval(() => {
        try {
          const st = G.status(); if (!st.bot) return;
          const now = Date.now();
          const b = T.bots[st.bot] || (T.bots[st.bot] = { observedSince: now, lastOutputAt: null, workingSince: null, maxIndex: -1, lastLen: -1 });
          if (st.working && !b.workingSince) b.workingSince = now;
          if (!st.working) b.workingSince = null;
          if (T.pauseUntil > now) return;  // the bridge is scrolling through history
          if (document.hidden) G.scrollBottom();  // keep newest rows rendered while the window is hidden
          // Watch only the newest message: a new row, or the last row's text growing, is output.
          const rs = G.rows(false); const last = rs[rs.length - 1];
          if (!last || last.index < b.maxIndex) return;  // not scrolled to the bottom
          // Compare by id (indexes shift when older history loads) and text length (streaming).
          const fresh = T.lastBot === st.bot && b.lastId != null && (last.id !== b.lastId || last.text.length !== b.lastLen);
          if (fresh && last.kind !== 'user') b.lastOutputAt = now;
          b.maxIndex = last.index; b.lastId = last.id; b.lastLen = last.text.length; T.lastBot = st.bot;
        } catch (e) {}
      }, 1000);
      return T;
    },
    activity() {
      const T = G.track(), st = G.status(), b = T.bots[st.bot] || {}, now = Date.now();
      const iso = t => t ? new Date(t).toISOString() : null;
      return {
        tracked_since: iso(b.observedSince || T.installedAt),
        last_bot_output_at: iso(b.lastOutputAt),
        silent_for_seconds: b.lastOutputAt ? Math.round((now - b.lastOutputAt) / 1000) : null,
        working_for_seconds: st.working && b.workingSince ? Math.round((now - b.workingSince) / 1000) : (st.working ? 0 : null),
      };
    },
  };
  G.track();
`;
const page = body => evaluate(`(async () => { ${PAGE_HELPERS} ${body} })()`);

// ---------- public operations ----------

export async function status() {
  return page(`return { ...G.status(), bots: G.bots() };`);
}

/** status() plus stall-detection fields and any approval prompt that is waiting on the user. */
export async function fullStatus() {
  return page(`const a = G.approvals(); return { ...G.status(), ...G.activity(), pending_approval: a.length ? a : null };`);
}

export async function listBots() {
  return page(`return G.bots();`);
}

export async function selectBot(nameOrId) {
  if (!nameOrId) return null;
  const res = await page(`
    const q = ${JSON.stringify(String(nameOrId).toLowerCase())};
    const items = [...document.querySelectorAll('.sand-agent-item')];
    const el = items.find(a => a.dataset.agentId === q) ||
               items.find(a => (a.getAttribute('aria-label')||'').toLowerCase().replace(/, main bot$/, '') === q) ||
               items.find(a => (a.getAttribute('aria-label')||'').toLowerCase().includes(q));
    if (!el) return { ok: false, bots: G.bots() };
    if (el.getAttribute('aria-current') !== 'page') el.click();
    return { ok: true, name: (el.getAttribute('aria-label')||'').replace(/, Main Bot$/, '') };
  `);
  if (!res.ok) throw new Error(`No bot matching "${nameOrId}". Bots: ${res.bots.map(b => b.name).join(', ')}`);
  await sleep(800);
  return res.name;
}

/**
 * Collect transcript rows, scrolling up through the virtualized list when needed.
 * since: return rows with index > since. sinceId: rows after the row with that id.
 * count: last N rows. withCode: include code blocks.
 */
export async function collectRows({ since = null, sinceId = null, count = null, withCode = false, maxSteps = 60 } = {}) {
  const map = new Map();
  // The transcript is virtualized (~12 rows rendered in a 640px window). Temporarily make the page
  // very tall so each scroll step renders many more rows, then restore it.
  const tall = maxSteps > 0 && (since != null || sinceId != null || (count ?? 0) > 10);
  if (tall) {
    const w = await page(`return window.innerWidth;`);
    await call('Emulation.setDeviceMetricsOverride', { width: w, height: 8000, deviceScaleFactor: 0, mobile: false });
    await sleep(300);
  }
  try {
  const grab = async (pre = '') => {
    const rs = await page(`G.track().pauseUntil = Date.now() + 4000; ${pre}; await new Promise(r => setTimeout(r, 200)); return G.rows(${withCode ? 'true' : 'false'});`);
    for (const r of rs) map.set(r.index, r);
  };
  await grab('G.scrollBottom()');
  for (let i = 0; i < maxSteps; i++) {
    const min = Math.min(...map.keys());
    const ids = [...map.values()].map(r => r.id);
    const enough = sinceId != null ? ids.includes(sinceId)
      : since != null ? min <= since + 1
      : count != null ? map.size >= count : true;
    if (enough || !(min > 0)) break;
    const moved = await page(`const v = G.scroller(); if (!v) return false; const b = v.scrollTop; v.scrollTop = Math.max(0, b - v.clientHeight * 0.8); return v.scrollTop !== b;`);
    if (!moved) {
      // At the top: older history loads lazily. Give it a moment, then nudge and retry.
      const sizeBefore = map.size;
      for (let w = 0; w < 6 && map.size === sizeBefore; w++) {
        await grab(`const v = G.scroller(); if (v) { v.scrollTop = 1; v.scrollTop = 0; } await new Promise(r => setTimeout(r, 400))`);
      }
      if (map.size === sizeBefore) break;  // nothing older to load
      continue;
    }
    await grab();
  }
  } finally {
    if (tall) await call('Emulation.clearDeviceMetricsOverride').catch(() => {});
  }
  await sleep(150);
  await page(`G.scrollBottom(); return true;`);
  let rows = [...map.values()].sort((a, b) => a.index - b.index);
  if (sinceId != null) {
    const at = rows.findIndex(r => r.id === sinceId);
    if (at === -1) throw new Error(`Message id "${sinceId}" not found in the loaded history.`);
    rows = rows.slice(at + 1);
  } else if (since != null) rows = rows.filter(r => r.index > since);
  if (count != null && since == null && sinceId == null) rows = rows.slice(-count);
  return rows;
}

/** Unchanged default behaviour; opts.since / opts.sinceId / large counts scroll back through history. */
export async function readMessages(count = 10, opts = {}) {
  const n = Number(count) || 10;
  if (opts.since == null && opts.sinceId == null && n <= 10)
    return page(`G.scrollBottom(); await new Promise(r => setTimeout(r, 300)); return { ...G.status(), messages: G.rows().slice(-${n}) };`);
  const messages = await collectRows({ since: opts.since ?? null, sinceId: opts.sinceId ?? null, count: opts.since == null && opts.sinceId == null ? n : null });
  return { ...(await page(`return G.status();`)), messages };
}

/** Wait until the bot stops working; return rows after `afterIndex`. */
export async function waitForReply(afterIndex, timeoutMs) {
  const start = Date.now();
  let sawActivity = false, lastSig = '', stableSince = Date.now();
  while (true) {
    const s = await page(`G.scrollBottom(); return { ...G.status(), rows: G.rows().filter(r => r.index > ${afterIndex}) };`);
    const botRows = s.rows.filter(r => r.kind !== 'user');
    if (s.working || botRows.length) sawActivity = true;
    const sig = JSON.stringify(s.rows.map(r => r.text));
    if (sig !== lastSig) { lastSig = sig; stableSince = Date.now(); }
    // Done: announcement says it replied (not working), there is a reply, and text stopped changing for 1.5s.
    if (sawActivity && !s.working && botRows.length && Date.now() - stableSince > 1500)
      return { done: true, bot: s.bot, messages: s.rows };
    if (Date.now() - start > timeoutMs)
      return { done: false, bot: s.bot, messages: s.rows };
    await sleep(700);
  }
}

/** Attach files to the composer (absolute paths). Resolves once every file shows as an attachment chip. */
export async function attachFiles(files) {
  const fs = await import('node:fs');
  for (const f of files) {
    if (!path.isAbsolute(f)) throw new Error(`File path must be absolute: ${f}`);
    if (!fs.existsSync(f) || !fs.statSync(f).isFile()) throw new Error(`File not found: ${f}`);
  }
  const before = await page(`return document.querySelectorAll('.sand-prompt-attachment').length;`);
  const doc = await call('DOM.getDocument', { depth: 0 });
  const { nodeId } = await call('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '.sand-prompt-file-input' });
  if (!nodeId) throw new Error('Grok Bot attachment input not found.');
  await call('DOM.setFileInputFiles', { nodeId, files });
  for (let i = 0; i < 120; i++) {
    const s = await page(`const f = document.querySelector('.sand-prompt-form');
      return { n: f.querySelectorAll('.sand-prompt-attachment').length, busy: f.querySelectorAll('[role=progressbar],[aria-busy=true]').length,
               err: [...f.querySelectorAll('[role=alert]')].map(e => e.innerText.trim()).filter(Boolean).join(' / ') };`);
    if (s.err) throw new Error(`Grok Bot rejected the attachment: ${s.err}`);
    if (s.n >= before + files.length && !s.busy) return s.n;
    await sleep(500);
  }
  throw new Error('Timed out waiting for attachments to finish uploading.');
}

export async function sendMessage(text, { bot, waitSeconds = 120, files } = {}) {
  if (bot) await selectBot(bot);
  const before = await page(`G.scrollBottom(); const r = G.rows(); return { last: r.length ? r[r.length-1].index : -1, ...G.status() };`);
  if (files?.length) await attachFiles(files);
  await page(`const f = document.querySelector('.sand-prompt-field'); f.focus(); return true;`);
  // Select-all + delete any half-typed draft, then type line by line (Shift+Enter = newline).
  await key('a', 'KeyA', 65, 2);
  await key('Backspace', 'Backspace', 8);
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (i) await key('Enter', 'Enter', 13, 8);
    if (lines[i]) await call('Input.insertText', { text: lines[i] });
  }
  await sleep(250);
  await key('Enter', 'Enter', 13, 0, '\r');
  // Confirm it was sent; fall back to clicking the send button.
  await sleep(700);
  const sent = await page(`return !document.querySelector('.sand-prompt-field').innerText.trim() && !document.querySelector('.sand-prompt-attachment');`);
  if (!sent) {
    await page(`const b = [...document.querySelectorAll('.sand-prompt-form button')].find(b => b.getAttribute('aria-label') === 'Send message'); b && b.click(); return !!b;`);
    await sleep(700);
  }
  if (!waitSeconds) return { done: false, bot: before.bot, messages: [], afterIndex: before.last };
  const r = await waitForReply(before.last, waitSeconds * 1000);
  return { ...r, afterIndex: before.last };
}

/**
 * Block until the bot is idle, shows an approval prompt, or has produced no new output for
 * silentSeconds while working. Polls without holding the UI lock between checks.
 */
export async function waitForIdle({ bot, silentSeconds = 600, timeoutSeconds = 600, pollMs = 3000 } = {}) {
  const end = Date.now() + timeoutSeconds * 1000;
  let s;
  while (true) {
    s = await exclusive(async () => { if (bot) await selectBot(bot); return fullStatus(); });
    if (s.pending_approval) return { reason: 'approval', status: s };
    if (!s.working) return { reason: 'idle', status: s };
    const silent = s.silent_for_seconds ?? s.working_for_seconds;
    if (silent != null && silent >= silentSeconds) return { reason: 'silent', status: s };
    if (Date.now() >= end) return { reason: 'timeout', status: s };
    await sleep(Math.min(pollMs, Math.max(0, end - Date.now())));
  }
}

const EXT = { javascript: 'js', js: 'js', typescript: 'ts', ts: 'ts', tsx: 'tsx', jsx: 'jsx', python: 'py', py: 'py', bash: 'sh', sh: 'sh', shell: 'sh',
  powershell: 'ps1', ps1: 'ps1', json: 'json', html: 'html', css: 'css', markdown: 'md', md: 'md', yaml: 'yml', yml: 'yml', rust: 'rs', go: 'go',
  java: 'java', c: 'c', cpp: 'cpp', 'c++': 'cpp', csharp: 'cs', cs: 'cs', sql: 'sql', toml: 'toml', xml: 'xml', diff: 'diff', ruby: 'rb', php: 'php' };

/**
 * Write the code blocks (and full text) of the latest bot reply — every bot row after the last
 * user message — into destDir. Filenames come from a filename mentioned just before a block
 * when there is one, else block-NN.<ext>. Returns what was written.
 */
export async function saveReply(destDir, { bot, keepPaths = true, beforeIndex = null } = {}) {
  const fs = await import('node:fs');
  if (!path.isAbsolute(destDir)) throw new Error(`dest_dir must be absolute: ${destDir}`);
  if (bot) await selectBot(bot);
  // Scroll back until we see the last user message, so the whole reply is loaded.
  let rows = [], lastUser = -1;
  for (let want = 30; want <= 480; want *= 2) {
    rows = await collectRows({ count: want, withCode: true });
    if (beforeIndex != null) rows = rows.filter(r => r.index <= beforeIndex);  // treat an older point as "latest"
    lastUser = rows.map(r => r.kind).lastIndexOf('user');
    if (lastUser !== -1 || rows.length < want) break;
  }
  let reply = rows.slice(lastUser + 1).filter(r => r.kind === 'bot');
  let note = 'reply to your last message';
  if (!reply.length) {
    // No answer to the last message yet: fall back to the most recent bot reply.
    const lastBot = rows.map(r => r.kind).lastIndexOf('bot');
    if (lastBot === -1) throw new Error('No bot reply found in the loaded history.');
    const prevUser = rows.slice(0, lastBot).map(r => r.kind).lastIndexOf('user');
    reply = rows.slice(prevUser + 1, lastBot + 1).filter(r => r.kind === 'bot');
    note = 'your last message has no reply yet; saved the most recent bot reply before it';
  }
  fs.mkdirSync(destDir, { recursive: true });
  const used = new Set(), files = [];
  let n = 0;
  for (const r of reply) for (const b of r.code || []) {
    n++;
    const m = b.hint.match(/[\w.\-\/\\]*[\w\-]\.[A-Za-z0-9]{1,10}\b/g);
    let name = m ? m[m.length - 1].replace(/\\/g, '/').replace(/^\.\//, '') : '';
    // Keep a relative folder path ("FILE: src/a.c" -> src/a.c) unless asked not to; never allow escaping destDir.
    if (!keepPaths || name.split('/').includes('..') || /^([a-z]:|\/)/i.test(name)) name = path.basename(name);
    if (!name || used.has(name.toLowerCase())) name = `block-${String(n).padStart(2, '0')}.${EXT[b.lang.toLowerCase()] || b.lang.toLowerCase() || 'txt'}`;
    used.add(name.toLowerCase());
    const dest = path.join(destDir, ...name.split('/'));
    if (!path.resolve(dest).startsWith(path.resolve(destDir) + path.sep)) throw new Error(`Refusing to write outside dest_dir: ${name}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, b.code);
    files.push({ file: dest, lang: b.lang, bytes: Buffer.byteLength(b.code), hint: b.hint });
  }
  const full = reply.map(r => r.text).join('\n\n');
  fs.writeFileSync(path.join(destDir, 'reply.md'), full);
  return { bot: (await page(`return G.status();`)).bot, note, reply_file: path.join(destDir, 'reply.md'), reply_chars: full.length, files, first_index: reply[0].index, last_index: reply[reply.length - 1].index };
}
