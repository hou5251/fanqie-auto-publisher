#!/usr/bin/env node
// Local AI bridge for the Fanqie Auto Publisher Edge extension.
// Zero dependencies. Binds 127.0.0.1 only. Protected by a token in runtime/token.txt.

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_DIR = path.join(__dirname, "runtime");
const TOKEN_FILE = path.join(RUNTIME_DIR, "token.txt");
const HOST = "127.0.0.1";
const PORT = Number(process.env.FQ_BRIDGE_PORT || 17654);
const VERSION = "1.0.2";
// AI-side requests (ops) are small; extension responses can carry a full manuscript
// (get_state with source on a 50 万字 book is ~5 MB JSON), so they get a much larger cap.
const MAX_BODY = 8 * 1024 * 1024;
const MAX_RESPONSE_BODY = 64 * 1024 * 1024;
const OFFLINE_MS = 32000;
const ALLOWED_COMMANDS = new Set(["get_state", "apply_ops", "undo", "ping"]);

fs.mkdirSync(RUNTIME_DIR, { recursive: true });
if (process.argv.includes("--new-token")) {
  try { fs.unlinkSync(TOKEN_FILE); } catch (_) { /* ignore */ }
}
let TOKEN = process.env.FQ_BRIDGE_TOKEN || "";
if (!TOKEN) {
  try { TOKEN = fs.readFileSync(TOKEN_FILE, "utf8").trim(); } catch (_) { /* generate below */ }
}
if (!TOKEN) {
  TOKEN = crypto.randomBytes(20).toString("hex");
  fs.writeFileSync(TOKEN_FILE, TOKEN, { encoding: "utf8", mode: 0o600 });
}

let seqCounter = 0;
const commands = []; // kept for debugging; pruned by MAX_HISTORY
const pending = new Map(); // id -> command while awaiting extension response
const pollWaiters = new Set();
let lastExtensionSeen = 0;
let lastExtensionInfo = null;
const MAX_HISTORY = 80;

function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-FQ-Token, Authorization",
    "Access-Control-Max-Age": "600",
    ...extra,
  };
}

function send(res, status, obj) {
  if (res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, corsHeaders({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Content-Length": Buffer.byteLength(body) }));
  res.end(body);
}

function readJson(req, maxBytes = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] || 0);
    if (declared && declared > maxBytes) {
      reject(Object.assign(new Error("请求体过大"), { status: 413 }));
      req.resume();
      return;
    }
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) { reject(Object.assign(new Error("请求体过大"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) { resolve({}); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch (_) { reject(Object.assign(new Error("请求体不是有效的 JSON"), { status: 400 })); }
    });
    req.on("error", reject);
  });
}

function providedToken(req) {
  const h = req.headers["x-fq-token"];
  if (typeof h === "string" && h) return h;
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return "";
}

function tokenOk(req) {
  const t = providedToken(req);
  if (!t) return false;
  const a = Buffer.from(t);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function extensionOnline() {
  return lastExtensionSeen > 0 && Date.now() - lastExtensionSeen < OFFLINE_MS;
}

function pruneCommands() {
  // Never drop unanswered commands: the extension may reconnect and pick them up.
  while (commands.length > MAX_HISTORY) {
    const idx = commands.findIndex((c) => c.done);
    if (idx < 0) break;
    commands.splice(idx, 1);
  }
}

function wakePollers() {
  for (const w of [...pollWaiters]) w.tryFlush();
}

function createCommand(type, payload, timeoutMs) {
  const now = Date.now();
  const seq = ++seqCounter;
  const cmd = {
    id: `c${seq}_${crypto.randomBytes(4).toString("hex")}`,
    seq, type, payload: payload || {}, createdAt: now,
    done: false, deliveredAt: 0, resolve: null, timer: null,
  };
  commands.push(cmd);
  pruneCommands();
  wakePollers();
  const result = new Promise((resolve) => {
    cmd.resolve = resolve;
    const ttl = Math.max(5000, Math.min(120000, Number(timeoutMs) || 20000));
    cmd.timer = setTimeout(() => {
      if (cmd.done) return;
      cmd.done = true;
      pending.delete(cmd.id);
      resolve({ ok: false, error: { code: "E_TIMEOUT", message: "扩展在限定时间内没有返回结果。请确认已打开扩展的「AI 通道」页并保持连接。" } });
      wakePollers();
    }, ttl + 2500);
  });
  pending.set(cmd.id, cmd);
  return { cmd, result };
}

async function dispatch(type, payload, timeoutMs = 20000) {
  if (!ALLOWED_COMMANDS.has(type)) {
    return { ok: false, error: { code: "E_BAD_COMMAND", message: `不支持的通道命令：${type}` } };
  }
  if (!extensionOnline()) {
    return { ok: false, error: { code: "E_OFFLINE", message: "AI 通道未连接。请在 Edge 扩展弹窗右上角打开「AI 通道」页并点击“连接”，并确认本地桥接服务正在运行。" } };
  }
  const { result } = createCommand(type, payload, timeoutMs);
  return result;
}

function pendingFor(afterSeq) {
  return commands.filter((c) => !c.done && c.seq > afterSeq).map((c) => ({ seq: c.seq, id: c.id, type: c.type, payload: c.payload }));
}

async function handlePoll(req, res, url) {
  const after = Number(url.searchParams.get("after") || 0);
  const waitMs = Math.max(0, Math.min(25000, Number(url.searchParams.get("wait") || 20000)));
  lastExtensionSeen = Date.now();
  lastExtensionInfo = { userAgent: req.headers["user-agent"] || "", connectedAt: lastExtensionSeen };

  const tryFlush = () => {
    const list = pendingFor(Number.isFinite(after) ? after : 0);
    if (!list.length) return false;
    clearTimeout(timer);
    pollWaiters.delete(waiter);
    const now = Date.now();
    for (const c of commands) if (c.seq > after && !c.done) c.deliveredAt = c.deliveredAt || now;
    send(res, 200, { ok: true, commands: list, cursor: seqCounter, now });
    return true;
  };
  const waiter = { tryFlush };
  pollWaiters.add(waiter);
  const timer = setTimeout(() => {
    pollWaiters.delete(waiter);
    lastExtensionSeen = Date.now();
    send(res, 200, { ok: true, commands: [], cursor: seqCounter, now: Date.now() });
  }, waitMs);
  req.on("close", () => { clearTimeout(timer); pollWaiters.delete(waiter); });
  if (!tryFlush()) { /* held open until a command arrives or timeout */ }
}

async function handleRespond(req, res) {
  const body = await readJson(req, MAX_RESPONSE_BODY);
  lastExtensionSeen = Date.now();
  const cmd = pending.get(body.id);
  if (!cmd) { send(res, 200, { ok: true, ignored: true }); return; }
  pending.delete(body.id);
  cmd.done = true;
  clearTimeout(cmd.timer);
  if (body.ok) cmd.resolve(body.result !== undefined ? body.result : { ok: true });
  else cmd.resolve({ ok: false, error: body.error || { code: "E_EXTENSION", message: "扩展返回了错误" } });
  send(res, 200, { ok: true });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
    if (req.method === "OPTIONS") { res.writeHead(204, corsHeaders()); res.end(); return; }

    if (req.method === "GET" && url.pathname === "/") {
      send(res, 200, { ok: true, service: "fanqie-ai-bridge", version: VERSION, docs: "ai-bridge/AI-GUIDE.md", endpoints: ["/health", "/ai/state", "/ai/ops", "/ai/command"] });
      return;
    }
    if (req.method === "GET" && url.pathname === "/health") {
      send(res, 200, {
        ok: true, service: "fanqie-ai-bridge", version: VERSION, port: PORT,
        extensionConnected: extensionOnline(), lastExtensionSeen,
        pending: pending.size, queued: commands.filter((c) => !c.done).length,
      });
      return;
    }

    // All other endpoints require the bridge token.
    if (!tokenOk(req)) {
      send(res, 401, { ok: false, error: { code: "E_AUTH", message: "缺少或错误的 X-FQ-Token。令牌在 ai-bridge/runtime/token.txt。" } });
      return;
    }

    if (req.method === "GET" && url.pathname === "/extension/poll") {
      await handlePoll(req, res, url);
      return;
    }
    if (req.method === "POST" && url.pathname === "/extension/respond") {
      await handleRespond(req, res);
      return;
    }
    if (req.method === "GET" && url.pathname === "/ai/state") {
      const includeSource = url.searchParams.get("source") === "1";
      const out = await dispatch("get_state", { includeSource }, 20000);
      send(res, out && out.ok === false && out.error && out.error.code === "E_OFFLINE" ? 503 : 200, out);
      return;
    }
    if (req.method === "POST" && url.pathname === "/ai/ops") {
      const body = await readJson(req);
      const ops = Array.isArray(body) ? body : body.ops;
      const out = await dispatch("apply_ops", { ops }, 30000);
      send(res, out && out.ok === false && out.error && out.error.code === "E_OFFLINE" ? 503 : 200, out);
      return;
    }
    if (req.method === "POST" && url.pathname === "/ai/command") {
      const body = await readJson(req);
      if (typeof body.type !== "string") { send(res, 400, { ok: false, error: { code: "E_ARG", message: "缺少 type" } }); return; }
      const out = await dispatch(body.type, body.payload || {}, body.timeoutMs || 20000);
      send(res, out && out.ok === false && out.error && out.error.code === "E_OFFLINE" ? 503 : 200, out);
      return;
    }

    send(res, 404, { ok: false, error: { code: "E_NOT_FOUND", message: "接口不存在" } });
  } catch (e) {
    if (!res.writableEnded) send(res, e.status || 500, { ok: false, error: { code: "E_SERVER", message: e.message || String(e) } });
  }
});

server.listen(PORT, HOST, () => {
  console.log("番茄发布助手 · AI 本地桥接已启动");
  console.log(`  地址: http://${HOST}:${PORT}`);
  console.log(`  令牌: ${TOKEN}`);
  console.log(`  令牌文件: ${TOKEN_FILE}`);
  console.log("  下一步: 在 Edge 扩展弹窗右上角打开「AI 通道」页，填入上面的令牌并点击“连接”。");
  console.log("  AI 侧命令: node ai-bridge/fq.mjs health   /   node ai-bridge/fq.mjs guide");
  console.log("  按 Ctrl+C 停止。");
});

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    console.error(`端口 ${PORT} 已被占用。可能桥接服务已在运行；可用 FQ_BRIDGE_PORT=17655 换一个端口。`);
    process.exit(1);
  }
  console.error("桥接服务错误:", e.message);
  process.exit(1);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    for (const w of pollWaiters) { try { w.tryFlush(); } catch (_) { /* ignore */ } }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  });
}
