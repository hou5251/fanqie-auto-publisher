// Live large-file smoke test in Edge: imports 60 万字 TXT through the real popup, measures
// import time + storage size + DOM rows, then tests 5000-chapter paging, then AI edits via bridge.
// Prereqs: Edge with the extension loaded on FQ_CDP_PORT (default 9334), bridge running on 17654.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { CDP, listTargets } from "./cdp-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.FQ_CDP_PORT || 9334);
const TMP = path.join(__dirname, ".tmp");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function findExtId() {
  const targets = await listTargets(PORT);
  const sw = targets.find((t) => t.type === "service_worker" && t.url.includes("background.js"));
  const own = targets.find((t) => t.url.startsWith("chrome-extension://"));
  const id = process.env.FQ_EXT_ID || (sw && new URL(sw.url).host) || (own && new URL(own.url).host);
  if (!id) throw new Error("extension target not found");
  return id;
}

async function closeStale() {
  // Close extension tabs left over from earlier runs so only this run's pages receive commands.
  for (const t of await listTargets(PORT)) {
    if (t.url && t.url.startsWith("chrome-extension://")) {
      await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {});
    }
  }
  await sleep(200);
}

async function openPopup(extId) {
  const page = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
  const c = await new CDP(page.webSocketDebuggerUrl).connect();
  await c.send("Page.enable");
  await c.send("Runtime.enable");
  await c.send("DOM.enable");
  await c.send("Emulation.setDeviceMetricsOverride", { width: 432, height: 600, deviceScaleFactor: 2, mobile: false });
  await c.send("Page.navigate", { url: `chrome-extension://${extId}/popup/popup.html` });
  await sleep(1200);
  return c;
}

async function importFile(c, filePath, expectedName, timeoutMs = 60000) {
  const doc = await c.send("DOM.getDocument", { depth: 1 });
  const node = await c.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "#fileInput" });
  if (!node.nodeId) throw new Error("#fileInput not found");
  const t0 = Date.now();
  await c.send("DOM.setFileInputFiles", { nodeId: node.nodeId, files: [filePath] });
  let state = null;
  while (Date.now() - t0 < timeoutMs) {
    state = await c.evaluate(`(() => ({
      name: document.getElementById('fileName').textContent,
      loading: !document.getElementById('loadingBar').hidden,
      hasProject: !document.getElementById('projectArea').hidden,
      error: document.getElementById('importError').hidden ? '' : document.getElementById('importError').textContent,
      items: document.querySelectorAll('.chapter-item').length,
      more: document.querySelector('.chapter-more:not([hidden]) .mini-btn')?.textContent || '',
      meta: document.getElementById('chapterMeta').textContent,
      summary: document.getElementById('summaryTitle').textContent,
      fixCount: document.getElementById('fixCount').textContent,
    }))()`);
    if (state.error) return { ms: Date.now() - t0, state, error: state.error };
    if (state.name === expectedName && state.hasProject && !state.loading) break;
    await sleep(80);
  }
  return { ms: Date.now() - t0, state };
}

async function main() {
  const extId = await findExtId();
  await closeStale();
  const c = await openPopup(extId);
  // Start from a clean slate so storage numbers reflect this import only.
  await c.evaluate(`chrome.storage.local.clear()`);
  await c.send("Page.reload");
  await sleep(1300);

  // ---------- 1) 60 万字 messy TXT ----------
  const bigPath = path.join(TMP, "big-60w.txt");
  const t1 = await importFile(c, bigPath, "big-60w.txt");
  console.log("import big-60w:", JSON.stringify({ ms: t1.ms, ...t1.state }));
  if (t1.error) throw new Error("import error: " + t1.error);
  const stats1 = await c.evaluate(`(async () => {
    const bytes = await chrome.storage.local.getBytesInUse(null);
    const d = await chrome.storage.local.get(['fq_project','fq_source']);
    const p = d.fq_project, s = d.fq_source;
    return {
      bytes, projectJson: JSON.stringify(p).length, sourceChars: s.text.length,
      chapters: p.chapters.length, finalChars: p.stats.finalChars, originalChars: p.stats.originalChars,
      fixes: p.report.fixCount, title: p.chapters[0].title, lastTitle: p.chapters[p.chapters.length-1].title,
      maxChapter: Math.max(...p.chapters.map(x => x.charCount)),
      minChapter: Math.min(...p.chapters.map(x => x.charCount)),
      bodyOk: p.chapters.every(x => typeof x.body === 'string' && x.body.length > 0),
      startupMs: window.__fqStartupMs || null,
    };
  })()`);
  console.log("stored big-60w:", JSON.stringify(stats1));
  await c.screenshot(path.join(ROOT, "preview", "screenshot-large-file.png"));

  // Expand a chapter preview to make sure only the first 1,500 chars are rendered.
  const previewLen = await c.evaluate(`(() => {
    document.querySelector('.chapter-item .ch-info').click();
    const el = document.querySelector('.chapter-item .ch-preview-text');
    return el ? el.textContent.length : 0;
  })()`);
  console.log("preview text length:", previewLen);

  // Reload popup with 60万字 stored: measure how long until the project is visible.
  const t2 = Date.now();
  await c.send("Page.reload");
  let readyMs = 0;
  for (let i = 0; i < 200; i++) {
    const ok = await c.evaluate(`!document.getElementById('projectArea').hidden && document.getElementById('fileName').textContent === 'big-60w.txt'`);
    if (ok) { readyMs = Date.now() - t2; break; }
    await sleep(50);
  }
  console.log("popup reopen with stored 60万字:", readyMs, "ms");

  // ---------- 2) 5000-chapter paging (turn merge short OFF first) ----------
  await c.evaluate(`(() => { const chk = document.getElementById('mergeShortChk'); chk.checked = false; chk.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(1500);
  const t3 = await importFile(c, path.join(TMP, "big-5000ch.txt"), "big-5000ch.txt", 90000);
  console.log("import big-5000ch:", JSON.stringify({ ms: t3.ms, ...t3.state }));
  if (t3.error) throw new Error("import 5000 error: " + t3.error);
  const paging = await c.evaluate(`(async () => {
    const before = document.querySelectorAll('.chapter-item').length;
    const btn = document.querySelector('.chapter-more .mini-btn');
    const label = btn ? btn.textContent : '';
    if (btn) btn.click();
    await new Promise(r => setTimeout(r, 120));
    const after = document.querySelectorAll('.chapter-item').length;
    // uncheck the first chapter, then select all / deselect all via the UI
    const cb = document.querySelector('.chapter-item input[type=checkbox]');
    cb.click();
    await new Promise(r => setTimeout(r, 60));
    const metaAfterUncheck = document.getElementById('chapterMeta').textContent;
    document.getElementById('selectAllBtn').click();
    await new Promise(r => setTimeout(r, 80));
    const metaAfterAll = document.getElementById('chapterMeta').textContent;
    const bytes = await chrome.storage.local.getBytesInUse(null);
    return { before, label, after, metaAfterUncheck, metaAfterAll, bytes };
  })()`);
  console.log("paging 5000:", JSON.stringify(paging));

  // Re-enable merge short and reparse the same source (5000 → merged) to test reparse path.
  const t4 = Date.now();
  await c.evaluate(`(() => { const chk = document.getElementById('mergeShortChk'); chk.checked = true; chk.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  let reparsed = false;
  for (let i = 0; i < 300; i++) {
    const meta = await c.evaluate(`document.getElementById('chapterMeta').textContent`);
    if (!/5000 章/.test(meta)) { reparsed = true; break; }
    await sleep(80);
  }
  console.log("reparse 5000 with mergeShort on:", Date.now() - t4, "ms", "done:", reparsed,
    await c.evaluate(`document.getElementById('chapterMeta').textContent`));

  // ---------- 3) AI channel on the 60 万字 project ----------
  const again = await importFile(c, bigPath, "big-60w.txt", 60000);
  if (again.error) throw new Error("re-import error: " + again.error);
  await sleep(300);

  const token = fs.readFileSync(path.join(ROOT, "ai-bridge", "runtime", "token.txt"), "utf8").trim();
  const aiPage = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
  const ai = await new CDP(aiPage.webSocketDebuggerUrl).connect();
  await ai.send("Page.enable");
  await ai.send("Runtime.enable");
  await ai.send("Page.navigate", { url: `chrome-extension://${extId}/ai/ai.html` });
  await sleep(900);
  await ai.evaluate(`chrome.storage.local.set({ fq_ai_config: { url: "http://127.0.0.1:17654", token: ${JSON.stringify(token)}, enabled: true } }).then(() => location.reload())`);
  await sleep(2200);
  const conn = await ai.evaluate(`document.getElementById('connText').textContent`);
  console.log("AI page:", conn);

  const runCli = (args) => execFileSync(process.execPath, [path.join(ROOT, "ai-bridge", "fq.mjs"), ...args], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

  let t = Date.now();
  const stateOut = JSON.parse(runCli(["state", "--json"]).replace(/^[^{]*/, ""));
  console.log("AI state:", Date.now() - t, "ms, chapters", stateOut.summary ? stateOut.summary.chapterCount : stateOut.chapterCount);

  t = Date.now();
  const opsOut = JSON.parse(runCli(["ops", JSON.stringify([{ op: "replace_text", find: "雨", replace: "风雪", all: true }, { op: "set_chapter", chapter: 1, title: "风雪夜归人" }]), "--json"]).replace(/^[^{]*/, ""));
  console.log("AI ops on 60万字:", Date.now() - t, "ms, ok:", opsOut.ok, "applied:", (opsOut.applied || []).map((a) => a.summary));
  if (!opsOut.ok) throw new Error("AI ops failed: " + JSON.stringify(opsOut.errors));

  const afterOps = await ai.evaluate(`(async () => {
    const bytes = await chrome.storage.local.getBytesInUse(null);
    const d = await chrome.storage.local.get(['fq_project','fq_ai_history','fq_ai_count','fq_source']);
    const h = d.fq_ai_history || [];
    return {
      bytes, historyCount: h.length, countKey: d.fq_ai_count,
      snapHasParagraphs: h.some(x => (x.project?.chapters || []).some(c => c.paragraphs !== undefined)),
      snapHasSource: h.filter(x => !!x.source).length,
      historyBytes: JSON.stringify(h).length,
      projectChars: d.fq_project.chapters.reduce((n,c)=>n+c.charCount,0),
      rev: d.fq_project.aiRevision, firstTitle: d.fq_project.chapters[0].title,
      rainLeft: d.fq_project.chapters.some(c => c.body.includes('雨')),
    };
  })()`);
  console.log("after AI ops:", JSON.stringify(afterOps));

  // undo via CLI
  t = Date.now();
  const undoOut = JSON.parse(runCli(["undo", "--json"]).replace(/^[^{]*/, ""));
  console.log("AI undo:", Date.now() - t, "ms, ok:", undoOut.ok, "aiRevision:", undoOut.aiRevision);
  const afterUndo = await ai.evaluate(`(async () => {
    const d = await chrome.storage.local.get(['fq_project','fq_source','fq_ai_history','fq_ai_count']);
    return {
      rev: d.fq_project.aiRevision || 0,
      firstTitle: d.fq_project.chapters[0].title,
      hasRain: d.fq_project.chapters.some(c => c.body.includes('雨')),
      sourceChars: d.fq_source.text.length,
      paragraphsRestored: d.fq_project.chapters.every(c => Array.isArray(c.paragraphs) && c.paragraphs.length > 0),
      historyCount: (d.fq_ai_history || []).length,
      bytes: await chrome.storage.local.getBytesInUse(null),
    };
  })()`);
  console.log("after undo:", JSON.stringify(afterUndo));

  await ai.screenshot(path.join(ROOT, "preview", "screenshot-large-ai.png"));

  // ---------- 4) five consecutive AI revisions: snapshot count/size bounded ----------
  const opTimes = [];
  for (let k = 1; k <= 5; k++) {
    const t0 = Date.now();
    const r = JSON.parse(runCli(["ops", JSON.stringify([{ op: "set_chapter", chapter: k + 1, title: `修订标题${k}` }]), "--json"]).replace(/^[^{]*/, ""));
    opTimes.push(Date.now() - t0);
    if (!r.ok) throw new Error("op " + k + " failed: " + JSON.stringify(r.errors));
    const hist = await ai.evaluate(`(async () => {
      const d = await chrome.storage.local.get(['fq_ai_history','fq_ai_count']);
      const h = d.fq_ai_history || [];
      return { n: h.length, countKey: d.fq_ai_count, bytes: JSON.stringify(h).length, withParas: h.some(x => (x.project?.chapters || []).some(c => c.paragraphs !== undefined)) };
    })()`);
    console.log(`after op ${k}:`, `op ${opTimes[opTimes.length - 1]} ms`, JSON.stringify(hist));
  }
  const totalBytes = await ai.evaluate(`chrome.storage.local.getBytesInUse(null)`);
  console.log("storage with 5 snapshots:", totalBytes, "bytes");
  for (let k = 0; k < 5; k++) {
    const r = JSON.parse(runCli(["undo", "--json"]).replace(/^[^{]*/, ""));
    if (!r.ok) throw new Error("undo failed: " + JSON.stringify(r));
  }
  const finalState = await ai.evaluate(`(async () => {
    const d = await chrome.storage.local.get(['fq_project','fq_source','fq_ai_history','fq_ai_count']);
    return { rev: d.fq_project.aiRevision || 0, first: d.fq_project.chapters[0].title, title5: d.fq_project.chapters[4]?.title,
      hasRain: d.fq_project.chapters.some(c => c.body.includes('雨')), history: (d.fq_ai_history || []).length,
      countKey: d.fq_ai_count, bytes: await chrome.storage.local.getBytesInUse(null) };
  })()`);
  console.log("after 5 undos:", JSON.stringify(finalState));

  // ---------- 5) 100 万字 import ----------
  const hugePath = path.join(TMP, "big100-60w.txt");
  if (fs.existsSync(hugePath)) {
    const t5 = await importFile(c, hugePath, "big100-60w.txt", 90000);
    console.log("import 100万字:", JSON.stringify({ ms: t5.ms, ...t5.state }));
    const st = await c.evaluate(`(async () => {
      const d = await chrome.storage.local.get(['fq_project']);
      return { chapters: d.fq_project.chapters.length, chars: d.fq_project.stats.finalChars, bytes: await chrome.storage.local.getBytesInUse(null) };
    })()`);
    console.log("stored 100万字:", JSON.stringify(st));
  }

  c.close();
  ai.close();
}

main().catch((e) => { console.error("LARGE SMOKE FAILED:", e && e.stack || e); process.exit(1); });
