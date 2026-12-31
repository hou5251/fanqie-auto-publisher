// Crash-recovery self-check via Edge CDP: damaged storage + orphaned "running" tasks.
// Requires Edge running with the unpacked extension and --remote-debugging-port=9333.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CDP, listTargets } from "./cdp-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.FQ_CDP_PORT || 9333);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(cond, msg) { if (!cond) throw new Error("ASSERT: " + msg); }

function fakeTask(i, over = {}) {
  return {
    chapterIndex: i, number: i + 1, title: `第${i + 1}章 测试`, suffix: "测试", publishAt: Date.now() + 86400000,
    bodyHash: "h" + i, status: "pending", error: "", submitted: false, attempts: 0, evidence: "", doneAt: 0, ...over,
  };
}
function fakeRun(id, over = {}) {
  const now = Date.now();
  return {
    id, createdAt: now, updatedAt: now, tabId: 987654321, bookId: "739184625013",
    manageUrl: "https://fanqienovel.com/main/writer/chapter-manage/739184625013",
    docName: "恢复测试.txt", mode: "schedule", useAI: "no", status: "running", pauseRequested: false,
    pausedReason: "", pausedCode: "", stage: "filling", current: 0,
    tasks: [fakeTask(0, { status: "filling" }), fakeTask(1)], log: [], startedAt: now, finishedAt: 0, nextRunAt: 0,
    ...over,
  };
}

async function main() {
  const targets = await listTargets(PORT);
  const sw = targets.find((t) => t.type === "service_worker" && t.url.includes("background.js"));
  const own = targets.find((t) => t.url.startsWith("chrome-extension://") && /\/(popup\/popup\.html|ai\/ai\.html)/.test(t.url));
  const extId = process.env.FQ_EXT_ID || (sw && new URL(sw.url).host) || (own && new URL(own.url).host);
  if (!extId) throw new Error("extension id not found; set FQ_EXT_ID");

  const target = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
  const c = await new CDP(target.webSocketDebuggerUrl).connect();
  await c.send("Page.enable");
  await c.send("Runtime.enable");
  await c.send("Emulation.setDeviceMetricsOverride", { width: 432, height: 600, deviceScaleFactor: 1, mobile: false });
  const url = `chrome-extension://${extId}/popup/popup.html`;
  await c.send("Page.navigate", { url });
  await sleep(1200);

  const reload = async (wait = 1200) => { await c.send("Page.reload", { ignoreCache: true }); await sleep(wait); };
  const setStore = (obj) => c.evaluate(`chrome.storage.local.set(${JSON.stringify(obj)})`);
  const getStore = (keys) => c.evaluate(`chrome.storage.local.get(${JSON.stringify(keys)})`);
  const removeStore = (keys) => c.evaluate(`chrome.storage.local.remove(${JSON.stringify(keys)})`);
  const snapshot = () => c.evaluate(`({
    toast: document.getElementById('toast').hidden ? '' : document.getElementById('toast').textContent,
    importEmpty: !document.getElementById('importEmpty').hidden,
    projectArea: !document.getElementById('projectArea').hidden,
    runView: !document.getElementById('runView').hidden,
    initErr: (document.getElementById('importError') || {}).textContent || '',
    runTitle: (document.getElementById('runStatusTitle') || {}).textContent || '',
    primary: (document.getElementById('runPrimaryBtn') || {}).textContent || '',
    secondary: (document.getElementById('runSecondaryBtn') || {}).textContent || '',
    alert: (document.getElementById('runAlert') || {}).textContent || '',
    miniBtns: [...document.querySelectorAll('#runAlertActions .mini-btn')].map(b => b.textContent),
    hint: (document.getElementById('footerHint') || {}).textContent || ''
  })`);

  // Load a valid sample first so we can verify only the damaged records are dropped.
  await c.evaluate(`document.getElementById('sampleBtn').click()`);
  await sleep(900);
  const before = await getStore(["fq_project"]);
  assert(before.fq_project && before.fq_project.chapters.length === 4, "sample project should be loaded before corruption tests");

  /* 1) corrupted project + run records → popup must recover, not crash */
  await setStore({ fq_project: { foo: "bar" }, fq_source: {}, fq_run: { bad: true }, fq_prefs: { mode: "weird", startDate: "2026-99-99", startTime: "99:99" } });
  await reload(1300);
  let ui = await snapshot();
  let store = await getStore(["fq_project", "fq_run", "fq_prefs"]);
  console.log("[1] corrupted storage:", JSON.stringify({ ui, hasProject: !!store.fq_project, hasRun: !!store.fq_run }));
  assert(ui.importEmpty === true && ui.initErr === "", "popup should fall back to the empty import view without an init error");
  assert(/损坏|重置|清空/.test(ui.toast), "popup should tell the user what was repaired");
  assert(!store.fq_project && !store.fq_run, "damaged project and run records should be removed from storage");

  // restore sample for the orphan-run tests
  await c.evaluate(`document.getElementById('sampleBtn').click()`);
  await sleep(900);

  /* 2) orphaned run in a safe pre-submit stage (tab no longer exists) → paused 'interrupted', task reset */
  await setStore({ fq_run: fakeRun("run_rec_safe", { stage: "filling", task0: undefined, tasks: [fakeTask(0, { status: "filling" }), fakeTask(1)] }) });
  await reload(7000);
  store = await getStore(["fq_run"]);
  ui = await snapshot();
  console.log("[2] orphan pre-submit:", JSON.stringify({ status: store.fq_run.status, code: store.fq_run.pausedCode, stage: store.fq_run.stage, current: store.fq_run.current, tasks: store.fq_run.tasks.map((t) => t.status), runTitle: ui.runTitle, primary: ui.primary, secondary: ui.secondary }));
  assert(store.fq_run.status === "paused" && store.fq_run.pausedCode === "interrupted", "safe orphan should pause as interrupted");
  assert(store.fq_run.current === null && store.fq_run.stage === "idle", "pre-submit orphan should reset current/stage for a clean retry");
  assert(store.fq_run.tasks[0].status === "pending" && store.fq_run.tasks[0].submitted === false, "half-filled task should be queued again");
  assert(ui.runTitle === "连接中断 · 可继续" && ui.primary === "继续任务", "UI should show the resumable interrupted state");
  assert(store.fq_run.log.some((l) => /连接中断/.test(l.text)), "log should record the interruption");

  /* 3) orphaned run in an ambiguous post-Next stage → paused 'attention', task unknown, no blind retry */
  await setStore({ fq_run: fakeRun("run_rec_amb", { stage: "confirming", tasks: [fakeTask(0, { status: "confirming", submitted: true }), fakeTask(1)] }) });
  await reload(6500);
  store = await getStore(["fq_run"]);
  ui = await snapshot();
  console.log("[3] orphan post-submit:", JSON.stringify({ status: store.fq_run.status, code: store.fq_run.pausedCode, task: store.fq_run.tasks[0].status, runTitle: ui.runTitle, primary: ui.primary, miniBtns: ui.miniBtns }));
  assert(store.fq_run.status === "paused" && store.fq_run.pausedCode === "attention", "ambiguous orphan must require manual verification");
  assert(store.fq_run.tasks[0].status === "unknown", "task should be marked unknown, never auto-retried");
  assert(ui.runTitle === "需要核对本章" && ui.miniBtns.length === 3, "UI should offer open / mark-done / retry resolution actions");
  assert(/核对/.test(store.fq_run.pausedReason) && /不自动重试|人工核对/.test(store.fq_run.log.at(-1).text), "reason/log should explain manual verification");

  /* 4) waiting-stage orphan keeps the pacing timestamp so resume does not hammer submissions */
  const future = Date.now() + 200000;
  await setStore({ fq_run: fakeRun("run_rec_wait", { stage: "waiting", current: null, nextRunAt: future, tasks: [fakeTask(0, { status: "done", submitted: true, doneAt: Date.now() - 1000 }), fakeTask(1)] }) });
  await reload(6500);
  store = await getStore(["fq_run"]);
  console.log("[4] orphan waiting:", JSON.stringify({ status: store.fq_run.status, code: store.fq_run.pausedCode, stage: store.fq_run.stage, nextRunAtKept: store.fq_run.nextRunAt === future }));
  assert(store.fq_run.pausedCode === "interrupted" && store.fq_run.stage === "waiting" && store.fq_run.nextRunAt === future, "waiting orphan should keep stage and nextRunAt");

  /* 5) corrupted run with valid project → run dropped, project kept */
  await setStore({ fq_run: { id: "broken", tasks: "nope", status: "running" } });
  await reload(1400);
  store = await getStore(["fq_project", "fq_run"]);
  ui = await snapshot();
  console.log("[5] corrupted run only:", JSON.stringify({ projectArea: ui.projectArea, runView: ui.runView, hasRun: !!store.fq_run, projectChapters: store.fq_project && store.fq_project.chapters.length }));
  assert(!store.fq_run && ui.projectArea === true && ui.runView === false && ui.initErr === "", "bad run should be dropped while the valid project stays usable");

  await removeStore(["fq_run"]);
  console.log("\nRECOVERY CHECK PASSED");
  c.close();
}

main().catch((e) => { console.error("RECOVERY CHECK FAILED:", e.message); process.exitCode = 1; });
