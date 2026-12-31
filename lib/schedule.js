// Schedule helpers shared by popup, content script and tests.

export const MIN_LEAD_MS = 45 * 60 * 1000; // platform needs >= 30 min; keep a 15 min margin
export const PACING_MIN_MS = 310 * 1000; // > 10 min window with at most 2 submissions
export const PACING_MAX_MS = 430 * 1000;

export function toYMD(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function toHM(date) {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function parseLocalDateTime(dateStr, timeStr) {
  const dm = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const tm = String(timeStr || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!dm || !tm) return null;
  const y = +dm[1], mo = +dm[2], d = +dm[3], h = +tm[1], mi = +tm[2];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  const dt = new Date(y, mo - 1, d, h, mi, 0, 0);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return dt;
}

/**
 * Assign one chapter per calendar day, starting at startDate/startTime.
 * If the first slot is too close to now, all slots roll forward by whole days.
 */
export function computeSchedule({ startDate, startTime, count, now = Date.now(), minLeadMs = MIN_LEAD_MS }) {
  if (!Number.isInteger(count) || count <= 0) throw new Error("没有需要排期的章节");
  let first = parseLocalDateTime(startDate, startTime);
  if (!first) throw new Error("起始日期或发布时间格式不正确");
  let adjusted = false;
  let guard = 0;
  while (first.getTime() < now + minLeadMs && guard++ < 800) {
    first = new Date(first.getFullYear(), first.getMonth(), first.getDate() + 1, first.getHours(), first.getMinutes(), 0, 0);
    adjusted = true;
  }
  const times = [];
  for (let i = 0; i < count; i++) {
    times.push(new Date(first.getFullYear(), first.getMonth(), first.getDate() + i, first.getHours(), first.getMinutes(), 0, 0).getTime());
  }
  return {
    times,
    adjusted,
    adjustedDate: toYMD(first),
    firstAt: times[0],
    lastAt: times[times.length - 1],
  };
}

export function formatCN(ts, now = Date.now(), withTime = true) {
  const d = new Date(ts);
  const n = new Date(now);
  const sameYear = d.getFullYear() === n.getFullYear();
  const date = sameYear ? `${d.getMonth() + 1}月${d.getDate()}日` : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  return withTime ? `${date} ${toHM(d)}` : date;
}

export function formatCountdown(ms) {
  if (ms <= 0) return "00:00";
  const s = Math.ceil(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

export function randomPacingMs() {
  return PACING_MIN_MS + Math.floor(Math.random() * (PACING_MAX_MS - PACING_MIN_MS + 1));
}

export function estimateMinutes(count, avgMs = 370000) {
  if (count <= 1) return 0;
  return Math.round(((count - 1) * avgMs) / 60000);
}

export function modeLabel(mode) {
  return { schedule: "定时发布", draft: "仅存草稿", test: "试填一章" }[mode] || "发布";
}

export function hashString(str) {
  // cyrb53 — fast, synchronous, non-cryptographic content fingerprint.
  let h1 = 0xdeadbeef ^ 0x9e3779b9;
  let h2 = 0x41c6ce57 ^ 0x85ebca6b;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
