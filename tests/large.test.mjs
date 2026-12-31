// Large-manuscript (50 万字+) regression tests: correctness, data preservation and time bounds.
import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { parseDocument, parseExtracted, parseText, countChars, ParseError, LIMITS } from "../lib/parser.js";
import { decodeText } from "../lib/extract.js";
import { applyAiOps, compactProject, hydrateProject, canonicalTextOf, summarizeState, trimHistory, AI_HISTORY_LIMITS } from "../lib/ai-ops.js";

const TARGET = 500_000; // 50 万字

let seed = 20261231;
function rnd() {
  seed ^= seed << 13; seed |= 0;
  seed ^= seed >>> 17;
  seed ^= seed << 5; seed |= 0;
  return (seed >>> 0) / 4294967296;
}
const PHRASES = [
  "夜色从窗缝里漫进来，桌上的灯芯轻轻晃了一下。",
  "他抬头看了看门外，什么也没有说。",
  "雨点敲在雨棚上，声音忽远忽近。",
  "她攥紧了手里的信纸，指尖有些发凉。",
  "远处传来一声汽笛，像有人隔着雾在喊谁的名字。",
  "屋里静得只剩下钟摆走动的声音。",
  "他 沉 默 了 一 会 儿 ,然后说:\"走吧,天快亮了...\"",
  "“你真的想好了？”她问。",
  "他没有回答，只是把那只旧皮箱推到桌子中央。",
  "灯影摇晃，墙上的地图被照得忽明忽暗。",
];
function para(n = 12) {
  let s = "";
  for (let i = 0; i < n; i++) s += PHRASES[Math.floor(rnd() * PHRASES.length)];
  return s;
}
function prose(chars, sep = "\n") {
  const parts = [];
  let n = 0;
  while (n < chars) {
    const p = para(4 + Math.floor(rnd() * 8));
    parts.push(p);
    n += countChars(p);
  }
  return parts.join(sep);
}

function buildManuscript(chars, opts = {}) {
  const chapters = opts.chapters || Math.ceil(chars / 4800);
  const per = Math.floor(chars / chapters);
  const out = ["书名：压测之书", "作者：测试", ""];
  for (let i = 1; i <= chapters; i++) {
    let body = prose(per);
    if (opts.glued && i % 7 === 3) {
      out.push(`第${i}章 黏连${i}`, body + `第${i + 1}章 被黏住的下一章 ` + prose(per), "");
      i++;
      continue;
    }
    if (opts.junk && i % 5 === 0) body = "请记住本站域名 www.example.com\n" + body + "\n本章未完，请点击下一页继续阅读";
    if (opts.endMarker && i % 4 === 0) body += "\n（本章完）\n" + prose(1200);
    out.push(`第${i}章 标题${i}`, body, "");
  }
  return out.join("\n");
}

function extractOf(text, format = "txt") {
  return { format, text, encoding: "UTF-8", title: "压测", warnings: [] };
}

function timed(fn) {
  const t = performance.now();
  const value = fn();
  return { value, ms: performance.now() - t };
}

function sumChars(chapters) {
  return chapters.reduce((n, c) => n + countChars(c.body), 0);
}

/* ------------------------------- countChars ------------------------------- */

test("countChars matches the reference definition (code points, all whitespace)", () => {
  const samples = [
    "", "abc", " a\tb\nc ", "中文 测试\u3000全角空格\u00a0nbsp\ufeff",
    "零宽\u200b字符\u200d不算空白", "emoji😀🎉一对算两个", "混合 emoji 😀 和 中文\n\n",
    "line\u2028sep\u2029para",
  ];
  for (const s of samples) {
    const ref = [...s.replace(/\s+/g, "")].length;
    assert.equal(countChars(s), ref, JSON.stringify(s));
  }
});

/* ----------------------------- 50 万字 TXT ------------------------------ */

test("500K-char messy TXT parses quickly and preserves content", () => {
  const text = buildManuscript(TARGET, { glued: true, junk: true, endMarker: true });
  const { value: r, ms } = timed(() => parseExtracted(extractOf(text), {}, "压测.txt"));
  assert.ok(ms < 5000, `parse took ${Math.round(ms)} ms`);
  assert.ok(r.stats.originalChars >= TARGET);
  assert.ok(r.chapters.length >= 100 && r.chapters.length <= 400, `chapters ${r.chapters.length}`);
  assert.ok(r.stats.finalChars >= TARGET * 0.9, `final chars ${r.stats.finalChars}`);
  assert.ok(r.report.fixes.some((f) => f.type === "inline_heading"), "glued chapters split");
  assert.ok(r.report.fixes.some((f) => f.type === "junk"), "junk removed");
  assert.ok(r.chapters.every((c) => c.charCount <= LIMITS.MAX_CHARS && c.charCount >= LIMITS.MIN_CHARS));
  assert.ok(r.chapters.every((c, i) => c.number === i + 1 && c.title.length <= LIMITS.MAX_TITLE));
  // Every chapter is self-consistent.
  for (const c of r.chapters) assert.equal(countChars(c.body), c.charCount);
});

test("500K-char heading-less manuscript is chunked without losing text", () => {
  const text = prose(TARGET);
  const { value: r, ms } = timed(() => parseExtracted(extractOf(text), {}, "无标题.txt"));
  assert.ok(ms < 5000, `parse took ${Math.round(ms)} ms`);
  assert.ok(r.chapters.length >= 120, `chapters ${r.chapters.length}`);
  assert.ok(r.stats.finalChars >= TARGET * 0.97);
  assert.ok(r.chapters.every((c) => c.charCount <= LIMITS.LONG_SPLIT_SOFT_MAX + 100));
});

test("500K-char single chapter is split into publishable chapters (one giant paragraph too)", () => {
  const normal = `第1章 超长\n${prose(TARGET)}`;
  const r = parseExtracted(extractOf(normal), {}, "超长.txt");
  assert.ok(r.chapters.length >= 10 && r.chapters.length <= 20, `chapters ${r.chapters.length}`);
  assert.ok(r.chapters.every((c) => c.charCount <= LIMITS.SPLIT_LIMIT || c.charCount <= 50000));
  assert.ok(r.stats.finalChars >= TARGET * 0.97);

  const noBreaks = `第1章 无换行\n${prose(TARGET, "")}`;
  const { value: r2, ms } = timed(() => parseExtracted(extractOf(noBreaks), {}, "无换行.txt"));
  assert.ok(ms < 5000, `parse took ${Math.round(ms)} ms`);
  assert.ok(r2.chapters.length >= 10);
  assert.ok(r2.stats.finalChars >= TARGET * 0.97);
});

test("500K-char text with 800 '本章完' markers no longer degrades quadratically", () => {
  const text = "第1章 很多完\n" + Array.from({ length: 800 }, () => prose(300) + "\n（本章完）").join("\n");
  const { value: r, ms } = timed(() => parseExtracted(extractOf(text), {}, "本章完.txt"));
  // Was ~3500 ms before the single-pass rewrite; should now be far below 1 s.
  assert.ok(ms < 1500, `parse took ${Math.round(ms)} ms`);
  assert.ok(r.chapters.length > 150, `chapters ${r.chapters.length}`);
  assert.ok(r.report.fixes.some((f) => f.type === "end_marker_split"));
  assert.ok(sumChars(r.chapters) >= 150_000);
});

test("very many short chapters: linear-time merge keeps every paragraph in order", () => {
  // 1500 chapters of ~420 chars each → merges into far fewer chapters, nothing dropped.
  const text = buildManuscript(600_000, { chapters: 1500 });
  const { value: r, ms } = timed(() => parseExtracted(extractOf(text), {}, "短章.txt"));
  assert.ok(ms < 2000, `parse took ${Math.round(ms)} ms`);
  assert.ok(r.chapters.length < 600, `chapters ${r.chapters.length}`);
  assert.ok(r.chapters.every((c) => c.charCount >= LIMITS.MIN_CHARS));
  assert.ok(r.stats.finalChars >= 590_000, `final chars ${r.stats.finalChars}`);
  for (const c of r.chapters) {
    assert.equal(countChars(c.body), c.charCount);
    assert.ok(c.mergedFrom.length === 0 || c.body.includes("【并入·"));
    // Markers must appear in ascending order.
    let pos = -1;
    for (const m of c.body.matchAll(/【并入·[^】]+】/g)) { assert.ok(m.index > pos); pos = m.index; }
  }
});

test("short-chapter merge reproduces the iterative rule exactly", () => {
  // Each chapter is built from paragraphs of a controlled size (in non-whitespace chars).
  const mk = (n, tag, len) => `第${n}章 第${n}段\n` + `〔${tag}〕` + "文".repeat(len - 4);
  // sizes: 500, 500, 500, 1500 → 500+500=1000 (stops), 500+1500=2000
  const text1 = [mk(1, "甲", 500), mk(2, "乙", 500), mk(3, "丙", 500), mk(4, "丁", 1500)].join("\n");
  const r1 = parseExtracted(extractOf(text1), {}, "m1.txt");
  assert.equal(r1.chapters.length, 2);
  assert.ok(r1.chapters[0].body.startsWith("【并入·第1章｜第1段】"), r1.chapters[0].body.slice(0, 30));
  assert.ok(r1.chapters[0].body.includes("〔甲〕") && r1.chapters[0].body.includes("〔乙〕"));
  assert.ok(r1.chapters[1].body.startsWith("【并入·第3章｜第3段】"), r1.chapters[1].body.slice(0, 30));
  assert.ok(r1.chapters[1].body.includes("〔丙〕") && r1.chapters[1].body.includes("〔丁〕"));
  assert.deepEqual(r1.chapters[0].mergedFrom, ["第1章 第1段"]);

  // 300 + 300 + 1500: the first merge stays below 1000, so it cascades into the next chapter.
  const text2 = [mk(1, "一", 300), mk(2, "二", 300), mk(3, "三", 1500)].join("\n");
  const r2 = parseExtracted(extractOf(text2), {}, "m2.txt");
  assert.equal(r2.chapters.length, 1);
  assert.equal(r2.report.fixes.find((f) => f.type === "short_merge").count, 2);
  const b = r2.chapters[0].body;
  assert.ok(b.indexOf("〔一〕") < b.indexOf("〔二〕") && b.indexOf("〔二〕") < b.indexOf("〔三〕"));
  assert.deepEqual(r2.chapters[0].mergedFrom, ["第1章 第1段", "第2章 第2段"]);

  // Trailing short chapters fold into the previous long chapter.
  const text3 = [mk(1, "长", 1500), mk(2, "尾", 400), mk(3, "末", 400)].join("\n");
  const r3 = parseExtracted(extractOf(text3), {}, "m3.txt");
  assert.equal(r3.chapters.length, 1);
  const tail = r3.chapters[0].body;
  // 400 + 400 = 800 still short, so it folds into the previous chapter as one combined block.
  assert.deepEqual(tail.match(/【并入·[^】]+】/g), ["【并入·第2章｜第2段】", "【并入·第3章｜第3段】"]);
  assert.ok(tail.indexOf("〔长〕") < tail.indexOf("〔尾〕") && tail.indexOf("〔尾〕") < tail.indexOf("〔末〕"));
  assert.deepEqual(r3.chapters[0].mergedFrom, ["第3章 第3段"]);
  assert.ok(countChars(tail) >= 1500 + 400 + 400);
});

/* ------------------------------ other formats ----------------------------- */

function zip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const raw = Buffer.from(content, "utf8");
    const data = zlib.deflateRawSync(raw, { level: 6 });
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, cd, eocd]));
}

test("500K-char DOCX is extracted and parsed", async () => {
  const text = buildManuscript(TARGET);
  const paras = text.split("\n").map((line) => `<w:p><w:r><w:t xml:space="preserve">${line}</w:t></w:r></w:p>`).join("");
  const xml = `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paras}</w:body></w:document>`;
  const bytes = zip({
    "[Content_Types].xml": `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`,
    "word/document.xml": xml,
    "docProps/core.xml": `<cp:coreProperties xmlns:cp="x" xmlns:dc="x"><dc:title>压测DOCX</dc:title></cp:coreProperties>`,
  });
  assert.ok(bytes.byteLength < 3 * 1024 * 1024, `docx ${bytes.byteLength} bytes`);
  const t = performance.now();
  const r = await parseDocument({ name: "压测.docx", bytes });
  const ms = performance.now() - t;
  assert.ok(ms < 5000, `docx parse took ${Math.round(ms)} ms`);
  assert.equal(r.format, "docx");
  assert.equal(r.docTitle, "压测DOCX");
  assert.ok(r.chapters.length >= 100, `chapters ${r.chapters.length}`);
  assert.ok(r.stats.finalChars >= TARGET * 0.95);
});

test("500K-char EPUB (many XHTML files) is extracted and parsed", async () => {
  const files = {};
  const chapters = 100;
  const per = Math.floor(TARGET / chapters);
  const items = [];
  const spine = [];
  for (let i = 1; i <= chapters; i++) {
    const bodyHtml = prose(per).split("\n").map((p) => `<p>${p}</p>`).join("");
    files[`OEBPS/text/ch${i}.xhtml`] = `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${i}</title><style>p{margin:0}</style></head><body><h2>第${i}章 章节${i}</h2>${bodyHtml}</body></html>`;
    items.push(`<item id="c${i}" href="text/ch${i}.xhtml" media-type="application/xhtml+xml"/>`);
    spine.push(`<itemref idref="c${i}"/>`);
  }
  files["META-INF/container.xml"] = `<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
  files["OEBPS/content.opf"] = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>压测EPUB</dc:title></metadata><manifest>${items.join("")}</manifest><spine>${spine.join("")}</spine></package>`;
  const bytes = zip(files);
  const t = performance.now();
  const r = await parseDocument({ name: "压测.epub", bytes });
  const ms = performance.now() - t;
  assert.ok(ms < 8000, `epub parse took ${Math.round(ms)} ms`);
  assert.equal(r.format, "epub");
  assert.equal(r.chapters.length, chapters);
  assert.ok(r.stats.finalChars >= TARGET * 0.95);
});

test("500K-char UTF-16LE and GB18030 byte streams decode through the full pipeline", async () => {
  const text = buildManuscript(TARGET);
  const utf16 = new Uint8Array(Buffer.from("\ufeff" + text, "utf16le"));
  const d1 = decodeText(utf16);
  assert.match(d1.encoding, /UTF-16 LE/);
  assert.equal(countChars(d1.text), countChars(text));
  const r1 = await parseDocument({ name: "utf16.txt", bytes: utf16 });
  assert.ok(r1.chapters.length >= 100);

  // GBK fixture (small) still proves the GB18030 branch end-to-end.
  const fs = await import("node:fs");
  const gbk = new Uint8Array(fs.readFileSync(new URL("./fixtures/gbk.txt", import.meta.url)));
  const r2 = await parseDocument({ name: "gbk.txt", bytes: gbk });
  assert.match(r2.encoding, /GB/);
  assert.equal(r2.chapters.length, 1);
});

test("text above the safety ceiling fails cleanly instead of exhausting memory", () => {
  const huge = "字".repeat(LIMITS.MAX_TEXT_CHARS + 1);
  assert.throws(() => parseExtracted(extractOf(huge), {}, "huge.txt"), (e) => e instanceof ParseError && e.code === "TOO_LARGE");
  // 1000 万字 ceiling is 20× the 50 万字 requirement.
  assert.ok(LIMITS.MAX_TEXT_CHARS >= TARGET * 20);
});

/* --------------------------------- AI ops -------------------------------- */

test("AI ops on a 500K-char manuscript: atomic apply, compact snapshots, restorable undo", () => {
  const text = buildManuscript(TARGET);
  const project = parseExtracted(extractOf(text), {}, "压测.txt");
  const source = { fileName: "压测.txt", format: "txt", text, encoding: "UTF-8", title: "压测", warnings: [] };

  const t = performance.now();
  const res = applyAiOps({
    project, source, now: 1700000000000,
    ops: [
      { op: "replace_text", find: "雨", replace: "风雪", all: true },
      { op: "set_chapter", chapter: 2, title: "旧信重读" },
    ],
  });
  const ms = performance.now() - t;
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.ok(ms < 8000, `applyAiOps took ${Math.round(ms)} ms`);
  assert.equal(res.project.chapters.length, project.chapters.length);
  assert.equal(res.project.chapters[1].suffix, "旧信重读");
  assert.ok(res.project.chapters.every((c) => !c.body.includes("雨")));
  assert.ok(res.project.chapters.every((c) => countChars(c.body) === c.charCount), "charCount stays consistent");
  assert.ok(res.source.text.length >= TARGET * 0.95);

  // Snapshot compaction: no duplicated `paragraphs`, roughly half the JSON size.
  const compact = compactProject(project);
  const fullBytes = Buffer.byteLength(JSON.stringify(project));
  const compactBytes = Buffer.byteLength(JSON.stringify(compact));
  assert.ok(compact.chapters.every((c) => c.paragraphs === undefined));
  assert.ok(compactBytes < fullBytes * 0.75, `compact ${compactBytes} vs full ${fullBytes}`);

  // Hydrating a snapshot restores editable paragraphs; canonical text rebuilds a source.
  const restored = hydrateProject(JSON.parse(JSON.stringify(compact)));
  assert.ok(restored.chapters.every((c) => Array.isArray(c.paragraphs) && c.paragraphs.length > 0));
  assert.equal(restored.chapters[0].paragraphs.join("\n"), restored.chapters[0].body);
  const canon = canonicalTextOf(restored);
  assert.ok(canon.includes("第1章"));
  assert.ok(countChars(canon) >= TARGET * 0.95);
  const summary = summarizeState(compact, null);
  assert.equal(summary.totalChars, summary.chapters.reduce((n, c) => n + c.chars, 0));
  assert.ok(summary.chapters.every((c) => c.first.length > 0 || c.last.length > 0));

  // A failing batch leaves the original untouched (atomicity).
  const bad = applyAiOps({ project, source, ops: [{ op: "set_chapter", chapter: 1, title: "改了" }, { op: "replace_text", find: "不存在的词", replace: "x" }] });
  assert.equal(bad.ok, false);
  assert.equal(bad.errors[0].code, "E_NOT_FOUND");
  assert.ok(project.chapters[0].body.includes("雨"), "original project untouched after failed batch");
});

test("undo history keeps 5 compact snapshots for 50–65 万字 and fewer for multi-million-char books", () => {
  const snap = (chars) => ({ at: 0, ops: 1, project: { chapters: [{ charCount: chars }] } });
  assert.equal(trimHistory(Array.from({ length: 8 }, () => snap(628_000))).length, AI_HISTORY_LIMITS.MAX_SNAPSHOTS);
  // ~1.05M chars per snapshot: 5 would be 5.25M > 3.2M budget → keeps 3.
  assert.equal(trimHistory(Array.from({ length: 5 }, () => snap(1_050_000))).length, 3);
  // Never drops below one snapshot, even if a single book exceeds the budget on its own.
  assert.equal(trimHistory([snap(9_000_000), snap(9_000_000)]).length, 1);
  assert.equal(trimHistory([]).length, 0);
});

test("AI page + bridge large-body helpers stay in sync with parser limits", async () => {
  const fs = await import("node:fs");
  const server = fs.readFileSync(new URL("../ai-bridge/server.mjs", import.meta.url), "utf8");
  const mx = server.match(/MAX_RESPONSE_BODY\s*=\s*(\d+)\s*\*\s*1024\s*\*\s*1024/);
  assert.ok(mx, "MAX_RESPONSE_BODY present");
  assert.ok(Number(mx[1]) >= 32, "extension responses allow large manuscripts");
  // A 50 万字 project+source JSON (~5 MB) must fit the response cap.
  const text = buildManuscript(60_000);
  const project = parseExtracted(extractOf(text), {}, "t.txt");
  const jsonBytes = Buffer.byteLength(JSON.stringify({ ok: true, result: { project, sourceText: text } }));
  assert.ok(jsonBytes < Number(mx[1]) * 1024 * 1024);
});
