// Minimal, dependency-free ZIP reader (stored + deflate) for DOCX / EPUB.
// Runs in browsers (DecompressionStream) and Node >= 22.

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

export class ZipError extends Error {
  constructor(message, code = "ZIP_ERROR") {
    super(message);
    this.name = "ZipError";
    this.code = code;
  }
}

function normName(name) {
  return String(name || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
}

function u16(view, off) {
  return view.getUint16(off, true);
}
function u32(view, off) {
  return view.getUint32(off, true);
}

function findEocd(view) {
  const min = Math.max(0, view.byteLength - 65557);
  for (let i = view.byteLength - 22; i >= min; i--) {
    if (u32(view, i) === EOCD_SIG) return i;
  }
  return -1;
}

async function inflateRaw(data) {
  if (typeof DecompressionStream === "undefined") {
    throw new ZipError("当前环境不支持解压（缺少 DecompressionStream）", "UNSUPPORTED");
  }
  try {
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch (e) {
    throw new ZipError("压缩数据损坏，无法解压", "BAD_DEFLATE");
  }
}

/**
 * @param {Uint8Array} bytes
 * @param {{maxEntryBytes?: number, maxTotalBytes?: number, maxEntries?: number}} opts
 */
export function openZip(bytes, opts = {}) {
  const maxEntryBytes = opts.maxEntryBytes || 48 * 1024 * 1024;
  const maxTotalBytes = opts.maxTotalBytes || 160 * 1024 * 1024;
  const maxEntries = opts.maxEntries || 5000;

  if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
  if (bytes.byteLength < 22) throw new ZipError("文件为空或不是有效的 ZIP 容器", "NOT_ZIP");

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEocd(view);
  if (eocd < 0) throw new ZipError("不是有效的 DOCX / EPUB / ZIP 文件（找不到目录）", "NOT_ZIP");

  const totalEntries = u16(view, eocd + 10);
  const cdSize = u32(view, eocd + 12);
  const cdOffset = u32(view, eocd + 16);
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ZipError("暂不支持 ZIP64 格式的大文件", "ZIP64");
  }
  if (totalEntries > maxEntries) throw new ZipError("压缩包内文件数量异常", "TOO_MANY_ENTRIES");
  if (cdOffset + cdSize > bytes.byteLength) throw new ZipError("压缩包目录越界，文件可能已损坏", "CORRUPT");

  const decoder = new TextDecoder("utf-8");
  const entries = new Map();
  let p = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (p + 46 > bytes.byteLength || u32(view, p) !== CENTRAL_SIG) {
      throw new ZipError("压缩包目录损坏", "CORRUPT");
    }
    const flags = u16(view, p + 8);
    const method = u16(view, p + 10);
    const compSize = u32(view, p + 20);
    const uncompSize = u32(view, p + 24);
    const nameLen = u16(view, p + 28);
    const extraLen = u16(view, p + 30);
    const commentLen = u16(view, p + 32);
    const localOffset = u32(view, p + 42);
    if (p + 46 + nameLen > bytes.byteLength) throw new ZipError("压缩包目录损坏", "CORRUPT");
    const name = normName(decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen)));
    p += 46 + nameLen + extraLen + commentLen;
    if (!name || name.endsWith("/")) continue;
    entries.set(name, {
      name,
      method,
      flags,
      compSize,
      uncompSize,
      localOffset,
    });
  }

  let totalRead = 0;
  const cache = new Map();

  async function read(name) {
    const key = normName(name);
    if (cache.has(key)) return cache.get(key);
    const e = entries.get(key);
    if (!e) throw new ZipError(`压缩包内缺少条目：${key}`, "MISSING_ENTRY");
    if (e.uncompSize > maxEntryBytes) throw new ZipError("文档内单个文件过大，已拒绝解析", "TOO_LARGE");
    if (totalRead + e.uncompSize > maxTotalBytes) throw new ZipError("文档解压后体积过大，已拒绝解析", "TOO_LARGE");
    if (e.flags & 0x1) throw new ZipError("文档已加密，无法读取", "ENCRYPTED");
    if (e.localOffset + 30 > bytes.byteLength || u32(view, e.localOffset) !== LOCAL_SIG) {
      throw new ZipError("压缩包文件头损坏", "CORRUPT");
    }
    const nameLen = u16(view, e.localOffset + 26);
    const extraLen = u16(view, e.localOffset + 28);
    const dataStart = e.localOffset + 30 + nameLen + extraLen;
    const dataEnd = dataStart + e.compSize;
    if (dataEnd > bytes.byteLength) throw new ZipError("压缩包数据越界", "CORRUPT");
    const raw = bytes.subarray(dataStart, dataEnd);
    let out;
    if (e.method === 0) out = raw.slice();
    else if (e.method === 8) out = await inflateRaw(raw);
    else throw new ZipError(`不支持的压缩方式（method=${e.method}）`, "UNSUPPORTED_METHOD");
    if (out.byteLength > maxEntryBytes) throw new ZipError("文档内单个文件过大，已拒绝解析", "TOO_LARGE");
    totalRead += out.byteLength;
    if (totalRead > maxTotalBytes) throw new ZipError("文档解压后体积过大，已拒绝解析", "TOO_LARGE");
    cache.set(key, out);
    return out;
  }

  async function text(name) {
    return new TextDecoder("utf-8").decode(await read(name));
  }

  return { entries, read, text, has: (n) => entries.has(normName(n)) };
}
