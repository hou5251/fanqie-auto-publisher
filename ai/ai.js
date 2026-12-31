import { applyAiOps, summarizeState, compactProject, hydrateProject, canonicalTextOf, trimHistory } from "../lib/ai-ops.js";

const ext = chrome;
const $ = (id) => document.getElementById(id);
const DEFAULT_URL = "http://127.0.0.1:17654";

const view = {
  cfg: { url: DEFAULT_URL, token: "", enabled: false },
  active: false,
  connected: false,
  session: 0,
  lastSeq: 0,
  log: [],
  pollAbort: null,
  refreshTimer: null,
};

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = text;
  return n;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function pad2(n) { return String(n).padStart(2, "0"); }
function hhmmss(ts) {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
function fmtTime(ts) {
  if (!ts) return "—";
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function fmt(n) { return Number(n || 0).toLocaleString("zh-CN"); }

/* ------------------------------- UI helpers ------------------------------- */

function setPill(kind, text) {
  const pill = $("connPill");
  pill.className = `status-pill ${kind}`;
  $("connText").textContent = text;
}

function setMsg(text, tone = "") {
  const m = $("connectMsg");
  m.className = `conn-msg ${tone}`.trim();
  m.textContent = text || "";
}

function setActive(active) {
  view.active = active;
  $("connectBtn").hidden = active;
  $("disconnectBtn").hidden = !active;
  $("bridgeUrl").disabled = active;
  $("bridgeToken").disabled = active;
}

function setConnected(connected, detail = "") {
  if (connected) {
    if (!view.connected) {
      view.connected = true;
      setPill("connected", "已连接 · 正在监听 AI 指令");
      setMsg("通道已连接。保持此页打开，现在可以在终端里运行 node ai-bridge/fq.mjs state。", "ok");
      addLog("连接", "ok", "AI 通道已连接，开始监听本地指令");
    }
    return;
  }
  // connection lost, retrying
  if (view.connected) addLog("连接", "err", detail || "连接中断，正在重试");
  view.connected = false;
  setPill("connecting", "连接中断 · 重试中");
  setMsg(detail || "与本地桥接的连接中断，正在自动重试…", "warn");
}

function addLog(tag, level, text) {
  view.log = [...view.log, { t: Date.now(), tag, level: level || "info", text }].slice(-40);
  renderLog();
  ext.storage.local.set({ fq_ai_log: view.log }).catch(() => {});
}

function renderLog() {
  const box = $("aiLog");
  box.textContent = "";
  if (!view.log.length) {
    box.append(el("div", "log-empty", "还没有通道活动。连接后，AI 的每次读取、修订和撤销都会记录在这里。"));
    return;
  }
  for (const e of view.log) {
    const row = el("div", `log-row ${e.level === "err" ? "err" : e.level === "ok" ? "ok" : ""}`.trim());
    row.append(el("time", "", hhmmss(e.t)), el("span", "log-tag", e.tag || "记录"), el("span", "log-text", e.text));
    box.append(row);
  }
  box.scrollTop = box.scrollHeight;
}

function copyText(text, btn) {
  const done = () => {
    const old = btn.textContent;
    btn.textContent = "已复制";
    setTimeout(() => { btn.textContent = old; }, 1400);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
  } else fallbackCopy(text, done);
}

function fallbackCopy(text, done) {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.left = "-9999px";
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand("copy"); done(); } catch (_) { /* ignore */ }
  ta.remove();
}

/* --------------------------------- config --------------------------------- */

function normalizeBridgeUrl(raw) {
  let s = String(raw || "").trim() || DEFAULT_URL;
  if (!/^https?:\/\//i.test(s)) s = "http://" + s;
  let u;
  try { u = new URL(s); } catch (_) { throw new Error("桥接地址格式不正确"); }
  if (u.protocol !== "http:") throw new Error("桥接地址只支持本机 http://（默认 http://127.0.0.1:17654）");
  const host = u.hostname.toLowerCase();
  if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(host)) {
    throw new Error("为了令牌安全，桥接地址只能是 127.0.0.1 或 localhost");
  }
  return u.origin;
}

async function loadConfig() {
  try {
    const data = await ext.storage.local.get(["fq_ai_config", "fq_ai_log"]);
    const cfg = data.fq_ai_config || {};
    view.cfg = {
      url: cfg.url || DEFAULT_URL,
      token: cfg.token || "",
      enabled: cfg.enabled === true,
    };
    view.log = Array.isArray(data.fq_ai_log) ? data.fq_ai_log.slice(-40) : [];
  } catch (_) { /* defaults */ }
  $("bridgeUrl").value = view.cfg.url;
  $("bridgeToken").value = view.cfg.token;
}

async function saveConfig() {
  await ext.storage.local.set({ fq_ai_config: { ...view.cfg } }).catch(() => {});
}

async function fetchHealth(url, timeoutMs = 5000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${url}/health`, { signal: ctrl.signal, cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data || data.ok !== true || data.service !== "fanqie-ai-bridge") throw new Error("该地址不是番茄发布助手的 AI 桥接服务");
    return data;
  } finally { clearTimeout(timer); }
}

/* ------------------------------- connection ------------------------------- */

function stopPolling() {
  view.session++;
  if (view.pollAbort) { try { view.pollAbort.abort(); } catch (_) { /* ignore */ } view.pollAbort = null; }
}

async function connect(auto = false) {
  stopPolling();
  view.connected = false;
  let url, token;
  try {
    url = normalizeBridgeUrl($("bridgeUrl").value);
    $("bridgeUrl").value = url;
    token = $("bridgeToken").value.trim();
  } catch (e) {
    setPill("error", "地址无效");
    setMsg(e.message, "err");
    return;
  }
  if (!token) {
    setPill("error", "缺少令牌");
    setMsg("请先粘贴桥接令牌。令牌在 ai-bridge/runtime/token.txt，启动桥接时终端也会打印。", "err");
    $("bridgeToken").focus();
    return;
  }
  view.cfg = { url, token, enabled: false };
  await saveConfig();
  setActive(false);
  setPill("connecting", "正在连接本地桥接…");
  setMsg(auto ? "检测到上次的配置，正在自动重连…" : "正在检测本地桥接服务…", "");

  try {
    const health = await fetchHealth(url);
    if (!health || !health.ok) throw new Error("health 返回异常");
  } catch (e) {
    setPill("offline", "未连接");
    setMsg("连接不上本地桥接。请先在插件目录运行 node ai-bridge/server.mjs，并确认终端里显示“已启动”，然后再点连接。", "err");
    await saveConfig();
    return;
  }

  view.cfg = { url, token, enabled: true };
  await saveConfig();
  setActive(true);
  setPill("connecting", "正在验证令牌…");
  setMsg("本地桥接已响应，正在验证令牌并建立监听…", "");
  // Keep this tab out of Edge's discard list while the channel is active.
  try {
    const tab = await ext.tabs.getCurrent();
    if (tab && typeof tab.id === "number") await ext.tabs.update(tab.id, { autoDiscardable: false });
  } catch (_) { /* optional */ }

  const sid = view.session;
  await saveConfig();
  pollLoop(sid);
}

async function disconnect(silent = false) {
  stopPolling();
  view.connected = false;
  view.cfg.enabled = false;
  await saveConfig();
  setActive(false);
  setPill("offline", "未连接");
  if (!silent) {
    setMsg("已断开 AI 通道。当前文稿与修订历史不受影响。", "");
    addLog("连接", "info", "已断开 AI 通道");
  }
}

async function handleAuthFailure() {
  stopPolling();
  view.active = false;
  view.connected = false;
  view.cfg.enabled = false;
  await saveConfig();
  setActive(false);
  setPill("error", "令牌不正确");
  setMsg("桥接服务拒绝了令牌。请从 ai-bridge/runtime/token.txt 重新复制令牌（如重启桥接时用了 --new-token，请使用新令牌）。", "err");
  addLog("连接", "err", "令牌校验失败，连接已停止");
}

async function pollLoop(sid) {
  // The first request asks the bridge to answer immediately: this both validates the token
  // and flips the UI to “connected” without waiting for the 20s long-poll window.
  let waitMs = 0;
  while (sid === view.session) {
    try {
      const ctrl = new AbortController();
      view.pollAbort = ctrl;
      const timer = setTimeout(() => ctrl.abort(), 29000);
      let res;
      try {
        res = await fetch(`${view.cfg.url}/extension/poll?after=${view.lastSeq}&wait=${waitMs}`, {
          headers: { "X-FQ-Token": view.cfg.token },
          signal: ctrl.signal,
          cache: "no-store",
        });
      } finally { clearTimeout(timer); }
      if (sid !== view.session) break;
      if (res.status === 401) { await handleAuthFailure(); break; }
      if (!res.ok) throw new Error(`桥接返回 HTTP ${res.status}`);
      const data = await res.json();
      if (sid !== view.session) break;
      waitMs = 20000;
      view.lastSeq = Math.max(view.lastSeq, Number(data.cursor) || 0);
      setConnected(true);
      const cmds = Array.isArray(data.commands) ? data.commands : [];
      for (const cmd of cmds) {
        if (sid !== view.session) break;
        await handleCommand(cmd);
      }
    } catch (e) {
      if (sid !== view.session) break;
      if (e && e.name === "AbortError") {
        // Our own client-side timeout: try a quick poll again while this session is current.
        waitMs = 0;
        continue;
      }
      waitMs = 0;
      setConnected(false, "与本地桥接的连接中断，正在自动重试…");
      await sleep(2600);
    }
  }
}

/* ------------------------------ command handling --------------------------- */

async function postRespond(payload) {
  try {
    await fetch(`${view.cfg.url}/extension/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-FQ-Token": view.cfg.token },
      body: JSON.stringify(payload),
      cache: "no-store",
    });
  } catch (_) { /* server may be gone; its command will time out */ }
}

const CMD_TAG = { get_state: "读取", apply_ops: "修订", undo: "撤销", ping: "心跳" };

async function handleCommand(cmd) {
  let result;
  let level = "ok";
  let logText = "";
  try {
    if (cmd.type === "get_state") {
      result = await execGetState(cmd.payload || {});
      logText = result.summary && result.summary.hasProject
        ? `AI 读取文稿状态：${result.summary.chapterCount} 章${result.hasActiveRun ? "（发布任务进行中）" : ""}`
        : "AI 读取状态：当前没有已导入的文稿";
      if (result.hasActiveRun) logText += "；发布任务进行中，已阻止修订";
    } else if (cmd.type === "apply_ops") {
      result = await execApplyOps(cmd.payload && cmd.payload.ops);
      if (result.ok) {
        logText = `应用 ${result.applied.length} 个操作：${result.applied.map((a) => a.op).join("、")}`;
      } else {
        level = "err";
        logText = `修订被拒绝（未改动文稿）：${(result.errors || []).map((e) => e.message).join("；")}`;
      }
    } else if (cmd.type === "undo") {
      result = await execUndo();
      if (result.ok) logText = "已撤销最近一次 AI 修订";
      else { level = "err"; logText = `撤销失败：${(result.errors || []).map((e) => e.message).join("；")}`; }
    } else if (cmd.type === "ping") {
      result = { ok: true, pong: true, ts: Date.now() };
    } else {
      result = { ok: false, error: { code: "E_BAD_COMMAND", message: `不支持的通道命令：${cmd.type}` } };
      level = "err";
      logText = result.error.message;
    }
  } catch (e) {
    result = { ok: false, error: { code: "E_EXT_ERROR", message: e.message || String(e) } };
    level = "err";
    logText = `执行命令时出错：${result.error.message}`;
  }
  if (cmd.type !== "ping") addLog(CMD_TAG[cmd.type] || "指令", level, logText);
  await postRespond({ id: cmd.id, ok: true, result });
}

function activeRunOf(run) {
  return !!(run && (run.status === "running" || run.status === "paused"));
}

async function execGetState(payload = {}) {
  const data = await ext.storage.local.get(["fq_project", "fq_source", "fq_run"]);
  const project = data.fq_project || null;
  const source = data.fq_source || null;
  const run = data.fq_run || null;
  const hasActiveRun = activeRunOf(run);
  if (!project) {
    return { ok: true, summary: { hasProject: false }, hasActiveRun, runStatus: (run && run.status) || null };
  }
  const summary = summarizeState(project, source, { hasActiveRun, runStatus: (run && run.status) || null });
  const result = { ok: true, summary, hasActiveRun, runStatus: (run && run.status) || null, completedRun: !!(run && run.status === "done") };
  if (payload.includeSource) {
    result.project = project;
    result.sourceText = (source && source.text) || "";
    result.sourceMeta = {
      fileName: (source && source.fileName) || project.fileName,
      format: (source && source.format) || project.format,
      encoding: (source && source.encoding) || "",
      title: (source && source.title) || project.docTitle || "",
      size: (source && source.size) || null,
    };
  }
  return result;
}

/** A snapshot holds the previous project in compact form; only the original import keeps its source. */
function makeSnapshot(project, source) {
  const snap = { at: Date.now(), project: compactProject(project), ops: 0 };
  if (!project.aiRevision && source) snap.source = source; // original import (with raw text) → exact restore
  return snap;
}

function sourceForSnapshot(snap) {
  if (snap.source && typeof snap.source.text === "string") return snap.source;
  const project = snap.project || {};
  const text = canonicalTextOf(project);
  return {
    fileName: project.fileName || "AI 修订稿.txt",
    format: project.format || "txt",
    text,
    title: project.docTitle || "",
    encoding: project.encoding || "UTF-8",
    warnings: [],
    size: new TextEncoder().encode(text).length,
  };
}

async function execApplyOps(ops) {
  const data = await ext.storage.local.get(["fq_project", "fq_source", "fq_run", "fq_ai_history"]);
  const run = data.fq_run || null;
  if (activeRunOf(run)) {
    return { ok: false, errors: [{ op: null, code: "E_RUN_ACTIVE", message: "发布任务正在运行或暂停中。请先在扩展里完成它，或点击“新建任务”结束，再让 AI 修订。" }] };
  }
  const project = data.fq_project || null;
  if (!project) {
    return { ok: false, errors: [{ op: null, code: "E_NO_PROJECT", message: "当前没有已导入的文稿。请先在 Edge 扩展弹窗里导入并修复文稿。" }] };
  }
  const source = data.fq_source || { fileName: project.fileName, format: project.format, text: "", title: project.docTitle || "", encoding: "", warnings: [] };
  const res = applyAiOps({ project, source, ops });
  if (!res.ok) return res;

  // Older versions stored full project + source per snapshot; compact them on the next write.
  const prevHistory = (Array.isArray(data.fq_ai_history) ? data.fq_ai_history : []).map((h) => {
    const snap = { at: h.at || 0, ops: h.ops || 0, project: compactProject(h.project) };
    const isOriginal = h.project && !h.project.aiRevision;
    if (isOriginal && h.source && typeof h.source.text === "string") snap.source = h.source;
    return snap;
  });
  let history = trimHistory([...prevHistory, makeSnapshot(project, source)]);
  history[history.length - 1].ops = ops.length;

  try {
    await ext.storage.local.set({ fq_project: res.project, fq_source: res.source, fq_ai_history: history, fq_ai_count: history.length });
  } catch (e) {
    return { ok: false, errors: [{ op: null, code: "E_STORAGE", message: `保存修订失败（浏览器本地存储写入出错）：${(e && e.message) || e}。文稿没有被改动，请清理空间后重试。` }] };
  }
  if (run && run.status === "done") await ext.storage.local.remove("fq_run").catch(() => {});
  await refreshStateView();
  return {
    ok: true,
    applied: res.applied,
    summary: res.summary,
    aiRevision: res.project.aiRevision || 0,
    undoAvailable: history.length,
  };
}

async function execUndo() {
  const data = await ext.storage.local.get(["fq_run", "fq_ai_history"]);
  const run = data.fq_run || null;
  if (activeRunOf(run)) {
    return { ok: false, errors: [{ op: null, code: "E_RUN_ACTIVE", message: "发布任务正在运行或暂停中，暂时不能撤销 AI 修订。请先结束当前任务。" }] };
  }
  const history = Array.isArray(data.fq_ai_history) ? data.fq_ai_history : [];
  if (!history.length) {
    return { ok: false, errors: [{ op: null, code: "E_NO_UNDO", message: "没有可撤销的 AI 修订。" }] };
  }
  const snap = history[history.length - 1];
  const rest = history.slice(0, -1);
  const project = hydrateProject(snap.project);
  const source = sourceForSnapshot(snap);
  try {
    await ext.storage.local.set({ fq_project: project, fq_source: source, fq_ai_history: rest, fq_ai_count: rest.length });
  } catch (e) {
    return { ok: false, errors: [{ op: null, code: "E_STORAGE", message: `撤销失败（浏览器本地存储写入出错）：${(e && e.message) || e}。` }] };
  }
  if (run && run.status === "done") await ext.storage.local.remove("fq_run").catch(() => {});
  await refreshStateView();
  return {
    ok: true,
    summary: summarizeState(project, source),
    aiRevision: (project && project.aiRevision) || 0,
    undoAvailable: rest.length,
  };
}

/* --------------------------------- state UI -------------------------------- */

const PROMPT_TEXT = `请通过本地 AI 通道，帮我修订《番茄发布助手》当前导入文稿的格式。

工作目录：fanqie-auto-publisher（即本扩展所在目录，路径可从扩展安装位置找到）

步骤：
1. 先阅读 ai-bridge/AI-GUIDE.md，了解可用命令和操作格式。
2. 运行 node ai-bridge/fq.mjs health，再运行 node ai-bridge/fq.mjs state 查看章节概览。
3. 用 node ai-bridge/fq.mjs show <position> 阅读需要处理的章节。
4. 只用 node ai-bridge/fq.mjs ops 提交 JSON 操作（replace_text / set_chapter / split_chapter / merge_chapters / insert_chapter）。
5. 每次修订后用 state 复查；失败时按错误码调整后重试。

要求：
- 只做格式、分段、标点、标题、拆章、合章等修订，不擅自改写情节和人物对话。
- 每次改动尽量小，改完复查；不要一次提交大量操作。
- 不要尝试开始或提交发布，发布由我本人在 Edge 扩展里确认。
- 单章正文尽量不少于 1000 字；标题建议 2–22 个字。`;

function buildPlainSummary(s, run) {
  if (!s || !s.hasProject) return "当前没有已导入的文稿。";
  const lines = [
    `文稿：${s.fileName}（${s.docTitle}）`,
    `章节：${s.chapterCount} 章，共 ${s.totalChars} 字，AI 修订 #${s.aiRevision || 0}`,
  ];
  if (s.warnings && s.warnings.length) {
    lines.push("提醒：");
    for (const w of s.warnings.slice(0, 10)) lines.push(`- ${w}`);
  }
  lines.push("章节：");
  for (const c of s.chapters) lines.push(`${c.position}. ${c.title} — ${c.chars} 字${c.short ? " [短章]" : ""}`);
  if (run && activeRunOf(run)) lines.push("注意：发布任务正在进行或已暂停，AI 修订暂时会被拒绝。");
  return lines.join("\n");
}

async function refreshStateView() {
  const data = await ext.storage.local.get(["fq_project", "fq_source", "fq_run", "fq_ai_count"]);
  const project = data.fq_project || null;
  const source = data.fq_source || null;
  const run = data.fq_run || null;
  let historyCount = Number.isInteger(data.fq_ai_count) ? data.fq_ai_count : null;
  if (historyCount == null) {
    // First run after upgrading: read the count once (avoid loading snapshots on every refresh).
    const h = await ext.storage.local.get("fq_ai_history").catch(() => ({}));
    historyCount = Array.isArray(h.fq_ai_history) ? h.fq_ai_history.length : 0;
    ext.storage.local.set({ fq_ai_count: historyCount }).catch(() => {});
  }
  const history = { length: historyCount };
  const summaryBox = $("stateSummary");
  const tableBox = $("chapterTable");
  summaryBox.textContent = "";
  tableBox.textContent = "";
  const undoBtn = $("undoBtn");
  const undoHint = $("undoHint");

  if (!project) {
    summaryBox.append(el("div", "empty-state", "还没有导入文稿。请先回到 Edge 扩展弹窗导入 TXT / DOCX / EPUB，修复完成后回到这里。"));
    undoBtn.disabled = true;
    undoHint.textContent = "暂无可撤销的修订";
    return;
  }

  const s = summarizeState(project, source, { hasActiveRun: activeRunOf(run), runStatus: (run && run.status) || null });
  const active = activeRunOf(run);
  const head = el("div");
  head.append(el("b", "", project.fileName), document.createTextNode(` · ${project.format.toUpperCase()} · ${fmt(s.totalChars)} 字 · AI 修订 #${s.aiRevision || 0}`));
  summaryBox.append(head);

  const chips = el("div", "chips");
  chips.append(el("span", "chip plum", `${s.chapterCount} 章`));
  if (s.stats && s.stats.shortChapters) chips.append(el("span", "chip amber", `${s.stats.shortChapters} 章不足 1000 字`));
  else chips.append(el("span", "chip green", "字数均达标"));
  if (s.warnings && s.warnings.length) chips.append(el("span", "chip amber", `${s.warnings.length} 条提醒`));
  if (active) chips.append(el("span", "chip amber", "发布任务进行中 · 修订已锁定"));
  if (run && run.status === "done") chips.append(el("span", "chip", "旧发布任务已完成 · 修订后会回到新任务"));
  summaryBox.append(chips);
  if (active) {
    summaryBox.append(el("div", "warn", "当前有运行中或暂停中的发布任务。请先在扩展里完成它，或点“新建任务”结束，再让 AI 修订。"));
  }
  if (s.warnings && s.warnings.length) {
    for (const w of s.warnings.slice(0, 4)) summaryBox.append(el("div", "warn", `· ${w}`));
  }

  for (const c of s.chapters) {
    const row = el("div", "ch-row");
    row.append(el("span", "ch-pos", pad2(c.position)), el("span", "ch-title", c.title));
    const meta = el("span", "ch-meta");
    meta.append(document.createTextNode(`${fmt(c.chars)} 字`));
    if (c.short) meta.append(el("span", "short", " · 短章"));
    row.append(meta);
    tableBox.append(row);
  }
  const foot = el("div", "ch-row");
  foot.append(el("span", "ch-pos", "AI"), el("span", "ch-title", "可用位置（position）调用 show <position> 或 ops"));
  tableBox.append(foot);

  undoBtn.disabled = active || history.length === 0;
  if (active) undoHint.textContent = "发布任务进行中，暂时不能修订或撤销";
  else if (history.length) undoHint.textContent = `可撤销 ${history.length} 次（保留最近 5 次快照）`;
  else undoHint.textContent = "还没有 AI 修订记录";
  $("aiPrompt").textContent = PROMPT_TEXT;
}

function scheduleRefresh() {
  clearTimeout(view.refreshTimer);
  view.refreshTimer = setTimeout(() => { refreshStateView(); }, 90);
}

/* --------------------------------- events --------------------------------- */

function bind() {
  $("connectBtn").addEventListener("click", () => connect(false));
  $("disconnectBtn").addEventListener("click", () => disconnect(false));
  $("toggleToken").addEventListener("click", () => {
    const input = $("bridgeToken");
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    $("toggleToken").textContent = show ? "隐藏" : "显示";
  });
  $("bridgeToken").addEventListener("keydown", (e) => { if (e.key === "Enter" && !view.active) connect(false); });
  $("refreshBtn").addEventListener("click", refreshStateView);
  $("undoBtn").addEventListener("click", async () => {
    if (!window.confirm("确定撤销最近一次 AI 修订吗？当前文稿会恢复到那次修订之前的状态。")) return;
    const res = await execUndo();
    if (res.ok) {
      addLog("撤销", "ok", "手动撤销最近一次 AI 修订");
      setMsg("已撤销最近一次 AI 修订。", "ok");
    } else {
      addLog("撤销", "err", (res.errors || []).map((e) => e.message).join("；") || "撤销失败");
    }
  });
  $("clearLogBtn").addEventListener("click", () => {
    view.log = [];
    renderLog();
    ext.storage.local.set({ fq_ai_log: [] }).catch(() => {});
  });
  $("copyPromptBtn").addEventListener("click", (e) => copyText(PROMPT_TEXT, e.currentTarget));
  $("copyStateBtn").addEventListener("click", async (e) => {
    const data = await ext.storage.local.get(["fq_project", "fq_source", "fq_run"]);
    const project = data.fq_project;
    if (!project) { setMsg("还没有导入文稿，无法复制章节概览。", "warn"); return; }
    const s = summarizeState(project, data.fq_source, {});
    copyText(buildPlainSummary(s, data.fq_run), e.currentTarget);
  });
  for (const btn of document.querySelectorAll("[data-copy-target]")) {
    btn.addEventListener("click", () => {
      const target = document.getElementById(btn.dataset.copyTarget);
      copyText(target ? target.textContent : "", btn);
    });
  }

  ext.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.fq_project || changes.fq_source || changes.fq_run || changes.fq_ai_count || changes.fq_ai_history) scheduleRefresh();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      refreshStateView();
      // If Edge froze this tab and the loop stalled, a fresh connect attempt resumes cleanly.
      if (view.active && !view.connected) { /* pollLoop retries on its own after wake */ }
    }
  });
}

async function init() {
  $("aiPrompt").textContent = PROMPT_TEXT;
  bind();
  renderLog();
  await loadConfig();
  await refreshStateView();
  if (view.cfg.enabled && view.cfg.token) {
    connect(true);
  } else {
    setPill("offline", "未连接");
    setMsg("先在插件目录运行 node ai-bridge/server.mjs，再把终端里的令牌填到上面并点“连接”。", "");
  }
}

init().catch((e) => {
  console.error("[ai init]", e);
  setPill("error", "页面初始化失败");
  setMsg(`页面初始化失败：${e.message || e}`, "err");
});
