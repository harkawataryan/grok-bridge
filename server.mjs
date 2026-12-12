#!/usr/bin/env node
// MCP server that lets Claude control the Grok Bot desktop app.
//   stdio (Claude Desktop / Claude Code):  node server.mjs
//   HTTP  (for a tunnel → claude.ai web/phone custom connector):  node server.mjs --http 8790
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import * as grok from './grok.mjs';

const fmt = (msgs, ids = false) => msgs.length
  ? msgs.map(m => `[${m.kind === 'user' ? 'You' : m.kind === 'event' ? 'Event' : 'Grok'}${m.time ? ' ' + m.time : ''}${ids ? ` #${m.index} id=${m.id}` : ''}] ${m.text}`).join('\n\n')
  : '(no messages)';
const text = (t) => ({ content: [{ type: 'text', text: t }] });
const fail = (e) => ({ content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });

/** Write long output to a file instead of returning it inline. */
function maybeToFile(body, outputFile, head) {
  if (!outputFile) return text(`${head}\n\n${body}`.trim());
  if (!path.isAbsolute(outputFile)) throw new Error(`output_file must be an absolute path: ${outputFile}`);
  fs.mkdirSync(path.dirname(outputFile), { recursive: true });
  fs.writeFileSync(outputFile, body);
  return text(`${head}\n\nFull text (${body.length} chars) written to ${outputFile}\nEnds with: …${body.slice(-300)}`);
}

const statusLine = (s) => [
  `working_for_seconds=${s.working_for_seconds ?? 'n/a'}`,
  `last_bot_output_at=${s.last_bot_output_at ?? 'none seen'}`,
  `silent_for_seconds=${s.silent_for_seconds ?? 'n/a'}`,
  `tracked_since=${s.tracked_since}`,
].join(' ') + (s.pending_approval ? `\nPENDING APPROVAL (not approved by the bridge):\n` +
  s.pending_approval.map(a => `- buttons: ${a.buttons.join(' / ')}\n  ${a.text.replace(/\n/g, '\n  ')}`).join('\n') : '');

const LONG_WAIT_NOTE = ' Over the grok.aryanh.dev tunnel, Cloudflare cuts requests at ~100 s, so keep waits under 90 s there.';

function buildServer() {
  const server = new McpServer({ name: 'grok-bot-bridge', version: '1.1.0' });

  server.registerTool('grok_send', {
    title: 'Message Grok Bot',
    description: 'Send a message to a bot in the Grok Bot desktop app and wait for its reply. ' +
      'Grok Bot is an agent that can browse the web, make phone calls, send email, and run routines, so it may act on the message. ' +
      'If it is still working when the wait ends, call grok_read or grok_wait later to get the rest.' + LONG_WAIT_NOTE,
    inputSchema: {
      message: z.string().min(1).describe('What to say to the bot'),
      bot: z.string().optional().describe('Bot name or id (default: the bot currently open)'),
      wait_seconds: z.number().int().min(0).max(600).optional().describe('How long to wait for the reply (default 120, 0 = do not wait)'),
      files: z.array(z.string()).optional().describe('Absolute paths of files on this PC to attach to the message'),
      output_file: z.string().optional().describe('Absolute path: write the reply text there instead of returning it inline'),
    },
  }, async ({ message, bot, wait_seconds, files, output_file }) => {
    try {
      const r = await grok.exclusive(() => grok.sendMessage(message, { bot, waitSeconds: wait_seconds ?? 120, files }));
      const replies = r.messages.filter(m => m.kind !== 'user');
      const head = (r.done ? `${r.bot} replied:` : `Sent to ${r.bot}. ${replies.length ? 'Still working; so far:' : 'Still working (no reply yet). Use grok_read or grok_wait to check back.'}`) +
        (files?.length ? ` (${files.length} file${files.length > 1 ? 's' : ''} attached)` : '') +
        (output_file ? ` [read cursor: since_index=${r.afterIndex}]` : '');
      return maybeToFile(replies.length ? fmt(replies) : '', output_file, head);
    } catch (e) { return fail(e); }
  });

  server.registerTool('grok_read', {
    title: 'Read Grok Bot chat',
    description: 'Read the latest messages in a Grok Bot chat. Shows whether the bot is working, how long it has been working, ' +
      'when it last produced output (to spot a stalled turn), and any approval prompt waiting on the user. ' +
      'Use since_index or since_id to fetch only messages after a known point (ids are shown when you pass either, or show_ids).',
    inputSchema: {
      count: z.number().int().min(1).max(200).optional().describe('How many recent messages (default 10; ignored when since_* is given)'),
      bot: z.string().optional().describe('Bot name or id (default: the bot currently open)'),
      wait_until_idle_seconds: z.number().int().min(0).max(600).optional().describe('If the bot is working, wait up to this long for it to finish first'),
      since_index: z.number().int().optional().describe('Only messages with index greater than this (index shown as #N)'),
      since_id: z.string().optional().describe('Only messages after the message with this id (more stable than index if older history loads)'),
      show_ids: z.boolean().optional().describe('Show #index and id on every message'),
      output_file: z.string().optional().describe('Absolute path: write the messages there instead of returning them inline'),
    },
  }, async ({ count, bot, wait_until_idle_seconds, since_index, since_id, show_ids, output_file }) => {
    try {
      const r = await grok.exclusive(async () => {
        if (bot) await grok.selectBot(bot);
        if (wait_until_idle_seconds) {
          const end = Date.now() + wait_until_idle_seconds * 1000;
          while (Date.now() < end && (await grok.status()).working) await new Promise(r => setTimeout(r, 1000));
        }
        const m = await grok.readMessages(count ?? 10, { since: since_index, sinceId: since_id });
        return { ...m, ...(await grok.fullStatus()) };
      });
      const ids = show_ids || since_index != null || since_id != null;
      const last = r.messages[r.messages.length - 1];
      const head = `Bot: ${r.bot} — ${r.working ? 'WORKING' : 'idle'}\n${statusLine(r)}` +
        (last ? `\nlatest: #${last.index} id=${last.id}` : '');
      return maybeToFile(fmt(r.messages, ids), output_file, head);
    } catch (e) { return fail(e); }
  });

  server.registerTool('grok_status', {
    title: 'Grok Bot status',
    description: 'Quick status for a bot as JSON: working, working_for_seconds, last_bot_output_at, silent_for_seconds, pending_approval. ' +
      'Timing is measured while the bot is the open chat; tracked_since says when measurement began.',
    inputSchema: { bot: z.string().optional().describe('Bot name or id (default: the bot currently open)') },
  }, async ({ bot }) => {
    try {
      const s = await grok.exclusive(async () => { if (bot) await grok.selectBot(bot); return grok.fullStatus(); });
      return text(JSON.stringify(s, null, 2));
    } catch (e) { return fail(e); }
  });

  server.registerTool('grok_wait', {
    title: 'Wait for Grok Bot',
    description: 'Block until the bot is idle, OR shows an approval prompt, OR has been working with no new output for silent_seconds (a likely stall), OR timeout. ' +
      'Returns reason = idle | approval | silent | timeout plus the status. The bridge never approves anything.' + LONG_WAIT_NOTE,
    inputSchema: {
      bot: z.string().optional().describe('Bot name or id (default: the bot currently open)'),
      silent_seconds: z.number().int().min(10).max(7200).optional().describe('Treat as stalled after this long with no new output (default 600)'),
      timeout_seconds: z.number().int().min(1).max(3600).optional().describe('Give up after this long (default 600)'),
    },
  }, async ({ bot, silent_seconds, timeout_seconds }) => {
    try {
      const r = await grok.waitForIdle({ bot, silentSeconds: silent_seconds ?? 600, timeoutSeconds: timeout_seconds ?? 600 });
      return text(`reason: ${r.reason}\nBot: ${r.status.bot} — ${r.status.working ? 'WORKING' : 'idle'}\n${statusLine(r.status)}`);
    } catch (e) { return fail(e); }
  });

  server.registerTool('grok_save_reply', {
    title: 'Save Grok reply to disk',
    description: 'Write the latest bot reply (every bot message after your last message) to a folder on this PC: each fenced code block becomes a file ' +
      '(named after a filename mentioned just before it, else block-NN.ext), plus reply.md with the full text. Returns only the file list, so large sources stay out of context.',
    inputSchema: {
      dest_dir: z.string().describe('Absolute folder path to write into (created if needed; existing files with the same names are overwritten)'),
      bot: z.string().optional().describe('Bot name or id (default: the bot currently open)'),
      keep_paths: z.boolean().optional().describe('Keep relative folders from "FILE: src/x.c"-style hints (default true; ".." and absolute paths are always flattened)'),
      at_index: z.number().int().optional().describe('Save the reply that ends at or before this message index instead of the latest one'),
    },
  }, async ({ dest_dir, bot, keep_paths, at_index }) => {
    try {
      const r = await grok.exclusive(() => grok.saveReply(dest_dir, { bot, keepPaths: keep_paths ?? true, beforeIndex: at_index ?? null }));
      return text(`Saved ${r.bot}'s reply (messages #${r.first_index}–#${r.last_index}; ${r.note}):\n- ${r.reply_file} (${r.reply_chars} chars)\n` +
        r.files.map(f => `- ${f.file} (${f.bytes} bytes${f.lang ? ', ' + f.lang : ''})`).join('\n'));
    } catch (e) { return fail(e); }
  });

  server.registerTool('grok_list_bots', {
    title: 'List Grok bots',
    description: 'List the bots in the Grok Bot app and which one is open.',
    inputSchema: {},
  }, async () => {
    try {
      const s = await grok.exclusive(() => grok.status());
      return text(`Status: ${s.working ? 'WORKING' : 'idle'}${s.live ? ` (${s.live})` : ''}\n` +
        s.bots.map(b => `- ${b.name}${b.main ? ' (main)' : ''}${b.active ? ' [open]' : ''} — id ${b.id}`).join('\n'));
    } catch (e) { return fail(e); }
  });

  server.registerTool('grok_select_bot', {
    title: 'Open a Grok bot',
    description: 'Switch the Grok Bot app to a different bot.',
    inputSchema: { bot: z.string().describe('Bot name (or part of it) or id') },
  }, async ({ bot }) => {
    try { return text(`Opened ${await grok.exclusive(() => grok.selectBot(bot))}.`); }
    catch (e) { return fail(e); }
  });

  server.registerTool('grok_window', {
    title: 'Show or hide Grok Bot',
    description: 'Show the Grok Bot window on screen (e.g. so the user can watch or take over) or hide it again. ' +
      'The bridge works the same either way; when it starts Grok Bot itself, the window starts hidden.',
    inputSchema: { action: z.enum(['show', 'hide']).describe('show or hide') },
  }, async ({ action }) => {
    try {
      await grok.exclusive(async () => {});  // make sure the app is running
      const r = await grok.windowCtl(action, 5);
      return text(`Grok Bot window ${action === 'show' ? 'shown' : 'hidden'} (${r}).`);
    } catch (e) { return fail(e); }
  });

  return server;
}

// ---------- transports ----------

const httpIdx = process.argv.indexOf('--http');
if (httpIdx === -1) {
  await buildServer().connect(new StdioServerTransport());
} else {
  const port = Number(process.argv[httpIdx + 1] || 8790);
  // Secret path token: anyone with the URL can drive your bot, so it must be unguessable.
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const tokenFile = path.join(dir, '.bridge-token');
  const token = process.env.GROK_BRIDGE_TOKEN ||
    (fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim()
      : (() => { const t = crypto.randomBytes(24).toString('base64url'); fs.writeFileSync(tokenFile, t); return t; })());
  const route = `/mcp/${token}`;

  http.createServer(async (req, res) => {
    if (req.url.split('?')[0] !== route) { res.writeHead(404).end(); return; }
    // Stateless server: no standalone SSE stream (GET) or sessions (DELETE). Answer 405 so
    // clients like claude.ai don't hang probing them.
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }));
      return;
    }
    let body = '';
    for await (const c of req) body += c;
    try {
      const server = buildServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined }); // stateless
      res.on('close', () => { transport.close(); server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
    } catch (e) {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: e.message }, id: null }));
    }
  }).listen(port, '127.0.0.1', () => {
    console.error(`Grok bridge listening on http://127.0.0.1:${port}${route}`);
  });
}
