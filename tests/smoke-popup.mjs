// Smoke test: open the real extension popup page in Edge, load the sample, verify rendering via CDP.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CDP, listTargets, waitForTarget } from "./cdp-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(__dirname, "..", "preview");
const PORT = Number(process.env.FQ_CDP_PORT || 9333);
const EXT_ID = process.env.FQ_EXT_ID;

async function main() {
  const targets = await listTargets(PORT);
  const sw = targets.find((t) => t.type === "service_worker" && t.url.includes("background.js"));
  const own = targets.find((t) => t.url.startsWith("chrome-extension://") && /\/(popup\/popup\.html|ai\/ai\.html)/.test(t.url));
  const extId = EXT_ID || (sw && new URL(sw.url).host) || (own && new URL(own.url).host);
  if (!extId) throw new Error("Extension service worker target not found; is Edge running with --load-extension? Set FQ_EXT_ID.");
  const uint8 = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());

  const c = await new CDP(uint8.webSocketDebuggerUrl).connect();
  await c.send("Page.enable");
  await c.send("Runtime.enable");
  await c.send("Emulation.setDeviceMetricsOverride", { width: 432, height: 600, deviceScaleFactor: 2, mobile: false });
  await c.send("Page.navigate", { url: `chrome-extension://${extId}/popup/popup.html` });
  await new Promise((r) => setTimeout(r, 1400));

  const info = await c.evaluate(`({
    title: document.title,
    brand: document.querySelector('.brand-name')?.textContent,
    drop: !document.getElementById('importEmpty').hidden,
    hasProject: !document.getElementById('projectArea').hidden,
    aiBtn: !!document.getElementById('aiChannelBtn'),
    footerHint: document.getElementById('footerHint').textContent,
    consoleErrors: window.__errs || []
  })`);
  console.log("initial:", JSON.stringify(info));
  await c.screenshot(path.join(OUT, "shot-live-empty.png"));

  // Click "用示例文稿试试"
  await c.evaluate(`document.getElementById('sampleBtn').click()`);
  await new Promise((r) => setTimeout(r, 1200));
  const after = await c.evaluate(`({
    hasProject: !document.getElementById('projectArea').hidden,
    fileName: document.getElementById('fileName').textContent,
    summary: document.getElementById('summaryTitle').textContent,
    fixCount: document.getElementById('fixCount').textContent,
    chapters: [...document.querySelectorAll('.chapter-item')].map(x => x.querySelector('.ch-title').textContent.trim()),
    status: document.getElementById('pageStatus').textContent,
    footerHint: document.getElementById('footerHint').textContent,
    pageOk: document.getElementById('pageStatus').classList.contains('ok')
  })`);
  console.log("after sample:", JSON.stringify(after, null, 1));
  await c.screenshot(path.join(OUT, "shot-live-sample.png"));

  // Expand first chapter preview and open report details
  await c.evaluate(`(() => {
    document.querySelector('.chapter-item .ch-info').click();
    document.getElementById('reportDetails').open = true;
    document.getElementById('main').scrollTop = 0;
  })()`);
  await new Promise((r) => setTimeout(r, 300));
  await c.screenshot(path.join(OUT, "shot-live-detail.png"));

  // Go to settings by scrolling
  await c.evaluate(`(() => { document.getElementById('main').scrollTop = document.getElementById('main').scrollHeight; })()`);
  await new Promise((r) => setTimeout(r, 250));
  await c.screenshot(path.join(OUT, "shot-live-settings.png"));
  const sett = await c.evaluate(`({
    settingsVisible: !document.getElementById('settingsCard').hidden,
    aiVisible: !document.getElementById('aiField').hidden,
    date: document.getElementById('startDate').value,
    time: document.getElementById('startTime').value,
    short: document.getElementById('scheduleHint').textContent,
    startDisabled: document.getElementById('startBtn').disabled
  })`);
  console.log("settings:", JSON.stringify(sett));
  c.close();
}

main().catch((e) => { console.error("SMOKE FAILED:", e.message); process.exitCode = 1; });
