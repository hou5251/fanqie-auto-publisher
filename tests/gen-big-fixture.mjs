// Generates large fixtures for the Edge smoke test (not shipped in the ZIP; output goes to tests/.tmp).
// Usage: node tests/gen-big-fixture.mjs [chars]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { countChars } from "../lib/parser.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(__dirname, ".tmp");
fs.mkdirSync(OUT_DIR, { recursive: true });

let seed = 987654321;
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
  "码头的雾还没散，船灯在暗处一明一灭。",
  "她把伞收起来，水珠顺着伞骨滴在青石板上。",
];
function para(n) {
  let s = "";
  for (let i = 0; i < n; i++) s += PHRASES[Math.floor(rnd() * PHRASES.length)];
  return s;
}
function prose(chars) {
  const parts = [];
  let n = 0;
  while (n < chars) {
    const p = para(4 + Math.floor(rnd() * 8));
    parts.push(p);
    n += countChars(p);
  }
  return parts.join("\n");
}

function buildMessy(chars) {
  const chapters = Math.ceil(chars / 4800);
  const per = Math.floor(chars / chapters);
  const out = ["书名：雾港旧事", "作者：测试作者", "简介：一份用于大文件压力测试的示例长稿。", ""];
  for (let i = 1; i <= chapters; i++) {
    let body = prose(per);
    if (i % 9 === 4) {
      // Two chapters glued on one line (no line break between them).
      out.push(`第${i}章 雾里的信${i}`, body + `第${i + 1}章 被黏住的一章${i + 1} ` + prose(per), "");
      i++;
      continue;
    }
    if (i % 6 === 0) body = "请记住本站域名 www.example.com\n" + body + "\n本章未完，请点击下一页继续阅读";
    if (i % 8 === 0) body += "\n（本章完）\n" + prose(1400);
    if (i % 11 === 5) body = "请记住本站域名 www.example.com\n" + body + "\n本章未完，请点击下一页继续阅读";
    out.push(`第${i}章 雾里的信${i}`, body, "");
  }
  // A short trailing chapter to exercise short-chapter merging.
  out.push(`第${chapters + 1}章 尾声`, prose(260));
  return out.join("\n");
}

function buildManyChapters(chars, n) {
  const per = Math.floor(chars / n);
  const out = [];
  for (let i = 1; i <= n; i++) out.push(`第${i}章 短章${i}`, prose(per), "");
  return out.join("\n");
}

const target = Number(process.argv[2] || 600000);
const prefix = process.argv[3] || "big";
const messy = buildMessy(target);
fs.writeFileSync(path.join(OUT_DIR, `${prefix}-60w.txt`), messy, "utf8");
console.log(`${prefix}-60w.txt`, Buffer.byteLength(messy, "utf8"), "bytes", countChars(messy), "chars");

const many = buildManyChapters(target, 5000);
fs.writeFileSync(path.join(OUT_DIR, `${prefix}-5000ch.txt`), many, "utf8");
console.log(`${prefix}-5000ch.txt`, Buffer.byteLength(many, "utf8"), "bytes", countChars(many), "chars");
