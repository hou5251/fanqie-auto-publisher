// Live AI channel page test: opens the extension's AI page, configures the bridge token, and
// verifies that the page connects and shows the current project. Run with the bridge server + Edge running.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CDP, listTargets } from "./cdp-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.FQ_CDP_PORT || 9333);

async function main() {
  const token = fs.readFileSync(path.join(ROOT, "ai-bridge", "runtime", "token.txt"), "utf8").trim();
  const targets = await listTargets(PORT);
  const sw = targets.find((t) => t.type === "service_worker" && t.url.includes("background.js"));
  const own = targets.find((t) => t.url.startsWith("chrome-extension://") && /\/(popup\/popup\.html|ai\/ai\.html)/.test(t.url));
  const extId = process.env.FQ_EXT_ID || (sw && new URL(sw.url).host) || (own && new URL(own.url).host);
  if (!extId) throw new Error("extension id not found; set FQ_EXT_ID");
  const page = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
  const c = await new CDP(page.webSocketDebuggerUrl).connect();
  await c.send("Page.enable");
  await c.send("Runtime.enable");
  await c.send("Emulation.setDeviceMetricsOverride", { width: 1180, height: 1080, deviceScaleFactor: 1, mobile: false });
  await c.send("Page.navigate", { url: `chrome-extension://${extId}/ai/ai.html` });
  await new Promise((r) => setTimeout(r, 900));
  await c.evaluate(`chrome.storage.local.set({ fq_ai_config: { url: "http://127.0.0.1:17654", token: ${JSON.stringify(token)}, enabled: true } }).then(() => location.reload())`);
  await new Promise((r) => setTimeout(r, 2600));
  const info = await c.evaluate(`({
    pill: document.getElementById('connText').textContent,
    pillClass: document.getElementById('connPill').className,
    msg: document.getElementById('connectMsg').textContent,
    summary: document.getElementById('stateSummary').innerText,
    rows: [...document.querySelectorAll('#chapterTable .ch-row')].map(r => r.innerText.replace(/\\n/g, ' | ')),
    undoDisabled: document.getElementById('undoBtn').disabled,
    history: 0,
  })`);
  console.log(JSON.stringify(info, null, 1));
  const target = await c.send("Target.getTargetInfo").catch(() => null);
  if (target) console.log("targetId:", target.targetInfo.targetId);
  if (!/已连接/.test(info.pill)) { console.error("AI page did not connect"); process.exitCode = 1; }
  c.close();
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
