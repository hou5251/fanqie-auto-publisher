#!/usr/bin/env node
// AI-side command line for the Fanqie Auto Publisher bridge.
// Usage: node ai-bridge/fq.mjs <health|state|list|show|ops|undo|guide>

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_FILE = path.join(__dirname, "runtime", "token.txt");
const BASE = process.env.FQ_BRIDGE_URL || `http://127.0.0.1:${process.env.FQ_BRIDGE_PORT || 17654}`;
const args = process.argv.slice(2);
const command = args[0] || "help";
const flags = new Set(args.filter((a) => a.startsWith("--")));

function getToken() {
  if (process.env.FQ_BRIDGE_TOKEN) return process.env.FQ_BRIDGE_TOKEN.trim();
  try { return fs.readFileSync(TOKEN_FILE, "utf8").trim(); } catch (_) { return ""; }
}

async function api(method, pathname, body, timeoutMs = 45000) {
  const token = getToken();
  const headers = { "Content-Type": "application/json" };
  if (token) headers["X-FQ-Token"] = token;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${BASE}${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctrl.signal });
  } catch (e) {
    if (e.name === "AbortError") throw new Error("请求超时：请确认扩展的「AI 通道」页保持打开且已连接。");
    throw new Error(`连接不上本地桥接（${BASE}）。请先运行：node ai-bridge/server.mjs`);
  } finally {
    clearTimeout(timer);
  }
  let data;
  try { data = await res.json(); } catch (_) { data = { ok: false, error: { code: "E_BAD_RESPONSE", message: `HTTP ${res.status}` } }; }
  if (!res.ok && !(data && data.ok === false)) {
    data = { ok: false, error: { code: "E_HTTP", message: `HTTP ${res.status}` } };
  }
  return data;
}

function fail(data) {
  const err = (data && data.error) || { code: "E_UNKNOWN", message: "未知错误" };
  console.error(`失败 [${err.code}] ${err.message}`);
  process.exitCode = 1;
}

function printHealth(h) {
  if (!h || !h.ok) { fail(h); return; }
  console.log(`桥接服务: 正常（端口 ${h.port}，v${h.version}）`);
  console.log(`扩展连接: ${h.extensionConnected ? "已连接" : "未连接"}`);
  console.log(`等待中的命令: ${h.pending}`);
}

function useColor() {
  return process.stdout.isTTY && !process.env.NO_COLOR;
}

function printSummary(s, fullResult) {
  if (!s || !s.hasProject) {
    console.log("当前没有已导入的文稿。请先在 Edge 扩展中导入并修复文稿。");
    return;
  }
  const pad = (n, w) => String(n).padStart(w, " ");
  console.log(`文稿: ${s.fileName}（${s.docTitle}）`);
  console.log(`章节: ${s.chapterCount} 章，共 ${s.totalChars} 字；AI 修订版本: #${s.aiRevision || 0}`);
  console.log(`统计: 识别标题 ${s.stats?.recognizedHeadings || 0}，短章 ${s.stats?.shortChapters || 0}，修复 ${s.fixes?.reduce((n, f) => n + f.count, 0) || 0} 处`);
  if (s.warnings && s.warnings.length) {
    console.log("提醒:");
    for (const w of s.warnings.slice(0, 8)) console.log(`  - ${w}`);
  }
  console.log("章节（position 用于操作里的 chapter 参数）:");
  for (const c of s.chapters) {
    const flag = c.short ? " [短章<1000]" : "";
    console.log(`  ${pad(c.position, 2)}. ${c.title}  —  ${c.chars} 字${flag}`);
  }
  if (fullResult && fullResult.sourceText !== undefined) {
    console.log("提示: 用 `state --json` 获取完整 JSON（含正文）；用 `show <position>` 查看单章正文。");
  }
}

function printOpsResult(r) {
  if (!r.ok) {
    if (r.error) { fail(r); return; }
    console.error("操作未应用（全部回滚）:");
    for (const e of r.errors || []) console.error(`  - op[${e.op}] [${e.code}] ${e.message}`);
    process.exitCode = 1;
    return;
  }
  console.log(`已应用 ${r.applied.length} 个操作，文稿更新为 AI 修订 #${r.aiRevision ?? r.project?.aiRevision ?? "?"}`);
  r.applied.forEach((a, i) => console.log(`  [${i}] ${a.op}: ${a.summary}`));
  printSummary(r.summary, null);
}

function printGuide() {
  console.log(`番茄发布助手 · AI 协作通道（本地）

启动桥接（另开一个终端，保持运行）:
  node ai-bridge/server.mjs
扩展侧: 打开 Edge 扩展弹窗右上角“AI 通道”，填入 ai-bridge/runtime/token.txt 里的令牌，点击“连接”。

查询:
  node ai-bridge/fq.mjs health
  node ai-bridge/fq.mjs state                # 章节概览（建议先看这个）
  node ai-bridge/fq.mjs list                 # 只要章节列表
  node ai-bridge/fq.mjs show 2               # 第 2 章完整正文（position 从 1 开始）
  node ai-bridge/fq.mjs state --json         # 完整 JSON（含所有章节正文）

修订（操作为 JSON 数组；可用 @文件 或 - 从标准输入读取）:
  node ai-bridge/fq.mjs ops '[{"op":"replace_text","find":"旧词","replace":"新词","chapter":1,"all":true}]'
  node ai-bridge/fq.mjs ops @ops.json
  node ai-bridge/fq.mjs undo                 # 撤销最近一次 AI 修订

支持的操作:
  {"op":"replace_text","find":"旧","replace":"新","chapter":1,"all":true}
      chapter 省略=全书；all 默认 true；all=false 时全文只能命中 1 次。
  {"op":"set_chapter","chapter":2,"title":"新标题","body":"第一段\\n第二段"}
      title 不含“第N章”前缀（自动编号）；body 用 \\n 分段，不能为空。
  {"op":"split_chapter","chapter":3,"at":"新章开头的唯一文字","secondTitle":"可选的新章标题"}
      at 必须位于章节中间；新章标题默认“原标题（续）”。
  {"op":"merge_chapters","chapter":2,"count":2,"keepTitle":"first","marker":true}
      合并连续 count 章；marker=true 时给被并入的标题加一行【并入·标题】。
  {"op":"insert_chapter","after":0,"title":"楔子","body":"正文"}
      after=0 插到最前；after=2 插到第 2 章之后。

规则:
  - 每批 ops 要么全部成功，要么全部回滚；失败会给出 op 序号、错误码、原因。
  - 一次最多 200 个操作。先 state/list/show 看清楚，再做最小改动，改完用 state 复查。
  - 正文不要出现单独成行的“第X章 …”，否则会被识别成新章并导致本批被拒绝。
  - 标题建议 2–22 个字；单章正文需 ≥1000 字（否则 UI 会标短章，发布模式会被拦截）。
  - AI 只能读写当前文稿，不能开始或提交发布；发布仍由人在扩展里点击确认。
  - 提交新批次前需关闭正在运行的发布任务（完成后可继续用 AI 通道修订，再新建任务）。

AI 操作通道只能在本机 127.0.0.1 使用，桥接令牌在 ai-bridge/runtime/token.txt。`);
}

async function fetchState(includeSource = false) {
  return api("GET", `/ai/state${includeSource ? "?source=1" : ""}`);
}

async function main() {
  if (command === "help" || command === "--help" || command === "-h") { printGuide(); return; }
  if (command === "guide") { printGuide(); return; }

  if (command === "health") {
    printHealth(await api("GET", "/health"));
    return;
  }

  if (command === "state") {
    const full = flags.has("--full") || flags.has("--json") || flags.has("--source");
    const res = await fetchState(full);
    if (!res.ok) { fail(res); return; }
    if (flags.has("--json")) { console.log(JSON.stringify(res, null, 2)); return; }
    printSummary(res.summary, res);
    return;
  }

  if (command === "list") {
    const res = await fetchState(false);
    if (!res.ok) { fail(res); return; }
    const s = res.summary;
    if (!s.hasProject) { console.log("当前没有已导入的文稿。"); return; }
    for (const c of s.chapters) console.log(`${String(c.position).padStart(2)}. ${c.title} — ${c.chars} 字${c.short ? " [短章]" : ""}`);
    return;
  }

  if (command === "show") {
    const pos = Number(args[1]);
    if (!Number.isInteger(pos) || pos < 1) { console.error("用法: node ai-bridge/fq.mjs show <position>"); process.exitCode = 1; return; }
    const res = await fetchState(true);
    if (!res.ok) { fail(res); return; }
    const ch = res.project?.chapters?.[pos - 1];
    if (!ch) { console.error(`没有第 ${pos} 章（当前共 ${res.project?.chapters?.length || 0} 章）`); process.exitCode = 1; return; }
    if (flags.has("--json")) { console.log(JSON.stringify(ch, null, 2)); return; }
    console.log(`${ch.title}  [position=${pos}, ${ch.charCount} 字, number=${ch.number}]`);
    if (ch.warnings && ch.warnings.length) for (const w of ch.warnings) console.log(`提醒: ${w}`);
    console.log("-".repeat(48));
    console.log(ch.body);
    return;
  }

  if (command === "ops") {
    const idx = args.findIndex((a) => !a.startsWith("--") && a !== "ops");
    let raw = idx >= 0 ? args[idx] : "";
    if (raw === "-") raw = fs.readFileSync(0, "utf8");
    else if (raw.startsWith("@")) raw = fs.readFileSync(path.resolve(raw.slice(1)), "utf8");
    if (!raw) { console.error("用法: node ai-bridge/fq.mjs ops '<JSON 数组>' | @ops.json | -"); process.exitCode = 1; return; }
    let parsed;
    try { parsed = JSON.parse(raw); } catch (e) { console.error(`ops 不是有效的 JSON: ${e.message}`); process.exitCode = 1; return; }
    const ops = Array.isArray(parsed) ? parsed : parsed.ops;
    if (!Array.isArray(ops)) { console.error("ops 必须是 JSON 数组，或形如 {\"ops\":[...]} 的对象"); process.exitCode = 1; return; }
    const res = await api("POST", "/ai/ops", { ops }, 60000);
    if (flags.has("--json")) { console.log(JSON.stringify(res, null, 2)); if (!res.ok) process.exitCode = 1; return; }
    printOpsResult(res);
    return;
  }

  if (command === "undo") {
    const res = await api("POST", "/ai/command", { type: "undo", timeoutMs: 20000 }, 30000);
    if (flags.has("--json")) { console.log(JSON.stringify(res, null, 2)); if (!res.ok) process.exitCode = 1; return; }
    if (!res.ok) {
      if (res.error) fail(res);
      else { console.error("撤销失败:"); for (const e of res.errors || []) console.error(`  - [${e.code}] ${e.message}`); process.exitCode = 1; }
      return;
    }
    console.log("已撤销最近一次 AI 修订。");
    printSummary(res.summary, null);
    return;
  }

  console.error(`未知命令: ${command}\n运行 node ai-bridge/fq.mjs guide 查看用法。`);
  process.exitCode = 1;
}

main().catch((e) => {
  console.error(e.message || String(e));
  process.exitCode = 1;
});
