// Large-manuscript stress benchmark. Run: node tests/bench-large.mjs [chars]
import { parseText, parseExtracted, countChars } from "../lib/parser.js";

const target = Number(process.argv[2] || 500000);
const only = process.argv[3] || "";

let seed = 123456789;
function rnd() {
  // xorshift32 with Math.imul keeps full 32-bit precision (no float overflow).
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
// Builds prose of at least `chars` non-whitespace chars. Incremental counting (no O(n^2) gen cost).
function prose(chars, sep = "\n") {
  const parts = [];
  let n = 0;
  while (n < chars) {
    const p = para(4 + Math.floor(rnd() * 8));
    parts.push(p);
    n += p.replace(/\s+/g, "").length;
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
      const next = i + 1;
      const nextBody = prose(per);
      out.push(`第${i}章 黏连${i}`, body + `第${next}章 被黏住的下一章 ` + nextBody, "");
      i++;
      continue;
    }
    if (opts.junk && i % 5 === 0) body = "请记住本站域名 www.example.com\n" + body + "\n本章未完，请点击下一页继续阅读";
    if (opts.endMarker && i % 4 === 0) body += "\n（本章完）\n" + prose(1200);
    out.push(`第${i}章 标题${i}`, body, "");
  }
  return out.join("\n");
}

async function run(label, text, opts = {}) {
  if (only && !label.includes(only)) return;
  global.gc && global.gc();
  const base = process.memoryUsage().rss;
  let peak = base;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 25);
  const start = performance.now();
  let r, err;
  try {
    r = parseExtracted({ format: "txt", text, encoding: "UTF-8", title: "压测", warnings: [] }, opts, "压测.txt");
  } catch (e) { err = e; }
  const ms = Math.round(performance.now() - start);
  clearInterval(timer);
  peak = Math.max(peak, process.memoryUsage().rss);
  const peakMB = (peak / 1048576).toFixed(0);
  const baseMB = (base / 1048576).toFixed(0);
  if (err) { console.log(`- ${label}: ERROR ${err.message} (${ms} ms, peak ${peakMB} MB)`); return; }
  const json = JSON.stringify(r);
  console.log(`- ${label}: ${ms} ms | rss ${baseMB}->${peakMB} MB | ${r.stats.chaptersBeforeRules}->${r.chapters.length} 章 | ${r.stats.finalChars} 字 | 修复 ${r.report.fixCount}`);
  console.log(`    project JSON ${(Buffer.byteLength(json) / 1048576).toFixed(2)} MB utf8 | +source ${(Buffer.byteLength(JSON.stringify({ project: r, source: { text } })) / 1048576).toFixed(2)} MB`);
  if (ms > 1500) {
    const slow = r.chapters.slice().sort((a, b) => b.charCount - a.charCount).slice(0, 3).map((c) => c.charCount);
    console.log(`    slowest largest chapters: ${slow.join(", ")}`);
  }
}

console.log(`target ${target} chars`);
await run(`TXT 章节稿`, buildManuscript(target));
await run(`TXT 黏连+广告+本章完`, buildManuscript(target, { glued: true, junk: true, endMarker: true }));
await run(`TXT 无标题`, prose(target));
await run(`TXT 单章超长`, `第1章 超长的一章\n${prose(target)}`);
await run(`TXT 5000 短章不合并`, buildManuscript(target, { chapters: 5000 }), { mergeShort: false });
await run(`TXT 超长段落（无换行，单章）`, `第1章 巨段\n${prose(target, "")}`);
await run(`TXT 全文无换行无标题`, prose(target, ""));
await run(`TXT 1200 个 420 字短章合并`, buildManuscript(target, { chapters: 1200 }));
if (target <= 600000) {
  // Stress: one single line containing many glued chapters
  const gluedParts = [];
  for (let i = 1; i <= 100; i += 2) {
    gluedParts.push(`第${i}章 连写${i} ` + prose(4800, "") + `第${i + 1}章 下一章${i + 1} ` + prose(4800, ""));
  }
  await run(`TXT 100 章挤在一行`, gluedParts.join("\n"));
  // Stress: a single chapter with many end markers
  await run(`TXT 单章 800 个“本章完”`, `第1章 很多完\n` + Array.from({ length: 800 }, () => prose(300) + "\n（本章完）").join("\n"));
}
// via parseText (includes UTF-8 encode/decode)
{
  const text = buildManuscript(target);
  const start = performance.now();
  const r = await parseText(text);
  console.log(`- parseText 全链路: ${Math.round(performance.now() - start)} ms, ${r.chapters.length} 章`);
}
