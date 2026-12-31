import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseText, parseDocument, parseHeadingLine, polishParagraph, cnToInt, countChars, LIMITS } from "../lib/parser.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const enc = new TextEncoder();

function prose(chars, tag = "正文") {
  let s = "";
  let i = 0;
  while (countChars(s) < chars) {
    i++;
    s += `${tag}第${i}段，夜色从窗缝里漫进来，桌上的灯芯轻轻晃了一下。`;
    if (i % 3 === 0) s += "他抬头看了看门外，什么也没有说。";
  }
  return s;
}

function zip(files, { deflate = true } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const data = deflate ? zlib.deflateRawSync(raw) : raw;
    const method = deflate ? 8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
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

/* ------------------------------ numeral tests ------------------------------ */

test("Chinese numerals convert correctly", () => {
  const cases = { "一": 1, "十": 10, "十五": 15, "二十": 20, "二十一": 21, "一百": 100, "一百零五": 105, "二百一十": 210, "一千零一": 1001, "两千零三万": 20030000, "第１００章": null };
  for (const [k, v] of Object.entries(cases)) {
    if (k.startsWith("第")) continue;
    assert.equal(cnToInt(k), v, k);
  }
  assert.equal(cnToInt("１０５"), 105);
});

/* ----------------------------- heading parsing ----------------------------- */

test("parseHeadingLine handles titles, merged bodies, Chinese numerals and prose rejection", () => {
  assert.deepEqual(
    { t: parseHeadingLine("第1章 雨夜来客").title, b: parseHeadingLine("第1章 雨夜来客").body },
    { t: "雨夜来客", b: "" }
  );
  let h = parseHeadingLine("第二章 旧信 信封上的字迹已经模糊。");
  assert.equal(h.num, 2);
  assert.equal(h.title, "旧信");
  assert.equal(h.body, "信封上的字迹已经模糊。");

  h = parseHeadingLine("第3章 他推开门，看见桌上放着一封信。");
  assert.equal(h.title, "");
  assert.equal(h.body, "他推开门，看见桌上放着一封信。");

  h = parseHeadingLine("第４章 新的开始 他走进了房间，发现一切都变了。");
  assert.equal(h.num, 4);
  assert.equal(h.title, "新的开始");
  assert.equal(h.body, "他走进了房间，发现一切都变了。");

  assert.equal(parseHeadingLine("第一章就写完了。"), null);
  assert.equal(parseHeadingLine("他翻到第二章，继续读了下去。"), null);
  assert.equal(parseHeadingLine("尾声响起，众人鼓起掌来。"), null);
  h = parseHeadingLine("【第12章】 归来");
  assert.equal(h.num, 12);
  assert.equal(h.title, "归来");
  h = parseHeadingLine("## 第一百零五章 终局");
  assert.equal(h.num, 105);
  assert.equal(h.title, "终局");
  h = parseHeadingLine("楔子");
  assert.equal(h.kind, "special");
  assert.equal(h.title, "楔子");
});

/* ------------------------------- polish tests ------------------------------ */

test("polishParagraph fixes spacing, punctuation, quotes and full-width chars", () => {
  const out = polishParagraph('他 说:"你好,世界..."　２０２６年， 他买了iPhone（苹果）');
  assert.equal(out, "他说：“你好，世界……” 2026年，他买了iPhone（苹果）");
  assert.equal(polishParagraph("他 沉 默 了 ……"), "他沉默了……");
  assert.equal(polishParagraph("“ 你 好 ！ ” 他 说 。"), "“你好！”他说。");
  assert.equal(polishParagraph("价格是3.14元,对吗?"), "价格是3.14元，对吗？");
  assert.equal(polishParagraph('"甲"和"乙"'), "“甲”和“乙”");
});

/* -------------------------------- inline merge ------------------------------ */

test("inline merged chapters on one line are split with all text preserved", async () => {
  const p1 = prose(1100, "甲");
  const p2 = prose(1100, "乙");
  const p3 = prose(1100, "丙");
  const text = `第1章 初遇 ${p1}第2章 旧信 ${p2}第3章 门外 ${p3}`;
  const r = await parseText(text);
  assert.equal(r.chapters.length, 3);
  assert.deepEqual(r.chapters.map((c) => c.title), ["第1章 初遇", "第2章 旧信", "第3章 门外"]);
  assert.ok(r.chapters[0].body.startsWith(p1.slice(0, 20)));
  assert.ok(r.chapters[1].body.startsWith(p2.slice(0, 20)));
  assert.ok(r.chapters[2].body.startsWith(p3.slice(0, 20)));
  assert.ok(r.report.fixes.some((f) => f.type === "inline_heading"));
});

test("inline second heading later in a paragraph is split when the next chapter number is sequential", async () => {
  const p1 = prose(1200, "甲");
  const p2 = prose(1200, "乙");
  const text = `第1章 起点\n${p1}。第2章 转折 ${p2}`;
  const r = await parseText(text);
  assert.equal(r.chapters.length, 2);
  assert.equal(r.chapters[1].title, "第2章 转折");
  assert.ok(r.chapters[0].body.endsWith("。"));
  assert.ok(r.chapters[1].body.startsWith("转折第1段".slice(0, 2)) || r.chapters[1].body.length > 1000);
});

test("prose mentioning another chapter inside dialogue is not split", async () => {
  const p1 = prose(1300, "甲");
  const text = `第1章 起点\n${p1}他翻到第二章。第二章讲的是另一件事。\n“你读到第2章了吗？”她问。\n第2章 真章\n${prose(1300, "乙")}`;
  const r = await parseText(text);
  assert.equal(r.chapters.length, 2);
  assert.ok(r.chapters[0].body.includes("第二章讲的是另一件事"));
  assert.equal(r.chapters[1].title, "第2章 真章");
});

/* -------------------------------- end markers ------------------------------- */

test("end marker followed by a long body splits into continuation chapter", async () => {
  const a = prose(1100, "前");
  const b = prose(1100, "后");
  const text = `第1章 长夜\n${a}\n（本章完）\n${b}`;
  const r = await parseText(text);
  assert.equal(r.chapters.length, 2);
  assert.equal(r.chapters[0].title, "第1章 长夜");
  assert.equal(r.chapters[1].title, "第2章 续章");
  assert.ok(r.chapters[0].body.endsWith("（本章完）"));
  assert.ok(r.chapters[1].body.startsWith("后第1段"));
  assert.ok(r.report.fixes.some((f) => f.type === "end_marker_split"));
});

/* ------------------------------- short chapters ----------------------------- */

test("short chapters merge preserving original order and markers", async () => {
  const a = prose(900, "甲");
  const b = prose(600, "乙");
  const text = `第1章 短一\n${a}\n第2章 短二\n${b}`;
  const r = await parseText(text);
  assert.equal(r.chapters.length, 1);
  assert.equal(r.chapters[0].title, "第1章 短二");
  const idxA = r.chapters[0].body.indexOf("【并入·第1章｜短一】");
  const idxAText = r.chapters[0].body.indexOf("甲第1段");
  const idxBText = r.chapters[0].body.indexOf("乙第1段");
  assert.ok(idxA === 0, "marker at the top");
  assert.ok(idxAText > idxA && idxBText > idxAText, "content follows in original order");
  assert.ok(r.chapters[0].charCount >= LIMITS.MIN_CHARS);
});

test("last short chapter merges into the previous one; single short chapter remains with warning", async () => {
  let r = await parseText(`第1章 长章\n${prose(1200, "甲")}\n第2章 小尾巴\n${prose(300, "乙")}`);
  assert.equal(r.chapters.length, 1);
  assert.equal(r.chapters[0].title, "第1章 长章");
  assert.ok(r.chapters[0].body.includes("【并入·第2章｜小尾巴】"));

  r = await parseText(`第1章 独苗\n${prose(500, "丙")}`);
  assert.equal(r.chapters.length, 1);
  assert.equal(r.stats.shortChapters, 1);
  assert.ok(r.chapters[0].warnings.length > 0);
});

test("mergeShort can be disabled", async () => {
  const r = await parseText(`第1章 甲\n${prose(500, "甲")}\n第2章 乙\n${prose(500, "乙")}`, { mergeShort: false });
  assert.equal(r.chapters.length, 2);
  assert.equal(r.stats.shortChapters, 2);
});

/* --------------------------------- long split ------------------------------- */

test("chapters over 50,000 chars are split under the platform limit", async () => {
  const text = `第1章 超长章\n${prose(62000, "长")}`;
  const r = await parseText(text);
  assert.equal(r.chapters.length, 2);
  assert.deepEqual(r.chapters.map((c) => c.title), ["第1章 超长章（上）", "第2章 超长章（下）"]);
  for (const c of r.chapters) {
    assert.ok(c.charCount <= LIMITS.MAX_CHARS, `part ${c.charCount}`);
    assert.ok(c.charCount >= LIMITS.MIN_CHARS, `part ${c.charCount}`);
  }
  assert.ok(r.report.fixes.some((f) => f.type === "long_split"));
});

/* -------------------------------- fallback ---------------------------------- */

test("documents with no chapter heading are chunked into readable chapters", async () => {
  const text = `${prose(9000, "散")}`;
  const r = await parseText(text);
  assert.ok(r.chapters.length >= 2);
  assert.ok(r.chapters.every((c) => c.charCount >= LIMITS.MIN_CHARS));
  assert.equal(r.chapters[0].title, "第1章 正文（上）");
  assert.ok(r.report.fixes.some((f) => f.type === "fallback_chunk"));
});

/* ------------------------------ titles & format ----------------------------- */

test("titles are normalized, unique, correctly sized and numbered", async () => {
  const text = [
    "书名：测试之书",
    "作者：无名",
    "目录",
    "第一章 初遇",
    prose(1100, "甲"),
    "第二章 押",
    prose(1100, "乙"),
    "第３章",
    prose(1100, "丙"),
    "第03章 " + "这是一个非常非常非常非常非常非常非常非常长的标题",
    prose(1100, "丁"),
    `第5章 终局\n${prose(1100, "戊")}`,
  ].join("\n");
  const r = await parseText(text, { mergeShort: false, startNumber: 51 });
  assert.equal(r.chapters.length, 5);
  for (const c of r.chapters) {
    assert.ok([...c.title].length <= 30, c.title);
    assert.ok([...c.title].length >= 5, c.title);
    assert.ok([...c.suffix].length >= 2, c.suffix);
    assert.ok(c.number >= 51);
  }
  assert.match(r.chapters[0].title, /^第51章 初遇$/);
  assert.match(r.chapters[1].title, /^第52章 押篇$/);
  assert.match(r.chapters[2].title, /^第53章 未命名章节$/);
  assert.equal(new Set(r.chapters.map((c) => c.title)).size, r.chapters.length);
  assert.ok(r.report.fixes.some((f) => f.type === "title_fix"));
});

test("metadata, junk lines, markdown formatting and repeated headings are cleaned", async () => {
  const a = prose(1100, "甲");
  const b = prose(1100, "乙");
  const text = [
    "书名：雨夜",
    "作者：某某",
    "",
    "## 第1章 雨夜来客",
    "**第1章 雨夜来客**",
    "> " + a.replace(/。/g, "。 "),
    "求收藏！求推荐票！",
    "最新章节 https://example.com",
    "",
    "第2章 旧信",
    "（本章未完，请点击下一页继续阅读）",
    b,
  ].join("\n");
  const r = await parseText(text);
  assert.equal(r.chapters.length, 2);
  assert.ok(r.chapters[0].body.startsWith("甲第1段"));
  assert.ok(!r.chapters[0].body.includes("**"));
  assert.ok(!r.chapters[0].body.includes("第1章 雨夜来客"));
  assert.ok(!r.chapters[0].body.includes("求收藏"));
  assert.ok(!r.chapters[0].body.includes("example.com"));
  assert.ok(!r.chapters[1].body.includes("本章未完"));
  const types = r.report.fixes.map((f) => f.type);
  for (const t of ["preamble", "duplicate_heading", "markup", "junk"]) assert.ok(types.includes(t), t);
});

test("exact duplicate chapters are removed and empty chapters skipped", async () => {
  const a = prose(1200, "甲");
  const text = `第1章 甲\n${a}\n第2章 甲\n${a}\n第3章 空\n第4章 乙\n${prose(1200, "乙")}`;
  const r = await parseText(text);
  assert.equal(r.chapters.length, 2);
  assert.equal(r.chapters[1].title, "第2章 乙篇");
  const types = r.report.fixes.map((f) => f.type);
  assert.ok(types.includes("duplicate_chapter"));
  assert.ok(types.includes("empty_chapter"));
});

test("inline markdown, full-width digits and scene dividers", async () => {
  const a = prose(1100, "甲").replace(/。/g, "．");
  const r = await parseText(`# 第１章 开始\n${a}\n\n***\n\n${prose(1100, "乙")}`, { mergeShort: false });
  assert.equal(r.chapters.length, 1);
  assert.ok(r.chapters[0].body.includes("甲第1段"));
  assert.ok(r.chapters[0].body.includes("。"));
  assert.ok(!r.chapters[0].body.includes("．"));
  assert.ok(r.chapters[0].body.includes("＊ ＊ ＊"));
});

/* --------------------------------- DOCX / EPUB ------------------------------ */

test("DOCX paragraphs, tabs, breaks and core title are extracted", async () => {
  const xml = `<?xml version="1.0"?><w:document xmlns:w="x"><w:body>
  <w:p><w:r><w:t>第1章 起航</w:t></w:r></w:p>
  <w:p><w:r><w:t>${prose(1100, "甲")}</w:t></w:r></w:p>
  <w:p><w:r><w:t>第2章 风浪 船身猛地一晃，所有人都站了起来。</w:t></w:r></w:p>
  <w:p><w:r><w:t>${prose(1100, "乙").slice(0, 500)}</w:t><w:br/><w:t>${prose(1100, "乙").slice(500)}</w:t></w:r></w:p>
  </w:body></w:document>`;
  const docx = zip({
    "[Content_Types].xml": "<Types/>",
    "word/document.xml": xml,
    "docProps/core.xml": "<cp:coreProperties><dc:title>测试书稿</dc:title></cp:coreProperties>",
  });
  const r = await parseDocument({ name: "测试稿.docx", bytes: docx });
  assert.equal(r.format, "docx");
  assert.equal(r.docTitle, "测试书稿");
  assert.equal(r.chapters.length, 2);
  assert.equal(r.chapters[0].title, "第1章 起航");
  assert.equal(r.chapters[1].title, "第2章 风浪");
  assert.ok(r.chapters[1].body.startsWith("船身猛地一晃"));
});

test("EPUB spine order and html text are extracted", async () => {
  const container = `<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
  const opf = `<?xml version="1.0"?><package><metadata><dc:title>风起时</dc:title></metadata>
  <manifest>
    <item id="c2" href="Text/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="c1" href="Text/ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`;
  const ch1 = `<html><head><style>.x{}</style></head><body><h1>第一章 起风</h1><p>${prose(1100, "甲")}</p><p>第二段&amp;继续。</p></body></html>`;
  const ch2 = `<html><body><h1>第二章 落雨</h1><p>${prose(1100, "乙")}</p></body></html>`;
  const epub = zip({ "mimetype": "application/epub+zip", "META-INF/container.xml": container, "OEBPS/content.opf": opf, "OEBPS/Text/ch1.xhtml": ch1, "OEBPS/Text/ch2.xhtml": ch2 }, { deflate: true });
  const r = await parseDocument({ name: "风起时.epub", bytes: epub });
  assert.equal(r.format, "epub");
  assert.equal(r.docTitle, "风起时");
  assert.deepEqual(r.chapters.map((c) => c.title), ["第1章 起风", "第2章 落雨"]);
  assert.ok(r.chapters[0].body.includes("第二段&继续。"));
});

test("encrypted EPUB and unsupported formats fail with clear messages", async () => {
  const epub = zip({ "META-INF/encryption.xml": "<encryption/>", "META-INF/container.xml": "<container/>" });
  await assert.rejects(() => parseDocument({ name: "加密.epub", bytes: epub }), /DRM|加密/);
  await assert.rejects(() => parseDocument({ name: "old.doc", bytes: new Uint8Array([1, 2, 3]) }), /\.docx/);
  await assert.rejects(() => parseDocument({ name: "a.pdf", bytes: new Uint8Array([1, 2, 3]) }), /PDF/);
  await assert.rejects(() => parseText("   \n\n "), /没有可读/);
});

test("UTF-8 BOM and UTF-16LE text are decoded", async () => {
  const text = `第1章 你好\n${prose(1100, "甲")}`;
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode(text)]);
  let r = await parseDocument({ name: "bom.txt", bytes: bom });
  assert.equal(r.chapters[0].title, "第1章 你好");
  const utf16 = new Uint8Array([0xff, 0xfe, ...Buffer.from(text, "utf16le")]);
  r = await parseDocument({ name: "u16.txt", bytes: utf16 });
  assert.equal(r.chapters[0].title, "第1章 你好");
  assert.match(r.encoding, /UTF-16/);
});

test("repaired output with 【并入·…】 markers can be re-parsed without splitting", async () => {
  const first = await parseText(`第1章 短一\n${prose(600, "甲")}\n第2章 短二\n${prose(600, "乙")}`);
  assert.equal(first.chapters.length, 1);
  assert.ok(first.chapters[0].body.startsWith("【并入·"));
  const repairedText = first.chapters.map((c) => `${c.title}\n${c.body}`).join("\n\n");
  const again = await parseText(repairedText, { mergeShort: false });
  assert.equal(again.chapters.length, 1);
  assert.equal(again.chapters[0].title, "第1章 短二");
  assert.ok(again.chapters[0].body.includes("【并入·第1章｜短一】"));
});

test("GBK encoded TXT is detected and decoded", async () => {
  const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, "fixtures", "gbk.txt")));
  const r = await parseDocument({ name: "gbk.txt", bytes });
  assert.match(r.encoding, /GBK|GB18030/);
  assert.equal(r.chapters.length, 1);
  assert.equal(r.chapters[0].title, "第1章 起航");
  assert.ok(r.chapters[0].body.startsWith("夜色沉沉，海风从船舷边吹过。"));
});

/* --------------------------------- docx errors ------------------------------ */

test("invalid DOCX reports a friendly error", async () => {
  await assert.rejects(() => parseDocument({ name: "broken.docx", bytes: new Uint8Array([1, 2, 3, 4]) }), /DOCX/);
});
