import { extractDocument } from "../lib/extract.js";
import { parseExtracted, LIMITS } from "../lib/parser.js";
import { getSampleText, SAMPLE_FILE_NAME } from "../lib/sample.js";
import {
  computeSchedule, formatCN, formatCountdown, estimateMinutes, modeLabel, hashString, toYMD, parseLocalDateTime,
} from "../lib/schedule.js";

const PREVIEW = window.__FQ_PREVIEW__ === true || new URLSearchParams(location.search).has("preview");
const PREVIEW_VIEW = window.__FQ_PREVIEW_VIEW__ || new URLSearchParams(location.search).get("view") || "";
const ext = globalThis.chrome;
const MAX_FILE_BYTES = 60 * 1024 * 1024;

const state = {
  source: null,
  project: null,
  run: null,
  page: { status: "checking" },
  selected: new Set(),
  mode: "schedule",
  useAI: "",
  mergeShort: true,
  startNumber: 1,
  ignoreLedger: false,
  prefsLoaded: false,
  busy: false,
  fileBusy: false,
  parseToken: 0,
  livenessFail: 0,
  lastLivenessAt: 0,
  previewStore: {},
  previewTimer: null,
};

const $ = (id) => document.getElementById(id);

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function fmt(n) {
  return Number(n || 0).toLocaleString("zh-CN");
}

function pad2(n) { return String(n).padStart(2, "0"); }

function hhmmss(ts) {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function formatTag(format) {
  return { txt: "TXT", md: "Markdown", docx: "DOCX", epub: "EPUB" }[format] || "TXT";
}

function tomorrowYMD(offsetDays = 1) {
  const d = new Date();
  return toYMD(new Date(d.getFullYear(), d.getMonth(), d.getDate() + offsetDays));
}

function shortBookId(id) {
  const s = String(id || "");
  return s.length > 10 ? `${s.slice(0, 4)}…${s.slice(-6)}` : s;
}

function friendlyError(e) {
  const msg = (e && e.message) || String(e || "");
  if (/Failed to fetch|NetworkError|network/i.test(msg)) return "读取文件失败，请重新选择文件再试。";
  return msg || "处理失败，请重试。";
}

/* ------------------------- stored-data validation ------------------------- */

function sanitizeProject(raw) {
  if (!raw || !Array.isArray(raw.chapters) || raw.chapters.length === 0) return null;
  for (let i = 0; i < raw.chapters.length; i++) {
    const c = raw.chapters[i];
    if (!c || typeof c.body !== "string" || typeof c.title !== "string" || !c.title.trim()) return null;
    if (!Array.isArray(c.paragraphs)) c.paragraphs = c.body.split("\n").filter((p) => p.trim());
    if (!Number.isInteger(c.index)) c.index = i;
    if (typeof c.charCount !== "number") c.charCount = [...c.body.replace(/\s+/g, "")].length;
    if (!Array.isArray(c.warnings)) c.warnings = [];
  }
  if (!raw.report || !Array.isArray(raw.report.fixes)) raw.report = { fixes: [], fixCount: 0, warnings: [], removedJunk: [] };
  if (!Array.isArray(raw.report.warnings)) raw.report.warnings = [];
  if (!raw.stats || typeof raw.stats !== "object") raw.stats = { originalChars: 0, finalChars: raw.chapters.reduce((n, c) => n + c.charCount, 0), recognizedHeadings: raw.chapters.length, chaptersBeforeRules: raw.chapters.length, shortChapters: 0 };
  return raw;
}

function sanitizeSource(raw) {
  return raw && typeof raw.text === "string" && typeof raw.fileName === "string" ? raw : null;
}

function sanitizeRun(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.id !== "string" || !Array.isArray(raw.tasks) || raw.tasks.length === 0) return null;
  if (!Number.isFinite(Number(raw.tabId)) || !["running", "paused", "done"].includes(raw.status)) return null;
  for (const t of raw.tasks) {
    if (!t || typeof t.title !== "string" || typeof t.status !== "string") return null;
    if (typeof t.chapterIndex !== "number") return null;
  }
  if (!Array.isArray(raw.log)) raw.log = [];
  raw.tabId = Number(raw.tabId);
  if (!["idle", "opening", "filling", "submitting", "confirming", "waiting", "test_done", "done"].includes(raw.stage)) raw.stage = "idle";
  if (!Number.isInteger(raw.current) || !raw.tasks[raw.current]) raw.current = null;
  if (typeof raw.pausedCode !== "string") raw.pausedCode = "";
  if (typeof raw.pausedReason !== "string") raw.pausedReason = "";
  if (!Number.isFinite(Number(raw.nextRunAt))) raw.nextRunAt = 0;
  raw.pauseRequested = raw.pauseRequested === true;
  return raw;
}

function validTimeString(s) {
  const m = String(s || "").match(/^(\d{1,2}):(\d{2})$/);
  return !!m && Number(m[1]) >= 0 && Number(m[1]) <= 23 && Number(m[2]) >= 0 && Number(m[2]) <= 59;
}

let toastTimer = null;
function toast(msg, ms = 2600) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

/* ------------------------------ storage shim ------------------------------ */

async function sGet(keys) {
  if (PREVIEW) {
    const out = {};
    for (const k of (Array.isArray(keys) ? keys : [keys])) out[k] = state.previewStore[k];
    return out;
  }
  return ext.storage.local.get(keys);
}

async function sSet(obj) {
  if (PREVIEW) {
    Object.assign(state.previewStore, obj);
    return;
  }
  await ext.storage.local.set(obj);
}

async function sRemove(keys) {
  if (PREVIEW) {
    for (const k of (Array.isArray(keys) ? keys : [keys])) delete state.previewStore[k];
    return;
  }
  await ext.storage.local.remove(keys);
}

function prefsObject() {
  return {
    mode: state.mode,
    startDate: state.startDate,
    startTime: state.startTime,
    mergeShort: state.mergeShort,
    startNumber: state.startNumber,
    ignoreLedger: state.ignoreLedger,
  };
}

async function savePrefs() {
  await sSet({ fq_prefs: prefsObject() }).catch(() => {});
}

/* --------------------------------- preview -------------------------------- */

async function initPreview() {
  const source = {
    fileName: SAMPLE_FILE_NAME,
    format: "txt",
    text: getSampleText(),
    title: "示例文稿-雾港来信",
    encoding: "UTF-8",
    warnings: [],
    size: null,
  };
  state.page = {
    status: "ok", tabId: 1, bookId: "739184625013",
    manageUrl: "https://fanqienovel.com/main/writer/chapter-manage/739184625013", title: "章节管理",
  };
  const ex = { format: source.format, text: source.text, title: source.title, encoding: source.encoding, warnings: [] };
  const project = parseExtracted(ex, { mergeShort: true, startNumber: 1 }, source.fileName);
  state.previewStore.fq_source = source;
  state.previewStore.fq_project = project;
  state.source = source;
  state.project = project;
  state.selected = new Set(project.chapters.map((c) => c.index));
  state.prefsLoaded = true;
}

async function setupPreviewRun() {
  state.mode = "schedule";
  state.useAI = "no";
  state.startDate = tomorrowYMD(1);
  state.startTime = "08:00";
  syncInputs();
  const run = await buildRun();
  if (!run) return;
  const now = Date.now();
  run.id = "preview_run";
  run.status = "running";
  run.stage = "waiting";
  run.current = null;
  run.nextRunAt = now + 264000;
  run.tasks[0].status = "done";
  run.tasks[0].submitted = true;
  run.tasks[0].evidence = "api";
  run.tasks[0].doneAt = now - 290000;
  run.tasks[0].publishAt = run.tasks[0].publishAt || now + 3600000;
  run.log = [
    { t: now - 302000, level: "info", text: `任务已创建：定时发布，共 ${run.tasks.length} 章待处理` },
    { t: now - 300000, level: "info", text: "第1章 雨夜来客：开始填写章节" },
    { t: now - 296000, level: "ok", text: `第1章 雨夜来客：已提交定时发布（${formatCN(run.tasks[0].publishAt, now)}）` },
    { t: now - 295000, level: "info", text: "稳健节奏：等待 5–7 分钟后处理下一章" },
  ];
  state.run = run;
  state.previewStore.fq_run = run;
}

/* ------------------------------- file intake ------------------------------ */

function setImportError(msg) {
  const box = $("importError");
  if (!msg) { box.hidden = true; box.textContent = ""; return; }
  box.textContent = msg;
  box.hidden = false;
}

function setLoading(on, text = "正在读取并修复文稿…") {
  $("loadingBar").hidden = !on;
  $("loadingText").textContent = text;
}

async function applyNewSource(source, project) {
  // Persist first, then swap in-memory state: a failed write (e.g. disk full) must not leave
  // the popup showing a manuscript that is not actually stored.
  if (PREVIEW) state.previewStore.fq_run = null;
  else await sRemove("fq_run").catch(() => {});
  try {
    await sSet({ fq_source: source, fq_project: project });
  } catch (e) {
    throw new Error("保存到浏览器本地存储失败（可能是磁盘空间不足）。新文稿没有生效，原有文稿保持不变，请清理空间后重试。");
  }
  state.source = source;
  state.project = project;
  state.selected = new Set(project.chapters.map((c) => c.index));
  state.useAI = "";
  state.run = null;
  renderSetup();
  await refreshPageStatus();
}

async function analyzeFile(file) {
  if (!file || state.fileBusy) return;
  setImportError("");
  const name = file.name || "未命名文稿";
  const extName = (name.split(".").pop() || "").toLowerCase();
  if (file.size > MAX_FILE_BYTES) {
    setImportError(`文件有 ${formatBytes(file.size)}，超过 60 MB 上限。请拆分后再上传。`);
    return;
  }
  if (!["txt", "md", "markdown", "docx", "epub"].includes(extName)) {
    const hint = extName === "doc" ? "旧版 .doc 不支持，请先在 Word/WPS 中另存为 .docx。" : "支持 TXT、Markdown、DOCX、EPUB 四种格式。";
    setImportError(`不支持 .${extName || "未知"} 文件。${hint}`);
    return;
  }
  if (file.size === 0) {
    setImportError("这个文件是空的，没有可读取的文字。");
    return;
  }
  state.fileBusy = true;
  const hadProject = !!state.project;
  setImportError("");
  // Always show the loading bar and yield one frame so it paints before the synchronous
  // extraction + repair work (hundreds of ms for a 50 万字 manuscript).
  setLoading(true, `正在读取并修复 ${name}（${formatBytes(file.size)}）…`);
  $("changeFileBtn").disabled = true;
  await new Promise((r) => setTimeout(r, 40));
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const extracted = await extractDocument(name, bytes);
    const source = { ...extracted, fileName: name, size: bytes.length };
    const project = parseExtracted(extracted, { mergeShort: state.mergeShort, startNumber: state.startNumber }, name);
    await applyNewSource(source, project);
    setImportError("");
    const s = project.stats;
    toast(`已整理完成：${s.chaptersBeforeRules} 章 → ${project.chapters.length} 章，修复 ${project.report.fixCount} 处`);
  } catch (e) {
    const msg = friendlyError(e);
    if (hadProject) {
      toast(msg, 3600);
      setImportError(msg);
    } else {
      setImportError(msg);
    }
  } finally {
    state.fileBusy = false;
    setLoading(false);
    $("changeFileBtn").disabled = false;
  }
}

async function loadSample() {
  if (state.fileBusy) return;
  setImportError("");
  try {
    const text = getSampleText();
    const ex = { format: "txt", text, title: "示例文稿-雾港来信", encoding: "UTF-8", warnings: [] };
    const source = { ...ex, fileName: SAMPLE_FILE_NAME, size: new TextEncoder().encode(text).length };
    const project = parseExtracted(ex, { mergeShort: state.mergeShort, startNumber: state.startNumber }, source.fileName);
    await applyNewSource(source, project);
    toast("示例文稿已载入：可以展开章节和修复报告查看效果");
  } catch (e) {
    setImportError(friendlyError(e));
  }
}

async function reparseProject(showToast = true) {
  if (!state.source) return;
  const token = ++state.parseToken;
  const ex = {
    format: state.source.format,
    text: state.source.text,
    title: state.source.title,
    encoding: state.source.encoding,
    warnings: state.source.warnings || [],
  };
  try {
    const project = parseExtracted(ex, { mergeShort: state.mergeShort, startNumber: state.startNumber }, state.source.fileName);
    if (token !== state.parseToken) return;
    state.project = project;
    state.selected = new Set(project.chapters.map((c) => c.index));
    await sSet({ fq_project: project });
    renderProject();
    updateScheduleUI();
    updateSetupFooter();
    if (showToast) toast(`已应用新规则：${project.chapters.length} 章 · ${project.report.fixCount} 处修复`);
  } catch (e) {
    toast(friendlyError(e), 3200);
  }
}

/* ------------------------------ page connection --------------------------- */

async function ensureContent(tabId) {
  if (PREVIEW) return true;
  try {
    const pong = await ext.tabs.sendMessage(tabId, { type: "FQ_PING" });
    if (pong && pong.ok) return true;
  } catch (_) { /* inject below */ }
  await ext.scripting.executeScript({ target: { tabId }, files: ["content/net-hook.js"], world: "MAIN" }).catch(() => {});
  await ext.scripting.executeScript({ target: { tabId }, files: ["content/conductor.js"] });
  await new Promise((r) => setTimeout(r, 160));
  const pong = await ext.tabs.sendMessage(tabId, { type: "FQ_PING" }).catch(() => null);
  return !!(pong && pong.ok);
}

function parseManageInfo(url) {
  if (!/^https:\/\/fanqienovel\.com\/main\/writer\//.test(url || "")) return { site: false };
  const m = String(url).match(/chapter-manage\/(\d+)/) || String(url).match(/\/writer\/(\d+)\/chapter-manage/);
  if (!m) return { site: true, manage: false };
  return { site: true, manage: true, bookId: m[1] };
}

async function refreshPageStatus() {
  if (PREVIEW) {
    state.page = {
      status: "ok", tabId: 1, bookId: "739184625013",
      manageUrl: "https://fanqienovel.com/main/writer/chapter-manage/739184625013", title: "章节管理",
    };
    renderPageStatus();
    if (!state.run) updateSetupFooter();
    return state.page;
  }
  try {
    const tabs = await ext.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    if (!tab || !tab.url) {
      state.page = { status: "warn", reason: "not_site" };
      renderPageStatus();
      if (!state.run) updateSetupFooter();
      return state.page;
    }
    const info = parseManageInfo(tab.url);
    if (!info.site || !info.manage) {
      state.page = { status: "warn", reason: info.site ? "not_manage" : "not_site", tabId: tab.id, url: tab.url };
      renderPageStatus();
      if (!state.run) updateSetupFooter();
      return state.page;
    }
    let pageInfo = null;
    const connected = await ensureContent(tab.id).catch(() => false);
    if (connected) pageInfo = await ext.tabs.sendMessage(tab.id, { type: "FQ_PAGE_INFO" }).catch(() => null);
    state.page = {
      status: "ok",
      tabId: tab.id,
      bookId: info.bookId,
      manageUrl: tab.url.split("#")[0],
      title: (pageInfo && pageInfo.title) || "",
    };
  } catch (e) {
    state.page = { status: "warn", reason: "not_site" };
  }
  renderPageStatus();
  if (!state.run) updateSetupFooter();
  return state.page;
}

async function ensureManagePageForRun() {
  const page = await refreshPageStatus();
  if (!page || page.status !== "ok") {
    toast(state.run && state.run.bookId
      ? "请先打开这部作品的「章节管理」页，再继续操作。"
      : "请先打开目标作品的「章节管理」页。", 3200);
    return null;
  }
  if (state.run && String(page.bookId) !== String(state.run.bookId)) {
    toast("当前章节管理页属于另一部作品，请打开原作品的章节管理页。", 3600);
    return null;
  }
  return page;
}

function openManageUrl() {
  const url = (state.run && state.run.manageUrl) || "https://fanqienovel.com/main/writer/book-manage";
  if (PREVIEW) { toast("预览模式：这里会打开番茄作家后台"); return; }
  ext.tabs.create({ url });
}

function renderPageStatus() {
  const box = $("pageStatus");
  box.className = "page-status";
  box.textContent = "";
  const p = state.page;
  if (p.status === "checking") {
    box.classList.add("checking");
    box.append(el("span", "dot"), el("span", "ps-text", "正在检查当前标签页…"));
    return;
  }
  if (p.status === "ok") {
    box.classList.add("ok");
    const text = el("span", "ps-text", `已连接章节管理页 · 作品 ID ${shortBookId(p.bookId)}`);
    text.title = `作品 ID：${p.bookId}`;
    box.append(el("span", "dot"), text);
    return;
  }
  box.classList.add("warn");
  const text = el("span", "ps-text", p.reason === "not_manage"
    ? "当前不是「章节管理」页。请进入目标作品的章节管理页。"
    : "请先打开番茄作家后台，并进入目标作品的「章节管理」页。");
  const btn = el("button", "ps-btn", "打开作品管理");
  btn.type = "button";
  btn.addEventListener("click", () => {
    if (PREVIEW) { toast("预览模式：这里会打开番茄作品管理页"); return; }
    ext.tabs.create({ url: "https://fanqienovel.com/main/writer/book-manage" });
  });
  box.append(el("span", "dot"), text, btn);
}

/* ------------------------------- setup view ------------------------------- */

function showSetupView() {
  $("setupView").hidden = false;
  $("runView").hidden = true;
  $("footerSetup").hidden = false;
  $("footerRun").hidden = true;
}

function showRunView() {
  $("setupView").hidden = true;
  $("runView").hidden = false;
  $("footerSetup").hidden = true;
  $("footerRun").hidden = false;
}

function renderSetup() {
  showSetupView();
  const has = !!state.project;
  $("importEmpty").hidden = has;
  $("projectArea").hidden = !has;
  $("settingsCard").hidden = !has;
  if (!has) {
    updateSetupFooter();
    return;
  }
  renderProject();
  renderSettings();
  renderPageStatus();
  updateSetupFooter();
}

function statBox(label, value, tone = "") {
  const d = el("div", `stat ${tone}`.trim());
  d.append(el("span", "", label), el("b", "", value));
  return d;
}

function renderReport() {
  const body = $("reportBody");
  body.textContent = "";
  const rep = state.project.report || { fixes: [], warnings: [], removedJunk: [], fixCount: 0 };
  const fixes = rep.fixes || [];
  const warnings = rep.warnings || [];
  if (!fixes.length && !warnings.length) {
    body.append(el("div", "report-clean", "这份文稿格式很干净，没有需要自动修复的地方。仍建议展开章节快速预览。"));
    return;
  }
  for (const f of fixes) {
    const row = el("div", "report-fix");
    row.append(el("span", "tick", "✓"));
    const main = el("div", "report-fix-main");
    const line = el("div");
    line.append(el("span", "report-fix-label", f.label), el("span", "report-fix-count", `${f.count} 处`));
    main.append(line);
    const details = f.details || [];
    details.slice(0, 3).forEach((d) => main.append(el("div", "report-fix-detail", d)));
    if (f.count > Math.min(3, details.length)) {
      main.append(el("div", "report-fix-detail", `… 另有 ${f.count - Math.min(3, details.length)} 处同类调整`));
    }
    row.append(main);
    body.append(row);
  }
  if (warnings.length) {
    const box = el("div", "report-warnings");
    box.append(el("b", "", `需要留意（${warnings.length}）`));
    warnings.slice(0, 5).forEach((w) => box.append(el("div", "", `· ${w}`)));
    if (warnings.length > 5) box.append(el("div", "", `… 另有 ${warnings.length - 5} 条提醒`));
    body.append(box);
  }
  const removed = rep.removedJunk || [];
  if (removed.length) {
    const det = el("details", "removed-junk");
    det.append(el("summary", "", `查看已删除的 ${removed.length} 条杂行示例`));
    const ul = el("ul");
    removed.slice(0, 8).forEach((line) => ul.append(el("li", "", line)));
    det.append(ul);
    body.append(det);
  }
}

function makeChapterPreview(c) {
  const wrap = el("div", "ch-preview");
  const label = el("div", "ch-preview-label");
  label.append(el("span", "", "修复后正文预览"), el("span", "", "发布时使用完整正文"));
  wrap.append(label);
  const text = c.body.length > 1500 ? `${c.body.slice(0, 1500)}\n\n……（仅预览前 1,500 字）` : c.body;
  wrap.append(el("div", "ch-preview-text", text));
  (c.warnings || []).forEach((w) => wrap.append(el("div", "ch-warning", w)));
  return wrap;
}

function syncChapterSelectionUI() {
  const items = [...document.querySelectorAll(".chapter-item")];
  for (const item of items) {
    const idx = Number(item.dataset.idx);
    const on = state.selected.has(idx);
    item.classList.toggle("unchecked", !on);
    const cb = item.querySelector('input[type="checkbox"]');
    if (cb) cb.checked = on;
  }
  const n = state.selected.size;
  const total = state.project.chapters.length;
  $("chapterMeta").textContent = `${total} 章 · 已选 ${n} 章`;
  $("selectAllBtn").textContent = n === total ? "取消全选" : "全选";
  updateScheduleUI();
  updateSetupFooter();
}

// Rendering thousands of chapter cards at once freezes the popup, so the list is built in
// batches. Selection state lives in `state.selected`, so unchecked/checked state survives
// paging and "全选 / 取消全选" still applies to every chapter.
const CHAPTER_RENDER_STEP = 200;

function buildChapterItem(c) {
  const item = el("div", "chapter-item");
  item.dataset.idx = String(c.index);
  if (c.warnings && c.warnings.length) item.classList.add("warn");
  if (!state.selected.has(c.index)) item.classList.add("unchecked");

  const cb = el("input");
  cb.type = "checkbox";
  cb.checked = state.selected.has(c.index);
  cb.setAttribute("aria-label", `选择 ${c.title}`);
  cb.addEventListener("change", () => {
    if (cb.checked) state.selected.add(c.index); else state.selected.delete(c.index);
    syncChapterSelectionUI();
  });

  const info = el("div", "ch-info");
  info.tabIndex = 0;
  info.setAttribute("role", "button");
  info.setAttribute("aria-label", `展开 ${c.title} 的正文预览`);
  const title = el("div", "ch-title");
  title.append(el("span", "ch-no", c.prefix), document.createTextNode(" "), el("span", "ch-name", c.suffix));
  const meta = el("div", "ch-meta");
  const countPill = el("span", `mini-pill ${c.charCount < LIMITS.MIN_CHARS ? "amber" : "good"}`, `${fmt(c.charCount)} 字`);
  meta.append(countPill);
  if (c.mergedFrom && c.mergedFrom.length) meta.append(el("span", "mini-pill", `已合并 ${c.mergedFrom.length} 个短章`));
  if (c.splitPart) meta.append(el("span", "mini-pill", `第 ${c.splitPart} 部分`));
  if (c.warnings && c.warnings.length) meta.append(el("span", "mini-pill amber", `${c.warnings.length} 条提醒`));
  if (c.charCount < LIMITS.MIN_CHARS) meta.append(el("span", "mini-pill tomato", "仅可存草稿 / 需补写"));
  info.append(title, meta);

  const chev = el("button", "chev-btn", "⌄");
  chev.type = "button";
  chev.setAttribute("aria-label", "展开正文预览");

  let preview = null;
  const toggle = () => {
    if (!preview) {
      preview = makeChapterPreview(c);
      preview.hidden = true;
      item.append(preview);
    }
    const open = preview.hidden;
    preview.hidden = !open;
    item.classList.toggle("open", open);
  };
  info.addEventListener("click", toggle);
  info.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } });
  chev.addEventListener("click", toggle);

  item.append(cb, info, chev);
  return item;
}

function renderProject() {
  const p = state.project;
  const src = state.source || {};
  $("fileName").textContent = p.fileName;
  $("fileIcon").textContent = formatTag(p.format);
  const pieces = [formatTag(p.format), p.encoding || "", formatBytes(src.size), `约 ${fmt(p.stats.finalChars)} 字`].filter(Boolean);
  $("fileMeta").textContent = pieces.join(" · ");

  const rep = p.report;
  const s = p.stats;
  $("summaryTitle").textContent = s.recognizedHeadings > 0
    ? `${s.recognizedHeadings} 个章节标题 → ${p.chapters.length} 章可发布稿`
    : `未检测到章节标题 → 自动分为 ${p.chapters.length} 章`;
  $("fixCount").textContent = rep.fixCount;
  const statRow = $("statRow");
  statRow.textContent = "";
  statRow.append(
    statBox("原文", `${fmt(s.originalChars)} 字`),
    statBox("整理后", `${fmt(s.finalChars)} 字`),
    statBox("需留意", rep.warnings.length ? `${rep.warnings.length} 条提醒` : "无风险提醒", rep.warnings.length ? "warn" : "good")
  );
  $("reportBadge").textContent = rep.fixCount ? `${rep.fixes.length} 类 · ${rep.fixCount} 处` : "无需修复";
  renderReport();

  $("mergeShortChk").checked = state.mergeShort;
  $("startNumber").value = String(state.startNumber);
  $("ignoreLedger").checked = state.ignoreLedger;

  const list = $("chapterList");
  list.textContent = "";
  const moreBox = el("div", "chapter-more");
  moreBox.hidden = true;
  list.append(moreBox);
  let rendered = 0;
  const renderNext = () => {
    const end = Math.min(p.chapters.length, rendered + CHAPTER_RENDER_STEP);
    const frag = document.createDocumentFragment();
    for (; rendered < end; rendered++) frag.append(buildChapterItem(p.chapters[rendered]));
    list.insertBefore(frag, moreBox);
    if (rendered < p.chapters.length) {
      moreBox.hidden = false;
      moreBox.textContent = "";
      const btn = el("button", "mini-btn", `显示更多章节（剩余 ${p.chapters.length - rendered} 章）`);
      btn.type = "button";
      btn.addEventListener("click", renderNext);
      moreBox.append(btn);
    } else {
      moreBox.hidden = true;
      moreBox.textContent = "";
    }
  };
  renderNext();
  $("chapterMeta").textContent = `${p.chapters.length} 章 · 已选 ${state.selected.size} 章`;
  $("selectAllBtn").textContent = state.selected.size === p.chapters.length ? "取消全选" : "全选";
}

function syncInputs() {
  $("startDate").value = state.startDate || "";
  $("startTime").value = state.startTime || "08:00";
}

function renderSettings() {
  syncInputs();
  $("mergeShortChk").checked = state.mergeShort;
  $("ignoreLedger").checked = state.ignoreLedger;
  $("startNumber").value = String(state.startNumber);
  for (const b of document.querySelectorAll("#modeSeg button")) b.classList.toggle("active", b.dataset.mode === state.mode);
  for (const b of document.querySelectorAll("#aiSeg button")) b.classList.toggle("active", b.dataset.ai === state.useAI);
  const isSchedule = state.mode === "schedule";
  $("scheduleFields").hidden = !isSchedule;
  $("aiField").hidden = !isSchedule;
  updateModeHint();
  updateScheduleUI();
}

function selectedChapters() {
  if (!state.project) return [];
  return state.project.chapters.filter((c) => state.selected.has(c.index));
}

function getSchedule() {
  const chosen = selectedChapters();
  if (!chosen.length) return { error: "empty", chosen };
  try {
    const sched = computeSchedule({ startDate: state.startDate, startTime: state.startTime, count: chosen.length, now: Date.now() });
    return { sched, chosen };
  } catch (e) {
    return { error: "date", chosen, message: e.message };
  }
}

function updateModeHint() {
  const hint = $("modeHint");
  if (!hint) return;
  hint.className = "hint";
  if (state.mode === "draft") {
    hint.textContent = "逐章走完检测并停在发布设置弹窗，再取消发布；章节会作为草稿留在后台。每章间隔约 20–35 秒。";
  } else if (state.mode === "test") {
    hint.textContent = "只把所选的第一章填入编辑器并停在那里，供你检查。不会点「下一步」，也不会生成章节。";
  } else {
    hint.textContent = "";
  }
  hint.hidden = state.mode === "schedule";
}

function updateScheduleUI() {
  updateModeHint();
  if (state.mode !== "schedule") return;
  const hint = $("scheduleHint");
  const { sched, chosen, error, message } = getSchedule();
  hint.className = "hint";
  if (error === "empty") {
    hint.textContent = "请至少勾选一章，再设置发布时间。";
    return;
  }
  if (error || !sched) {
    hint.textContent = message || "请填写有效的首章日期与每日发布时间。";
    hint.classList.add("warn");
    return;
  }
  const shortCount = chosen.filter((c) => c.charCount < LIMITS.MIN_CHARS).length;
  const bits = [];
  if (sched.adjusted) bits.push(`所选时间距现在不足 45 分钟，已自动顺延到 ${sched.adjustedDate}。`);
  bits.push(`${formatCN(sched.firstAt)} 起，每天 1 章，共 ${chosen.length} 章；最后一章在 ${formatCN(sched.lastAt, Date.now(), false)}。`);
  bits.push(`提交间隔 5–7 分钟，预计等待约 ${estimateMinutes(chosen.length)} 分钟，可随时暂停。`);
  if (shortCount) bits.push(`其中 ${shortCount} 章不足 1000 字，无法定时发布：请开启“合并短章”或改存草稿。`);
  hint.textContent = bits.join(" ");
  if (sched.adjusted || shortCount) hint.classList.add("warn");
}

function updateSetupFooter() {
  if (state.run) return;
  const btn = $("startBtn");
  const hint = $("footerHint");
  const sub = $("footerSub");
  if (!state.project) {
    btn.disabled = true;
    btn.textContent = "开始发布";
    hint.textContent = "先导入一份文稿";
    sub.textContent = "支持 TXT · Markdown · DOCX · EPUB";
    return;
  }
  const chosen = selectedChapters();
  const pageOk = state.page && state.page.status === "ok";
  let disabled = false;
  let label = "开始发布";
  let h = "";
  let s = "";

  if (state.busy) {
    btn.disabled = true;
    btn.textContent = "正在准备…";
    hint.textContent = "正在检查页面连接…";
    sub.textContent = "";
    return;
  }
  if (state.mode === "test") {
    label = "试填第一章";
    if (!chosen.length) { disabled = true; h = "至少选择一章"; s = "试填不会提交任何内容"; }
    else if (!pageOk) { disabled = true; h = "先打开作品「章节管理」页"; s = "当前未连接到目标作品"; }
    else { h = `试填：${chosen[0].title}`; s = "只填写，不点下一步、不提交"; }
  } else if (!chosen.length) {
    disabled = true;
    h = "至少勾选一章";
    s = "在章节预览中勾选要处理的章节";
  } else if (!pageOk) {
    disabled = true;
    h = "先打开作品「章节管理」页";
    s = "在番茄作家后台进入目标作品，再回到这里";
  } else if (state.mode === "schedule") {
    label = "开始定时发布";
    const shortCount = chosen.filter((c) => c.charCount < LIMITS.MIN_CHARS).length;
    const g = getSchedule();
    if (shortCount) {
      disabled = true;
      h = `有 ${shortCount} 章不足 1000 字`;
      s = "开启“自动合并短章”，或改用“仅存草稿”";
    } else if (g.error || !g.sched) {
      disabled = true;
      h = "请填写有效的发布时间";
      s = "首章需晚于当前时间至少 45 分钟";
    } else if (!state.useAI) {
      disabled = true;
      h = "选好 AI 声明后开始";
      s = "设置区在下方：时间、AI 声明与起始章号";
    } else {
      h = `定时 ${chosen.length} 章 · ${formatCN(g.sched.firstAt, Date.now(), false)}起`;
      s = `每天 ${state.startTime} · 每章提交间隔 5–7 分钟`;
    }
  } else {
    label = "开始存草稿";
    const shortCount = chosen.filter((c) => c.charCount < LIMITS.MIN_CHARS).length;
    h = `存草稿 ${chosen.length} 章`;
    s = shortCount ? `其中 ${shortCount} 章不足 1000 字，草稿不限字数` : "不提交发布，只留在后台草稿箱";
  }

  btn.disabled = disabled;
  btn.textContent = label;
  hint.textContent = h;
  sub.textContent = s;
}

/* -------------------------------- run build -------------------------------- */

async function buildRun() {
  if (!state.project) return null;
  const chosen = selectedChapters();
  if (!chosen.length) { toast("请至少勾选一章"); return null; }
  let runChapters = chosen;
  let sched = null;
  if (state.mode === "test") {
    runChapters = [chosen[0]];
  } else if (state.mode === "schedule") {
    if (!state.useAI) { toast("请先选择是否使用 AI（如实申报）"); return null; }
    const short = chosen.find((c) => c.charCount < LIMITS.MIN_CHARS);
    if (short) { toast(`《${short.title}》仅 ${short.charCount} 字，不足番茄 1000 字下限；请开启合并短章或改存草稿`, 3600); return null; }
    try {
      sched = computeSchedule({ startDate: state.startDate, startTime: state.startTime, count: chosen.length, now: Date.now() });
    } catch (e) {
      toast(e.message || "排期失败，请检查日期与时间");
      return null;
    }
  }

  const data = await sGet("fq_ledger");
  const ledger = data.fq_ledger || {};
  const bookLedger = ledger[state.page.bookId] || {};
  const now = Date.now();
  const tasks = runChapters.map((c, i) => {
    const bodyHash = hashString(c.body);
    const blocked = state.mode !== "test" && !state.ignoreLedger && !!bookLedger[bodyHash];
    return {
      chapterIndex: c.index,
      number: c.number,
      title: c.title,
      suffix: c.suffix,
      publishAt: sched ? sched.times[i] : null,
      bodyHash,
      status: blocked ? "skipped" : "pending",
      error: blocked ? "本地记录显示已提交过" : "",
      submitted: false,
      attempts: 0,
      evidence: "",
      doneAt: 0,
    };
  });
  const pendingCount = tasks.filter((t) => t.status === "pending").length;
  if (!pendingCount) {
    toast("所选章节在本地记录里都已提交过。如确需重传，请在“更多选项”里勾选“忽略本地已提交记录”。", 4200);
    return null;
  }
  const skipped = tasks.length - pendingCount;
  return {
    id: `run_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    createdAt: now,
    updatedAt: now,
    tabId: state.page.tabId,
    bookId: state.page.bookId,
    manageUrl: state.page.manageUrl,
    docName: state.project.fileName,
    mode: state.mode,
    useAI: state.mode === "schedule" ? state.useAI : "",
    status: "running",
    pauseRequested: false,
    pausedReason: "",
    pausedCode: "",
    stage: "idle",
    current: null,
    nextRunAt: 0,
    tasks,
    log: [{
      t: now,
      level: "info",
      text: `任务已创建：${modeLabel(state.mode)}，共 ${pendingCount} 章待处理${skipped ? `，${skipped} 章按本地记录跳过` : ""}`,
    }],
    startedAt: now,
    finishedAt: 0,
    scheduleAdjusted: !!(sched && sched.adjusted),
  };
}

async function startRun() {
  if (state.busy) return;
  state.busy = true;
  updateSetupFooter();
  try {
    const page = await refreshPageStatus();
    if (!page || page.status !== "ok") {
      toast("请先打开目标作品的「章节管理」页，再开始发布。", 3200);
      return;
    }
    if (!PREVIEW) {
      const ok = await ensureContent(page.tabId).catch(() => false);
      if (!ok) { toast("无法连接当前番茄页面。请刷新页面后重试。", 3400); return; }
    }
    const run = await buildRun();
    if (!run) return;
    await savePrefs();
    if (PREVIEW) {
      state.run = run;
      state.previewStore.fq_run = run;
      state.useAI = "";
      startPreviewSimulation();
      renderRunView();
      toast("预览模式：正在模拟发布流程");
      return;
    }
    await sSet({ fq_run: run });
    state.run = run;
    state.useAI = "";
    // Keep the publishing tab out of Edge's discard/sleep list while the run is active.
    ext.tabs.update(page.tabId, { autoDiscardable: false }).catch(() => {});
    try {
      await ext.tabs.sendMessage(page.tabId, { type: "FQ_WAKE" });
    } catch (_) {
      await ensureContent(page.tabId);
      await ext.tabs.sendMessage(page.tabId, { type: "FQ_WAKE" });
    }
    renderRunView();
  } catch (e) {
    toast(friendlyError(e), 3400);
  } finally {
    state.busy = false;
    if (!state.run) updateSetupFooter();
  }
}

/* -------------------------------- run view -------------------------------- */

const STAGE_LABEL = {
  idle: "准备开始",
  opening: "打开新建章节",
  filling: "填写标题与正文",
  submitting: "处理检测 / 发布弹窗",
  confirming: "等待平台确认",
  waiting: "节奏等待",
  test_done: "试填完成",
  done: "全部完成",
};

function runCounts(run) {
  const tasks = run.tasks || [];
  let done = 0, skipped = 0, pending = 0, active = 0, failed = 0;
  for (const t of tasks) {
    if (t.status === "done" || t.status === "filled") done++;
    else if (t.status === "skipped") skipped++;
    else if (["filling", "submitting", "confirming"].includes(t.status)) active++;
    else if (t.status === "failed" || t.status === "unknown") failed++;
    else pending++;
  }
  return { total: tasks.length, done, skipped, pending, active, failed, actionable: tasks.length - skipped };
}

function taskStatusText(run, t) {
  if (t.status === "done") return run.mode === "draft" ? "已存草稿" : "已提交";
  if (t.status === "filled") return "已试填";
  if (t.status === "skipped") return "已跳过";
  if (t.status === "failed") return "未提交";
  if (t.status === "unknown") return "需核对";
  if (["filling", "submitting", "confirming"].includes(t.status)) return "进行中";
  return "待处理";
}

function taskMetaText(run, t) {
  const now = Date.now();
  if (t.status === "skipped") return t.error || "本地记录已存在，已跳过";
  if (t.status === "done") {
    if (run.mode === "draft") return `已存入草稿箱${t.doneAt ? " · " + formatCN(t.doneAt, now) : ""}`;
    const when = t.publishAt ? `计划 ${formatCN(t.publishAt, now)} 发布` : "";
    return when;
  }
  if (t.status === "failed" || t.status === "unknown") return t.error || "结果未确认，请打开后台核对";
  if (t.status === "filling") return "正在写入章节号、标题与正文";
  if (t.status === "submitting") return "正在处理错别字 / 检测 / 发布设置弹窗";
  if (t.status === "confirming") return "正在提交并等待平台返回";
  if (t.status === "filled") return "正文已填入，未点击下一步、未提交";
  if (run.mode === "schedule" && t.publishAt) return `计划 ${formatCN(t.publishAt, now)} 定时发布`;
  if (run.mode === "draft") return "待存入草稿箱";
  return "等待填写";
}

function focusTaskInfo(run) {
  const tasks = run.tasks || [];
  if (run.current != null && tasks[run.current]) return { task: tasks[run.current], index: run.current, isCurrent: true };
  const idx = tasks.findIndex((t) => t.status === "pending" || t.status === "failed" || t.status === "unknown");
  if (idx >= 0) return { task: tasks[idx], index: idx, isCurrent: false };
  return null;
}

function runStageDescription(run, task, isCurrent) {
  const now = Date.now();
  if (!task) return "所有章节均已处理。";
  if (task.status === "unknown" || task.status === "failed") return task.error || "本章结果未确认，请打开后台核对后再处理。";
  if (run.status === "done") return run.mode === "draft" ? "草稿已逐章保存，请到后台草稿箱检查。" : "已全部提交，最终发布与过审以番茄平台为准。";
  if (task.status === "filled" || run.stage === "test_done") return "已填入章节号、标题与正文；未点击下一步，未生成章节。请到番茄页面检查。";
  if (isCurrent) {
    if (run.stage === "filling") return "正在填写章节号、标题与正文，并回读校验…";
    if (run.stage === "submitting") return "已点击「下一步」，正在处理检测/错别字/发布设置弹窗…";
    if (run.stage === "confirming") return run.mode === "draft" ? "正在保存为草稿…" : "正在提交定时发布并等待平台确认…";
    if (run.stage === "opening") return "正在打开「新建章节」编辑器…";
    return "正在处理本章…";
  }
  if (run.status === "running" && run.stage === "waiting" && run.nextRunAt > now) {
    return `计划 ${formatCN(task.publishAt, now)} 发布；稳健节奏等待中，下一章将在 ${formatCountdown(run.nextRunAt - now)} 后开始。`;
  }
  if (run.status === "paused" && run.pausedCode === "user") return "任务已暂停，点击「继续任务」会从断点接着处理。";
  return run.mode === "schedule" && task.publishAt ? `计划 ${formatCN(task.publishAt, now)} 定时发布，等待开始。` : "等待开始。";
}

function runHeadline(run) {
  if (run.status === "done") return { text: "全部提交完成", cls: "ok" };
  if (run.status === "paused") {
    if (run.pausedCode === "test_done") return { text: "试填完成", cls: "ok" };
    if (run.pausedCode === "attention") return { text: "需要核对本章", cls: "warn" };
    if (run.pausedCode === "risk") return { text: "已暂停 · 请先处理页面提示", cls: "warn" };
    if (run.pausedCode === "error") return { text: "已暂停 · 可重试本章", cls: "warn" };
    if (run.pausedCode === "interrupted") return { text: "连接中断 · 可继续", cls: "warn" };
    return { text: "已暂停", cls: "" };
  }
  if (run.pauseRequested) return { text: "将在本章结束后暂停", cls: "" };
  if (run.stage === "filling") return { text: "正在填写章节", cls: "" };
  if (run.stage === "submitting") return { text: "正在处理弹窗与设置", cls: "" };
  if (run.stage === "confirming") return { text: "等待平台确认", cls: "" };
  if (run.stage === "waiting") return { text: "等待下一章", cls: "" };
  return { text: "正在运行", cls: "" };
}

function setFooterButton(btn, text, disabled, handler, hidden = false) {
  btn.hidden = hidden;
  if (hidden) { btn.onclick = null; return; }
  btn.textContent = text;
  btn.disabled = !!disabled;
  btn.onclick = handler;
}

function renderRunView() {
  const run = state.run;
  if (!run) { renderSetup(); return; }
  showRunView();
  const now = Date.now();
  const counts = runCounts(run);
  const head = runHeadline(run);
  $("runEyebrow").textContent = `${modeLabel(run.mode)}${run.docName ? " · " + run.docName : ""}`;
  const titleEl = $("runStatusTitle");
  titleEl.textContent = head.text;
  titleEl.dataset.tone = head.cls;
  $("progressBar").style.width = `${counts.actionable ? Math.round((counts.done / counts.actionable) * 100) : 100}%`;
  $("runProgressText").textContent = `已处理 ${counts.done} / ${counts.actionable} 章${counts.skipped ? ` · 跳过 ${counts.skipped}` : ""}`;

  // Countdown
  $("runCountdown").textContent = runCountdownText(run, now);

  // Current / next box
  const focus = focusTaskInfo(run);
  const box = $("currentBox");
  box.textContent = "";
  if (focus) {
    box.append(el("div", "eyebrow", focus.isCurrent && run.status === "running" ? "当前章节" : "下一章 / 待处理"));
    box.append(el("div", "current-title", focus.task.title));
    box.append(el("div", "current-desc", runStageDescription(run, focus.task, focus.isCurrent)));
  } else {
    box.append(el("div", "eyebrow", "任务状态"));
    box.append(el("div", "current-title", run.mode === "draft" ? "草稿已处理完毕" : "所有选中章节均已处理"));
    box.append(el("div", "current-desc", runStageDescription(run, null, false)));
  }

  // Alert + resolution actions
  const alert = $("runAlert");
  const actions = $("runAlertActions");
  alert.hidden = true;
  alert.className = "run-alert";
  alert.textContent = "";
  actions.hidden = true;
  actions.textContent = "";
  const currentTask = run.current != null ? run.tasks[run.current] : null;

  if (run.status === "running" && run.pauseRequested) {
    alert.hidden = false;
    alert.textContent = "已请求暂停：本章会安全处理完再停下，避免留下半成品。";
  } else if (run.status === "paused") {
    alert.hidden = false;
    if (run.pausedCode === "test_done") {
      alert.classList.add("success");
      alert.textContent = "试填完成：所选章节已填入编辑器，但未点击「下一步」，也没有生成章节。请到番茄页面检查；确认标题、正文显示正常后，返回这里点「新建任务」，再选择“定时发布”。";
    } else if (run.pausedCode === "attention") {
      alert.classList.add("error");
      alert.textContent = run.pausedReason || "这一章的结果没有确认。请先到番茄后台核对它是否已经生成，再选择下面的处理方式。";
      actions.hidden = false;
      if (run.current != null) {
        const bOpen = el("button", "mini-btn", "打开后台核对");
        bOpen.type = "button";
        bOpen.addEventListener("click", openManageUrl);
        const bDone = el("button", "mini-btn primary", "已提交，标记完成");
        bDone.type = "button";
        bDone.addEventListener("click", () => resolveCurrent("mark-done"));
        const bRetry = el("button", "mini-btn ghost", "未提交，重试本章");
        bRetry.type = "button";
        bRetry.addEventListener("click", () => resolveCurrent("retry"));
        actions.append(bOpen, bDone, bRetry);
      }
    } else if (run.pausedCode === "risk") {
      alert.classList.add("error");
      alert.textContent = run.pausedReason || "页面出现安全验证或登录异常，任务已暂停。请在番茄页面手动处理后，再回来点「继续任务」。";
    } else if (run.pausedCode === "error") {
      alert.textContent = run.pausedReason || "本章在提交前中断，没有生成章节。可以安全重试；重试前请确认当前页面的异常提示已经消失。";
    } else {
      alert.textContent = run.pausedReason || "任务已暂停。点击下方「继续任务」会从断点接着处理。";
    }
  } else if (run.status === "done") {
    alert.hidden = false;
    alert.classList.add("success");
    alert.textContent = run.mode === "draft"
      ? "全部章节已处理为草稿，请到番茄后台草稿箱逐章检查后再发布。"
      : "所有选中章节均已提交。定时发布以番茄平台的审核与排期结果为准，建议到章节管理页抽查标题、字数和时间。";
  }

  // Task list — thousands of chapters would create thousands of DOM rows; for very long runs
  // show the head, the current/next area and the tail, with a note for the omitted middle.
  $("taskSummary").textContent = `共 ${counts.total} 章 · 完成 ${counts.done}${counts.failed ? ` · 待处理 ${counts.failed}` : ""}`;
  const taskList = $("runTaskList");
  taskList.textContent = "";
  const totalTasks = run.tasks.length;
  const MAX_TASK_ROWS = 300;
  let rowIdx;
  if (totalTasks <= MAX_TASK_ROWS) {
    rowIdx = run.tasks.map((_, i) => i);
  } else {
    const set = new Set();
    for (let i = 0; i < 150; i++) set.add(i);
    let cur = typeof run.current === "number" ? run.current : run.tasks.findIndex((t) => t.status === "pending");
    if (cur < 0) cur = 0;
    for (let i = Math.max(0, cur - 3); i <= Math.min(totalTasks - 1, cur + 3); i++) set.add(i);
    for (let i = Math.max(0, totalTasks - 30); i < totalTasks; i++) set.add(i);
    rowIdx = [...set].sort((a, b) => a - b);
  }
  let lastRowIdx = -1;
  for (const i of rowIdx) {
    if (lastRowIdx >= 0 && i > lastRowIdx + 1) {
      taskList.append(el("div", "run-task-more", `… 中间 ${i - lastRowIdx - 1} 章已折叠，仍会按顺序处理，不影响进度`));
    }
    const t = run.tasks[i];
    const active = run.current === i && run.status === "running";
    const row = el("div", `run-task${active ? " active" : ""}${t.status === "skipped" ? " skipped" : ""}`);
    let dotCls = "pending";
    if (t.status === "done" || t.status === "filled") dotCls = "done";
    else if (["filling", "submitting", "confirming"].includes(t.status)) dotCls = "doing";
    else if (t.status === "failed" || t.status === "unknown") dotCls = "fail";
    row.append(el("span", `rt-dot ${dotCls}`));
    const main = el("div", "rt-main");
    main.append(el("div", "rt-title", `${i + 1}. ${t.title}`));
    main.append(el("div", "rt-meta", taskMetaText(run, t)));
    const status = el("span", `rt-status ${dotCls}`, taskStatusText(run, t));
    row.append(main, status);
    taskList.append(row);
    lastRowIdx = i;
  }

  // Logs
  const logBox = $("runLog");
  logBox.textContent = "";
  const logs = (run.log || []).slice(-14);
  if (!logs.length) logBox.append(el("div", "log-empty", "暂无日志"));
  for (const entry of logs) {
    const line = el("div", `log-line ${entry.level || "info"}`);
    line.append(el("time", "", hhmmss(entry.t)), el("span", "", entry.text));
    logBox.append(line);
  }
  logBox.scrollTop = logBox.scrollHeight;

  // Footer
  const pBtn = $("runPrimaryBtn");
  const sBtn = $("runSecondaryBtn");
  const hint = $("runFooterHint");
  const sub = $("runFooterSub");
  pBtn.hidden = false;
  pBtn.className = "primary-btn";

  if (run.status === "running") {
    setFooterButton(pBtn, run.pauseRequested ? "本章完成后暂停…" : "暂停任务", run.pauseRequested, pauseRun);
    setFooterButton(sBtn, "", false, null, true);
    hint.textContent = run.stage === "waiting" ? "等待下一章" : "任务进行中";
    sub.textContent = run.mode === "schedule" ? "提交间隔 5–7 分钟属正常节奏，关闭弹窗不影响运行" : run.mode === "draft" ? "草稿模式：约 20–35 秒/章" : "试填模式";
  } else if (run.status === "paused") {
    const code = run.pausedCode;
    if (code === "test_done") {
      setFooterButton(pBtn, "新建任务", false, newTask);
      setFooterButton(sBtn, "查看番茄页面", false, focusCurrentTab);
      hint.textContent = "试填已完成（未提交）";
      sub.textContent = "检查页面后，新建任务开始正式发布";
    } else if (code === "attention") {
      setFooterButton(pBtn, "打开后台核对", false, openManageUrl);
      setFooterButton(sBtn, "", false, null, true);
      hint.textContent = "先核对后台，再选择处理方式";
      sub.textContent = "核对前请不要重试，以免重复发布同一章";
    } else {
      setFooterButton(pBtn, code === "error" ? "重试本章" : "继续任务", false, resumeRun);
      setFooterButton(sBtn, "打开后台", false, openManageUrl);
      hint.textContent = code === "error" ? "本章未提交，可安全重试" : "任务已暂停，进度已保留";
      sub.textContent = code === "risk" ? "请先在番茄页面完成验证，再回来继续" : "请保持该作品的章节管理页打开";
    }
  } else if (run.status === "done") {
    setFooterButton(pBtn, "新建任务", false, newTask);
    setFooterButton(sBtn, "打开章节管理", false, openManageUrl);
    hint.textContent = "全部章节处理完成";
    sub.textContent = "建议到后台抽查定时排期与章节状态";
  }
}

function runCountdownText(run, now = Date.now()) {
  if (run.status === "running" && run.stage === "waiting") {
    if (!run.nextRunAt) return "即将开始下一章";
    return run.nextRunAt > now ? `下一章 ${formatCountdown(run.nextRunAt - now)} 后开始` : "即将开始下一章";
  }
  if (run.status === "running") {
    if (run.pauseRequested) return "本章完成后暂停";
    if (run.stage === "filling") return "正在填写…";
    if (run.stage === "submitting") return "正在处理弹窗…";
    if (run.stage === "confirming") return "等待平台确认…";
    return "正在运行";
  }
  if (run.status === "paused") {
    if (run.pausedCode === "test_done") return "未提交任何内容";
    if (run.pausedCode === "attention") return "需要你核对";
    return "已暂停";
  }
  if (run.status === "done") return `完成 ${formatCN(run.finishedAt || run.updatedAt || now, now)}`;
  return "";
}

let ticker = null;
function startCountdownTicker() {
  clearInterval(ticker);
  ticker = setInterval(() => {
    if (!state.run) return;
    const now = Date.now();
    const cd = $("runCountdown");
    if (cd) cd.textContent = runCountdownText(state.run, now);
    if (state.run.status === "running" && state.run.stage === "waiting") {
      // Update the "next chapter" description line's countdown without rebuilding the whole view.
      const focus = focusTaskInfo(state.run);
      const desc = $("currentBox") && $("currentBox").querySelector(".current-desc");
      if (focus && desc) desc.textContent = runStageDescription(state.run, focus.task, focus.isCurrent);
    }
    if (!PREVIEW && state.run && state.run.status === "running") checkRunLiveness();
    if (PREVIEW && state.run && state.run.status === "running" && !state.previewTimer) {
      // Keep the preview's "waiting" timer moving even without a simulation runner.
      const run = state.run;
      if (run.stage === "waiting" && run.nextRunAt && now >= run.nextRunAt && run.tasks.some((t) => t.status === "pending")) {
        startPreviewSimulation();
      }
    }
  }, 500);
}

/* ------------------------ crash / interruption watchdog ------------------- */

function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; resolve({ __timeout: true }); } }, ms);
    Promise.resolve(promise).then((v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } })
      .catch((e) => { if (!done) { done = true; clearTimeout(timer); resolve({ __error: e }); } });
  });
}

/**
 * Called while the popup is open. If a "running" task's publishing tab was closed, crashed,
 * discarded by Edge, or its content script stopped answering, convert the run into a safe
 * paused state instead of leaving a zombie "running" task forever.
 * A short grace period avoids false positives during post-submit page navigation.
 */
async function checkRunLiveness(force = false) {
  if (PREVIEW || !ext || !ext.tabs) return;
  const run = state.run;
  if (!run || run.status !== "running") { state.livenessFail = 0; return; }
  const now = Date.now();
  if (!force && now - (state.lastLivenessAt || 0) < 2500) return;
  state.lastLivenessAt = now;

  let status = "dead";
  try {
    const tab = await ext.tabs.get(Number(run.tabId)).catch(() => null);
    if (!tab) {
      status = "missing";
    } else {
      let discarded = false;
      try { discarded = !!tab.discarded; } catch (_) { /* older API shape */ }
      if (tab.status === "loading" || discarded) {
        status = "pending";
      } else {
        const pong = await withTimeout(ext.tabs.sendMessage(Number(run.tabId), { type: "FQ_PING" }), 1400);
        status = pong && pong.ok ? "alive" : "dead";
      }
    }
  } catch (_) {
    status = "dead";
  }

  if (status === "alive" || status === "pending") { state.livenessFail = 0; return; }
  state.livenessFail = (state.livenessFail || 0) + 1;
  // Missing tab needs 2 probes (~2.5s); an unresponsive tab needs 3 (~5s) to survive reload races.
  if (state.livenessFail < (status === "missing" ? 2 : 3)) return;
  state.livenessFail = 0;
  await markRunInterrupted(run);
}

async function markRunInterrupted(run) {
  try {
    const data = await sGet("fq_run");
    const cur = data.fq_run;
    if (!cur || cur.id !== run.id || cur.status !== "running") return;
    const next = JSON.parse(JSON.stringify(cur));
    const task = next.current != null ? next.tasks[next.current] : null;
    const ambiguous = !!(task && (task.submitted || ["submitting", "confirming"].includes(next.stage)));
    const now = Date.now();
    next.pauseRequested = false;
    next.updatedAt = now;

    if (ambiguous) {
      next.status = "paused";
      next.pausedCode = "attention";
      next.pausedReason = "与番茄页面的连接中断（标签页可能被关闭、Edge 重启或页面崩溃）。这一章已经进入或可能已进入提交流程：请先到番茄后台核对该章是否已生成，再选择“已提交，标记完成”或“未提交，重试本章”。";
      if (task) { task.status = "unknown"; task.error = next.pausedReason; }
      next.log = [...(next.log || []), { t: now, level: "warn", text: "检测到发布页面连接中断；本章可能已提交，已转为人工核对（不自动重试）" }].slice(-80);
    } else {
      const waiting = next.stage === "waiting";
      for (const t of next.tasks || []) {
        if (["filling", "submitting", "confirming"].includes(t.status) && !t.submitted) {
          t.status = "pending"; t.error = ""; t.submitted = false;
        }
      }
      next.status = "paused";
      next.pausedCode = "interrupted";
      next.current = null;
      if (!waiting) { next.stage = "idle"; next.nextRunAt = 0; }
      next.pausedReason = waiting
        ? "与番茄页面的连接中断（标签页可能被关闭、Edge 重启或页面崩溃）。请重新打开该作品的章节管理页，再点“继续任务”；剩余排期等待时间会保留。"
        : "与番茄页面的连接中断（标签页可能被关闭、Edge 重启或页面崩溃）。进度已保存，本章尚未提交；请重新打开该作品的章节管理页后点“继续任务”。";
      next.log = [...(next.log || []), { t: now, level: "warn", text: "检测到发布页面连接中断，任务已自动暂停并保留进度" }].slice(-80);
    }
    await sSet({ fq_run: next });
    state.run = next;
    renderRunView();
  } catch (_) {
    // Never let the watchdog itself break the popup; it will simply retry on the next tick.
  }
}

/* ------------------------------ run controls ------------------------------ */

async function pauseRun() {
  const run = state.run;
  if (!run || run.status !== "running") return;
  if (PREVIEW) {
    run.pauseRequested = true;
    if (run.stage === "waiting" || run.stage === "idle") {
      run.status = "paused"; run.pausedCode = "user"; run.pausedReason = "任务已暂停（预览）。"; run.pauseRequested = false;
    }
    renderRunView();
    return;
  }
  try {
    await ext.tabs.sendMessage(run.tabId, { type: "FQ_PAUSE" });
  } catch (_) {
    // Page may have been closed; pause the saved run so it doesn't look active.
    const data = await sGet("fq_run");
    if (data.fq_run && data.fq_run.id === run.id) {
      const next = { ...data.fq_run, status: "paused", pausedCode: "user", pausedReason: "任务已暂停（番茄页面未连接）。请打开章节管理页后继续。", pauseRequested: false, updatedAt: Date.now() };
      await sSet({ fq_run: next });
      state.run = next;
      renderRunView();
    }
  }
}

async function resumeRun() {
  const run = state.run;
  if (!run || run.status !== "paused" || run.pausedCode === "attention" || run.pausedCode === "test_done") return;
  const page = await ensureManagePageForRun();
  if (!page) return;
  const next = JSON.parse(JSON.stringify(run));
  next.tabId = page.tabId;
  next.manageUrl = page.manageUrl;
  next.status = "running";
  next.pauseRequested = false;
  next.pausedReason = "";
  next.pausedCode = "";
  next.updatedAt = Date.now();
  const wasError = run.pausedCode === "error";
  if (wasError) {
    if (next.current != null && next.tasks[next.current] && !next.tasks[next.current].submitted) {
      const t = next.tasks[next.current];
      t.status = "pending"; t.error = ""; t.submitted = false;
    }
    next.current = null;
    next.stage = "idle";
    next.nextRunAt = 0;
  } else if (next.stage !== "waiting") {
    // A pause accepted before clicking 下一步 leaves the task half-filled. Start it fresh from the manage page.
    for (const t of next.tasks) {
      if (["filling", "submitting", "confirming"].includes(t.status) && !t.submitted) {
        t.status = "pending"; t.error = ""; t.submitted = false;
      }
    }
    next.current = null;
    next.stage = "idle";
    next.nextRunAt = 0;
  } else {
    next.current = null;
  }
  next.log = [...(next.log || []), { t: Date.now(), level: "info", text: wasError ? "用户选择重试本章" : "用户继续任务" }].slice(-80);
  if (PREVIEW) {
    state.run = next;
    const waiting = next.stage === "waiting" && next.nextRunAt > Date.now();
    renderRunView();
    if (!waiting) startPreviewSimulation();
    return;
  }
  await sSet({ fq_run: next });
  state.run = next;
  ext.tabs.update(page.tabId, { autoDiscardable: false }).catch(() => {});
  const ok = await ensureContent(page.tabId).catch(() => false);
  if (!ok) { toast("无法连接页面，请刷新章节管理页后再试。", 3200); return; }
  await ext.tabs.sendMessage(page.tabId, { type: "FQ_WAKE" }).catch(() => {});
  renderRunView();
}

async function ensureLedgerEntry(run, task) {
  const data = await sGet("fq_ledger");
  const ledger = data.fq_ledger || {};
  if (!ledger[run.bookId]) ledger[run.bookId] = {};
  ledger[run.bookId][task.bodyHash] = {
    hash: task.bodyHash, title: task.title, number: task.number, publishAt: task.publishAt || null,
    at: Date.now(), mode: run.mode, evidence: task.evidence || "manual",
  };
  await sSet({ fq_ledger: ledger });
}

async function resolveCurrent(action) {
  const run = state.run;
  if (!run || run.status !== "paused" || run.pausedCode !== "attention" || run.current == null) return;
  const idx = run.current;
  const task = run.tasks[idx];
  if (!task) return;
  let promptText;
  if (action === "mark-done") {
    promptText = "请确认：你已经在番茄后台看到这一章（审核中 / 已定时 / 已发布 / 草稿）？\n\n只有确认已提交，才点“确定”。扩展会把本章标记为完成并跳到下一章。";
  } else {
    promptText = "请确认：你已经在番茄后台核对过，这一章没有生成、也没有提交成功？\n\n如果它其实已经生成，重试会造成重复章节。确认未提交才点“确定”。";
  }
  if (!window.confirm(promptText)) return;
  const page = await ensureManagePageForRun();
  if (!page) return;
  const next = JSON.parse(JSON.stringify(run));
  next.tabId = page.tabId;
  next.manageUrl = page.manageUrl;
  const nt = next.tasks[idx];
  const now = Date.now();
  if (action === "mark-done") {
    nt.status = "done"; nt.submitted = true; nt.evidence = "manual"; nt.doneAt = now; nt.error = "";
    if (!PREVIEW) await ensureLedgerEntry(next, nt);
    next.current = null;
    next.stage = "waiting";
    next.nextRunAt = now + 5000;
    next.status = "running";
    next.pausedCode = ""; next.pausedReason = ""; next.pauseRequested = false;
    next.log = [...(next.log || []), { t: now, level: "ok", text: `人工核对：${nt.title} 已确认提交，记为完成` }].slice(-80);
  } else {
    nt.status = "pending"; nt.submitted = false; nt.error = ""; nt.attempts = (nt.attempts || 0) + 0;
    next.current = null;
    next.stage = "idle";
    next.nextRunAt = 0;
    next.status = "running";
    next.pausedCode = ""; next.pausedReason = ""; next.pauseRequested = false;
    next.log = [...(next.log || []), { t: now, level: "info", text: `人工核对：${nt.title} 未提交，重新排队重试` }].slice(-80);
  }
  next.updatedAt = now;
  if (PREVIEW) {
    state.run = next;
    renderRunView();
    if (action === "retry") startPreviewSimulation();
    return;
  }
  await sSet({ fq_run: next });
  state.run = next;
  const ok = await ensureContent(page.tabId).catch(() => false);
  if (!ok) { toast("无法连接页面，请刷新章节管理页后再试。", 3200); return; }
  await ext.tabs.sendMessage(page.tabId, { type: "FQ_WAKE" }).catch(() => {});
  renderRunView();
}

async function newTask() {
  if (state.run && state.run.status === "running") {
    if (!window.confirm("当前任务还在运行。新建任务会结束它，未处理的章节不会自动继续。确定吗？")) return;
  } else if (state.run && state.run.status === "paused" && state.run.pausedCode !== "test_done") {
    if (!window.confirm("结束当前任务并返回设置？未处理的章节不会自动继续。")) return;
  }
  clearInterval(state.previewTimer);
  state.previewTimer = null;
  const oldTab = state.run && state.run.tabId;
  if (!PREVIEW) {
    await sRemove("fq_run").catch(() => {});
    if (oldTab) ext.tabs.sendMessage(oldTab, { type: "FQ_CANCEL" }).catch(() => {});
  } else {
    state.previewStore.fq_run = null;
  }
  state.run = null;
  state.useAI = "";
  if (state.project) state.selected = new Set(state.project.chapters.map((c) => c.index));
  renderSetup();
  await refreshPageStatus();
  toast("已返回文稿设置");
}

function focusCurrentTab() {
  if (PREVIEW) { toast("预览模式：这里会切回番茄页面"); return; }
  if (state.run && state.run.tabId) ext.tabs.update(state.run.tabId, { active: true }).catch(() => {});
  window.close();
}

/* --------------------------- preview simulation --------------------------- */

function addPreviewLog(run, level, text) {
  run.log = [...(run.log || []), { t: Date.now(), level, text }].slice(-80);
}

function startPreviewSimulation() {
  clearInterval(state.previewTimer);
  state.previewTimer = setInterval(previewStep, 1250);
}

function previewStep() {
  const run = state.run;
  if (!run || run.status !== "running") return;
  const now = Date.now();
  const nextIdx = run.tasks.findIndex((t) => t.status === "pending");
  if (run.stage === "waiting" || run.stage === "idle") {
    if (!nextIdx && nextIdx !== 0) return;
    if (run.nextRunAt && now < run.nextRunAt) return;
    if (nextIdx < 0) { run.status = "done"; run.stage = "done"; run.finishedAt = now; addPreviewLog(run, "ok", "全部章节处理完成（预览）"); clearInterval(state.previewTimer); state.previewTimer = null; renderRunView(); return; }
    run.current = nextIdx;
    run.tasks[nextIdx].status = "filling";
    run.stage = "filling";
    addPreviewLog(run, "info", `${run.tasks[nextIdx].title}：开始填写章节（预览）`);
    state.previewStore.fq_run = JSON.parse(JSON.stringify(run));
    renderRunView();
    return;
  }
  if (run.current == null) return;
  const t = run.tasks[run.current];
  if (run.stage === "filling") {
    if (run.mode === "test") {
      t.status = "filled"; t.submitted = false;
      run.status = "paused"; run.pausedCode = "test_done"; run.pausedReason = "试填完成（预览）"; run.stage = "test_done";
      addPreviewLog(run, "ok", `试填完成：${t.title} 已填入，未提交（预览）`);
      clearInterval(state.previewTimer); state.previewTimer = null;
      renderRunView(); return;
    }
    t.status = "submitting"; t.submitted = true; run.stage = "submitting";
    addPreviewLog(run, "info", "已点击下一步，处理内容检测/错别字提示（预览）");
    renderRunView(); return;
  }
  if (run.stage === "submitting") {
    t.status = "confirming"; run.stage = "confirming";
    addPreviewLog(run, "info", run.mode === "draft" ? "已关闭发布弹窗，章节留存为草稿（预览）" : "已点击确认发布，等待平台确认（预览）");
    renderRunView(); return;
  }
  if (run.stage === "confirming") {
    t.status = "done"; t.submitted = true; t.evidence = "api"; t.doneAt = now;
    addPreviewLog(run, "ok", run.mode === "draft" ? `${t.title}：已存入草稿箱（预览）` : `${t.title}：已提交定时发布（${formatCN(t.publishAt, now)}）（预览）`);
    run.current = null;
    if (!run.tasks.some((x) => x.status === "pending")) {
      run.status = "done"; run.stage = "done"; run.finishedAt = now;
      addPreviewLog(run, "ok", "全部章节处理完成（预览）");
      clearInterval(state.previewTimer); state.previewTimer = null;
    } else {
      run.stage = "waiting";
      run.nextRunAt = now + (run.mode === "schedule" ? 14000 : 6000);
      addPreviewLog(run, "info", `稳健节奏：等待约 ${run.mode === "schedule" ? "5–7 分钟" : "半分钟"}后处理下一章（预览已缩短）`);
    }
    state.previewStore.fq_run = JSON.parse(JSON.stringify(run));
    renderRunView();
  }
}

/* --------------------------------- init ---------------------------------- */

async function init() {
  try { document.execCommand("defaultParagraphSeparator", false, "p"); } catch (_) { /* noop */ }
  bindEvents();
  const recovered = [];
  if (PREVIEW) {
    await initPreview();
    state.startDate = tomorrowYMD(1);
    state.startTime = "08:00";
    state.mode = "schedule";
  } else {
    const data = await ext.storage.local.get(["fq_source", "fq_project", "fq_run", "fq_prefs"]);
    const rawProject = data.fq_project || null;
    const rawRun = data.fq_run || null;
    state.project = sanitizeProject(rawProject);
    state.source = sanitizeSource(data.fq_source || null);
    if (rawProject && !state.project) {
      // Damaged project record: drop it instead of letting rendering crash on every popup open.
      await ext.storage.local.remove(["fq_project", "fq_source"]).catch(() => {});
      state.source = null;
      recovered.push("检测到损坏的文稿缓存，已安全清空，请重新导入文稿");
    }
    if (state.project && !state.source) {
      // Source missing but chapters are usable: rebuild a canonical source so repair options still work.
      state.source = {
        fileName: state.project.fileName || "已恢复文稿.txt",
        format: state.project.format || "txt",
        text: state.project.chapters.map((c) => `${c.title}\n${c.body}`).join("\n\n"),
        title: state.project.docTitle || "",
        encoding: "",
        warnings: [],
        size: null,
      };
      await ext.storage.local.set({ fq_source: state.source }).catch(() => {});
    }
    if (!state.project) state.source = null;
    const run = sanitizeRun(rawRun);
    if (rawRun && !run) {
      await ext.storage.local.remove("fq_run").catch(() => {});
      recovered.push("检测到损坏的任务记录，已安全重置任务状态；文稿未受影响");
    }
    state.run = run;
    const prefs = data.fq_prefs || {};
    state.mode = ["schedule", "draft", "test"].includes(prefs.mode) ? prefs.mode : "schedule";
    state.startDate = parseLocalDateTime(prefs.startDate, "08:00") ? prefs.startDate : tomorrowYMD(1);
    state.startTime = validTimeString(prefs.startTime) ? prefs.startTime : "08:00";
    state.mergeShort = prefs.mergeShort !== false;
    state.startNumber = Number.isInteger(prefs.startNumber) && prefs.startNumber > 0 ? prefs.startNumber : 1;
    state.ignoreLedger = prefs.ignoreLedger === true;
    if (state.project) state.selected = new Set(state.project.chapters.map((c) => c.index));
    state.prefsLoaded = true;
  }

  if (PREVIEW_VIEW === "run") await setupPreviewRun();

  renderSettings();
  if (state.run) renderRunView(); else renderSetup();
  syncInputs();
  await refreshPageStatus();
  if (state.run) renderRunView(); else updateSetupFooter();

  if (!PREVIEW) {
    ext.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes.fq_run) {
        const raw = changes.fq_run.newValue || null;
        const incoming = raw ? sanitizeRun(raw) : null;
        state.run = incoming;
        state.livenessFail = 0;
        if (state.run) renderRunView(); else renderSetup();
      }
      if (changes.fq_project) {
        const incoming = changes.fq_project.newValue ? sanitizeProject(changes.fq_project.newValue) : null;
        if (incoming) state.project = incoming;
        else if (!changes.fq_project.newValue) state.project = null;
      }
    });
    window.addEventListener("focus", () => { refreshPageStatus(); checkRunLiveness(); });
    document.addEventListener("visibilitychange", () => { if (!document.hidden) { refreshPageStatus(); checkRunLiveness(); } });
  }
  startCountdownTicker();
  if (recovered.length) toast(recovered.join("；"), 4600);
  if (!PREVIEW) checkRunLiveness();

  if (PREVIEW && PREVIEW_VIEW === "run" && state.run) {
    // Make the preview feel alive: when the fake countdown ends, the demo continues by itself.
    state.previewStore.fq_previewWaiting = true;
  }
}

function bindEvents() {
  const dropzone = $("dropzone");
  const fileInput = $("fileInput");
  dropzone.addEventListener("click", () => fileInput.click());
  dropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fileInput.click(); }
  });
  ["dragenter", "dragover"].forEach((ev) => dropzone.addEventListener(ev, (e) => {
    e.preventDefault(); e.stopPropagation(); dropzone.classList.add("dragover");
  }));
  ["dragleave", "drop"].forEach((ev) => dropzone.addEventListener(ev, (e) => {
    e.preventDefault(); e.stopPropagation(); dropzone.classList.remove("dragover");
  }));
  dropzone.addEventListener("drop", (e) => {
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) analyzeFile(f);
  });
  fileInput.addEventListener("change", () => {
    const f = fileInput.files && fileInput.files[0];
    fileInput.value = "";
    if (f) analyzeFile(f);
  });
  $("sampleBtn").addEventListener("click", loadSample);
  $("changeFileBtn").addEventListener("click", () => fileInput.click());
  $("selectAllBtn").addEventListener("click", () => {
    if (!state.project) return;
    const all = state.project.chapters.map((c) => c.index);
    if (state.selected.size === all.length) state.selected.clear();
    else state.selected = new Set(all);
    syncChapterSelectionUI();
  });
  $("mergeShortChk").addEventListener("change", async (e) => {
    state.mergeShort = e.target.checked;
    await savePrefs();
    await reparseProject(true);
  });
  $("startNumber").addEventListener("change", async (e) => {
    let v = parseInt(e.target.value, 10);
    if (!Number.isFinite(v) || v < 1) v = 1;
    if (v > 99999) v = 99999;
    state.startNumber = v;
    e.target.value = String(v);
    await savePrefs();
    await reparseProject(true);
  });
  $("ignoreLedger").addEventListener("change", async (e) => {
    state.ignoreLedger = e.target.checked;
    await savePrefs();
    updateScheduleUI();
    updateSetupFooter();
  });
  for (const b of document.querySelectorAll("#modeSeg button")) {
    b.addEventListener("click", async () => {
      state.mode = b.dataset.mode;
      renderSettings();
      updateSetupFooter();
      await savePrefs();
    });
  }
  for (const b of document.querySelectorAll("#aiSeg button")) {
    b.addEventListener("click", () => {
      state.useAI = b.dataset.ai;
      renderSettings();
      updateSetupFooter();
    });
  }
  $("startDate").addEventListener("change", async (e) => {
    state.startDate = e.target.value;
    updateScheduleUI(); updateSetupFooter(); await savePrefs();
  });
  $("startTime").addEventListener("change", async (e) => {
    state.startTime = e.target.value || "08:00";
    updateScheduleUI(); updateSetupFooter(); await savePrefs();
  });
  $("startBtn").addEventListener("click", startRun);
  $("newTaskBtn").addEventListener("click", newTask);
  $("runPrimaryBtn").addEventListener("click", () => { /* reassigned by renderRunView via onclick */ });
  $("aiChannelBtn").addEventListener("click", openAiChannel);
}

function openAiChannel() {
  if (PREVIEW) { toast("预览模式：这里会打开扩展的「AI 协作通道」页"); return; }
  ext.tabs.create({ url: ext.runtime.getURL("ai/ai.html") });
}

init().catch((e) => {
  console.error("[popup init]", e);
  const box = $("importError");
  if (box) { box.textContent = `界面初始化失败：${friendlyError(e)}`; box.hidden = false; }
});
