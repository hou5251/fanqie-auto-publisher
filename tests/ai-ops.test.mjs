import test from "node:test";
import assert from "node:assert/strict";
import { parseText } from "../lib/parser.js";
import { getSampleText } from "../lib/sample.js";
import { applyAiOps, summarizeState } from "../lib/ai-ops.js";

async function fixture(options = {}) {
  const text = getSampleText();
  const project = await parseText(text, { mergeShort: true, startNumber: 1, ...options });
  return { project, source: { fileName: project.fileName, format: "txt", text, title: project.docTitle, encoding: "UTF-8", warnings: [] } };
}

test("replace_text defaults to all occurrences and can be narrowed to one chapter", async () => {
  const base = await fixture();
  const total = base.project.chapters.reduce((n, c) => n + c.body.split("雨").length - 1, 0);
  assert.ok(total > 2);
  const r = applyAiOps({ ...base, ops: [{ op: "replace_text", find: "雨", replace: "风雪" }] });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.applied[0].replacements, total);
  assert.equal(r.project.chapters.reduce((n, c) => n + c.body.split("风雪").length - 1, 0), total);
  assert.ok(r.project.chapters.every((c) => !c.body.includes("雨")));

  const r2 = applyAiOps({ ...base, ops: [{ op: "replace_text", chapter: 1, find: "雨", replace: "风雪", all: false }] });
  assert.equal(r2.ok, false);
  assert.equal(r2.errors[0].code, "E_AMBIGUOUS");

  const r3 = applyAiOps({ ...base, ops: [{ op: "replace_text", find: "不存在的词组", replace: "x" }] });
  assert.equal(r3.ok, false);
  assert.equal(r3.errors[0].code, "E_NOT_FOUND");
});

test("set_chapter updates title/body, keeps numbering, and records an ai_edit fix", async () => {
  const base = await fixture();
  const before = base.project.chapters[1];
  const body = "新的正文第一段。\n\n新的正文第二段，带着标点。";
  const r = applyAiOps({ ...base, ops: [{ op: "set_chapter", chapter: 2, title: "新标题", body }] });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.project.chapters[1].title, "第2章 新标题");
  assert.equal(r.project.chapters[1].body, "新的正文第一段。\n新的正文第二段，带着标点。");
  assert.equal(r.project.chapters[1].charCount, 21);
  assert.equal(r.project.chapters[0].title, base.project.chapters[0].title);
  assert.equal(r.project.chapters[2].title, base.project.chapters[2].title);
  assert.equal(r.project.chapters.length, base.project.chapters.length);
  const aiFix = r.project.report.fixes.find((f) => f.type === "ai_edit");
  assert.equal(aiFix.count, 1);
  assert.equal(r.project.aiRevision, 1);
  // original fix history is retained
  assert.ok(r.project.report.fixes.some((f) => f.type === "short_merge"));
  assert.ok(r.source.text.includes("第2章 新标题\n新的正文第一段。"));
  void before;
});

test("all-or-nothing: a failing second op rolls back the first", async () => {
  const base = await fixture();
  const r = applyAiOps({
    ...base,
    ops: [
      { op: "replace_text", find: "雨", replace: "雪" },
      { op: "set_chapter", chapter: 99, title: "越界" },
    ],
  });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].op, 1);
  assert.equal(r.errors[0].code, "E_RANGE");
  assert.equal(r.applied.length, 0);
  assert.equal(r.project, undefined);
});

test("split_chapter splits at a marker and names the new chapter", async () => {
  const base = await fixture();
  const target = base.project.chapters[0];
  // Build a clean chapter with two obvious parts separated at a unique sentence.
  const marker = "过了一会儿，";
  const r = applyAiOps({ ...base, ops: [{ op: "split_chapter", chapter: 1, at: marker, secondTitle: "后半段" }] });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  const n0 = base.project.chapters.length;
  assert.equal(r.project.chapters.length, n0 + 1);
  assert.equal(r.project.chapters[0].title, target.title);
  assert.equal(r.project.chapters[1].title, "第2章 后半段");
  assert.equal(r.project.chapters[2].title, `第3章 ${base.project.chapters[1].suffix}`);
  assert.ok(r.project.chapters[1].body.startsWith(marker));
  assert.ok(!r.project.chapters[0].body.includes(marker));
  assert.equal(r.project.chapters[0].charCount + r.project.chapters[1].charCount, target.charCount);
});

test("split_chapter rejects missing markers and empty sides without touching the project", async () => {
  const base = await fixture();
  let r = applyAiOps({ ...base, ops: [{ op: "split_chapter", chapter: 1, at: "绝不可能存在的句子" }] });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, "E_NOT_FOUND");
  r = applyAiOps({ ...base, ops: [{ op: "split_chapter", chapter: 1, at: base.project.chapters[0].body.slice(0, 12) }] });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, "E_SPLIT_EMPTY");
});

test("merge_chapters combines consecutive chapters with a marker and survives reparsing", async () => {
  const base = await fixture();
  const n0 = base.project.chapters.length;
  const a = base.project.chapters[0];
  const b = base.project.chapters[1];
  const r = applyAiOps({ ...base, ops: [{ op: "merge_chapters", chapter: 1, count: 2 }] });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.project.chapters.length, n0 - 1);
  assert.equal(r.project.chapters[0].title, a.title);
  assert.ok(r.project.chapters[0].body.includes(`【并入·${b.suffix}】`));
  assert.ok(r.project.chapters[0].charCount >= a.charCount + b.charCount);
  assert.equal(r.project.chapters[1].title, `第2章 ${base.project.chapters[2].suffix}`);
  // The marker must not be recognised as a chapter heading on reparse.
  assert.equal(r.project.chapters.length, n0 - 1);

  const r2 = applyAiOps({ ...base, ops: [{ op: "merge_chapters", chapter: 1, count: 2, keepTitle: "last", marker: false }] });
  assert.equal(r2.ok, true);
  assert.equal(r2.project.chapters[0].title, `第1章 ${b.suffix}`);
  assert.ok(!r2.project.chapters[0].body.includes("【并入·"));
});

test("insert_chapter inserts before the first chapter and at the end", async () => {
  const base = await fixture();
  let r = applyAiOps({ ...base, ops: [{ op: "insert_chapter", after: 0, title: "楔子", body: "这是新写的楔子。" }] });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.project.chapters.length, base.project.chapters.length + 1);
  assert.equal(r.project.chapters[0].title, "第1章 楔子");
  assert.equal(r.project.chapters[1].title, base.project.chapters[0].title.replace("第1章", "第2章"));
  r = applyAiOps({ ...base, ops: [{ op: "insert_chapter", title: "新章", body: "追加在最后。" }] });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.project.chapters.at(-1).title, `第${base.project.chapters.length + 1}章 新章`);
});

test("AI edits with startNumber preserve custom chapter numbers", async () => {
  const base = await fixture({ startNumber: 51 });
  const r = applyAiOps({ ...base, ops: [{ op: "insert_chapter", after: 0, title: "前传", body: "前传正文。" }] });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.project.chapters[0].title, "第51章 前传");
  assert.equal(r.project.chapters[1].title, "第52章 雨夜来客");
});

test("a body containing a fake heading line is rejected atomically", async () => {
  const base = await fixture();
  const r = applyAiOps({
    ...base,
    ops: [{ op: "set_chapter", chapter: 1, body: "第一段。\n第9章 假标题\n第二段。" }],
  });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, "E_CHAPTER_COUNT");
});

test("unsupported/invalid ops fail with clear codes", async () => {
  const base = await fixture();
  let r = applyAiOps({ ...base, ops: [{ op: "publish_now" }] });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, "E_UNKNOWN_OP");
  r = applyAiOps({ ...base, ops: "nope" });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, "E_ARG");
  r = applyAiOps({ project: null, ops: [] });
  assert.equal(r.ok, false);
});

test("successive AI edits accumulate history, revision and report", async () => {
  const base = await fixture();
  const r1 = applyAiOps({ ...base, ops: [{ op: "replace_text", find: "雨", replace: "雪", chapter: 1 }] });
  assert.equal(r1.ok, true);
  const r2 = applyAiOps({ project: r1.project, source: r1.source, ops: [{ op: "set_chapter", chapter: 1, title: "雪夜" }] });
  assert.equal(r2.ok, true);
  assert.equal(r2.project.aiRevision, 2);
  const fix = r2.project.report.fixes.find((f) => f.type === "ai_edit");
  assert.equal(fix.count, 2);
  assert.equal(fix.details.length, 2);
  assert.equal(r2.source.text.includes("第1章 雪夜"), true);
});

test("summarizeState exposes positions, sizes and warnings without bodies", async () => {
  const base = await fixture();
  const s = summarizeState(base.project, base.source);
  assert.equal(s.hasProject, true);
  assert.equal(s.chapterCount, base.project.chapters.length);
  assert.equal(s.chapters[0].position, 1);
  assert.equal(s.chapters[0].title, base.project.chapters[0].title);
  assert.ok(s.chapters[0].first.length <= 60);
  assert.equal(s.chapters[0].body, undefined);
});
