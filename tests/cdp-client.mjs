// Tiny Chrome DevTools Protocol client used by the extension smoke tests.
// Requires Node >= 22 (global WebSocket) and an Edge/Chromium instance with --remote-debugging-port.

export async function listTargets(port = 9333) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  if (!res.ok) throw new Error(`CDP /json/list failed: ${res.status}`);
  return res.json();
}

export class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.ws = null;
  }
  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", (e) => reject(new Error("WebSocket error: " + (e.message || "unknown"))));
      ws.addEventListener("message", (ev) => {
        let msg;
        try { msg = JSON.parse(String(ev.data)); } catch (_) { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject, timer } = this.pending.get(msg.id);
          clearTimeout(timer);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else resolve(msg.result);
        } else if (msg.method) {
          const arr = this.listeners.get(msg.method) || [];
          for (const fn of arr) { try { fn(msg.params); } catch (_) { /* ignore */ } }
        }
      });
    });
    return this;
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
    return () => {
      const arr = this.listeners.get(method) || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }
      }, 45000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression, awaitPromise = true) {
    const res = await this.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true, userGesture: true });
    if (res.exceptionDetails) {
      throw new Error(`Evaluate error: ${res.exceptionDetails.exception ? res.exceptionDetails.exception.description : res.exceptionDetails.text}`);
    }
    return res.result ? res.result.value : undefined;
  }
  async screenshot(path, { fullPage = false } = {}) {
    const fs = await import("node:fs");
    let clip;
    if (fullPage) {
      const m = await this.send("Page.getLayoutMetrics");
      const s = m.cssContentSize || m.contentSize;
      clip = { x: 0, y: 0, width: s.width, height: s.height, scale: 1 };
    }
    const res = await this.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: fullPage, ...(clip ? { clip } : {}) });
    fs.writeFileSync(path, Buffer.from(res.data, "base64"));
    return path;
  }
  close() { try { this.ws.close(); } catch (_) { /* ignore */ } }
}

export async function waitForTarget(predicate, { port = 9333, timeout = 15000, interval = 300 } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const list = await listTargets(port);
    const hit = list.find(predicate);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, interval));
  }
  return null;
}
