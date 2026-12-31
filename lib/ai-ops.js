// AI operation channel core: safe, all-or-nothing edits on the parsed project.
// Used by the extension's AI channel page and by tests. No browser APIs here.

import { parseExtracted, countChars, LIMITS } from "./parser.js";

export class AiOpsError extends Error {
  constructor(message, code = "AI_OPS_ERROR", opIndex = null) {
    super(message);
    this.name = "AiOpsError";
    this.code = code;
    this.opIndex = opIndex;
  }
}

const clone = (x) => JSON.parse(JSON.stringify(x));

const SUPPORTED_OPS = ["replace_text", "set_chapter", "split_chapter", "merge_chapters", "insert_chapter"];

function requireInt(v, name, min, max, opIndex) {
  if (!Number.isInteger(v) || v < min || v > max) {
    throw new AiOpsError(`${name} 必须是 ${min} 到 ${max} 之间的整数`, "E_RANGE", opIndex);
  }
  return v;
}

function posToIdx(pos, len, opIndex, name = "chapter") {
  requireInt(pos, name, 1, len, opIndex);
  return pos - 1;
}

function cleanSuffix(s) {
  return String(s ?? "")
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^第\s*(?:\d+|[零〇○一二两三四五六七八九十百千万]+)\s*[章节回话幕]\s*[:：、.．·\-—]*\s*/, "")
    .replace(/^[\s:：、.．·\-—]+/, "")
    .replace(/[\s:：、.．·\-—]+$/, "");
}

function refreshChapter(c) {
  const paras = Array.isArray(c.paragraphs) ? c.paragraphs : String(c.body || "").split("\n");
  c.paragraphs = paras.map((p) => String(p).replace(/\s+$/g, "")).filter((p) => p.trim().length > 0);
  c.body = c.paragraphs.join("\n");
  c.charCount = countChars(c.body);
  c.suffix = cleanSuffix(c.suffix ?? c.baseTitle ?? "");
  c.baseTitle = c.suffix;
  delete c.title;
  return c;
}

function describeOp(op) {
  switch (op.op) {
    case "replace_text": return `替换文本${op.chapter != null ? `（第 ${op.chapter} 章）` : "（全书）"}：「${short(op.find, 20)}」→「${short(op.replace || "", 20)}」`;
    case "set_chapter": return `改写第 ${op.chapter} 章${op.title !== undefined ? "标题" : ""}${op.title !== undefined && op.body !== undefined ? "和" : ""}${op.body !== undefined ? "正文" : ""}`;
    case "split_chapter": return `拆分第 ${op.chapter} 章`;
    case "merge_chapters": return `合并第 ${op.chapter} 章起的 ${op.count || 2} 章`;
    case "insert_chapter": return `在位置 ${op.after || 0} 后插入新章「${short(op.title || "", 18)}」`;
    default: return op.op;
  }
}

function short(s, n) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

function applyOne(chapters, op, i) {
  if (!op || typeof op !== "object" || Array.isArray(op)) throw new AiOpsError("每个操作必须是对象", "E_OP", i);
  const kind = op.op;
  if (!SUPPORTED_OPS.includes(kind)) {
    throw new AiOpsError(`不支持的操作「${kind}」。可用：${SUPPORTED_OPS.join(" / ")}`, "E_UNKNOWN_OP", i);
  }
  const detail = { op: kind, summary: "" };
  const len = chapters.length;

  if (kind === "replace_text") {
    if (typeof op.find !== "string" || op.find.length === 0) throw new AiOpsError("find 必须是非空字符串", "E_ARG", i);
    if (op.replace !== undefined && typeof op.replace !== "string") throw new AiOpsError("replace 必须是字符串", "E_ARG", i);
    if (op.all !== undefined && typeof op.all !== "boolean") throw new AiOpsError("all 必须是布尔值", "E_ARG", i);
    const repl = op.replace ?? "";
    const all = op.all !== false; // default: replace every occurrence
    const targets = [];
    if (op.chapter !== undefined) targets.push(posToIdx(op.chapter, len, i));
    else for (let k = 0; k < len; k++) targets.push(k);

    let hits = 0;
    const locations = [];
    for (const idx of targets) {
      const body = chapters[idx].body;
      const parts = body.split(op.find);
      const count = parts.length - 1;
      if (count > 0) {
        hits += count;
        locations.push({ chapter: idx + 1, count });
      }
    }
    if (hits === 0) throw new AiOpsError("没有找到 find 指定的文本", "E_NOT_FOUND", i);
    if (!all) {
      if (hits > 1) {
        throw new AiOpsError(`find 共出现 ${hits} 次。请把 all 设为 true，或指定 chapter 精确替换，或提供更长的 find`, "E_AMBIGUOUS", i);
      }
      const loc = locations[0];
      const idx = loc.chapter - 1;
      const nb = chapters[idx].body.replace(op.find, () => repl);
      chapters[idx].body = nb;
      chapters[idx].paragraphs = nb.split("\n");
      refreshChapter(chapters[idx]);
    } else {
      for (const loc of locations) {
        const idx = loc.chapter - 1;
        const nb = chapters[idx].body.split(op.find).join(repl);
        chapters[idx].body = nb;
        chapters[idx].paragraphs = nb.split("\n");
        refreshChapter(chapters[idx]);
      }
    }
    detail.summary = `替换 ${hits} 处`;
    detail.replacements = hits;
    detail.locations = locations;
    return detail;
  }

  if (kind === "set_chapter") {
    const idx = posToIdx(op.chapter, len, i);
    const ch = chapters[idx];
    if (op.title === undefined && op.body === undefined) throw new AiOpsError("set_chapter 至少需要 title 或 body", "E_ARG", i);
    if (op.title !== undefined) {
      if (typeof op.title !== "string") throw new AiOpsError("title 必须是字符串", "E_ARG", i);
      ch.baseTitle = cleanSuffix(op.title);
      ch.suffix = ch.baseTitle;
    }
    if (op.body !== undefined) {
      if (typeof op.body !== "string") throw new AiOpsError("body 必须是字符串", "E_ARG", i);
      const body = op.body.replace(/\r\n?/g, "\n").trim();
      if (!body) throw new AiOpsError("body 不能为空；空章节会被平台拒绝，请保留正文或使用 merge_chapters 合并", "E_ARG", i);
      ch.paragraphs = body.split("\n").map((p) => p.trim()).filter(Boolean);
    }
    delete ch.prefixParas; delete ch.suffixParas; delete ch.ownParagraphs;
    ch.mergedFrom = [];
    refreshChapter(ch);
    detail.summary = `现有 ${ch.charCount} 字`;
    return detail;
  }

  if (kind === "split_chapter") {
    const idx = posToIdx(op.chapter, len, i);
    if (typeof op.at !== "string" || !op.at) throw new AiOpsError("at 必须是非空字符串（新一章从这段文字开始）", "E_ARG", i);
    const ch = chapters[idx];
    let from = 0;
    let at = -1;
    const nth = op.occurrence === undefined ? 1 : requireInt(op.occurrence, "occurrence", 1, 999, i);
    for (let k = 0; k < nth; k++) {
      at = ch.body.indexOf(op.at, from);
      if (at < 0) throw new AiOpsError(`在第 ${op.chapter} 章没有找到第 ${nth} 次出现的 at 文本`, "E_NOT_FOUND", i);
      from = at + 1;
    }
    const before = ch.body.slice(0, at).trim();
    const after = ch.body.slice(at).trim();
    if (!before || !after) throw new AiOpsError("at 位于章节开头或结尾，无法拆成两个非空章节", "E_SPLIT_EMPTY", i);
    const first = { ...clone(ch) };
    delete first.prefixParas; delete first.suffixParas; delete first.ownParagraphs;
    first.mergedFrom = [];
    if (op.firstTitle !== undefined) {
      if (typeof op.firstTitle !== "string" || !cleanSuffix(op.firstTitle)) throw new AiOpsError("firstTitle 必须是非空字符串", "E_ARG", i);
      first.baseTitle = cleanSuffix(op.firstTitle);
      first.suffix = first.baseTitle;
    }
    first.paragraphs = before.split("\n").map((p) => p.trim()).filter(Boolean);
    refreshChapter(first);

    const second = { ...clone(ch), mergedFrom: [] };
    delete second.prefixParas; delete second.suffixParas; delete second.ownParagraphs;
    let secondTitle = op.secondTitle;
    if (secondTitle === undefined) secondTitle = `${first.baseTitle}（续）`;
    second.baseTitle = cleanSuffix(secondTitle);
    if (!second.baseTitle) second.baseTitle = "续章";
    second.suffix = second.baseTitle;
    second.paragraphs = after.split("\n").map((p) => p.trim()).filter(Boolean);
    refreshChapter(second);

    chapters.splice(idx, 1, first, second);
    detail.summary = `拆为「${first.baseTitle}」与「${second.baseTitle}」`;
    return detail;
  }

  if (kind === "merge_chapters") {
    const idx = posToIdx(op.chapter, len, i);
    const count = op.count === undefined ? 2 : requireInt(op.count, "count", 2, len - idx, i);
    const keep = op.keepTitle === "last" ? "last" : "first";
    const marker = op.marker !== false;
    const group = chapters.slice(idx, idx + count);
    const result = { ...clone(group[keep === "first" ? 0 : group.length - 1]), mergedFrom: [] };
    delete result.prefixParas; delete result.suffixParas; delete result.ownParagraphs;
    const paras = [];
    group.forEach((g, gi) => {
      const isTitleSource = (keep === "first" && gi === 0) || (keep === "last" && gi === group.length - 1);
      if (!isTitleSource && marker) paras.push(`【并入·${(g.baseTitle || "未命名章节").replace(/\s+/g, "｜")}】`);
      paras.push(...g.paragraphs);
    });
    result.baseTitle = keep === "first" ? group[0].baseTitle : group[group.length - 1].baseTitle;
    if (!result.baseTitle) result.baseTitle = "合并章节";
    result.paragraphs = paras;
    refreshChapter(result);
    chapters.splice(idx, count, result);
    detail.summary = `合并 ${count} 章，保留${keep === "first" ? "首章" : "末章"}标题`;
    return detail;
  }

  if (kind === "insert_chapter") {
    if (typeof op.title !== "string" || !cleanSuffix(op.title)) throw new AiOpsError("title 必须是非空字符串（不含“第N章”前缀）", "E_ARG", i);
    if (typeof op.body !== "string" || !op.body.trim()) throw new AiOpsError("body 必须是非空字符串", "E_ARG", i);
    const after = op.after === undefined ? len : requireInt(op.after, "after", 0, len, i);
    const body = op.body.replace(/\r\n?/g, "\n").trim();
    const ch = {
      number: 0, baseTitle: cleanSuffix(op.title), suffix: cleanSuffix(op.title),
      paragraphs: body.split("\n").map((p) => p.trim()).filter(Boolean),
      mergedFrom: [], sourceLabel: `AI 新增：${cleanSuffix(op.title)}`,
    };
    refreshChapter(ch);
    chapters.splice(after, 0, ch);
    detail.summary = `新章 ${ch.charCount} 字`;
    return detail;
  }

  return detail;
}

/**
 * Undo-snapshot form of a project: drops `paragraphs` (a duplicate copy of the whole book
 * used only for editing convenience) so each snapshot stays about half the size.
 * Restore with hydrateProject().
 */
export function compactProject(project) {
  if (!project || !Array.isArray(project.chapters)) return project;
  return {
    ...project,
    chapters: project.chapters.map((c) => {
      if (!c || typeof c !== "object") return c;
      const { paragraphs, ...rest } = c;
      return rest;
    }),
  };
}

/** Rebuild `paragraphs` from `body` after restoring a compact project. */
export function hydrateProject(project) {
  if (!project || !Array.isArray(project.chapters)) return project;
  for (const c of project.chapters) {
    if (c && !Array.isArray(c.paragraphs)) {
      c.paragraphs = String(c.body || "").split("\n").filter((p) => p.trim().length > 0);
    }
  }
  return project;
}

/** Limits for the undo history kept in local storage. */
export const AI_HISTORY_LIMITS = Object.freeze({
  MAX_SNAPSHOTS: 5,
  // Budget in body chars: a 50–65 万字 manuscript keeps all 5 snapshots (~3.2M chars);
  // multi-million-char manuscripts keep fewer (always at least 1).
  MAX_TOTAL_CHARS: 3_200_000,
});

function snapshotChars(snap) {
  const chs = snap && snap.project && Array.isArray(snap.project.chapters) ? snap.project.chapters : [];
  let n = 0;
  for (const c of chs) n += (c && c.charCount) || 0;
  return n;
}

/** Keep the newest `maxSnapshots` compact snapshots within a total character budget (min 1). */
export function trimHistory(history, maxSnapshots = AI_HISTORY_LIMITS.MAX_SNAPSHOTS, maxChars = AI_HISTORY_LIMITS.MAX_TOTAL_CHARS) {
  const list = Array.isArray(history) ? history.slice(-maxSnapshots) : [];
  while (list.length > 1 && list.reduce((n, h) => n + snapshotChars(h), 0) > maxChars) list.shift();
  return list;
}

/** Canonical plain-text form of a project (same layout the AI editor produces). */
export function canonicalTextOf(project) {
  if (!project || !Array.isArray(project.chapters)) return "";
  const startNumber = Number.isInteger(project.options?.startNumber) && project.options.startNumber > 0 ? project.options.startNumber : 1;
  return project.chapters.map((c, i) => {
    const suffix = cleanSuffix(c.suffix ?? c.baseTitle ?? "");
    return `第${startNumber + i}章${suffix ? " " + suffix : ""}\n${c.body}`;
  }).join("\n\n");
}

/** Compact, AI-friendly view of the current project (no full bodies). */
export function summarizeState(project, source, extra = {}) {
  if (!project) return { hasProject: false, ...extra };
  const warnings = project.report?.warnings || [];
  return {
    hasProject: true,
    fileName: project.fileName,
    docTitle: project.docTitle,
    format: project.format,
    startNumber: project.options?.startNumber || 1,
    chapterCount: project.chapters.length,
    totalChars: project.chapters.reduce((n, c) => n + c.charCount, 0),
    stats: project.stats,
    aiRevision: project.aiRevision || 0,
    aiUpdatedAt: project.aiUpdatedAt || 0,
    warnings,
    chapters: project.chapters.map((c, i) => {
      const paras = Array.isArray(c.paragraphs) ? c.paragraphs : String(c.body || "").split("\n");
      return {
        position: i + 1,
        chapterNumber: c.number,
        title: c.title,
        suffix: c.suffix,
        chars: c.charCount,
        paragraphs: paras.length,
        short: c.charCount < LIMITS.MIN_CHARS,
        warnings: c.warnings || [],
        first: (paras[0] || "").slice(0, 60),
        last: (paras[paras.length - 1] || "").slice(-60),
      };
    }),
    fixes: (project.report?.fixes || []).map((f) => ({ type: f.type, label: f.label, count: f.count })),
    sourceTextLength: source?.text?.length || 0,
    ...extra,
  };
}

/**
 * Apply an AI batch atomically. Any failing op aborts the whole batch.
 * @param {{project:object, source:object, ops:Array<object>, now?:number}} input
 */
export function applyAiOps({ project, source, ops, now = Date.now() }) {
  if (!project || !Array.isArray(project.chapters)) {
    return { ok: false, errors: [{ op: null, code: "E_NO_PROJECT", message: "当前没有已导入并修复的文稿" }], applied: [] };
  }
  if (!Array.isArray(ops) || ops.length === 0) {
    return { ok: false, errors: [{ op: null, code: "E_ARG", message: "ops 必须是非空数组" }], applied: [] };
  }
  if (ops.length > 200) {
    return { ok: false, errors: [{ op: null, code: "E_TOO_MANY", message: "单次最多 200 个操作，请分批提交" }], applied: [] };
  }

  const working = clone(project.chapters);
  for (const c of working) {
    if (!Array.isArray(c.paragraphs)) c.paragraphs = String(c.body || "").split("\n").filter((p) => p.trim());
    if (c.suffix === undefined) c.suffix = c.baseTitle || "";
    if (c.baseTitle === undefined) c.baseTitle = c.suffix;
    refreshChapter(c);
  }

  const applied = [];
  try {
    for (let i = 0; i < ops.length; i++) {
      const detail = applyOne(working, ops[i], i);
      applied.push(detail);
    }
    if (!working.length) throw new AiOpsError("操作后没有任何章节", "E_EMPTY");

    const startNumber = Number.isInteger(project.options?.startNumber) && project.options.startNumber > 0 ? project.options.startNumber : 1;
    const canonicalText = working.map((c, i) => {
      const suffix = cleanSuffix(c.suffix ?? c.baseTitle ?? "");
      return `第${startNumber + i}章${suffix ? " " + suffix : ""}\n${c.body}`;
    }).join("\n\n");

    const ex = { format: "txt", text: canonicalText, encoding: "UTF-8", title: project.docTitle || "AI 修订稿", warnings: [] };
    let newProject;
    try {
      newProject = parseExtracted(ex, { mergeShort: false, startNumber }, project.fileName);
    } catch (e) {
      throw new AiOpsError(`修订结果无法重新解析：${e.message || e}`, "E_REPARSE");
    }
    if (newProject.chapters.length !== working.length) {
      throw new AiOpsError(`修订后章节数从 ${working.length} 变成了 ${newProject.chapters.length}。常见原因：正文里出现了单独成行的“第X章 …”或完全重复的章节，请调整后重试`, "E_CHAPTER_COUNT");
    }

    // Keep historical repair info from before the AI edit and append / extend the AI entry.
    const oldReport = project.report || { fixes: [], fixCount: 0, warnings: [], removedJunk: [] };
    const merged = new Map();
    const collect = (list) => {
      for (const f of list || []) {
        if (f.type === "ai_edit") continue;
        let e = merged.get(f.type);
        if (!e) { e = { type: f.type, label: f.label, count: 0, details: [] }; merged.set(f.type, e); }
        e.count += f.count || 0;
        for (const d of f.details || []) if (e.details.length < 8 && !e.details.includes(d)) e.details.push(d);
      }
    };
    collect(oldReport.fixes);
    collect(newProject.report.fixes);
    const prevAi = (oldReport.fixes || []).find((f) => f.type === "ai_edit");
    const aiDetails = [...(prevAi?.details || []), ...applied.map((a, idx) => `#${idx + 1} ${a.summary}`)];
    const aiEntry = {
      type: "ai_edit",
      label: "AI 通道修订",
      count: (prevAi?.count || 0) + applied.length,
      details: aiDetails.slice(-8),
    };
    const fixes = [...merged.values(), aiEntry];
    newProject.report = {
      fixes,
      fixCount: fixes.reduce((n, f) => n + f.count, 0),
      warnings: newProject.report.warnings || [],
      removedJunk: oldReport.removedJunk || [],
    };
    newProject.aiRevision = (project.aiRevision || 0) + 1;
    newProject.aiUpdatedAt = now;
    newProject.aiHistory = [...(project.aiHistory || []), { at: now, ops: applied.length, summaries: applied.map((a) => a.summary) }].slice(-20);

    const newSource = {
      fileName: project.fileName,
      format: "txt",
      text: canonicalText,
      title: newProject.docTitle || project.docTitle || "",
      encoding: "UTF-8",
      warnings: [],
      size: new TextEncoder().encode(canonicalText).length,
    };

    return {
      ok: true,
      project: newProject,
      source: newSource,
      applied,
      summary: summarizeState(newProject, newSource),
    };
  } catch (e) {
    const err = e instanceof AiOpsError ? e : new AiOpsError(e.message || String(e), "E_UNKNOWN");
    return {
      ok: false,
      errors: [{ op: err.opIndex, code: err.code, message: err.message }],
      applied: [],
    };
  }
}

export { SUPPORTED_OPS };
