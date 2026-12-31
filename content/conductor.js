// Content conductor: runs on every Fanqie writer page of the assigned tab.
// Single-tab state machine: chapter-manage page → click 新建章节 → publish page →
// fill → 下一步 → dialogs → 确认发布 → back to chapter-manage → paced wait → next.
// Fails safe: anything unrecognised pauses the run and hands control back to the user.

(function () {
  "use strict";
  const previous = window.__FQ_CONDUCTOR__;
  if (previous && typeof previous === "object" && typeof previous.isAlive === "function") {
    try { if (previous.isAlive()) return; } catch (_) { /* stale instance from an older extension context */ }
    try { if (typeof previous.stop === "function") previous.stop(); } catch (_) { /* ignore */ }
  } else if (previous === true) {
    return;
  }
  // Assigned again after stopConductor(); a stale instance returns false from isAlive so reinjection can recover.
  window.__FQ_CONDUCTOR__ = { isAlive: () => !stopped && runtimeAlive(), stop: () => stopConductor() };

  const ext = chrome;
  const NET_KEY = "fq_net_result";
  const RISK_SELECTOR = ".captcha_verify_container, #captcha-verify-image, .secsdk-captcha-drag-icon, .vc-captcha, iframe[src*='captcha'], [class*='captcha_verify'], [id*='captcha-verify']";
  const DIALOG_SELECTOR = ".arco-modal, .byte-modal, [role='dialog'], [role='alertdialog']";

  const SEL = {
    titleInput: ['input[placeholder="请输入标题"]', "input.serial-editor-input-hint-area", 'input[placeholder*="标题"]', 'input[aria-label*="标题"]'],
    numberInput: [".serial-editor-title-left input", ".left-input input", 'input[placeholder*="章节号"]', 'input[aria-label*="章节号"]'],
    content: [".syl-editor .ProseMirror[contenteditable='true']", ".serial-editor .ProseMirror[contenteditable='true']", ".ProseMirror[contenteditable='true']", ".ProseMirror", ".syl-editor [contenteditable='true']"],
    nextBtn: ['button[data-apm-action="core_chain_long_story_next_confirm"]', "button.auto-editor-next", "button.publish-button"],
    publishDialog: ".publish-confirm-container-new",
  };

  let tabId = null;
  let busy = false;
  let pendingTick = false;
  let pauseFlag = false; // set by FQ_PAUSE even while a tick is mid-chapter
  let lastHref = location.href;
  let panelHost = null;
  let panelRoot = null;
  let panelCollapsed = false;
  let panelSig = "";
  let panelRenderQueued = false;
  let stopped = false;
  const timers = [];
  let urlObserver = null;

  function runtimeAlive() {
    try { return !!(ext && ext.runtime && ext.runtime.id); } catch (_) { return false; }
  }

  /** Extension was reloaded/updated/uninstalled: stop timers and remove our UI so the old script goes quiet. */
  function stopConductor() {
    if (stopped) return;
    stopped = true;
    for (const id of timers) { try { clearInterval(id); } catch (_) { /* ignore */ } }
    timers.length = 0;
    try { if (urlObserver) urlObserver.disconnect(); } catch (_) { /* ignore */ }
    if (panelHost) { try { panelHost.remove(); } catch (_) { /* ignore */ } panelHost = null; panelRoot = null; }
  }

  /* ================================ utils ================================ */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clone = (x) => JSON.parse(JSON.stringify(x));
  const rand = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
  const pad2 = (n) => String(n).padStart(2, "0");

  function norm(s) {
    return String(s || "").replace(/[\s\u200b-\u200d\u2060\ufeff]+/g, "");
  }

  function compact(s, max = 80) {
    const t = String(s || "").replace(/\s+/g, " ").trim();
    return t.length > max ? t.slice(0, max - 1) + "…" : t;
  }

  function formatCN(ts) {
    const d = new Date(ts);
    return `${d.getMonth() + 1}月${d.getDate()}日 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function formatMDHM(d) {
    return `${d.getMonth() + 1}月${d.getDate()}日 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function isVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const st = getComputedStyle(el);
    return st.display !== "none" && st.visibility !== "hidden" && st.opacity !== "0";
  }

  function isDisabled(el) {
    if (!el) return true;
    return !!(el.disabled || el.getAttribute("aria-disabled") === "true" || el.classList.contains("arco-btn-disabled") || el.classList.contains("disabled"));
  }

  function clickEl(el, native = false) {
    if (!el) return;
    try { el.scrollIntoView({ block: "center", inline: "nearest" }); } catch (_) { /* ignore */ }
    const r = el.getBoundingClientRect();
    const x = r.left + Math.max(1, Math.min(r.width - 1, r.width / 2));
    const y = r.top + Math.max(1, Math.min(r.height - 1, r.height / 2));
    const opts = { bubbles: true, cancelable: true, view: window, button: 0, clientX: Math.round(x), clientY: Math.round(y) };
    try { el.dispatchEvent(new PointerEvent("pointerdown", opts)); } catch (_) { /* ignore */ }
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    try { el.dispatchEvent(new PointerEvent("pointerup", opts)); } catch (_) { /* ignore */ }
    el.dispatchEvent(new MouseEvent("mouseup", opts));
    el.dispatchEvent(new MouseEvent("click", opts));
    if (native && typeof el.click === "function") {
      try { el.click(); } catch (_) { /* ignore */ }
    }
  }

  async function waitFor(fn, timeout = 8000, interval = 250) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try { const v = fn(); if (v) return v; } catch (_) { /* ignore */ }
      await sleep(interval);
    }
    return null;
  }

  function textOf(el) {
    return compact(el && (el.innerText || el.textContent || ""), 300);
  }

  /* ============================ state & storage ============================ */

  async function myTabId() {
    if (tabId != null) return tabId;
    try {
      const who = await ext.runtime.sendMessage({ type: "FQ_WHOAMI" });
      if (who && typeof who.tabId === "number") tabId = who.tabId;
    } catch (_) { /* ignore */ }
    return tabId;
  }

  async function loadRun() {
    // Only the small run record: reading `fq_project` (several MB on large manuscripts) every
    // tick would be costly, so the manuscript is fetched lazily when a chapter is filled.
    const d = await ext.storage.local.get("fq_run");
    return { run: d.fq_run || null };
  }

  async function loadProject() {
    try {
      const d = await ext.storage.local.get("fq_project");
      return d.fq_project || null;
    } catch (_) {
      return null;
    }
  }

  /** Persist the run unless it was cancelled/replaced in the meantime. */
  async function saveRun(run) {
    const cur = (await ext.storage.local.get("fq_run")).fq_run;
    if (!cur || cur.id !== run.id) throw new Error("__CANCELLED__");
    run.updatedAt = Date.now();
    await ext.storage.local.set({ fq_run: clone(run) });
  }

  async function addLedger(run, task) {
    try {
      const d = await ext.storage.local.get("fq_ledger");
      const ledger = d.fq_ledger || {};
      if (!ledger[run.bookId]) ledger[run.bookId] = {};
      ledger[run.bookId][task.bodyHash] = {
        hash: task.bodyHash, title: task.title, number: task.number,
        publishAt: task.publishAt || null, at: Date.now(), mode: run.mode, evidence: task.evidence || "",
      };
      await ext.storage.local.set({ fq_ledger: ledger });
    } catch (_) { /* ledger is best-effort */ }
  }

  function addLog(run, level, text) {
    run.log = [...(run.log || []), { t: Date.now(), level, text }].slice(-80);
  }

  function currentTask(run) {
    return run && run.current != null && run.tasks[run.current] ? run.tasks[run.current] : null;
  }

  function nextPendingIndex(run) {
    return (run.tasks || []).findIndex((t) => t.status === "pending");
  }

  function counts(run) {
    let done = 0, skipped = 0, active = 0;
    for (const t of run.tasks || []) {
      if (t.status === "done" || t.status === "filled") done++;
      else if (t.status === "skipped") skipped++;
      else active++;
    }
    return { done, skipped, active: Math.max(0, (run.tasks || []).length - skipped), total: (run.tasks || []).length };
  }

  /* ============================= page helpers ============================= */

  function pageType() {
    const p = location.pathname;
    if (/\/publish(\/|$)/.test(p)) return "publish";
    if (/chapter-manage\/\d+/.test(p) || /\/writer\/\d+\/chapter-manage/.test(p)) return "manage";
    return "other";
  }

  function pageBookId() {
    const p = location.pathname;
    const m = p.match(/chapter-manage\/(\d+)/) || p.match(/\/writer\/(\d+)\/chapter-manage/);
    return m ? m[1] : null;
  }

  function visibleDialogs() {
    const all = [...document.querySelectorAll(DIALOG_SELECTOR)].filter(isVisible);
    // Keep only the outermost visible dialogs to avoid double-handling nested nodes.
    return all.filter((el) => !all.some((other) => other !== el && other.contains(el)));
  }

  function isPublishDialogEl(el) {
    if (!el) return false;
    if (el.matches && el.matches(SEL.publishDialog)) return true;
    if (el.querySelector && el.querySelector(SEL.publishDialog)) return true;
    const t = norm(textOf(el));
    return t.includes("确认发布") && (t.includes("是否使用AI") || t.includes("定时发布")) && !t.includes("内容检测方式");
  }

  function findPublishDialog() {
    const direct = [...document.querySelectorAll(SEL.publishDialog)].find(isVisible);
    if (direct) return direct;
    return visibleDialogs().find(isPublishDialogEl) || null;
  }

  function findDialogBy(pred) {
    return visibleDialogs().find((d) => pred(norm(textOf(d)), d)) || null;
  }

  function buttonsIn(root, selector = "button, [role='button'], a") {
    return [...(root || document).querySelectorAll(selector)].filter(isVisible);
  }

  function findButtonExact(root, texts) {
    const btns = buttonsIn(root);
    for (const t of texts) {
      const b = btns.find((x) => norm(x.textContent) === t);
      if (b) return b;
    }
    return null;
  }

  function findButtonByText(root, texts) {
    const exact = findButtonExact(root, texts);
    if (exact) return exact;
    const btns = buttonsIn(root);
    for (const t of texts) {
      const b = btns.find((x) => norm(x.textContent).includes(t));
      if (b) return b;
    }
    return null;
  }

  function queryFirst(selectors) {
    for (const s of selectors) {
      const els = [...document.querySelectorAll(s)].filter(isVisible);
      if (els.length) return els[0];
    }
    return null;
  }

  function findTitleInput() {
    return queryFirst(SEL.titleInput);
  }

  function findNumberInput() {
    return queryFirst(SEL.numberInput);
  }

  function findContentArea() {
    const candidates = [...document.querySelectorAll(SEL.content.join(","))].filter(isVisible);
    if (!candidates.length) return null;
    const preferred = candidates.find((el) => /ProseMirror/.test(el.className || "") && el.closest(".syl-editor, .serial-editor, .editor-container, .chapter-editor"));
    if (preferred) return preferred;
    const pm = candidates.filter((el) => /ProseMirror/.test(el.className || ""));
    const pool = pm.length ? pm : candidates;
    return pool.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return rb.width * rb.height - ra.width * ra.height;
    })[0];
  }

  function findNextButton() {
    const preferred = queryFirst(SEL.nextBtn);
    if (preferred) return preferred;
    const btns = buttonsIn(document).filter((b) => !b.closest(DIALOG_SELECTOR));
    return btns.find((b) => norm(b.textContent) === "下一步") || btns.find((b) => norm(b.textContent) === "发布") || null;
  }

  function findNewChapterEntry() {
    const links = [...document.querySelectorAll('a[href*="/publish/"]')].filter(isVisible);
    const newLink = links.find((a) => /enter_from=newchapter/.test(a.getAttribute("href") || "")) || links[0];
    if (newLink) return newLink;
    const btns = buttonsIn(document).filter((b) => {
      const t = norm(b.textContent);
      return t === "新建章节" || t === "创建章节" || t === "新增章节" || t === "写新章节";
    });
    return btns.sort((a, b) => norm(a.textContent).length - norm(b.textContent).length)[0] || null;
  }

  /* ============================== risk & dialogs ============================ */

  function detectRisk() {
    const cap = [...document.querySelectorAll(RISK_SELECTOR)].find(isVisible);
    if (cap) return "验证码 / 滑块验证";
    const body = (document.body && document.body.innerText) || "";
    if (/请完成(安全)?验证|拖动滑块完成|完成拼图验证|向右滑动完成验证|请完成验证码/.test(body)) return "需要安全验证";
    if (/登录已失效|登录状态已过期|请重新登录|账号存在安全风险|账号异常，请/.test(body)) return "登录状态异常";
    return "";
  }

  function dismissDraftPrompt() {
    const text = (document.body && document.body.innerText) || "";
    if (!text.includes("有刚刚更新的草稿")) return false;
    const b = [...document.querySelectorAll("button")].filter(isVisible).find((x) => norm(x.textContent) === "继续编辑");
    if (!b) return false;
    clickEl(b);
    try { b.click(); } catch (_) { /* ignore */ }
    return true;
  }

  function dismissVersionConflict() {
    const text = (document.body && document.body.innerText) || "";
    if (!text.includes("版本冲突")) return false;
    const b = [...document.querySelectorAll("button")].filter(isVisible).find((x) => norm(x.textContent) === "继续编辑本地");
    if (!b) return false;
    clickEl(b);
    try { b.click(); } catch (_) { /* ignore */ }
    return true;
  }

  /* ============================== pauses / end ============================== */

  async function pauseRun(run, code, reason, opts = {}) {
    pauseFlag = false;
    run.status = "paused";
    run.pausedCode = code;
    run.pausedReason = reason || "";
    run.pauseRequested = false;
    if (!opts.keepStage) {
      // Signal a safe pre-submit stop: make the task pending again so Resume starts it cleanly.
      const t = currentTask(run);
      if (t && !t.submitted && (run.stage === "opening" || run.stage === "filling")) {
        t.status = "pending";
        t.error = "";
        run.current = null;
        run.stage = "idle";
        run.nextRunAt = 0;
      }
    }
    addLog(run, code === "error" || code === "risk" ? "warn" : "info", reason || "任务已暂停");
    try { await saveRun(run); } catch (_) { /* cancelled */ }
    renderPanelSoon();
  }

  async function pauseError(run, task, message) {
    pauseFlag = false;
    if (task && task.submitted) { await pauseAttention(run, task, message, "E_SUBMITTED"); return; }
    if (task) { task.status = "failed"; task.submitted = false; task.error = message; }
    run.status = "paused";
    run.pausedCode = "error";
    run.pausedReason = message;
    run.pauseRequested = false;
    addLog(run, "error", message);
    try { await saveRun(run); } catch (_) { /* cancelled */ }
    renderPanelSoon();
  }

  async function pauseAttention(run, task, message, code = "E_ATTENTION") {
    pauseFlag = false;
    if (task) { task.status = "unknown"; task.error = message; }
    run.status = "paused";
    run.pausedCode = "attention";
    run.pausedReason = message;
    run.pauseRequested = false;
    run.errorCode = code;
    addLog(run, "error", message);
    try { await saveRun(run); } catch (_) { /* cancelled */ }
    if (currentPageType() === "publish") {
      // Keep the publish tab open so the user can inspect the exact page state.
    }
    renderPanelSoon();
  }

  async function pauseRisk(run, task, reasonText) {
    const afterNext = run.stage === "submitting" || run.stage === "confirming" || (task && task.submitted);
    if (afterNext) {
      await pauseAttention(run, task, `检测到「${reasonText}」。可能已经进入提交流程，请在当前页面手动完成验证，然后到番茄后台核对这一章是否已经生成，再选择处理方式。`, "E_RISK_AFTER_SUBMIT");
      return;
    }
    if (task) { task.status = "pending"; task.error = ""; }
    run.current = null;
    run.stage = "idle";
    run.nextRunAt = 0;
    run.status = "paused";
    run.pausedCode = "risk";
    run.pausedReason = `检测到「${reasonText}」，任务已暂停。请在本页手动完成验证并确认已回到章节管理页，再回扩展点“继续任务”。`;
    run.pauseRequested = false;
    addLog(run, "warn", run.pausedReason);
    try { await saveRun(run); } catch (_) { /* cancelled */ }
    renderPanelSoon();
  }

  async function finishRun(run, message) {
    pauseFlag = false;
    run.status = "done";
    run.stage = "done";
    run.finishedAt = Date.now();
    run.current = null;
    run.pauseRequested = false;
    addLog(run, "ok", message || "全部章节处理完成");
    try { await saveRun(run); } catch (_) { /* cancelled */ }
    renderPanelSoon();
  }

  /* ============================ schedule helpers =========================== */

  function pacingDelay(mode) {
    return mode === "draft" ? rand(20000, 35000) : rand(312000, 432000);
  }

  function rebaseScheduleIfNeeded(run, startIdx) {
    if (run.mode !== "schedule") return;
    const firstTask = run.tasks[startIdx];
    if (!firstTask || firstTask.publishAt == null) return;
    const now = Date.now();
    if (firstTask.publishAt >= now + 45 * 60 * 1000) return;
    const orig = new Date(firstTask.publishAt);
    const hour = orig.getHours(), minute = orig.getMinutes();
    let first = new Date(now);
    first.setHours(hour, minute, 0, 0);
    if (first.getTime() < now + 45 * 60 * 1000) first = new Date(first.getFullYear(), first.getMonth(), first.getDate() + 1, hour, minute, 0, 0);
    let i = 0, changed = 0;
    for (let k = startIdx; k < run.tasks.length; k++) {
      const t = run.tasks[k];
      if (t.status !== "pending") continue;
      t.publishAt = new Date(first.getFullYear(), first.getMonth(), first.getDate() + i, hour, minute, 0, 0).getTime();
      i++;
      changed++;
    }
    if (changed) {
      run.scheduleAdjusted = true;
      addLog(run, "warn", `原定发布时间已过，剩余 ${changed} 章已顺延为从 ${formatMDHM(first)} 起每天一章`);
    }
  }

  /* ============================== manage page ============================== */

  async function handleManagePage(run) {
    const bookId = pageBookId();
    if (!bookId || String(bookId) !== String(run.bookId)) {
      await pauseError(run, null, `当前标签页已不是目标作品（ID ${run.bookId}）的章节管理页。请回到该作品的章节管理页后，在扩展里点“继续任务”。`);
      return;
    }

    if (run.pauseRequested && (run.stage === "waiting" || run.stage === "idle")) {
      await pauseRun(run, "user", "任务已暂停。点击“继续任务”会从断点接着处理。", { keepStage: true });
      return;
    }

    if (run.stage === "waiting") {
      const idx = nextPendingIndex(run);
      if (idx < 0) { await finishRun(run); return; }
      if (run.nextRunAt && Date.now() < run.nextRunAt) return;
      await beginNextChapter(run, idx);
      return;
    }

    if (run.stage === "idle") {
      const idx = nextPendingIndex(run);
      if (idx < 0) { await finishRun(run); return; }
      if (run.pauseRequested) { await pauseRun(run, "user", "任务已暂停。", { keepStage: true }); return; }
      await beginNextChapter(run, idx);
      return;
    }

    if (run.stage === "opening") {
      const elapsed = Date.now() - (run.stageAt || Date.now());
      if (elapsed > 3600 && (run._openClicks || 0) < 2) {
        const entry = findNewChapterEntry();
        if (entry) {
          run._openClicks = (run._openClicks || 0) + 1;
          run.stageAt = Date.now();
          await saveRun(run);
          clickEl(entry, true);
          return;
        }
      }
      if (elapsed > 8500) {
        await pauseError(run, currentTask(run), "点击「新建章节」后没有进入章节编辑页（可能页面改版、加载过慢，或多卷作品先弹出了分卷选择）。请人工查看页面后，在章节管理页点“重试本章”。");
      }
      return;
    }

    if (run.stage === "confirming") {
      await verifyReturnedFromConfirm(run, currentTask(run));
      return;
    }

    if (run.stage === "filling" || run.stage === "submitting") {
      await pauseAttention(run, currentTask(run), "页面在提交确认前回到了章节管理页，本章结果不确定。请打开后台核对该章是否已经生成，再选择处理方式。", "E_UNEXPECTED_RETURN");
      return;
    }
  }

  async function beginNextChapter(run, idx) {
    const task = run.tasks[idx];
    const entry = findNewChapterEntry();
    if (!entry) {
      await pauseError(run, null, "在章节管理页没有找到「新建章节」入口。请确认已进入目标作品的章节管理页并且列表已加载完成，然后点“重试本章”。");
      return;
    }
    if (task.submitted) {
      await pauseAttention(run, task, "这一章之前已经点过提交，但结果未确认。请先到后台核对后再决定是否重试。", "E_ALREADY_SUBMITTED");
      return;
    }
    rebaseScheduleIfNeeded(run, idx);
    run.current = idx;
    run.stage = "opening";
    run.stageAt = Date.now();
    run._openClicks = 1;
    run.pauseRequested = false;
    pauseFlag = false;
    task.status = "filling";
    task.error = "";
    task.attempts = (task.attempts || 0) + 1;
    addLog(run, "info", `${task.title}：打开「新建章节」`);
    await saveRun(run);
    renderPanelSoon();
    clickEl(entry, true);
  }

  /* ============================== publish page ============================= */

  async function handlePublishPage(run, project) {
    const task = currentTask(run);
    if (!task) return;

    if (run.stage === "opening") {
      run.stage = "filling";
      run.stageAt = Date.now();
      task.status = "filling";
      await saveRun(run);
    }

    if (run.stage === "filling") {
      if (!project) project = await loadProject();
      await fillFlow(run, task, project);
      return;
    }
    if (run.stage === "submitting") {
      await driveAfterNext(run, task);
      return;
    }
    if (run.stage === "confirming") {
      await monitorConfirming(run, task);
    }
  }

  function isModifyChapterPage() {
    return /enter_from=modifychapter/.test(location.href) || /\/publish\/[^/?#]+\//.test(location.pathname);
  }

  async function fillFlow(run, task, project) {
    if (isModifyChapterPage()) {
      await pauseError(run, task, "当前打开的是“修改已有章节”页面，不是新建章节。为避免改到旧章，已停止填写。请回到章节管理页后重试。");
      return;
    }
    const risk = detectRisk();
    if (risk) { await pauseRisk(run, task, risk); return; }

    const chapter = project && project.chapters ? project.chapters[task.chapterIndex] : null;
    if (!chapter || !chapter.body) {
      await pauseError(run, task, "找不到这一章的正文数据。请回到扩展里重新导入文稿后再开始任务。");
      return;
    }

    const formReady = await waitFor(() => {
      dismissDraftPrompt();
      dismissVersionConflict();
      return findTitleInput() && findNumberInput() && findContentArea();
    }, 15000, 400);
    if (!formReady) {
      const risk2 = detectRisk();
      if (risk2) { await pauseRisk(run, task, risk2); return; }
      await pauseError(run, task, "未找到章节编辑器的章节号 / 标题 / 正文输入区，可能页面改版或加载超时。已停在点击「下一步」之前。");
      return;
    }
    await sleep(450);
    dismissDraftPrompt();
    dismissVersionConflict();

    let numEl = findNumberInput();
    let titleEl = findTitleInput();
    const numStr = String(task.number);
    const titleStr = task.suffix;

    await typeInto(numEl, numStr);
    await typeInto(titleEl, titleStr);
    await sleep(250);
    numEl = findNumberInput();
    titleEl = findTitleInput();
    if (!titleFieldsOk(numEl, titleEl, numStr, titleStr)) {
      // one refill attempt
      await typeInto(numEl, numStr);
      await typeInto(titleEl, titleStr);
      await sleep(350);
      numEl = findNumberInput();
      titleEl = findTitleInput();
      if (!titleFieldsOk(numEl, titleEl, numStr, titleStr)) {
        await pauseError(run, task, `章节号或标题写入后校验不一致（章节号="${compact(numEl && numEl.value, 20)}"，标题="${compact(titleEl && titleEl.value, 40)}"）。已在点击「下一步」前中止。`);
        return;
      }
    }

    const area = findContentArea();
    if (!area) {
      await pauseError(run, task, "未找到正文编辑区。已停在点击「下一步」之前。");
      return;
    }
    await fillContent(area, chapter.paragraphs);
    await sleep(1300);

    let verify = verifyEditorContent(area, chapter.paragraphs);
    if (!verify.ok) {
      // Wait a little longer once: the rich editor may still be registering the paste.
      await sleep(900);
      area2Refresh();
      verify = verifyEditorContent(findContentArea() || area, chapter.paragraphs);
      if (!verify.ok) {
        // One more explicit refill, then verify again.
        await fillContent(findContentArea() || area, chapter.paragraphs);
        await sleep(1500);
        verify = verifyEditorContent(findContentArea() || area, chapter.paragraphs);
        if (!verify.ok) {
          await pauseError(run, task, `正文写入校验不一致（编辑器 ${verify.actual} 字，期望 ${verify.expected} 字），已在点击「下一步」前中止。可以重试本章。`);
          return;
        }
      }
    }

    // Re-check title/number after the content settle, in case React reset them.
    numEl = findNumberInput();
    titleEl = findTitleInput();
    if (!titleFieldsOk(numEl, titleEl, numStr, titleStr)) {
      await typeInto(numEl, numStr);
      await typeInto(titleEl, titleStr);
      await sleep(350);
      if (!titleFieldsOk(findNumberInput(), findTitleInput(), numStr, titleStr)) {
        await pauseError(run, task, "填写正文后章节号/标题被页面重置，重新写入仍不一致。已停在点击「下一步」之前。");
        return;
      }
    }

    addLog(run, "info", `${task.title}：已填入 ${chapter.charCount} 字并通过回读校验`);

    if (run.pauseRequested || pauseFlag) {
      await pauseRun(run, "user", "已按你的请求在本章提交前暂停，本章尚未提交。", { keepStage: false });
      return;
    }

    if (run.mode === "test") {
      task.status = "filled";
      task.submitted = false;
      task.evidence = "";
      run.status = "paused";
      run.pausedCode = "test_done";
      run.pausedReason = "试填完成：已填入章节号、标题与正文，未点击「下一步」，未生成章节。";
      run.stage = "test_done";
      run.pauseRequested = false;
      addLog(run, "ok", `试填完成：${task.title} 已填入编辑器，未提交`);
      await saveRun(run);
      renderPanelSoon();
      return;
    }

    // Click 下一步 (or 发布) and drive the dialogs.
    let btn = findNextButton();
    if (!btn) {
      await pauseError(run, task, "未找到「下一步」按钮。已停在提交之前。");
      return;
    }
    if (isDisabled(btn)) {
      const enabled = await waitFor(() => {
        const b = findNextButton();
        return b && !isDisabled(b) ? b : null;
      }, 4500, 350);
      if (!enabled) {
        await pauseError(run, task, "「下一步」按钮不可用，可能是标题/正文校验未通过或页面仍在加载。已停在提交之前。");
        return;
      }
      btn = enabled;
    }

    task.submitted = false;
    task.status = "submitting";
    run.stage = "submitting";
    run.stageAt = Date.now();
    await saveRun(run);
    addLog(run, "info", `${task.title}：点击「下一步」`);
    clickEl(btn);
    renderPanelSoon();
    await driveAfterNext(run, task);
  }

  function area2Refresh() { /* placeholder to keep flow readable */ }

  function titleFieldsOk(numEl, titleEl, numStr, titleStr) {
    if (!numEl || !titleEl) return false;
    return String(numEl.value || "").trim() === numStr && String(titleEl.value || "").trim() === titleStr;
  }

  function normContent(s) {
    return String(s || "").replace(/[\s\u200b-\u200d\u2060\ufeff]+/g, "");
  }

  function verifyEditorContent(area, paragraphs) {
    const expected = normContent(paragraphs.join(""));
    const raw = (area && (area.innerText || area.textContent)) || "";
    const actual = normContent(raw);
    return { ok: actual === expected, actual: actual.length, expected: expected.length };
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function setNativeValue(el, value) {
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(el, value);
  }

  async function typeInto(el, text) {
    if (!el) return;
    el.focus();
    setNativeValue(el, "");
    el.dispatchEvent(new Event("input", { bubbles: true }));
    let cur = "";
    for (const ch of String(text || "")) {
      cur += ch;
      setNativeValue(el, cur);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      await sleep(rand(18, 55));
    }
    el.dispatchEvent(new Event("change", { bubbles: true }));
    if (String(el.value || "") !== String(text || "")) {
      // Some controlled inputs only accept a single native setter call.
      setNativeValue(el, String(text || ""));
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  function selectAllIn(area) {
    try {
      area.focus();
      const range = document.createRange();
      range.selectNodeContents(area);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (_) { /* ignore */ }
  }

  async function fillContent(area, paragraphs) {
    const text = paragraphs.join("\n");
    const html = paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("");

    // 1) Synthetic paste — ProseMirror's own paste handler registers the transaction.
    selectAllIn(area);
    try {
      const dt = new DataTransfer();
      dt.setData("text/html", html);
      dt.setData("text/plain", text);
      area.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
    } catch (_) { /* ignore */ }
    await sleep(420);
    if (verifyEditorContent(area, paragraphs).ok) return;

    // 2) execCommand insertText — works with editors that listen to beforeinput.
    selectAllIn(area);
    try { document.execCommand("insertText", false, text); } catch (_) { /* ignore */ }
    await sleep(420);
    if (verifyEditorContent(area, paragraphs).ok) return;

    // 3) Direct DOM fallback (same approach as community tools): replace content and notify.
    try {
      area.innerHTML = html;
      area.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: false, inputType: "insertText", data: null }));
    } catch (_) { /* ignore */ }
  }

  /* ------------------------- driving dialogs after Next -------------------- */

  async function driveAfterNext(run, task) {
    const start = Date.now();
    let lastClickAt = start;
    let extraClicks = 0;
    let sawSubmitSignal = false;

    while (Date.now() - start < 100000) {
      if (pageType() === "manage" || pageType() === "other") return; // navigation handled by tick

      const risk = detectRisk();
      if (risk) { await pauseRisk(run, task, risk); return; }

      const bodyText = (document.body && document.body.innerText) || "";
      if (/正在为你检测风险内容|正在检测|内容检测中/.test(bodyText) && !visibleDialogs().length) {
        await sleep(900);
        continue;
      }

      if (dismissDraftPrompt()) { await sleep(600); continue; }
      if (dismissVersionConflict()) { await sleep(800); continue; }

      const dialogs = visibleDialogs();
      const dTexts = dialogs.map((d) => norm(textOf(d)));

      // A) Publish settings dialog (must be checked before generic dialogs).
      const publishDlg = findPublishDialog();
      if (publishDlg) {
        if (!sawSubmitSignal) { sawSubmitSignal = true; task.submitted = true; await saveRun(run); }
        await handlePublishDialog(run, task, publishDlg);
        return;
      }

      // B) "请选择内容检测方式" dialog — pick 仅基础检测 (unlimited); fall back to 全面检测.
      const detIdx = dTexts.findIndex((t) => t.includes("内容检测方式"));
      if (detIdx >= 0) {
        if (!sawSubmitSignal) { sawSubmitSignal = true; task.submitted = true; await saveRun(run); }
        const dlg = dialogs[detIdx];
        const b = findButtonByText(dlg, ["仅基础检测"]) || findButtonByText(dlg, ["全面检测"]);
        if (b) {
          addLog(run, "info", `内容检测方式：选择「${compact(b.textContent, 16)}」`);
          clickEl(b);
          await sleep(1200);
          continue;
        }
        await pauseAttention(run, task, `检测方式弹窗里找不到可点击的选项：“${compact(textOf(dlg), 80)}”。请人工处理。`, "E_DETECT_BUTTON");
        return;
      }

      // C) Typo / other "continue anyway" dialog.
      const typoIdx = dTexts.findIndex((t) => t.includes("错别字") && /提交|继续|忽略|确认/.test(t));
      if (typoIdx >= 0) {
        if (!sawSubmitSignal) { sawSubmitSignal = true; task.submitted = true; await saveRun(run); }
        const dlg = dialogs[typoIdx];
        const b = findButtonByText(dlg, ["提交", "继续提交", "确认提交", "仍要提交", "忽略并提交", "忽略"]);
        if (b) {
          addLog(run, "info", "已跳过平台的错别字修改提示，继续提交");
          clickEl(b);
          await sleep(1000);
          continue;
        }
      }

      // D) Optional risk-detection upsell — decline it.
      const upsellIdx = dTexts.findIndex((t) => (t.includes("内容风险检测") || t.includes("全面检测")) && /取消|暂不|跳过|以后再说/.test(t) && !t.includes("内容检测方式"));
      if (upsellIdx >= 0) {
        const dlg = dialogs[upsellIdx];
        const b = findButtonByText(dlg, ["取消", "暂不", "跳过", "以后再说"]);
        if (b) {
          addLog(run, "info", "跳过可选的内容风险检测推荐");
          clickEl(b);
          await sleep(800);
          continue;
        }
      }

      // E) First-run guide / notice modals with a safe dismiss button.
      const infoIdx = dTexts.findIndex((t) => /知道了|我知道了|跳过引导|开始创作|开始使用/.test(t));
      if (infoIdx >= 0) {
        const dlg = dialogs[infoIdx];
        const b = findButtonByText(dlg, ["知道了", "我知道了", "跳过", "开始创作", "开始使用"]);
        if (b) {
          clickEl(b);
          await sleep(750);
          continue;
        }
      }

      if (dialogs.length) {
        // Give animations a moment, then hand an unknown dialog to the user.
        if (!sawSubmitSignal) { sawSubmitSignal = true; task.submitted = true; await saveRun(run); }
        if (Date.now() - lastClickAt > 1800 || !sawSubmitSignal) {
          const desc = dTexts.map((t) => compact(t, 48)).join(" ｜ ");
          await pauseAttention(run, task, `遇到尚未适配的弹窗：「${desc}」。请查看页面并人工处理；若已生成章节，请在后台核对。`, "E_UNKNOWN_DIALOG");
          return;
        }
      }

      // No dialog visible: maybe the Next click did not register, or it is still loading.
      if (!dialogs.length && !task.submitted) {
        if (Date.now() - lastClickAt > 5200 && extraClicks < 2) {
          const b = findNextButton();
          if (b && !isDisabled(b)) {
            clickEl(b);
            extraClicks++;
            lastClickAt = Date.now();
            addLog(run, "info", "未出现检测/发布弹窗，重试点击「下一步」");
          }
        } else if (Date.now() - lastClickAt > 15000 && extraClicks >= 2) {
          await pauseAttention(run, task, "点击「下一步」后长时间没有出现检测或发布弹窗。请人工查看页面：若已进入下一步请处理，若没有请重试本章。", "E_NO_DIALOG");
          return;
        }
      }

      await sleep(700);
    }

    if (pageType() === "publish") {
      await pauseAttention(run, task, "处理发布弹窗超时（约 100 秒）。请人工查看当前页面，并到后台核对本章是否已经生成。", "E_TIMEOUT");
    }
  }

  /* --------------------------- publish settings dialog -------------------- */

  async function handlePublishDialog(run, task, dlg) {
    if (run.mode === "draft") {
      await saveDraftFlow(run, task, dlg);
      return;
    }

    // 1) AI declaration — must match the user's explicit choice.
    const aiRes = await setAiDeclaration(run, task);
    if (!aiRes.ok) {
      await pauseAttention(run, task, `${aiRes.reason}。章节草稿可能已经生成，请到后台核对后再处理。`, "E_AI_CHOICE");
      return;
    }

    // 2) Turn on 定时发布 and set date/time.
    const dtRes = await setScheduleDateTime(task.publishAt);
    if (!dtRes.ok) {
      await pauseAttention(run, task, `定时设置没有完成：${dtRes.reason}。章节草稿可能已经生成，尚未确认发布；请到后台核对后再处理。`, "E_SCHEDULE_SETUP");
      return;
    }

    // 3) Click 确认发布 exactly once, then wait for an authoritative result.
    const fresh = findPublishDialog();
    if (!fresh) {
      await pauseAttention(run, task, "发布设置弹窗在确认前消失了。请到后台核对本章状态后再处理。", "E_DIALOG_GONE");
      return;
    }
    closePickerDropdowns(fresh);
    await sleep(420);
    const footer = fresh.querySelector(".arco-modal-footer") || fresh;
    const confirmBtns = [...footer.querySelectorAll("button.arco-btn-primary, button")].filter(isVisible);
    const confirmBtn = confirmBtns.find((b) => norm(b.textContent).includes("确认发布")) || confirmBtns.find((b) => norm(b.textContent) === "发布" || norm(b.textContent) === "确认");
    if (!confirmBtn) {
      await pauseAttention(run, task, "在发布设置弹窗里找不到「确认发布」按钮。请人工查看页面后再处理。", "E_CONFIRM_BUTTON");
      return;
    }
    if (isDisabled(confirmBtn)) {
      await pauseAttention(run, task, "「确认发布」按钮当前不可点击，可能是定时时间校验未通过。请查看弹窗内的提示。", "E_CONFIRM_DISABLED");
      return;
    }

    task.submitted = true;
    task.status = "confirming";
    run.stage = "confirming";
    run.stageAt = Date.now();
    await saveRun(run);
    addLog(run, "info", `${task.title}：提交定时发布（${formatCN(task.publishAt)}）`);
    clickEl(confirmBtn);
    renderPanelSoon();
    await sleep(900);
    await monitorConfirming(run, task);
  }

  function scheduleSwitchIn(dlg) {
    const switches = [...dlg.querySelectorAll('.arco-switch, button[role="switch"], [role="switch"]')].filter(isVisible);
    if (!switches.length) return null;
    const labeled = switches.find((sw) => {
      let p = sw.parentElement;
      for (let i = 0; i < 4 && p && p !== dlg; i++, p = p.parentElement) {
        if (/定时发布|定时/.test(norm(p.textContent || ""))) return true;
      }
      return false;
    });
    return labeled || switches[0];
  }

  function switchOn(sw) {
    if (!sw) return false;
    return sw.getAttribute("aria-checked") === "true" || sw.classList.contains("arco-switch-checked") || sw.classList.contains("checked");
  }

  function radioChoices(dlg, wantText) {
    return [...(dlg || document).querySelectorAll("label.arco-radio, .arco-radio")]
      .filter(isVisible)
      .filter((l) => norm(l.textContent) === wantText);
  }

  function radioGroupChecked(label) {
    if (!label) return false;
    const input = label.querySelector('input[type="radio"]');
    return label.classList.contains("arco-radio-checked") || !!(input && input.checked);
  }

  async function setAiDeclaration(run, task) {
    let dlg = findPublishDialog();
    if (!dlg) return { ok: false, reason: "发布设置弹窗已消失，无法选择 AI 声明" };
    const want = run.useAI === "yes" ? "是" : "否";
    const other = want === "是" ? "否" : "是";

    // The AI question is a 是/否 radio group. Prefer the group whose surrounding text mentions AI;
    // if the surrounding text is not attributable, use the first 是/否 group (verified community layout).
    let aiGroupIndex = -1;
    const groups = [...dlg.querySelectorAll(".arco-radio-group")].filter(isVisible);
    const pairs = groups.filter((group) => {
      const texts = [...group.querySelectorAll("label.arco-radio, .arco-radio")].filter(isVisible).map((l) => norm(l.textContent));
      return texts.includes("是") && texts.includes("否");
    });
    for (let gi = 0; gi < pairs.length; gi++) {
      const group = pairs[gi];
      let p = group.parentElement;
      for (let k = 0; k < 5 && p && p !== dlg; k++, p = p.parentElement) {
        const own = norm(p.textContent).split(norm(group.textContent)).join("");
        if (/是否使用AI|使用AI|AI生成|人工智能/.test(own)) { aiGroupIndex = gi; break; }
      }
      if (aiGroupIndex >= 0) break;
    }
    if (aiGroupIndex < 0) aiGroupIndex = 0;
    if (!pairs.length && !radioChoices(dlg, "是").length) return { ok: false, reason: "找不到「是否使用AI」单选组" };

    const locate = (d) => {
      const gs = [...(d || document).querySelectorAll(".arco-radio-group")].filter(isVisible).filter((group) => {
        const texts = [...group.querySelectorAll("label.arco-radio, .arco-radio")].filter(isVisible).map((l) => norm(l.textContent));
        return texts.includes("是") && texts.includes("否");
      });
      const g = gs[aiGroupIndex] || gs[0];
      if (g) {
        const labels = [...g.querySelectorAll("label.arco-radio, .arco-radio")].filter(isVisible);
        return { label: labels.find((l) => norm(l.textContent) === want) || null, sibling: labels.find((l) => norm(l.textContent) === other) || null };
      }
      // No group wrapper: at least avoid picking another question's 是/否 by requiring close siblings.
      const label = radioChoices(d, want)[0] || null;
      return { label, sibling: radioChoices(d, other)[0] || null };
    };

    let found = locate(dlg);
    if (!found.label) return { ok: false, reason: `「是否使用AI」里没有「${want}」选项` };

    if (!radioGroupChecked(found.label)) {
      const input = found.label.querySelector('input[type="radio"]');
      clickEl(input || found.label);
      await sleep(360);
      dlg = findPublishDialog() || dlg;
      found = locate(dlg);
      if (!radioGroupChecked(found.label)) {
        clickEl(found.label);
        await sleep(360);
        dlg = findPublishDialog() || dlg;
        found = locate(dlg);
      }
      if (!radioGroupChecked(found.label)) {
        return { ok: false, reason: `未能选中「是否使用AI：${want}」` };
      }
    }
    addLog(run, "info", `AI 声明：${want === "yes" ? "是（AI 生成/辅助）" : "否（本人原创）"}`);
    return { ok: true };
  }

  async function setScheduleDateTime(publishAt) {
    const target = new Date(publishAt);
    let dlg = findPublishDialog();
    if (!dlg) return { ok: false, reason: "发布设置弹窗不存在" };

    let sw = scheduleSwitchIn(dlg);
    if (!sw) return { ok: false, reason: "找不到「定时发布」开关" };
    if (!switchOn(sw)) {
      clickEl(sw);
      await sleep(900);
      dlg = findPublishDialog() || dlg;
      sw = scheduleSwitchIn(dlg);
      if (!switchOn(sw)) {
        clickEl(sw);
        await sleep(900);
        dlg = findPublishDialog() || dlg;
        sw = scheduleSwitchIn(dlg);
      }
      if (!switchOn(sw)) return { ok: false, reason: "「定时发布」开关没有打开" };
    }
    await sleep(750);

    dlg = findPublishDialog() || dlg;
    const pickerInputs = [...dlg.querySelectorAll(".arco-picker input, input.arco-picker-input, .arco-picker-start-time")].filter(isVisible);
    let dateInput = pickerInputs.find((i) => /\d{4}[-/.年]\d{1,2}/.test(i.value || "")) || pickerInputs.find((i) => /日期/.test(i.placeholder || "")) || pickerInputs[0] || null;
    let timeInput = pickerInputs.find((i) => i !== dateInput && (/^\d{1,2}:\d{2}/.test(i.value || "") || /时间/.test(i.placeholder || ""))) || null;
    if (!dateInput) return { ok: false, reason: "打开定时后没有找到日期输入框" };

    const dres = await pickArcoDate(dateInput, target);
    if (!dres.ok) return dres;

    dlg = findPublishDialog() || dlg;
    // Re-locate inputs: React may re-render the picker after the date is chosen.
    const pickerInputs2 = [...dlg.querySelectorAll(".arco-picker input, input.arco-picker-input, .arco-picker-start-time")].filter(isVisible);
    dateInput = pickerInputs2.find((i) => /\d{4}[-/.年]\d{1,2}/.test(i.value || "")) || dateInput;
    timeInput = pickerInputs2.find((i) => i !== dateInput && (/^\d{1,2}:\d{2}/.test(i.value || "") || /时间/.test(i.placeholder || ""))) || timeInput;
    const wantTime = `${pad2(target.getHours())}:${pad2(target.getMinutes())}`;

    if (timeInput) {
      const curTime = String(timeInput.value || "").slice(0, 5);
      if (curTime !== wantTime) {
        const tres = await pickArcoTime(timeInput, target);
        if (!tres.ok) return tres;
      }
    }
    closePickerDropdowns(findPublishDialog() || dlg);
    await sleep(400);

    // Verify both values landed before allowing the submit click.
    const fresh = findPublishDialog() || dlg;
    const vals = [...fresh.querySelectorAll("input")].filter(isVisible).map((i) => String(i.value || ""));
    const y = target.getFullYear(), m = target.getMonth() + 1, d = target.getDate();
    const dateCandidates = [`${y}-${pad2(m)}-${pad2(d)}`, `${y}/${m}/${d}`, `${y}/${pad2(m)}/${pad2(d)}`, `${y}年${m}月${d}日`, `${y}年${pad2(m)}月${pad2(d)}日`];
    const hasDate = vals.some((v) => dateCandidates.some((c) => v.includes(c)));
    const hasTime = vals.some((v) => v === wantTime || v.startsWith(wantTime) || v.includes(` ${wantTime}`));
    if (!hasDate) return { ok: false, reason: `日期没有写入输入框（期望 ${y}-${pad2(m)}-${pad2(d)}，当前值：${compact(vals.join(" / "), 60)}）` };
    if (!hasTime) return { ok: false, reason: `时间没有写入输入框（期望 ${wantTime}，当前值：${compact(vals.join(" / "), 60)}）` };
    return { ok: true };
  }

  function closePickerDropdowns(dlg) {
    const spot = (dlg && (dlg.querySelector(".arco-modal-header, .arco-modal-title, .arco-modal-content") || dlg));
    if (!spot) return;
    try {
      const r = spot.getBoundingClientRect();
      const opts = { bubbles: true, cancelable: true, view: window, button: 0, clientX: Math.round(r.left + 12), clientY: Math.round(r.top + 10) };
      spot.dispatchEvent(new MouseEvent("mousedown", opts));
      spot.dispatchEvent(new MouseEvent("mouseup", opts));
    } catch (_) { /* ignore */ }
  }

  function visibleCalendarPanel() {
    const panels = [...document.querySelectorAll(".arco-picker-container")].filter(isVisible);
    return panels.find((p) => p.querySelector(".arco-picker-cell")) || panels[0] || null;
  }

  function parseYM(text) {
    const m = String(text || "").match(/(\d{4})\s*[年\-/.]\s*(\d{1,2})/);
    return m ? (+m[1]) * 12 + (+m[2] - 1) : null;
  }

  async function pickArcoDate(input, target) {
    const wrapper = input.closest(".arco-picker") || input;
    input.focus();
    clickEl(wrapper);
    const panel = await waitFor(() => visibleCalendarPanel(), 3000, 150);
    if (!panel) return { ok: false, reason: "点击日期输入框后没有出现日历面板" };
    await sleep(250);

    const targetYM = target.getFullYear() * 12 + target.getMonth();
    let headerYM = null;
    for (let i = 0; i < 120; i++) {
      const header = panel.querySelector(".arco-picker-header-value");
      headerYM = parseYM(header ? header.textContent : panel.textContent);
      if (headerYM === null) break;
      if (headerYM === targetYM) break;
      const icons = [...panel.querySelectorAll(".arco-picker-header-icon")].filter(isVisible);
      // Order in Arco DatePicker: [double-left, left, right, double-right]
      const icon = targetYM > headerYM ? icons[2] : icons[1];
      if (!icon) return { ok: false, reason: "日历缺少翻月按钮" };
      clickEl(icon);
      await sleep(280);
    }
    if (headerYM !== targetYM) return { ok: false, reason: `日历无法翻到 ${target.getFullYear()} 年 ${target.getMonth() + 1} 月` };

    const cells = [...panel.querySelectorAll(".arco-picker-cell.arco-picker-cell-in-view:not(.arco-picker-cell-disabled)")].filter(isVisible);
    const cell = cells.find((c) => {
      const v = c.querySelector(".arco-picker-date-value");
      return String((v ? v.textContent : c.textContent) || "").trim() === String(target.getDate());
    });
    if (!cell) return { ok: false, reason: `日历里没有可点击的 ${target.getDate()} 日` };
    clickEl(cell);
    await sleep(520);
    return { ok: true };
  }

  function visibleTimePanel() {
    return [...document.querySelectorAll(".arco-timepicker-container")].find(isVisible) || null;
  }

  async function pickArcoTime(input, target) {
    let panel = visibleTimePanel();
    if (!panel) {
      const wrapper = input.closest(".arco-picker") || input;
      input.focus();
      clickEl(wrapper);
      panel = await waitFor(() => visibleTimePanel(), 3000, 150);
    }
    if (!panel) return { ok: false, reason: "点击时间输入框后没有出现时间面板" };
    await sleep(250);

    const cols = [...panel.querySelectorAll(".arco-timepicker-list")].filter(isVisible);
    if (cols.length < 2) return { ok: false, reason: "时间面板缺少小时/分钟列" };
    const wants = [pad2(target.getHours()), pad2(target.getMinutes())];
    for (let c = 0; c < 2; c++) {
      const cells = [...cols[c].querySelectorAll(".arco-timepicker-cell")].filter(isVisible);
      const cell = cells.find((x) => {
        const inner = x.querySelector(".arco-timepicker-cell-inner") || x;
        const t = String(inner.textContent || "").trim();
        return t === wants[c] || String(parseInt(t, 10)) === String(parseInt(wants[c], 10)) && /^\d{1,2}$/.test(t);
      });
      if (!cell) return { ok: false, reason: `时间面板里找不到 ${wants[c]}` };
      try { cell.scrollIntoView({ block: "center" }); } catch (_) { /* ignore */ }
      await sleep(160);
      clickEl(cell);
      await sleep(260);
    }
    const confirm = [...panel.querySelectorAll("button")].filter(isVisible).find((b) => norm(b.textContent) === "确定");
    if (!confirm) return { ok: false, reason: "时间面板缺少「确定」按钮" };
    clickEl(confirm);
    await sleep(420);
    return { ok: true };
  }

  /* ------------------------- draft flow ------------------------- */

  async function saveDraftFlow(run, task, dlg) {
    let fresh = findPublishDialog() || dlg;
    const closeBtn = fresh.querySelector(".arco-modal-close-icon, .arco-modal-close, .arco-icon-close, [aria-label='Close']") || findButtonByText(fresh, ["取消", "关闭"]);
    if (closeBtn) clickEl(closeBtn);
    else {
      try { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 27, bubbles: true })); } catch (_) { /* ignore */ }
    }
    await sleep(850);

    // If a "放弃发布" confirmation appears, accept it; the chapter record is already saved as a draft.
    for (let i = 0; i < 3; i++) {
      const secondary = visibleDialogs().find((d) => !isPublishDialogEl(d) && d !== fresh);
      if (!secondary) break;
      const b = findButtonByText(secondary, ["确定", "确认", "放弃", "确认放弃", "仍要取消", "继续放弃"]);
      if (!b) break;
      clickEl(b);
      await sleep(700);
    }
    await sleep(500);

    const stillDialog = findPublishDialog();
    if (stillDialog) {
      await pauseAttention(run, task, "未能关闭发布设置弹窗，请人工查看页面后再处理。", "E_DRAFT_DIALOG");
      return;
    }

    await completeSuccess(run, task, "draft", `${task.title}：已存入草稿箱（请在后台草稿箱抽查）`);
    const after = await loadRun().catch(() => null);
    const cur = after && after.run;
    if (cur && cur.id === run.id) {
      // Return to the chapter list so the next chapter starts from a clean page.
      await sleep(350);
      leaveToManage(run);
    }
  }

  function leaveToManage(run) {
    try { sessionStorage.removeItem(NET_KEY); } catch (_) { /* ignore */ }
    try { window.location.href = run.manageUrl; } catch (_) { /* ignore */ }
  }

  /* ------------------------- result handling ------------------------- */

  function saveNetMessage(data) {
    try {
      const runPromise = loadRun();
      runPromise.then(({ run }) => {
        if (!run || run.tabId !== tabId) return;
        const rec = { ...data, runId: run.id, taskIndex: run.current, savedAt: Date.now() };
        try { sessionStorage.setItem(NET_KEY, JSON.stringify(rec)); } catch (_) { /* ignore */ }
      }).catch(() => {});
    } catch (_) { /* ignore */ }
  }

  function readNetResult(run, task) {
    try {
      const raw = sessionStorage.getItem(NET_KEY);
      if (!raw) return null;
      const rec = JSON.parse(raw);
      if (!rec || rec.runId !== run.id) return null;
      const idx = run.current != null ? run.current : rec.taskIndex;
      if (rec.taskIndex != null && idx != null && rec.taskIndex !== idx) return null;
      if (run.stageAt && rec.savedAt && rec.savedAt < run.stageAt - 12000) return null;
      return rec;
    } catch (_) { return null; }
  }

  function clearNetResult() {
    try { sessionStorage.removeItem(NET_KEY); } catch (_) { /* ignore */ }
  }

  function isTransientNet(rec) {
    if (!rec || rec.ok) return false;
    return String(rec.code) === "-1010" || /频繁|稍后再试|稍后重试|请重试|too frequent|try again|rate ?limit/i.test(rec.message || "");
  }

  function findVisibleError() {
    const sels = [
      ".publish-confirm-container-new .card-error-line", ".card-error-line",
      ".arco-message-error", ".arco-notification-error", ".arco-form-item-message", ".arco-form-message",
    ];
    for (const s of sels) {
      for (const el of [...document.querySelectorAll(s)].filter(isVisible)) {
        const t = compact(el.textContent, 120);
        if (t.length > 1 && !/错别字|忽略|替换/.test(t)) return t;
      }
    }
    return "";
  }

  async function monitorConfirming(run, task) {
    const start = run.stageAt || Date.now();
    let sawTransient = false;
    let clearSince = 0;
    while (Date.now() - start < 25000) {
      if (pageType() === "manage" || pageType() === "other") return; // verifyReturnedFromConfirm on the new page

      const net = readNetResult(run, task);
      if (net) {
        if (net.ok) {
          clearNetResult();
          await completeSuccess(run, task, "api", `${task.title}：已提交定时发布（${formatCN(task.publishAt)}）`);
          if (pageType() === "publish") { await sleep(500); leaveToManage(run); }
          return;
        }
        if (isTransientNet(net)) {
          if (!sawTransient) { sawTransient = true; addLog(run, "warn", "平台提示操作较频繁，正在等待页面自动重试"); }
          clearNetResult();
          await sleep(1200);
          continue;
        }
        await pauseAttention(run, task, `番茄发布接口返回失败：${net.message || ("code=" + net.code)}。请到后台核对本章状态后再处理。`, "E_API_REJECTED");
        return;
      }

      const risk = detectRisk();
      if (risk) {
        await pauseAttention(run, task, `提交后出现「${risk}」。请在当前页面完成验证，然后到后台核对本章是否已经生成，再选择处理方式。`, "E_RISK_AFTER_SUBMIT");
        return;
      }

      const err = findVisibleError();
      if (err) {
        await pauseAttention(run, task, `番茄返回错误：${err}。请查看当前页面并到后台核对本章状态。`, "E_PLATFORM_ERROR");
        return;
      }

      const dialogs = visibleDialogs();
      if (!dialogs.length) {
        // Some scheduled submissions close the dialog without changing the URL and without a
        // hookable response. If it stays closed and quiet for 3.4s, treat it as submitted.
        if (!clearSince) clearSince = Date.now();
        if (Date.now() - clearSince >= 3400 && Date.now() - start >= 3400) {
          await completeSuccess(run, task, "dialog", `${task.title}：已提交定时发布（${formatCN(task.publishAt)}）`);
          if (pageType() === "publish") { await sleep(400); leaveToManage(run); }
          return;
        }
        await sleep(650);
        continue;
      }
      clearSince = 0;

      const publishDlg = findPublishDialog();
      const secondary = dialogs.find((d) => d !== publishDlg && !isPublishDialogEl(d) && /(确认发布|继续发布|仍要发布|确认提交|确定发布|确认|继续)/.test(norm(textOf(d))) && !/(是否使用AI|定时发布|内容检测方式)/.test(norm(textOf(d))));
      if (secondary) {
        const b = findButtonByText(secondary, ["确认发布", "继续发布", "仍要发布", "确认提交", "确定发布", "确定", "确认", "继续"]);
        if (b) {
          addLog(run, "info", "处理发布二次确认弹窗");
          clickEl(b);
          await sleep(1300);
          continue;
        }
      }
      await sleep(700);
    }

    if (pageType() === "publish") {
      await pauseAttention(run, task, "点击「确认发布」后 25 秒内没有等到平台确认。请查看当前页面（可能需要二次确认或仍在提交），并到后台核对本章是否已经生成。", "E_CONFIRM_TIMEOUT");
    }
  }

  async function verifyReturnedFromConfirm(run, task) {
    if (!task) {
      run.current = null;
      run.stage = "idle";
      await saveRun(run);
      return;
    }
    const net = readNetResult(run, task);
    if (net && !net.ok) {
      if (isTransientNet(net)) { clearNetResult(); }
      else {
        await pauseAttention(run, task, `番茄发布接口返回失败：${net.message || ("code=" + net.code)}。请到后台核对本章状态后再处理。`, "E_API_REJECTED");
        return;
      }
    }
    const top = pageType() === "manage" ? window.scrollY : 0;
    if (top !== 0) { /* noop */ }
    clearNetResult();
    const evidence = net && net.ok ? "api" : "url";
    await completeSuccess(run, task, evidence, `${task.title}：已提交定时发布（${formatCN(task.publishAt)}）`);
  }

  async function completeSuccess(run, task, evidence, logText) {
    const now = Date.now();
    task.status = "done";
    task.submitted = true;
    task.doneAt = now;
    task.evidence = evidence;
    task.error = "";
    run.current = null;
    addLog(run, "ok", logText || `${task.title}：已提交`);
    await addLedger(run, task);

    const pendingIdx = nextPendingIndex(run);
    if (pendingIdx < 0) {
      await finishRun(run, run.mode === "draft" ? "全部章节已存入草稿箱" : "全部章节已提交定时发布");
      return;
    }
    run.stage = "waiting";
    run.nextRunAt = now + pacingDelay(run.mode);
    if (run.pauseRequested || pauseFlag) {
      run.status = "paused";
      run.pausedCode = "user";
      run.pausedReason = "已按你的请求在本章提交完成后暂停。点击“继续任务”接着处理下一章。";
      run.pauseRequested = false;
      pauseFlag = false;
      addLog(run, "info", "本章完成后已暂停");
    } else {
      addLog(run, "info", run.mode === "schedule" ? "稳健节奏：等待 5–7 分钟后处理下一章" : "等待约 20–35 秒后处理下一章");
    }
    try { await saveRun(run); } catch (_) { /* cancelled */ }
    renderPanelSoon();
  }

  /* ================================== tick ================================= */

  async function tick(reason) {
    if (stopped) return;
    if (!runtimeAlive()) { stopConductor(); return; }
    if (busy) { pendingTick = true; return; }
    busy = true;
    try {
      await myTabId();
      if (tabId == null) return;
      const data = await ext.storage.local.get("fq_run");
      const run = data.fq_run || null;
      const project = null; // loaded lazily in handlePublishPage only when filling a chapter
      if (!run || run.tabId !== tabId) {
        pauseFlag = false;
        renderPanel(null);
        return;
      }
      if (run.status === "running") { if (run.pauseRequested) pauseFlag = true; }
      else pauseFlag = false;
      renderPanel(run);
      if (run.status !== "running") return;

      const pt = pageType();
      if (pt === "other") {
        // The tab was navigated somewhere unexpected while a task was active.
        if (["opening", "filling", "submitting", "confirming"].includes(run.stage)) {
          // Let the page finish navigating; if after 12s we are still not on a writer page, pause.
          if (Date.now() - (run.stageAt || Date.now()) > 12000) {
            await pauseError(run, currentTask(run), "当前标签页已离开作家后台的工作页面。请回到该作品的章节管理页后重试。");
          }
        } else if (run.stage === "idle" && nextPendingIndex(run) >= 0) {
          await pauseError(run, null, `当前标签页不在作品（ID ${run.bookId}）的章节管理页，无法开始下一章。请回到章节管理页后点“重试本章”。`);
        } else if (run.stage === "waiting" && run.nextRunAt && Date.now() >= run.nextRunAt && nextPendingIndex(run) >= 0) {
          await pauseError(run, null, `当前标签页不在作品（ID ${run.bookId}）的章节管理页，无法开始下一章。请回到章节管理页后点“重试本章”。`);
        }
        return;
      }
      if (pt === "manage") await handleManagePage(run);
      else if (pt === "publish") await handlePublishPage(run, project);
    } catch (e) {
      if (String((e && e.message) || e) !== "__CANCELLED__") console.warn("[番茄发布助手]", e);
    } finally {
      busy = false;
      if (pendingTick) { pendingTick = false; setTimeout(() => tick("queued"), 60); }
    }
  }

  /* ============================== floating panel =========================== */

  function ensurePanel() {
    if (panelHost) return;
    panelHost = document.createElement("div");
    panelHost.id = "fq-publisher-panel-host";
    panelHost.style.cssText = "all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483645;font-family:'Microsoft YaHei','PingFang SC',system-ui,sans-serif;";
    panelRoot = panelHost.attachShadow({ mode: "open" });
    document.documentElement.appendChild(panelHost);
    panelRoot.addEventListener("click", (e) => {
      const btn = e.target.closest && e.target.closest("[data-fq-toggle]");
      if (btn) { panelCollapsed = !panelCollapsed; panelSig = ""; renderPanelSoon(); }
    });
  }

  function panelStatus(run) {
    if (!run) return "";
    if (run.status === "done") return { title: "全部处理完成", desc: run.mode === "draft" ? "草稿已逐章保存，请到后台草稿箱检查。" : "已提交，最终发布与过审以平台为准。" };
    if (run.status === "paused") {
      if (run.pausedCode === "test_done") return { title: "试填完成（未提交）", desc: "请检查页面；回到扩展里点“新建任务”开始正式发布。" };
      if (run.pausedCode === "attention") return { title: "需要核对本章", desc: "请到扩展弹窗查看提示，先到后台核对后再处理。" };
      if (run.pausedCode === "risk") return { title: "已暂停 · 需要安全验证", desc: "请在本页手动完成验证，再回扩展点“继续任务”。" };
      if (run.pausedCode === "error") return { title: "已暂停 · 可重试", desc: "本章未提交。请回扩展弹窗查看原因并重试。" };
      return { title: "已暂停", desc: "请回扩展弹窗点“继续任务”。" };
    }
    if (run.status === "running") {
      if (run.pauseRequested) return { title: "本章结束后暂停", desc: "当前章节正在安全收尾。" };
      if (run.stage === "waiting") return { title: "等待下一章", desc: "稳健节奏约 5–7 分钟；关闭弹窗不影响运行。" };
      if (run.stage === "opening") return { title: "打开新建章节", desc: "正在进入章节编辑器…" };
      if (run.stage === "filling") return { title: "填写标题与正文", desc: "写入后会回读校验，不会盲提交。" };
      if (run.stage === "submitting") return { title: "处理检测 / 发布弹窗", desc: "按页面提示自动选择并填写定时…" };
      if (run.stage === "confirming") return { title: "等待平台确认", desc: "已点击发布，等待平台返回结果…" };
      return { title: "准备开始", desc: "任务已就绪。" };
    }
    return { title: run.status, desc: "" };
  }

  function renderPanel(run) {
    if (!run) {
      if (panelHost) panelHost.style.display = "none";
      panelSig = "";
      return;
    }
    ensurePanel();
    panelHost.style.display = "block";
    const st = panelStatus(run);
    const c = counts(run);
    const activeTask = currentTask(run);
    const focus = activeTask || run.tasks.find((t) => t.status === "pending") || run.tasks.find((t) => t.status === "unknown" || t.status === "failed") || null;
    const sig = JSON.stringify([panelCollapsed, st.title, st.desc, c.done, c.active, focus ? focus.title : "", run.pausedCode || "", run.status, run.stage, run.pauseRequested, (run.pausedReason || "").slice(0, 30)]);
    if (sig === panelSig) return;
    panelSig = sig;

    const tone = run.status === "paused" ? (run.pausedCode === "test_done" ? "ok" : "warn") : run.status === "done" ? "ok" : "run";
    const accent = tone === "warn" ? "#B36A0B" : tone === "ok" ? "#2E7D5B" : "#DF4A30";
    const safe = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    panelRoot.innerHTML = `
      <style>
        .fq-card{width:244px;background:#fffdf9;border:1px solid #e6d7c6;border-radius:14px;box-shadow:0 10px 28px rgba(60,35,18,.18);color:#2b221d;overflow:hidden;font-size:12px;line-height:1.5;}
        .fq-head{display:flex;align-items:center;gap:7px;padding:8px 10px;background:#fbf5ec;border-bottom:1px solid #efe2d2;}
        .fq-dot{width:7px;height:7px;border-radius:50%;background:${accent};flex:0 0 auto;}
        .fq-brand{font-weight:700;font-size:11.5px;letter-spacing:.02em;}
        .fq-count{margin-left:auto;font-size:10.5px;color:#7d6d62;font-variant-numeric:tabular-nums;}
        .fq-toggle{border:1px solid #d9c9b7;background:#fffdf9;color:#6b5746;border-radius:7px;width:20px;height:20px;display:grid;place-items:center;font-size:13px;line-height:1;cursor:pointer;padding:0;margin-left:4px;}
        .fq-body{padding:9px 11px 10px;${panelCollapsed ? "display:none;" : ""}}
        .fq-title{font-weight:700;font-size:12.5px;display:flex;align-items:center;gap:6px;}
        .fq-title i{width:6px;height:6px;border-radius:50%;background:${accent};display:inline-block;}
        .fq-task{margin-top:3px;color:#3a2d25;font-weight:600;font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
        .fq-desc{margin-top:3px;color:#7d6d62;font-size:10.8px;line-height:1.55;}
        .fq-foot{margin-top:7px;padding-top:6px;border-top:1px dashed #eadccc;color:#9a897a;font-size:10px;}
      </style>
      <div class="fq-card">
        <div class="fq-head">
          <span class="fq-dot"></span><span class="fq-brand">番茄发布助手</span>
          <span class="fq-count">${c.done}/${c.active}</span>
          <button class="fq-toggle" type="button" data-fq-toggle aria-label="${panelCollapsed ? "展开" : "收起"}">${panelCollapsed ? "+" : "–"}</button>
        </div>
        <div class="fq-body">
          <div class="fq-title"><i></i>${safe(st.title)}</div>
          ${focus ? `<div class="fq-task">${safe(focus.title)}</div>` : ""}
          <div class="fq-desc">${safe(st.desc)}</div>
          <div class="fq-foot">进度与暂停 / 继续请打开扩展弹窗</div>
        </div>
      </div>`;
  }

  function renderPanelSoon() {
    if (panelRenderQueued) return;
    panelRenderQueued = true;
    setTimeout(async () => {
      panelRenderQueued = false;
      try {
        const d = await ext.storage.local.get("fq_run");
        const run = d.fq_run || null;
        if (!run || run.tabId !== tabId) renderPanel(null);
        else renderPanel(run);
      } catch (_) { /* ignore */ }
    }, 40);
  }

  /* =============================== messaging =============================== */

  function onRuntimeMessage(msg, sender, sendResponse) {
    if (!msg || typeof msg.type !== "string") return false;
    if (msg.type === "FQ_PING") {
      sendResponse({ ok: true, tabId, url: location.href });
      return false;
    }
    if (msg.type === "FQ_PAGE_INFO") {
      sendResponse({
        ok: true, url: location.href, title: document.title,
        hasNewChapter: !!findNewChapterEntry(), pageType: pageType(), bookId: pageBookId(),
      });
      return false;
    }
    if (msg.type === "FQ_WAKE") {
      tick("wake");
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === "FQ_PAUSE") {
      handlePauseMessage();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  }

  async function handlePauseMessage() {
    try {
      const d = await ext.storage.local.get("fq_run");
      const run = d.fq_run;
      if (!run || run.tabId !== tabId || run.status !== "running") return;
      pauseFlag = true;
      run.pauseRequested = true;
      if (run.stage === "waiting" || run.stage === "idle") {
        run.status = "paused";
        run.pausedCode = "user";
        run.pausedReason = "任务已暂停。点击“继续任务”会从断点接着处理。";
        run.pauseRequested = false;
        pauseFlag = false;
        addLog(run, "info", "用户暂停任务");
        await saveRun(run);
        renderPanelSoon();
        return;
      }
      // Mid-chapter: finish the current chapter safely, then honor pauseRequested in completeSuccess / fillFlow.
      await saveRun(run);
      renderPanelSoon();
    } catch (e) {
      if (String((e && e.message) || e) !== "__CANCELLED__") console.warn("[番茄发布助手]", e);
    }
  }

  function onWindowMessage(e) {
    if (e.source !== window || !e.data || e.data.__fqNet !== true || e.data.type !== "publish-result") return;
    saveNetMessage({ status: e.data.status, code: e.data.code, message: e.data.message, ok: e.data.ok, at: e.data.at || Date.now() });
    setTimeout(() => tick("net"), 80);
  }

  /* ================================= init ================================== */

  async function init() {
    await myTabId();
    ext.runtime.onMessage.addListener(onRuntimeMessage);
    window.addEventListener("message", onWindowMessage);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) tick("visible"); });
    window.addEventListener("pageshow", () => tick("pageshow"));

    timers.push(setInterval(() => { tick("interval"); }, 1000));
    timers.push(setInterval(() => {
      if (location.href !== lastHref) { lastHref = location.href; tick("route"); }
    }, 450));
    urlObserver = new MutationObserver(() => {
      if (location.href !== lastHref) { lastHref = location.href; tick("route"); }
    });
    try { urlObserver.observe(document.documentElement, { childList: true, subtree: true }); } catch (_) { /* ignore */ }

    tick("init");
  }

  init();
})();
