// Document extraction: TXT / Markdown / DOCX / EPUB → raw text.
// No external dependencies. DOCX and EPUB are parsed directly from their ZIP containers.

import { openZip, ZipError } from "./zip.js";

export class ExtractError extends Error {
  constructor(message, code = "EXTRACT_ERROR") {
    super(message);
    this.name = "ExtractError";
    this.code = code;
  }
}

const CJK_RE = /[\u3400-\u9fff]/;

/* ----------------------------- text decoding ----------------------------- */

function countNuls(bytes) {
  const n = Math.min(bytes.length, 4096);
  let even = 0, odd = 0;
  for (let i = 0; i < n; i++) if (bytes[i] === 0) (i % 2 ? odd++ : even++);
  return { even, odd, n };
}

/** Decode a text file, preferring BOM / strict UTF-8, then GB18030, then Big5. */
export function decodeText(bytes) {
  if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: new TextDecoder("utf-8").decode(bytes.subarray(3)), encoding: "UTF-8（带 BOM）" };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder("utf-16le").decode(bytes.subarray(2)), encoding: "UTF-16 LE" };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: new TextDecoder("utf-16be").decode(bytes.subarray(2)), encoding: "UTF-16 BE" };
  }

  const { even, odd, n } = countNuls(bytes);
  if (n > 64 && (even / n > 0.2 || odd / n > 0.2)) {
    const enc = even > odd ? "utf-16le" : "utf-16be";
    try {
      const text = new TextDecoder(enc, { fatal: true }).decode(bytes);
      if (text.replace(/\u0000/g, "").length > 0) {
        return { text, encoding: enc === "utf-16le" ? "UTF-16 LE" : "UTF-16 BE" };
      }
    } catch (_) { /* fall through */ }
  }

  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), encoding: "UTF-8" };
  } catch (_) { /* not UTF-8 */ }

  for (const [enc, label] of [["gb18030", "GB18030 / GBK"], ["big5", "Big5"]]) {
    try {
      return { text: new TextDecoder(enc, { fatal: true }).decode(bytes), encoding: label };
    } catch (_) { /* try next */ }
  }
  return { text: new TextDecoder("utf-8").decode(bytes), encoding: "UTF-8（强制解码，可能有乱码）" };
}

/* ----------------------------- XML / HTML utils ----------------------------- */

const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ",
  ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", mdash: "—", ndash: "–", hellip: "…",
  middot: "·", bull: "•", copy: "©", reg: "®", trade: "™", times: "×", divide: "÷",
};

export function decodeEntities(s) {
  return String(s || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (m, body) => {
    try {
      if (body[0] === "#") {
        const cp = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
        if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) return String.fromCodePoint(cp);
        return m;
      }
      const v = NAMED_ENTITIES[body.toLowerCase()];
      return v !== undefined ? v : m;
    } catch (_) {
      return m;
    }
  });
}

function parseAttrs(tag) {
  const attrs = {};
  const re = /([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let m;
  while ((m = re.exec(tag))) attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  return attrs;
}

function basenameNoExt(name) {
  const base = String(name || "").replace(/\\/g, "/").split("/").pop() || "";
  return base.replace(/\.[^.]+$/, "");
}

function isCjkText(s) {
  return CJK_RE.test(s || "");
}

/* --------------------------------- DOCX --------------------------------- */

/** Convert WordprocessingML body XML to plain text, preserving paragraphs. */
export function docxXmlToText(xml) {
  const lines = [];
  let buf = "";
  let inParagraph = false;
  const tokenRe = /<w:p(?:\s[^>]*)?\/>|<w:p(?:\s[^>]*)?>|<\/w:p>|<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:(?:br|cr)(?:\s[^>]*)?\/>|<w:noBreakHyphen\s*\/>/g;
  let m;
  const flush = () => {
    lines.push(buf.replace(/[ \t]+$/g, ""));
    buf = "";
  };
  while ((m = tokenRe.exec(xml))) {
    const tok = m[0];
    if (tok.startsWith("<w:t")) {
      buf += decodeEntities(m[1] || "");
    } else if (tok.startsWith("<w:tab")) {
      buf += "\t";
    } else if (tok.startsWith("<w:br") || tok.startsWith("<w:cr")) {
      buf += "\n";
    } else if (tok.startsWith("<w:noBreakHyphen")) {
      buf += "-";
    } else if (/^<w:p(?:\s[^>]*)?\/>$/.test(tok)) {
      lines.push("");
    } else if (tok.startsWith("</w:p>")) {
      flush();
      inParagraph = false;
    } else if (tok.startsWith("<w:p")) {
      if (inParagraph) flush();
      inParagraph = true;
      buf = "";
    }
  }
  if (inParagraph || buf) flush();
  return lines.join("\n");
}

async function extractDocx(bytes, baseName) {
  let zip;
  try {
    zip = openZip(bytes);
  } catch (e) {
    throw new ExtractError(e instanceof ZipError ? `DOCX 解析失败：${e.message}` : "DOCX 解析失败");
  }
  if (!zip.has("word/document.xml")) {
    throw new ExtractError("这个 DOCX 缺少正文（word/document.xml），文件可能已损坏", "BAD_DOCX");
  }
  const xml = await zip.text("word/document.xml");
  const text = docxXmlToText(xml);
  const warnings = [];
  const media = [...zip.entries.keys()].filter((k) => k.startsWith("word/media/")).length;
  if (media > 0 && text.replace(/\s/g, "").length < 300) {
    warnings.push(`文档内有 ${media} 个图片/图形对象，文字层内容很少。本工具不做 OCR，图片里的文字不会被识别。`);
  }
  let title = baseName;
  if (zip.has("docProps/core.xml")) {
    try {
      const core = await zip.text("docProps/core.xml");
      const m = core.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i);
      if (m && decodeEntities(m[1]).trim()) title = decodeEntities(m[1]).trim();
    } catch (_) { /* optional */ }
  }
  return { format: "docx", text, encoding: "DOCX（OOXML）", title, warnings };
}

/* --------------------------------- EPUB --------------------------------- */

function resolveZipPath(baseDir, href) {
  let h = String(href || "").split("#")[0].split("?")[0];
  if (!h) return "";
  const parts = (baseDir ? baseDir.split("/") : []).concat(h.split("/"));
  const out = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

export function htmlToText(html) {
  let s = String(html || "");
  s = s.replace(/<!--[\s\S]*?-->/g, "");
  s = s.replace(/<(script|style|head|svg|math)[\s\S]*?<\/\1>/gi, "");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/?(p|div|section|article|h[1-6]|li|ul|ol|blockquote|tr|table|pre|hr)(?:\s[^>]*)?>/gi, "\n");
  s = s.replace(/<[^>]+>/g, "");
  s = decodeEntities(s);
  return s.replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

async function extractEpub(bytes, baseName) {
  let zip;
  try {
    zip = openZip(bytes);
  } catch (e) {
    throw new ExtractError(e instanceof ZipError ? `EPUB 解析失败：${e.message}` : "EPUB 解析失败");
  }
  if (zip.has("META-INF/encryption.xml")) {
    throw new ExtractError("这个 EPUB 带有加密信息（可能是 DRM 版权保护），无法读取正文。请使用无 DRM 的稿件。", "DRM");
  }
  if (!zip.has("META-INF/container.xml")) throw new ExtractError("EPUB 缺少 META-INF/container.xml，文件可能已损坏", "BAD_EPUB");
  const container = await zip.text("META-INF/container.xml");
  const rootM = container.match(/<rootfile\b[^>]*full-path\s*=\s*["']([^"']+)["']/i);
  if (!rootM) throw new ExtractError("EPUB 中找不到内容清单（OPF）", "BAD_EPUB");
  const opfPath = resolveZipPath("", rootM[1]);
  const opfRaw = await zip.read(opfPath);
  const opf = new TextDecoder("utf-8").decode(opfRaw);
  const opfDir = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/")) : "";

  let title = baseName;
  const titleM = opf.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i);
  if (titleM && decodeEntities(titleM[1]).trim()) title = decodeEntities(titleM[1]).trim();

  const manifest = new Map();
  const itemRe = /<item\b([^>]*?)\/?>/gi;
  let im;
  while ((im = itemRe.exec(opf))) {
    const a = parseAttrs(im[1]);
    if (!a.id || !a.href) continue;
    manifest.set(a.id, { href: a.href, mediaType: a["media-type"] || "", properties: a.properties || "" });
  }
  const spineM = opf.match(/<spine\b[^>]*>([\s\S]*?)<\/spine>/i);
  if (!spineM) throw new ExtractError("EPUB 缺少阅读顺序（spine）", "BAD_EPUB");
  const idrefs = [];
  const refRe = /<itemref\b([^>]*?)\/?>/gi;
  let rm;
  while ((rm = refRe.exec(spineM[1]))) {
    const a = parseAttrs(rm[1]);
    if (a.idref) idrefs.push(a.idref);
  }
  if (!idrefs.length) throw new ExtractError("EPUB 阅读顺序为空", "BAD_EPUB");

  const pieces = [];
  const warnings = [];
  const seen = new Set();
  for (const idref of idrefs) {
    const item = manifest.get(idref);
    if (!item) continue;
    const media = item.mediaType.toLowerCase();
    if (media && !/html|xml/.test(media)) continue;
    const candidates = [resolveZipPath(opfDir, item.href)];
    try {
      const decoded = decodeURIComponent(item.href);
      const alt = resolveZipPath(opfDir, decoded);
      if (!candidates.includes(alt)) candidates.push(alt);
    } catch (_) { /* ignore malformed URI */ }
    const path = candidates.find((c) => zip.has(c));
    if (!path) {
      warnings.push(`EPUB 缺少章节文件：${item.href}`);
      continue;
    }
    if (seen.has(path)) continue;
    seen.add(path);
    const html = new TextDecoder("utf-8").decode(await zip.read(path));
    const text = htmlToText(html);
    if (text) pieces.push(text);
  }
  if (!pieces.length) throw new ExtractError("EPUB 中没有提取到任何正文", "EMPTY_EPUB");
  return { format: "epub", text: pieces.join("\n\n"), encoding: "EPUB（XHTML）", title, warnings };
}

/* ------------------------------- entrypoint ------------------------------- */

/**
 * Extract raw text from an uploaded document.
 * @param {string} fileName
 * @param {Uint8Array|ArrayBuffer} input
 */
export async function extractDocument(fileName, input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const name = String(fileName || "未命名文档");
  const ext = (name.includes(".") ? name.split(".").pop() : "").toLowerCase();
  const baseName = basenameNoExt(name);

  if (ext === "doc") {
    throw new ExtractError("暂不支持旧版 .doc 格式，请在 Word/WPS 中另存为 .docx 后再上传。", "UNSUPPORTED");
  }
  if (ext === "pdf") {
    throw new ExtractError("暂不支持直接读取 PDF。小说正文建议上传 TXT、DOCX、EPUB 或 Markdown。", "UNSUPPORTED");
  }
  if (ext === "zip") {
    throw new ExtractError("请先解压 ZIP，再上传其中的 TXT / DOCX / EPUB 文稿。", "UNSUPPORTED");
  }
  if (ext === "docx" || ext === "docm") return extractDocx(bytes, baseName);
  if (ext === "epub") return extractEpub(bytes, baseName);
  if (["txt", "md", "markdown", "text"].includes(ext) || !ext) {
    if (bytes.length === 0) throw new ExtractError("文件是空的，没有可读取的文字。", "EMPTY");
    const { text, encoding } = decodeText(bytes);
    return {
      format: ext === "md" || ext === "markdown" ? "md" : "txt",
      text,
      encoding,
      title: baseName,
      warnings: [],
    };
  }
  // Unknown extension: sniff ZIP containers, otherwise treat as plain text.
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    try {
      const z = openZip(bytes);
      if (z.has("word/document.xml")) return extractDocx(bytes, baseName);
      if (z.has("META-INF/container.xml")) return extractEpub(bytes, baseName);
    } catch (_) { /* fall through */ }
  }
  const { text, encoding } = decodeText(bytes);
  return { format: "txt", text, encoding, title: baseName, warnings: [] };
}

export { isCjkText };
