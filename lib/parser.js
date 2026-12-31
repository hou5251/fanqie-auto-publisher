// Core repair engine: turns a messy manuscript into clean, publishable chapters.
// Pure ES module — used by the extension popup and by Node tests.

import { extractDocument, decodeEntities } from "./extract.js";

export const LIMITS = Object.freeze({
  MIN_CHARS: 1000,
  MAX_CHARS: 50000,
  MAX_TITLE: 30,
  FALLBACK_CHUNK: 3600,
  LONG_SPLIT_SOFT_MAX: 45000,
  // Safety ceiling: ~10 million non-whitespace chars (≈ 1000 万字 / ~30 MB UTF-8 text).
  // 20× the 50 万字 target; beyond this we refuse cleanly instead of risking memory exhaustion.
  MAX_TEXT_CHARS: 10_000_000,
});

const CN_DIGITS = {
  "零": 0, "〇": 0, "○": 0, "一": 1, "壹": 1, "二": 2, "两": 2, "贰": 2,
  "三": 3, "叁": 3, "四": 4, "肆": 4, "五": 5, "伍": 5, "六": 6, "陆": 6,
  "七": 7, "柒": 7, "八": 8, "捌": 8, "九": 9, "玖": 9,
};
const CN_UNITS = { "十": 10, "拾": 10, "百": 100, "佰": 100, "千": 1000, "仟": 1000 };
const CN_NUM_CLASS = "零〇○一二两三四五六七八九十百千万壹贰叁肆伍陆柒捌玖拾佰仟";
const NUM_TOKEN = `[0-9０-９]{1,6}|[${CN_NUM_CLASS}]{1,12}`;
const CHAPTER_MARKER_RE = new RegExp(`第\\s*(${NUM_TOKEN})\\s*([章节回话幕])`, "g");
const HEADING_LINE_RE = new RegExp(`^第\\s*(${NUM_TOKEN})\\s*([章节回话幕])([\\s\\S]*)$`);
const SPECIAL_HEADING_RE = /^(序章|序言|楔子|引子|前言|序幕|尾声|后记|终章|写在前面|作者的话|番外(?:篇)?(?:\s*[一二三四五六七八九十0-9]+)?)(?:$|[\s:：、.．·\-—]+([\s\S]*)$)/;
const SENTENCE_FINAL_RE = /[。！？!?…：:；;”’」』）)"”]$/;
const END_MARKER_RE = /[（(【]\s*(?:本[章回]完|未完待续|本章结束|待续)\s*[）)】]/g;

const META_LINE_RE = /^(?:书名|作品名|小说名|文章名|标题|作者|著者|简介|内容简介|作品简介|文案|标签|分类|状态|字数|来源|版权|声明)\s*[:：]/;

const JUNK_PATTERNS = [
  /^本章未完[，,。.！!]?\s*(?:请)?(?:点击|继续|翻页|下一页).*$/,
  /^[（(【\[]?\s*(?:本章未完|未完待续|请点击下一页|请翻页).*?[）)】\]]?$/,
  /^(?:请)?(?:记住|收藏)(?:本书|本站|本站域名|本站网址).*$/,
  /^(?:最快更新|最新章节|无弹窗|全文免费阅读|免费阅读|手机阅读|加入书签|推荐本书|投推荐票|求收藏|求推荐票|求月票|求打赏|百度搜索|搜索：).*$/,
  /^(?:https?:\/\/|www\.)\S+$/i,
  /^[（(【\[]?\s*(?:本站|本书|最新章节|全文).{0,30}(?:域名|网址|更新|阅读).{0,20}[）)】\]]?$/,
  /^[（(【\[]?\s*(?:请)?(?:记住|收藏).{0,30}(?:域名|网址).{0,20}[）)】\]]?$/,
  /^[（(【\[]?\s*(?:笔趣阁|顶点小说|八一中文网|飘天文学|69书吧|小说阅读网|书包网|久久小说|无错小说|听书网)[^。！？]*$/,
  // Table-of-contents rows: 第一章 标题 ........ 12
  new RegExp(`^第\\s*(?:${NUM_TOKEN})\\s*[章节回话幕].*[.…·]{3,}\\s*\\d+\\s*$`),
];

/* ================================ utilities ================================ */

/** Count non-whitespace Unicode code points in text[from, to) without allocating. */
function isSpaceCode(c) {
  return c === 32 || (c >= 9 && c <= 13) || c === 0xa0 || c === 0x1680 || c === 0x3000 || c === 0xfeff ||
    c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || (c >= 0x2000 && c <= 0x200a);
}
function countRange(text, from, to) {
  let n = 0;
  for (let i = from; i < to; i++) {
    const c = text.charCodeAt(i);
    if (c < 128) { if (!(c === 32 || (c >= 9 && c <= 13))) n++; continue; }
    if (c >= 0xd800 && c <= 0xdbff) { n++; i++; continue; } // surrogate pair = 1 code point
    if (c >= 0xdc00 && c <= 0xdfff) { n++; continue; } // lone low surrogate
    if (isSpaceCode(c)) continue;
    n++;
  }
  return n;
}

/** Count characters excluding all whitespace (code points, same as [...text.replace(/\s+/g,'')].length). */
export function countChars(text) {
  if (!text) return 0;
  const s = typeof text === "string" ? text : String(text);
  return countRange(s, 0, s.length);
}

export function cnToInt(input) {
  const s = String(input || "").replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  return cnToIntSafe(s);
}

/** Chinese numeral parser (handles 十/十五/二十/一百零五/两千零三万). */
function cnToIntSafe(input) {
  const s = String(input || "").trim();
  if (!s) return null;
  if (s.includes("万")) {
    const idx = s.indexOf("万");
    const left = s.slice(0, idx);
    const right = s.slice(idx + 1).replace(/^零+/, "");
    const l = left === "" ? 1 : parseBelowTenThousand(left);
    const r = right === "" ? 0 : parseBelowTenThousand(right);
    if (l == null || r == null) return null;
    return l * 10000 + r;
  }
  return parseBelowTenThousand(s);
}

function parseBelowTenThousand(s) {
  let total = 0;
  let cur = 0;
  let seenDigit = false;
  for (const ch of s) {
    if (ch === "零" || ch === "〇" || ch === "○") {
      cur = 0;
      seenDigit = false;
      continue;
    }
    if (ch in CN_DIGITS) {
      if (seenDigit) return null; // two non-zero digits in a row, e.g. 二三十
      cur = CN_DIGITS[ch];
      seenDigit = true;
    } else if (ch in CN_UNITS) {
      const unit = CN_UNITS[ch];
      if (seenDigit) {
        total += cur * unit;
        cur = 0;
        seenDigit = false;
      } else if (unit === 10) {
        total += 10; // leading 十, e.g. 十五
      } else {
        return null;
      }
    } else return null;
  }
  return total + cur;
}

export function parseNumberToken(tok) {
  const t = String(tok || "").trim();
  if (!t) return null;
  let n;
  if (/^[0-9０-９]+$/.test(t)) {
    n = parseInt(t.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)), 10);
  } else {
    n = cnToIntSafe(t);
  }
  return Number.isFinite(n) && n > 0 ? n : null;
}

function normalizeRaw(text) {
  return String(text || "")
    .replace(/\r\n?/g, "\n")
    .replace(/^\uFEFF/, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
    .replace(/\u00A0/g, " ");
}

class RepairReport {
  constructor() {
    this.fixMap = new Map();
    this.warnings = [];
    this.removedJunk = [];
  }
  fix(type, label, detail, count = 1) {
    if (!count || count <= 0) return;
    let e = this.fixMap.get(type);
    if (!e) {
      e = { type, label, count: 0, details: [] };
      this.fixMap.set(type, e);
    }
    e.count += count;
    if (detail && e.details.length < 8 && !e.details.includes(detail)) e.details.push(detail);
  }
  warn(message) {
    if (message && !this.warnings.includes(message)) this.warnings.push(message);
  }
  toJSON() {
    const fixes = [...this.fixMap.values()];
    const fixCount = fixes.reduce((n, f) => n + f.count, 0);
    return { fixes, fixCount, warnings: this.warnings, removedJunk: this.removedJunk };
  }
}

function finalizeText(text, max = 300) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

/* ============================== line pre-clean ============================== */

function isJunkLine(s) {
  const t = s.trim();
  if (!t) return false;
  if (t.length > 90 && !/^(?:https?:\/\/|www\.)/i.test(t)) return false;
  return JUNK_PATTERNS.some((re) => re.test(t));
}

function preCleanLines(text, format, report) {
  let t = normalizeRaw(text);
  const isPlain = format !== "docx" && format !== "epub";
  if (isPlain && /<\/?[a-z][^>]*>/i.test(t)) {
    let tagCount = 0;
    t = t
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|h[1-6]|li|blockquote|tr)>/gi, "\n")
      .replace(/<[a-z][^>]*>/gi, (m) => { tagCount++; return ""; });
    if (tagCount) {
      t = decodeEntities(t);
      report.fix("markup", "清理 Markdown / HTML 标记", `移除 ${tagCount} 个 HTML 标签`, tagCount);
    }
  }

  const rawLines = t.split("\n");
  const out = [];
  let mdCount = 0;
  let junkCount = 0;
  for (const raw of rawLines) {
    const rawNoCr = raw.replace(/\r$/, "");
    const indent = /^(?:\t|\u3000| {2,})/.test(rawNoCr);
    let s = rawNoCr;
    let strippedMd = 0;

    if (isPlain) {
      if (/^\s*(```|~~~)/.test(s)) { mdCount++; continue; }
      if (/^\s*([-*_]\s*){3,}$/.test(s) && s.trim().length >= 3) {
        s = "＊ ＊ ＊";
        strippedMd++;
      }
      const beforeLinks = s;
      s = s
        .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, "$1")
        .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
        .replace(/^\s*(?:>\s*)+/, "")
        .replace(/^\s*#{1,6}\s+/, "");
      if (s !== beforeLinks) strippedMd++;
      const beforeEm = s;
      s = s
        .replace(/\*\*([^*\n]+)\*\*/g, "$1")
        .replace(/__([^_\n]+)__/g, "$1")
        .replace(/~~([^~\n]+)~~/g, "$1")
        .replace(/`([^`\n]+)`/g, "$1")
        .replace(/\*([^*\n]+)\*/g, "$1");
      if (s !== beforeEm) strippedMd++;
      if (strippedMd) mdCount++;
    }

    s = s.replace(/\u3000/g, " ").replace(/[ \t]{2,}/g, " ").trim();
    if (!s) {
      out.push({ text: "", indent: false, blank: true });
      continue;
    }
    if (isJunkLine(s)) {
      junkCount++;
      if (report.removedJunk.length < 12) report.removedJunk.push(finalizeText(s, 60));
      continue;
    }
    out.push({ text: s, indent: indent && s !== "＊ ＊ ＊", blank: false });
  }

  if (mdCount) report.fix("markup", "清理 Markdown / HTML 标记", `清理 ${mdCount} 行 Markdown 记号（#、加粗、引用、链接等）`, mdCount);
  if (junkCount) report.fix("junk", "清理广告与站点水印", `删除 ${junkCount} 行站点广告、翻页提示等杂行`, junkCount);
  return out;
}

function stripLeadingMetadata(lines, docTitle, report) {
  const titleKey = String(docTitle || "").replace(/\s+/g, "");
  let i = 0;
  let skipped = 0;
  let nonBlankSeen = 0;
  while (i < lines.length && nonBlankSeen < 8) {
    const line = lines[i];
    if (line.blank) { i++; continue; }
    const t = line.text.trim();
    const plain = t.replace(/\s+/g, "");
    const isMeta = META_LINE_RE.test(t) || /^(?:作者|著者)\s+\S{1,20}$/.test(t) || /^(?:目录|章节目录|正文目录)$/.test(t);
    const isBareTitle = /^《[^》]{1,24}》$/.test(t) || (titleKey.length >= 2 && plain === titleKey);
    if (!isMeta && !isBareTitle) break;
    line._drop = true;
    skipped++;
    i++;
    nonBlankSeen++;
  }
  if (skipped) {
    report.fix("preamble", "处理卷首书名、作者等元信息", `忽略卷首 ${skipped} 行书名/作者/简介等元信息`, skipped);
    return lines.filter((l) => !l._drop);
  }
  return lines;
}

/* ============================== heading parsing ============================== */

function stripHeadingDecorations(text) {
  let s = String(text || "").trim();
  s = s.replace(/^#{1,6}\s*/, "").replace(/^>\s*/, "").replace(/^\*\*\s*/, "").replace(/\*\*$/, "").trim();
  for (const [open, close] of [["【", "】"], ["[", "]"], ["『", "』"], ["「", "」"], ["《", "》"]]) {
    if (s.startsWith(open) && s.endsWith(close) && s.indexOf(close) === s.length - 1) {
      s = s.slice(open.length, s.length - close.length).trim();
    }
  }
  // Decorated label followed by a title: 【第12章】 归来 / [第一章] 起点
  s = s.replace(new RegExp(`^[【\\[『「]\\s*(第\\s*(?:${NUM_TOKEN})\\s*[章节回话幕])\\s*[】\\]』」]\\s*`), "$1 ");
  return s;
}

function looksLikeTitleHead(head) {
  return head.length >= 1 && head.length <= 16 && !/[。！？，；：,!?;:]/.test(head);
}

function looksLikeBodyTail(tail) {
  return tail.length >= 2 && /[。！？!?]/.test(tail);
}

/**
 * Parse one (already trimmed, single-spaced) line as a chapter heading.
 * May also split a heading and body that sit on the same line.
 */
export function parseHeadingLine(rawText) {
  let s = stripHeadingDecorations(rawText);
  if (!s || s.length > 50000) return null;

  const sp = s.match(SPECIAL_HEADING_RE);
  if (sp) {
    const label = sp[1].trim();
    if (sp[2] && /^(?:就|还|已|是|的|了|响起|结束|开始)/.test(sp[2])) return null; // prose like "尾声响起。"
    return {
      kind: "special",
      num: null,
      unit: "",
      numText: "",
      title: s,
      body: "",
      lineText: s,
      label,
    };
  }

  const m = s.match(HEADING_LINE_RE);
  if (!m) return null;
  const num = parseNumberToken(m[1]);
  if (num == null) return null;
  const unit = m[2];
  let tail = m[3] || "";
  let hadSep = false;

  if (tail === "") {
    return { kind: "chapter", num, unit, numText: m[1], title: "", body: "", lineText: s, label: `第${num}${unit}` };
  }
  if (/^[\s:：、.．·\-—]+/.test(tail)) {
    hadSep = true;
    tail = tail.replace(/^[\s:：、.．·\-—]+/, "");
    if (!tail) return { kind: "chapter", num, unit, numText: m[1], title: "", body: "", lineText: s, label: `第${num}${unit}` };
  } else if (!hadSep) {
    // No separator: "第一章初遇" is a heading; "第一章就写完了。" or a long body is prose.
    if (/[。，；]/.test(tail)) return null;
    if (tail.length > 16) return null;
  }

  let title = "";
  let body = "";
  const rest = tail.trim();

  if (rest.length === 0) {
    // empty heading
  } else if (/^[“「『"]/.test(rest) && rest.length > 4) {
    body = rest;
  } else {
    const ws = rest.match(/^(\S{1,16})[ \t]+(.+)$/);
    if (ws && looksLikeTitleHead(ws[1]) && looksLikeBodyTail(ws[2])) {
      title = ws[1];
      body = ws[2].trim();
    } else if (rest.length > 38) {
      if (ws && looksLikeTitleHead(ws[1])) {
        title = ws[1];
        body = ws[2].trim();
      } else {
        const pi = rest.indexOf("。");
        if (pi >= 1 && pi <= 12 && rest.length - pi - 1 >= 20) {
          title = rest.slice(0, pi);
          body = rest.slice(pi + 1).trim();
        } else {
          title = "";
          body = rest;
        }
      }
    } else if (/[。；]/.test(rest) || (rest.length >= 10 && /[，]/.test(rest))) {
      title = "";
      body = rest;
    } else {
      title = rest;
    }
  }

  return {
    kind: "chapter",
    num,
    unit,
    numText: m[1],
    title: title.trim(),
    body: body.trim(),
    lineText: s,
    label: `第${num}${unit}`,
  };
}

/* =========================== inline merged headings =========================== */

/**
 * Split glued chapters ("…正文。第12章 标题 正文…" on one line).
 * Runs in O(line length): quote balance is tracked incrementally across markers and
 * suffix checks never copy the tail of the line.
 */
function splitInlineHeadings(lines, report) {
  const blank = { text: "", indent: false, blank: true };
  const out = [];
  let lastNum = null;
  const STOP_WORDS_RE = /^(?:讲|写|说|里|中|的|就|还|已|是|开头|结尾|内容|标题|描述|主角|情节|设定|一共|总共|开始|结束|完结|发布|更新)/;
  const SEP_RE = /[\s:：、.．·\-—]/;
  const PREV_OK_RE = /[。！？!?…”」』】]/;

  for (const line of lines) {
    if (line.blank) { out.push(line); continue; }
    const text = line.text;
    if (text.indexOf("第") === -1) { out.push(line); continue; }

    const markers = [];
    CHAPTER_MARKER_RE.lastIndex = 0;
    let mm;
    while ((mm = CHAPTER_MARKER_RE.exec(text))) {
      markers.push({ index: mm.index, end: mm.index + mm[0].length, num: parseNumberToken(mm[1]), raw: mm[0] });
    }
    const startHeading = parseHeadingLine(text);
    if (startHeading && startHeading.kind === "chapter") lastNum = startHeading.num;
    if (!markers.length) { out.push(line); continue; }

    // Last non-whitespace index of the line (for suffix length checks without slicing).
    let lastNonWs = text.length - 1;
    while (lastNonWs >= 0 && isSpaceCode(text.charCodeAt(lastNonWs))) lastNonWs--;

    const cuts = [];
    let prev = lastNum;
    let qScan = 0, qL = 0, qR = 0, jL = 0, jR = 0, qAscii = 0;
    for (const marker of markers) {
      if (marker.index === 0) continue;
      // Accumulate quote counts over text[0, marker.index) (markers are ascending).
      for (; qScan < marker.index; qScan++) {
        const qc = text.charCodeAt(qScan);
        if (qc === 0x201c) qL++; else if (qc === 0x201d) qR++;
        else if (qc === 0x300c) jL++; else if (qc === 0x300d) jR++;
        else if (qc === 34) qAscii++;
      }
      if (qL > qR || jL > jR || (qAscii & 1)) continue; // inside an open quote → probably prose
      let j = marker.index - 1;
      while (j >= 0 && text.charCodeAt(j) === 32) j--;
      const prevChar = j >= 0 ? text[j] : "";
      if (!prevChar || !PREV_OK_RE.test(prevChar)) continue;
      if (prev == null || marker.num == null) continue;
      if (!(marker.num >= prev && marker.num <= prev + 3)) continue;
      let a = marker.end;
      while (a <= lastNonWs && isSpaceCode(text.charCodeAt(a))) a++;
      const afterLen = lastNonWs >= a ? lastNonWs + 1 - a : 0;
      if (afterLen < 12) continue;
      if (!SEP_RE.test(text[a])) {
        if (STOP_WORDS_RE.test(text.slice(a, a + 16))) continue;
      }
      cuts.push(marker);
      prev = marker.num;
    }
    if (!cuts.length) { out.push(line); continue; }

    let from = 0;
    for (const cut of cuts) {
      const seg = text.slice(from, cut.index).trim();
      if (seg) out.push({ text: seg, indent: false, blank: false });
      out.push(blank);
      report.fix("inline_heading", "拆开黏连章节", `“${finalizeText(text.slice(Math.max(0, cut.index - 8), cut.index), 16)}${finalizeText(text.slice(cut.index, cut.index + 14), 16)}…” 处拆为新章`, 1);
      lastNum = cut.num;
      from = cut.index;
    }
    const tail = text.slice(from).trim();
    if (tail) out.push({ text: tail, indent: false, blank: false });
    out.push(blank);
  }
  return out;
}

/* ============================== paragraph build ============================== */

function joinSoft(a, b) {
  if (!a) return b;
  if (!b) return a;
  const aLatin = /[A-Za-z0-9]$/.test(a);
  const bLatin = /^[A-Za-z0-9]/.test(b);
  return aLatin && bLatin ? `${a} ${b}` : `${a}${b}`;
}

/** Normalize punctuation, quotes, full-width characters and stray spacing inside one paragraph. */
export function polishParagraph(input) {
  let t = String(input || "");
  t = t.replace(/\t/g, " ").replace(/\u3000/g, " ").replace(/ {2,}/g, " ").trim();

  let prev;
  do {
    prev = t;
    t = t.replace(/([\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g, "$1");
  } while (t !== prev);

  t = t
    .replace(/\s+([，。！？；：、）》」』”’])/g, "$1")
    .replace(/([（《「『“‘])\s+/g, "$1")
    .replace(/([，。！？；：、])\s+(?=[\u3400-\u9fff“「『（])/g, "$1")
    .replace(/([\u3400-\u9fff])\s+(?=[“「『（])/g, "$1")
    .replace(/([”’」』）])\s+(?=[\u3400-\u9fff“「『（])/g, "$1");

  t = t.replace(/[０-９Ａ-Ｚａ-ｚ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  t = t.replace(/．/g, ".");

  t = t.replace(/\.{3,}|…{2,}|。{3,}/g, "……");
  t = t
    .replace(/([\u3400-\u9fff])\s*(?:…{2,}|……)/g, "$1……")
    .replace(/(?:…{2,}|……)\s+(?=[\u3400-\u9fff“「『（”])/g, "……");

  // ASCII sentence punctuation in Chinese context → full-width.
  t = t.replace(/([\u3400-\u9fff”’」』）])\s*,\s*(?=[\u3400-\u9fff“「『（"])/g, "$1，");
  t = t.replace(/([\u3400-\u9fff”’」』）])\s*,\s*$/g, "$1，");
  t = t.replace(/([\u3400-\u9fff”’」』）])\s*;\s*(?=[\u3400-\u9fff“「『（"])/g, "$1；");
  t = t.replace(/([\u3400-\u9fff”’」』）])\s*;\s*$/g, "$1；");
  t = t.replace(/([\u3400-\u9fff”’」』）])\s*:\s*(?=[\u3400-\u9fff“「『（"])/g, "$1：");
  t = t.replace(/([\u3400-\u9fff”’」』）])\s*:\s*$/g, "$1：");
  t = t.replace(/([\u3400-\u9fff”’」』）])\s*\?\s*(?=[\u3400-\u9fff“「『（"]|$)/g, "$1？");
  t = t.replace(/([\u3400-\u9fff”’」』）])\s*!\s*(?=[\u3400-\u9fff“「『（"]|$)/g, "$1！");
  t = t.replace(/([\u3400-\u9fff”’」』）])\s*\.\s*(?=[\u3400-\u9fff“「『（"]|$)/g, "$1。");

  // Half-width parentheses that wrap Chinese text → full-width.
  t = t.replace(/\(([^()\n]*[\u3400-\u9fff][^()\n]*)\)/g, "（$1）");

  // Pair straight double quotes (only complete pairs; unmatched marks are left alone).
  t = t.replace(/"([^"\n]+)"/g, "“$1”");

  // Tidy spaces introduced by joining.
  t = t
    .replace(/\s+([，。！？；：、）》」』”’])/g, "$1")
    .replace(/([（《「『“‘])\s+/g, "$1")
    .replace(/ {2,}/g, " ")
    .trim();
  return t;
}

function formatParagraphs(lines, format, report = null) {
  const joinWrapped = format !== "docx" && format !== "epub";
  const paragraphs = [];
  let block = "";
  let pendingBlank = true;

  const flush = () => {
    if (block) {
      paragraphs.push(block);
      block = "";
    }
  };

  for (const line of lines) {
    if (!line || line.blank) {
      if (block) flush();
      pendingBlank = true;
      continue;
    }
    const s = line.text.trim();
    if (!s) continue;
    if (!block) {
      block = s;
      pendingBlank = false;
      continue;
    }
    if (!joinWrapped) {
      flush();
      block = s;
      pendingBlank = false;
      continue;
    }
    const startsNew = pendingBlank || line.indent || SENTENCE_FINAL_RE.test(block);
    if (startsNew) {
      flush();
      block = s;
    } else {
      block = joinSoft(block, s);
    }
    pendingBlank = false;
  }
  flush();

  const result = [];
  for (const p of paragraphs) {
    const polished = polishParagraph(p);
    if (!polished) continue;
    if (report && polished !== p) {
      report.fix("style", "规范标点、空格、引号与全半角", `“${finalizeText(p, 36)}” → “${finalizeText(polished, 36)}”`, 1);
    }
    result.push(polished);
  }
  return result;
}

/* ============================ chapter construction ============================ */

function splitByEndMarkers(body, report) {
  // Single pass: cumulative char counts at each marker boundary (avoids O(n²) re-counting).
  const matches = body.match(END_MARKER_RE);
  if (!matches || !matches.length) return [body];
  const total = countChars(body);
  const cuts = [];
  let prevEnd = 0;
  let cum = 0;
  let lastCut = 0;
  let cumAtLastCut = 0;
  for (const m of body.matchAll(END_MARKER_RE)) {
    const end = m.index + m[0].length;
    cum += countRange(body, prevEnd, end);
    prevEnd = end;
    const beforeChars = cum - cumAtLastCut;
    const afterChars = total - cum;
    if (beforeChars < 150) continue;
    if (afterChars < 450) continue;
    cuts.push(end);
    lastCut = end;
    cumAtLastCut = cum;
  }
  if (!cuts.length) return [body];
  const parts = [];
  let from = 0;
  for (const cut of cuts) {
    parts.push(body.slice(from, cut).trim());
    from = cut;
    report.fix("end_marker_split", "按“本章完 / 未完待续”拆开连章", "“本章完”后仍有大段正文，已另起一章（暂名“续章”）", 1);
  }
  const tail = body.slice(from).trim();
  if (tail) parts.push(tail);
  return parts.filter(Boolean);
}

function buildChapterRecord(group, format, report) {
  const h = group.heading;
  let lines = group.bodyLines.slice();

  // If the heading line also carried body text, put it before the remaining lines.
  let firstNonBlank = 0;
  while (firstNonBlank < lines.length && lines[firstNonBlank].blank) firstNonBlank++;
  if (h.body) {
    lines.splice(firstNonBlank, 0, { text: h.body, indent: false, blank: false });
  }

  // Drop a repeated heading at the very start of the body.
  firstNonBlank = 0;
  while (firstNonBlank < lines.length && lines[firstNonBlank].blank) firstNonBlank++;
  if (firstNonBlank < lines.length) {
    const first = lines[firstNonBlank];
    const sameText = first.text.replace(/\s+/g, "") === h.lineText.replace(/\s+/g, "");
    let sameHeading = false;
    if (!sameText) {
      const d = parseHeadingLine(first.text);
      if (d && h.kind === "chapter" && d.kind === "chapter" && d.num === h.num && d.unit === h.unit &&
          d.title.replace(/\s+/g, "") === h.title.replace(/\s+/g, "") && !d.body) sameHeading = true;
      if (d && h.kind === "special" && d.kind === "special" && d.title.replace(/\s+/g, "") === h.title.replace(/\s+/g, "")) sameHeading = true;
    }
    if (sameText || sameHeading) {
      lines.splice(firstNonBlank, 1);
      report.fix("duplicate_heading", "删除正文开头重复的章节标题", `“${finalizeText(first.text, 32)}” 重复出现，已去掉一行`, 1);
    }
  }

  const paragraphs = formatParagraphs(lines, format, report);
  if (!paragraphs.length) {
    report.fix("empty_chapter", "移除没有正文的空章节", `“${finalizeText(h.lineText, 36)}” 没有正文，已跳过`, 1);
    return [];
  }

  const body = paragraphs.join("\n");
  const parts = splitByEndMarkers(body, report);
  const baseTitle = h.kind === "special" ? h.title : h.title;
  const records = [];
  parts.forEach((partBody, i) => {
    const partParagraphs = i === 0 && parts.length === 1 ? paragraphs : partBody.split("\n").filter(Boolean);
    const heading = i === 0 ? h : { kind: "special", num: null, unit: "", numText: "", title: "续章", body: "", lineText: "续章", label: "续章" };
    records.push({
      heading,
      baseTitle: i === 0 ? baseTitle : "续章",
      paragraphs: partParagraphs,
      ownParagraphs: partParagraphs,
      prefixParas: [],
      suffixParas: [],
      body: partBody,
      charCount: countChars(partBody),
      sourceLabel: i === 0 ? sourceLabelOf(h) : "续章（拆自“" + finalizeText(sourceLabelOf(h), 20) + "”）",
      mergedFrom: [],
    });
  });
  return records;
}

function sameHeading(a, b) {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "special") return a.title.replace(/\s+/g, "") === b.title.replace(/\s+/g, "");
  return a.num === b.num && a.unit === b.unit && a.title.replace(/\s+/g, "") === b.title.replace(/\s+/g, "") && !a.body && !b.body;
}

function sourceLabelOf(h) {
  if (!h) return "未命名章节";
  if (h.kind === "special") return h.title;
  return `第${h.num}${h.unit}${h.title ? " " + h.title : ""}`;
}

function buildChapterFromParagraphs(paragraphs, baseTitle, sourceLabel, heading = null) {
  const body = paragraphs.join("\n");
  return {
    heading: heading || { kind: "special", title: baseTitle, lineText: baseTitle },
    baseTitle,
    paragraphs,
    ownParagraphs: paragraphs,
    prefixParas: [],
    suffixParas: [],
    body,
    charCount: countChars(body),
    sourceLabel: sourceLabel || baseTitle,
    mergedFrom: [],
  };
}

/** Chunk paragraphs into parts of roughly `softMax` chars, keeping each part >= minChars where possible. */
function chunkParagraphs(paragraphs, softMax, minChars = LIMITS.MIN_CHARS) {
  const units = [];
  for (const p of paragraphs) {
    if (countChars(p) > softMax) units.push(...splitOversizedParagraph(p, softMax));
    else units.push(p);
  }
  const parts = [];
  let cur = [];
  let curChars = 0;
  for (const p of units) {
    const c = countChars(p);
    if (cur.length && curChars + c > softMax) {
      parts.push(cur);
      cur = [];
      curChars = 0;
    }
    cur.push(p);
    curChars += c;
  }
  if (cur.length) parts.push(cur);

  // Avoid a tiny tail: borrow trailing paragraphs from the previous part.
  if (parts.length > 1) {
    const last = parts[parts.length - 1];
    let lastChars = last.reduce((n, p) => n + countChars(p), 0);
    const prev = parts[parts.length - 2];
    while (lastChars < minChars && prev.length > 1) {
      const moved = prev.pop();
      last.unshift(moved);
      lastChars += countChars(moved);
      if (lastChars >= minChars) break;
    }
  }
  return parts;
}

function splitOversizedParagraph(p, softMax) {
  // Single forward scan (no repeated slicing / re-counting of the remainder).
  const chunks = [];
  let start = 0;
  let chars = 0;
  for (let i = 0; i < p.length; i++) {
    const c = p.charCodeAt(i);
    const idx = i;
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < p.length) { chars++; i++; }
    else if (c >= 0xdc00 && c <= 0xdfff) { chars++; }
    else if (!isSpaceCode(c)) { chars++; }
    const ch = p[idx];
    if (chars >= softMax - 100 && (ch === "。" || ch === "！" || ch === "？" || ch === "…")) {
      chunks.push(p.slice(start, idx + 1).trim());
      start = idx + 1;
      chars = 0;
      continue;
    }
    if (chars >= softMax) {
      chunks.push(p.slice(start, idx + 1).trim());
      start = idx + 1;
      chars = 0;
    }
  }
  const rest = p.slice(start).trim();
  if (rest) chunks.push(rest);
  return chunks.filter(Boolean);
}

function rebuildChapterBody(ch) {
  ch.paragraphs = [...(ch.prefixParas || []), ...(ch.ownParagraphs || []), ...(ch.suffixParas || [])];
  ch.body = ch.paragraphs.join("\n");
  ch.charCount = countChars(ch.body);
}

function mergeMarker(ch) {
  return `【并入·${(ch.sourceLabel || ch.baseTitle || "短章").replace(/\s+/g, "｜")}】`;
}
/** Absorbed block of a chapter: earlier absorbed prefix, its marker, its own text, suffix. */
function absorbedBlock(ch, marker) {
  return [...(ch.prefixParas || []), marker, ...(ch.ownParagraphs || ch.paragraphs || []), ...(ch.suffixParas || [])];
}

function applyMergeShort(chapters, report) {
  // Linear-time simulation of "repeatedly merge the first short chapter into the next one".
  // `cur` is the running chapter that has already absorbed preceding short chapters; it is
  // merged into the next chapter, and only stops absorbing once the combined size reaches 1000.
  const MIN = LIMITS.MIN_CHARS;
  const out = [];
  let cur = null;
  for (const ch of chapters) {
    if (!cur) {
      if (ch.charCount < MIN) cur = ch;
      else out.push(ch);
      continue;
    }
    // Merge `cur` (first short chapter) into `ch` (the next chapter) as its prefix.
    ch.prefixParas = [...(cur.prefixParas || []), mergeMarker(cur), ...(cur.ownParagraphs || cur.paragraphs || []), ...(cur.suffixParas || []), ...(ch.prefixParas || [])];
    ch.mergedFrom = [...(cur.mergedFrom || []), cur.sourceLabel, ...(ch.mergedFrom || [])];
    report.fix("short_merge", "合并不足 1000 字的短章", `“${cur.sourceLabel}”（${cur.charCount} 字）太短，已并入“${ch.sourceLabel}”，原位置保留【并入：原标题】作分隔`, 1);
    rebuildChapterBody(ch);
    if (ch.charCount < MIN) cur = ch;
    else { out.push(ch); cur = null; }
  }

  if (cur) {
    if (!out.length) {
      out.push(cur); // every chapter is short: one combined chapter, same as the original loop
    } else {
      const prev = out[out.length - 1];
      prev.suffixParas = [...(prev.suffixParas || []), ...(cur.prefixParas || []), mergeMarker(cur), ...(cur.ownParagraphs || cur.paragraphs || []), ...(cur.suffixParas || [])];
      prev.mergedFrom = [...(prev.mergedFrom || []), cur.sourceLabel];
      rebuildChapterBody(prev);
      report.fix("short_merge", "合并不足 1000 字的短章", `末尾短章“${cur.sourceLabel}”（${cur.charCount} 字）已并入上一章，原位置保留【并入：原标题】作分隔`, 1);
    }
  }
  return out;
}

function partLabel(n, i) {
  if (n === 2) return i === 0 ? "上" : "下";
  if (n === 3) return ["上", "中", "下"][i];
  const nums = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
  return nums[i] || String(i + 1);
}

function applySplitLong(chapters, report) {
  const out = [];
  for (const ch of chapters) {
    if (ch.charCount <= LIMITS.MAX_CHARS) { out.push(ch); continue; }
    const parts = chunkParagraphs(ch.paragraphs, LIMITS.LONG_SPLIT_SOFT_MAX, LIMITS.MIN_CHARS);
    const n = parts.length;
    parts.forEach((ps, i) => {
      const extra = `（${partLabel(n, i)}）`;
      const copy = {
        ...ch,
        paragraphs: ps,
        ownParagraphs: ps,
        prefixParas: [],
        suffixParas: [],
        body: ps.join("\n"),
        charCount: countChars(ps.join("\n")),
        extra,
        baseTitle: ch.baseTitle,
        sourceLabel: i === 0 ? ch.sourceLabel : `${ch.sourceLabel}（续 ${i + 1}/${n}）`,
        splitPart: i + 1,
      };
      out.push(copy);
    });
    report.fix("long_split", "拆分超过 5 万字的超长章节", `“${ch.sourceLabel}”共 ${ch.charCount} 字，超过平台单章 5 万字上限，已拆为 ${n} 章`, 1);
  }
  return out;
}

function sanitizeSuffix(s) {
  let t = String(s || "")
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  t = t.replace(/^第\s*(?:\d+|[零〇○一二两三四五六七八九十百千万]+)\s*[章节回话幕]\s*[:：、.．·\-—]*\s*/, "");
  t = t.replace(/^[\s:：、.．·\-—]+/, "").replace(/[\s:：、.．·\-—]+$/, "");
  return t;
}

function finalizeChapters(chapters, startNumber, report) {
  const used = new Set();
  let titleFixed = 0;
  const final = chapters.map((ch, idx) => {
    const number = startNumber + idx;
    const prefix = `第${number}章`;
    const extra = ch.extra || "";
    let rawBase = sanitizeSuffix(ch.baseTitle);
    if (!rawBase) rawBase = "未命名章节";
    let fullSuffix = rawBase + extra;
    const maxSuffix = Math.max(2, LIMITS.MAX_TITLE - prefix.length - 1);
    const chars = [...fullSuffix];
    let wasFixed = false;
    if (!ch.baseTitle || sanitizeSuffix(ch.baseTitle).length === 0) wasFixed = true;
    if (chars.length > maxSuffix) {
      fullSuffix = chars.slice(0, Math.max(1, maxSuffix - 1)).join("") + "…";
      wasFixed = true;
    }
    if ([...fullSuffix].length < 2) {
      fullSuffix = fullSuffix + "篇";
      wasFixed = true;
    }
    if (wasFixed) {
      titleFixed++;
      report.fix("title_fix", "修正为空、过短或过长的章节标题", `原标题“${finalizeText(ch.sourceLabel, 30)}” → 新标题“${prefix} ${fullSuffix}”`, 1);
    }
    const title = `${prefix} ${fullSuffix}`;
    if (used.has(title)) titleFixed++; // numbering makes this unreachable, kept for safety
    used.add(title);
    const item = {
      id: `chapter_${idx + 1}`,
      index: idx,
      number,
      prefix,
      suffix: fullSuffix,
      baseTitle: ch.baseTitle,
      title,
      body: ch.body,
      paragraphs: ch.paragraphs,
      charCount: ch.charCount,
      sourceLabel: ch.sourceLabel,
      mergedFrom: ch.mergedFrom || [],
      splitPart: ch.splitPart || null,
      warnings: [],
    };
    return item;
  });

  // Renumbering / title adjustments report.
  let changed = 0;
  for (const c of final) {
    const a = c.sourceLabel.replace(/\s+/g, "");
    const b = c.title.replace(/\s+/g, "");
    if (a !== b) {
      changed++;
      report.fix("renumber", "章节重新连续编号", `“${finalizeText(c.sourceLabel, 34)}” → “${c.title}”`, 1);
    }
  }
  void titleFixed;
  return final;
}

function median(nums) {
  if (!nums.length) return 0;
  const a = nums.slice().sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2);
}

/* ================================ main entry ================================ */

function parseExtracted(extracted, options, fileName) {
  const mergeShort = options.mergeShort !== false;
  const startNumber = Number.isInteger(options.startNumber) && options.startNumber > 0 ? options.startNumber : 1;
  const report = new RepairReport();
  const format = extracted.format || "txt";
  const originalChars = countChars(extracted.text);
  for (const w of extracted.warnings || []) report.warn(w);

  if (extracted.format === "docx") report.fix("format", "读取 DOCX 文档", "直接解析 Word 正文，忽略页眉页脚", 1);
  if (extracted.format === "epub") report.fix("format", "读取 EPUB 文档", "按书籍阅读顺序提取正文", 1);
  if (extracted.encoding && !/^UTF-8$/.test(extracted.encoding)) {
    report.fix("encoding", "自动识别文字编码", `识别为 ${extracted.encoding}，已正确解码`, 1);
  }

  if (!extracted.text || !extracted.text.trim()) {
    throw new ParseError("文档里没有可读取的文字。若是扫描版或纯图片文档，本工具无法识别图片文字。", "EMPTY");
  }
  if (originalChars > LIMITS.MAX_TEXT_CHARS) {
    throw new ParseError(`文稿约 ${Math.round(originalChars / 10000)} 万字，超过单次处理上限 ${LIMITS.MAX_TEXT_CHARS / 10000} 万字。请拆分成几个文件后分别导入。`, "TOO_LARGE");
  }

  let lines = preCleanLines(extracted.text, format, report);
  lines = stripLeadingMetadata(lines, extracted.title, report);
  lines = splitInlineHeadings(lines, report);

  const preLines = [];
  let cur = null;
  const groups = [];
  for (const line of lines) {
    if (line.blank) {
      (cur ? cur.bodyLines : preLines).push(line);
      continue;
    }
    const h = parseHeadingLine(line.text);
    if (h) {
      // Same heading repeated immediately (often with markdown emphasis) → keep one.
      if (cur && cur.bodyLines.every((l) => l.blank) && sameHeading(cur.heading, h)) {
        report.fix("duplicate_heading", "删除重复的章节标题", `“${finalizeText(line.text, 32)}” 连续出现两次，已去掉一行`, 1);
        continue;
      }
      if (cur) groups.push(cur);
      cur = { heading: h, bodyLines: [] };
      continue;
    }
    (cur ? cur.bodyLines : preLines).push(line);
  }
  if (cur) groups.push(cur);

  let rawChapters = [];

  // No headings at all → chunk the whole text into ~3600-char chapters.
  if (!groups.length) {
    const paragraphs = formatParagraphs(preLines, format, report);
    if (!paragraphs.length) throw new ParseError("文档里没有可用的正文内容。", "EMPTY");
    const parts = chunkParagraphs(paragraphs, LIMITS.FALLBACK_CHUNK, LIMITS.MIN_CHARS);
    const raw = parts.map((ps, i) => {
      const base = parts.length === 1 ? "正文" : `正文（${partLabel(parts.length, i)}）`;
      return buildChapterFromParagraphs(ps, base, base);
    });
    rawChapters = raw;
    report.fix("fallback_chunk", "未检测到章节标题，自动按约 3600 字分章", `全文未发现“第X章”等标题，已按段落切为 ${raw.length} 章`, 1);
  }

  if (groups.length) {
    for (const g of groups) rawChapters.push(...buildChapterRecord(g, format, report));

    // Preamble before the first heading: keep as “序章” if it has real prose.
    const preParas = formatParagraphs(preLines, format, report);
    if (preParas.length) {
      rawChapters.unshift(buildChapterFromParagraphs(preParas, "序章", "卷首内容（序章）"));
      report.fix("preamble", "保留卷首内容", "第一个章节标题之前还有正文，已保留为“序章”并编为第一章", 1);
    }
    if (!rawChapters.length) throw new ParseError("检测到章节标题，但标题下都没有正文内容。", "EMPTY");
  }

  // Drop exact duplicate chapters (same body, >= 200 chars).
  const seenBodies = new Map();
  const deduped = [];
  for (const ch of rawChapters) {
    const key = ch.body.replace(/\s+/g, "");
    if (ch.charCount >= 200 && seenBodies.has(key)) {
      report.fix("duplicate_chapter", "删除完全重复的章节", `“${ch.sourceLabel}”与“${seenBodies.get(key).sourceLabel}”正文完全相同，已删除重复的一份`, 1);
      continue;
    }
    if (!seenBodies.has(key)) seenBodies.set(key, ch);
    deduped.push(ch);
  }

  const chaptersBeforeRules = deduped.length;
  let processed = deduped;
  if (mergeShort) processed = applyMergeShort(processed, report);
  processed = applySplitLong(processed, report);

  const chapters = finalizeChapters(processed, startNumber, report);

  // Warnings that need the final numbering.
  const sizes = chapters.map((c) => c.charCount);
  const med = median(sizes);
  for (const c of chapters) {
    if (c.charCount < LIMITS.MIN_CHARS) {
      c.warnings.push(`仅 ${c.charCount} 字，低于番茄单章 1000 字下限：只能存草稿，发布前需合并或补写。`);
      report.warn(`${c.title}：仅 ${c.charCount} 字，低于 1000 字下限。`);
    }
    if (c.charCount > Math.max(med * 2.4, 12000) && c.charCount > 8000) {
      c.warnings.push(`篇幅 ${c.charCount} 字，明显高于全书中位数（${med} 字），可能有未标标题的连章，建议展开预览检查。`);
      report.warn(`${c.title}：${c.charCount} 字，明显高于全书中位数（${med} 字），请检查是否还有连章。`);
    }
  }

  const finalChars = chapters.reduce((n, c) => n + c.charCount, 0);
  const finalReport = report.toJSON();
  const stats = {
    originalChars,
    finalChars,
    recognizedHeadings: groups.length,
    chaptersBeforeRules,
    chaptersAfterRules: chapters.length,
    shortChapters: chapters.filter((c) => c.charCount < LIMITS.MIN_CHARS).length,
    longChapters: chapters.filter((c) => c.charCount > LIMITS.MAX_CHARS).length,
    mergedShort: finalReport.fixes.find((f) => f.type === "short_merge")?.count || 0,
    splitLong: finalReport.fixes.find((f) => f.type === "long_split")?.count || 0,
  };

  return {
    fileName,
    docTitle: extracted.title || fileName.replace(/\.[^.]+$/, ""),
    format,
    encoding: extracted.encoding || "",
    options: { mergeShort, startNumber },
    chapters,
    report: finalReport,
    stats,
    createdAt: Date.now(),
  };
}

export class ParseError extends Error {
  constructor(message, code = "PARSE_ERROR") {
    super(message);
    this.name = "ParseError";
    this.code = code;
  }
}

/**
 * Parse a File/Blob-like object (or {name, bytes} for tests).
 * @param {{name:string, arrayBuffer?:Function, bytes?:Uint8Array}} file
 * @param {{mergeShort?:boolean, startNumber?:number}} options
 */
export async function parseDocument(file, options = {}) {
  const name = file && file.name ? file.name : "未命名文稿.txt";
  let bytes;
  if (file instanceof Uint8Array) bytes = file;
  else if (file && file.bytes instanceof Uint8Array) bytes = file.bytes;
  else if (file && typeof file.arrayBuffer === "function") bytes = new Uint8Array(await file.arrayBuffer());
  else if (file instanceof ArrayBuffer) bytes = new Uint8Array(file);
  else throw new ParseError("无法读取这个文件，请重新选择。", "READ_ERROR");

  const extracted = await extractDocument(name, bytes);
  return parseExtracted(extracted, options, name);
}

/** Test helper: parse plain text directly. */
export async function parseText(text, options = {}) {
  const name = options.fileName || "测试文稿.txt";
  const bytes = new TextEncoder().encode(text);
  const extracted = await extractDocument(name, bytes);
  return parseExtracted(extracted, options, name);
}

export { RepairReport, formatParagraphs, parseExtracted };
