// Service worker: tab identity for content scripts + toolbar badge progress.

const ext = chrome;

ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "FQ_WHOAMI") {
    sendResponse({ ok: true, tabId: sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null });
    return false;
  }
  return false;
});

async function updateBadge(run) {
  try {
    if (!run || run.status === "cancelled") {
      await ext.action.setBadgeText({ text: "" });
      await ext.action.setTitle({ title: "番茄发布助手" });
      return;
    }
    const tasks = Array.isArray(run.tasks) ? run.tasks : [];
    const active = tasks.filter((t) => t.status !== "skipped").length;
    const done = tasks.filter((t) => t.status === "done" || t.status === "filled").length;
    if (run.status === "running") {
      await ext.action.setBadgeBackgroundColor({ color: "#DF4A30" });
      await ext.action.setBadgeText({ text: active ? `${done}/${active}` : "…" });
      await ext.action.setTitle({ title: `番茄发布助手 · 运行中 ${done}/${active} 章` });
    } else if (run.status === "paused") {
      await ext.action.setBadgeBackgroundColor({ color: "#B36A0B" });
      await ext.action.setBadgeText({ text: run.pausedCode === "test_done" ? "试填" : "!" });
      await ext.action.setTitle({ title: "番茄发布助手 · 已暂停，点击查看" });
    } else if (run.status === "done") {
      await ext.action.setBadgeBackgroundColor({ color: "#2E7D5B" });
      await ext.action.setBadgeText({ text: "OK" });
      await ext.action.setTitle({ title: `番茄发布助手 · 已完成 ${done} 章` });
    } else {
      await ext.action.setBadgeText({ text: "" });
    }
  } catch (_) { /* badge is best-effort */ }
}

ext.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.fq_run) updateBadge(changes.fq_run.newValue || null);
});

async function restoreBadge() {
  try {
    const data = await ext.storage.local.get("fq_run");
    await updateBadge(data.fq_run || null);
  } catch (_) { /* ignore */ }
}
ext.runtime.onInstalled.addListener(restoreBadge);
ext.runtime.onStartup.addListener(restoreBadge);
