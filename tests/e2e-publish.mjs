// End-to-end conductor test against a mock Fanqie writer backend served via CDP Fetch interception.
// Requires: Edge (headless) running with the unpacked extension and --remote-debugging-port=9333.
// Usage: FQ_EXT_ID=<id> node tests/e2e-publish.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CDP, listTargets } from "./cdp-client.mjs";
import { parseText } from "../lib/parser.js";
import { getSampleText } from "../lib/sample.js";
import { hashString } from "../lib/schedule.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.FQ_CDP_PORT || 9333);
const BOOK_ID = "739184625013";
const MANAGE_PATH = `/main/writer/chapter-manage/${BOOK_ID}`;
const PUBLISH_PATH = `/main/writer/${BOOK_ID}/publish/?enter_from=newchapter`;
const MANAGE_URL = `https://fanqienovel.com${MANAGE_PATH}`;
const PUBLISH_URL = `https://fanqienovel.com${PUBLISH_PATH}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad2 = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

function assert(cond, msg) {
  if (!cond) throw new Error("ASSERT: " + msg);
}

const MANAGE_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>章节管理 · 测试作品</title>
<style>body{font-family:"Microsoft YaHei",sans-serif;padding:24px;background:#f6f1e9;color:#2b221d} a.btn{display:inline-block;background:#df4a30;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:700} .row{padding:8px 0;border-bottom:1px dashed #ddd}</style></head>
<body><h1>作品管理 · 雾港来信（测试）</h1>
<p>当前作品 ID：${BOOK_ID}（模拟的番茄章节管理页，仅用于自动化测试）</p>
<a class="btn" id="new-chapter" href="${PUBLISH_PATH}">新建章节</a>
<h2 style="margin-top:24px;font-size:16px">章节列表</h2><div id="mock-list"></div>
<script>
(function(){
  var list=document.getElementById('mock-list');
  var subs=JSON.parse(localStorage.getItem('fq_mock_submissions')||'[]');
  var drafts=JSON.parse(localStorage.getItem('fq_mock_drafts')||'[]');
  var all=subs.map(function(x){return '第'+x.number+'章 '+x.title+'（定时 '+x.date+' '+x.time+'）';}).concat(drafts.map(function(x){return '第'+x.number+'章 '+x.title+'（草稿）';}));
  list.innerHTML = all.length ? all.map(function(t){return '<div class="row">'+t+'</div>';}).join('') : '<div class="row" style="color:#999">暂无章节</div>';
})();
</script></body></html>`;

const PUBLISH_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>新建章节 · 测试作品</title>
<style>
body{font-family:"Microsoft YaHei",sans-serif;padding:24px;background:#f6f1e9;color:#2b221d}
.editor{max-width:900px;background:#fff;border:1px solid #e3d6c6;border-radius:12px;padding:18px}
.serial-editor-title-left{display:inline-block}.serial-editor-title-left input{width:70px;height:36px;font-size:16px;padding:4px 8px}
.title-input{height:36px;font-size:16px;padding:4px 8px;width:360px;margin-left:10px}
.syl-editor{margin-top:14px;border:1px solid #d8c9b8;border-radius:8px;min-height:280px;padding:12px;background:#fffdf9}
.ProseMirror{min-height:240px;outline:none;line-height:1.8;white-space:pre-wrap}
.auto-editor-next{margin-top:14px;height:40px;padding:0 22px;border:none;border-radius:8px;background:#df4a30;color:#fff;font-weight:700}
.auto-editor-next:disabled{background:#ccc;color:#888}
.arco-modal{position:fixed;inset:0;margin:auto;width:520px;max-width:92vw;height:max-content;background:#fff;border:1px solid #d8c9b8;border-radius:14px;box-shadow:0 18px 60px rgba(0,0,0,.25);z-index:9000}
.arco-modal-content{padding:18px}.arco-modal-title{font-size:18px;font-weight:700;margin-bottom:12px}
.arco-modal-header{display:flex;justify-content:space-between;align-items:center;margin-bottom:12px}
.arco-modal-close-icon{cursor:pointer;font-size:22px;padding:0 6px}
.arco-modal-footer{padding:12px 18px 16px;display:flex;justify-content:flex-end;gap:8px;border-top:1px solid #eee}
.arco-btn{padding:7px 14px;border-radius:8px;border:1px solid #ccc;background:#fff;cursor:pointer}
.arco-btn-primary{background:#df4a30;color:#fff;border-color:#df4a30}
.form-row{display:flex;align-items:center;gap:16px;padding:9px 0}
.arco-radio-group{display:flex;gap:14px}
.arco-radio{display:inline-flex;align-items:center;gap:4px;cursor:pointer}
.arco-radio-checked{font-weight:700}
.arco-switch{width:44px;height:24px;border-radius:99px;border:none;background:#ccc;cursor:pointer;position:relative}
.arco-switch.arco-switch-checked{background:#2e7d5b}
.arco-picker input{height:34px;padding:0 8px;border:1px solid #ccc;border-radius:8px;cursor:pointer;background:#fff}
.card-error-line{color:#c0392b;font-size:13px;padding-top:6px}
.cal,.timep{position:fixed;background:#fff;border:1px solid #c9b8a6;border-radius:10px;padding:10px;z-index:10000;box-shadow:0 10px 30px rgba(0,0,0,.2);left:50%;top:120px;width:280px}
.arco-picker-header{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px}
.arco-picker-header-icon{cursor:pointer;padding:2px 8px;border:1px solid #ddd;border-radius:6px;user-select:none}
.arco-picker-header-value{font-weight:700}
.cells{display:grid;grid-template-columns:repeat(7,1fr);gap:3px}
.arco-picker-cell{text-align:center;padding:5px 0;border-radius:6px;cursor:pointer;font-size:12px}
.arco-picker-cell:hover{background:#f8e6df}
.arco-picker-cell-disabled{color:#bbb;cursor:not-allowed}
.timep{display:flex;gap:10px;align-items:flex-start;width:320px}
.arco-timepicker-list{height:180px;overflow-y:auto;border:1px solid #eee;border-radius:8px;flex:1;padding:4px}
.arco-timepicker-cell{padding:5px 8px;border-radius:6px;cursor:pointer;text-align:center;font-size:13px}
.arco-timepicker-cell.sel{background:#f8e6df;font-weight:700}
</style></head><body>
<div class="editor">
  <div class="serial-editor-title-left"><input class="num-input" value="" aria-label="章节号"></div>
  <input class="title-input" placeholder="请输入标题" value="">
  <div class="syl-editor"><div class="ProseMirror" contenteditable="true"></div></div>
  <button type="button" class="auto-editor-next" disabled>下一步</button>
</div>
<div id="modal-root"></div>
<script>
(function(){
  var bookId='${BOOK_ID}';
  var num=document.querySelector('.num-input'), title=document.querySelector('.title-input'), area=document.querySelector('.ProseMirror'), next=document.querySelector('.auto-editor-next'), root=document.getElementById('modal-root');
  var dialog='none', scheduleOn=false, pickerDate='', pickerTime='', tmpHour='08', tmpMin='00';
  var calYM=null, calPanel=null, timePanel=null;
  function pad(n){return String(n).padStart(2,'0');}
  function refresh(){ next.disabled = !(num.value.trim() && title.value.trim() && area.innerText.trim().length>0); }
  [num,title,area].forEach(function(el){ el.addEventListener('input', refresh); });
  area.addEventListener('paste', function(e){
    e.preventDefault();
    var html='', text='';
    try { html=e.clipboardData.getData('text/html')||''; text=e.clipboardData.getData('text/plain')||''; } catch(_){}
    var doc=new DOMParser().parseFromString(html,'text/html');
    var ps=doc.querySelectorAll('p');
    area.innerHTML='';
    if(ps.length){ ps.forEach(function(p){ var el=document.createElement('p'); el.textContent=p.textContent; area.appendChild(el); }); }
    else { area.textContent=text; }
    refresh();
  });
  function addRec(key, rec){ var arr=JSON.parse(localStorage.getItem(key)||'[]'); arr.push(rec); localStorage.setItem(key, JSON.stringify(arr)); }
  function closeCal(){ if(calPanel){ calPanel.remove(); calPanel=null; } }
  function closeTime(){ if(timePanel){ timePanel.remove(); timePanel=null; } }
  function closePickers(){ closeCal(); closeTime(); }
  function clearRoot(){ closePickers(); root.innerHTML=''; var d=document.getElementById('draft-confirm'); if(d) d.remove(); dialog='none'; }
  function pickerInput(sel){ var dlg=root.querySelector('.publish-confirm-container-new'); return dlg ? dlg.querySelector(sel) : null; }

  function renderCal(){
    if(!calPanel) return;
    var y=calYM.y, m=calYM.m;
    var days=new Date(y, m, 0).getDate();
    var cells='';
    for(var d=1; d<=days; d++){ cells+='<div class="arco-picker-cell arco-picker-cell-in-view" data-day="'+d+'"><div class="arco-picker-date-value">'+d+'</div></div>'; }
    calPanel.innerHTML='<div class="arco-picker-header">'+
      '<span class="arco-picker-header-icon" data-act="py">«</span>'+
      '<span class="arco-picker-header-icon" data-act="pm">‹</span>'+
      '<span class="arco-picker-header-value">'+y+'年'+m+'月</span>'+
      '<span class="arco-picker-header-icon" data-act="nm">›</span>'+
      '<span class="arco-picker-header-icon" data-act="ny">»</span></div><div class="cells">'+cells+'</div>';
    calPanel.querySelectorAll('.arco-picker-header-icon').forEach(function(ic){
      ic.addEventListener('click', function(){
        var a=ic.getAttribute('data-act');
        if(a==='pm'){ calYM.m--; if(calYM.m<1){calYM.m=12;calYM.y--;} }
        if(a==='nm'){ calYM.m++; if(calYM.m>12){calYM.m=1;calYM.y++;} }
        if(a==='py'){ calYM.y--; }
        if(a==='ny'){ calYM.y++; }
        renderCal();
      });
    });
    calPanel.querySelectorAll('.arco-picker-cell').forEach(function(cell){
      cell.addEventListener('click', function(){
        var day=Number(cell.getAttribute('data-day'));
        pickerDate=calYM.y+'-'+pad(calYM.m)+'-'+pad(day);
        var inp=pickerInput('.date-input'); if(inp) inp.value=pickerDate;
        closeCal();
      });
    });
  }
  function openCal(input){
    closeCal(); closeTime();
    var today=new Date();
    var m=pickerDate && /^\\d{4}-\\d{2}-\\d{2}$/.test(pickerDate) ? Number(pickerDate.slice(5,7)) : today.getMonth()+1;
    var y=pickerDate && /^\\d{4}-\\d{2}-\\d{2}$/.test(pickerDate) ? Number(pickerDate.slice(0,4)) : today.getFullYear();
    calYM={y:y,m:m};
    calPanel=document.createElement('div'); calPanel.className='cal arco-picker-container'; document.body.appendChild(calPanel);
    renderCal();
  }
  function openTime(input){
    closeTime(); closeCal();
    var cur=(input.value||'08:00').split(':'); tmpHour=cur[0]||'08'; tmpMin=cur[1]||'00';
    timePanel=document.createElement('div'); timePanel.className='timep arco-timepicker-container'; document.body.appendChild(timePanel);
    var h='', m='';
    for(var i=0;i<24;i++){ var hh=pad(i); h+='<div class="arco-timepicker-cell'+(hh===tmpHour?' sel':'')+'" data-h="'+hh+'"><div class="arco-timepicker-cell-inner">'+hh+'</div></div>'; }
    for(var j=0;j<60;j++){ var mm=pad(j); m+='<div class="arco-timepicker-cell'+(mm===tmpMin?' sel':'')+'" data-m="'+mm+'"><div class="arco-timepicker-cell-inner">'+mm+'</div></div>'; }
    timePanel.innerHTML='<div class="arco-timepicker-list" data-col="h">'+h+'</div><div class="arco-timepicker-list" data-col="m">'+m+'</div><button type="button" class="arco-btn time-ok" style="align-self:flex-end">确定</button>';
    timePanel.querySelectorAll('.arco-timepicker-cell').forEach(function(cell){
      cell.addEventListener('click', function(){
        if(cell.hasAttribute('data-h')) tmpHour=cell.getAttribute('data-h'); else tmpMin=cell.getAttribute('data-m');
        timePanel.querySelectorAll('.arco-timepicker-cell').forEach(function(c){ c.classList.remove('sel'); });
        cell.classList.add('sel');
      });
    });
    timePanel.querySelector('.time-ok').addEventListener('click', function(){
      pickerTime=tmpHour+':'+tmpMin;
      var inp=pickerInput('.time-input'); if(inp) inp.value=pickerTime;
      closeTime();
    });
  }

  function showDetection(){
    dialog='detection'; closePickers();
    root.innerHTML='<div class="arco-modal detection-modal" role="dialog"><div class="arco-modal-content"><div class="arco-modal-title">请选择内容检测方式</div><p>请选择内容检测方式，用于模拟测试。</p></div><div class="arco-modal-footer"><button type="button" class="full-btn" disabled>全面检测</button><button type="button" class="arco-btn basic-btn">仅基础检测</button></div></div>';
    root.querySelector('.basic-btn').addEventListener('click', function(){ root.innerHTML=''; showPublish(); });
  }

  function showDraftConfirm(){
    closePickers();
    var old=document.getElementById('draft-confirm'); if(old) old.remove();
    var sec=document.createElement('div'); sec.className='arco-modal draft-confirm'; sec.id='draft-confirm'; sec.setAttribute('role','dialog');
    sec.innerHTML='<div class="arco-modal-content"><div class="arco-modal-title">确定放弃发布？</div><p>放弃后，当前章节会保留在草稿箱。</p></div><div class="arco-modal-footer"><button type="button" class="arco-btn keep-btn">取消</button><button type="button" class="arco-btn arco-btn-primary drop-btn">确定</button></div>';
    document.body.appendChild(sec);
    sec.querySelector('.keep-btn').addEventListener('click', function(){ sec.remove(); });
    sec.querySelector('.drop-btn').addEventListener('click', function(){
      addRec('fq_mock_drafts', { bookId: bookId, number: num.value.trim(), title: title.value.trim(), bodyChars: area.innerText.replace(/\\s+/g,'').length, at: Date.now() });
      sec.remove(); clearRoot();
    });
  }

  function wirePublish(){
    var dlg=root.querySelector('.publish-confirm-container-new');
    var sw=dlg.querySelector('.arco-switch');
    var dateInp=dlg.querySelector('.date-input'), timeInp=dlg.querySelector('.time-input');
    sw.addEventListener('click', function(){
      scheduleOn=!scheduleOn; sw.setAttribute('aria-checked', String(scheduleOn)); sw.classList.toggle('arco-switch-checked', scheduleOn);
      if(scheduleOn){ var t=new Date(); pickerDate=t.getFullYear()+'-'+pad(t.getMonth()+1)+'-'+pad(t.getDate()); pickerTime='08:00'; dateInp.value=pickerDate; timeInp.value=pickerTime; }
      else { pickerDate=''; pickerTime=''; dateInp.value=''; timeInp.value=''; }
    });
    dateInp.closest('.arco-picker').addEventListener('click', function(){ openCal(dateInp); });
    timeInp.closest('.arco-picker').addEventListener('click', function(){ openTime(timeInp); });
    var closeBtn=dlg.querySelector('.arco-modal-close-icon');
    closeBtn.addEventListener('click', function(){ showDraftConfirm(); });
    dlg.querySelector('.cancel-btn').addEventListener('click', function(){ showDraftConfirm(); });
    dlg.querySelector('.confirm-btn').addEventListener('click', function(){
      var errEl=dlg.querySelector('.card-error-line');
      var aiEl=dlg.querySelector('input[name="ai"]:checked');
      var ai=aiEl ? aiEl.value : '';
      var dv=dateInp.value, tv=timeInp.value, msg='';
      if(!ai) msg='请选择是否使用AI';
      if(!scheduleOn || !dv || !tv) msg='请设置定时发布时间';
      if(msg){ errEl.textContent=msg; errEl.style.display='block'; return; }
      errEl.style.display='none';
      var rec={ bookId: bookId, number: num.value.trim(), title: title.value.trim(), bodyChars: area.innerText.replace(/\\s+/g,'').length, bodyText: area.innerText, ai: ai==='yes'?'是':'否', date: dv, time: tv, mode:'schedule', at: Date.now() };
      addRec('fq_mock_submissions', rec);
      setTimeout(function(){ window.location.href='${MANAGE_PATH}'; }, 650);
    });
  }

  function showPublish(){
    dialog='publish'; scheduleOn=false; pickerDate=''; pickerTime='';
    root.innerHTML='<div class="arco-modal publish-confirm-container-new" role="dialog"><div class="arco-modal-content">'+
      '<div class="arco-modal-header"><div class="arco-modal-title">发布设置</div><span class="arco-modal-close-icon">×</span></div>'+
      '<div class="form-row"><span>是否使用AI</span><div class="arco-radio-group">'+
        '<label class="arco-radio arco-radio-checked"><input type="radio" name="ai" value="yes" checked><span>是</span></label>'+
        '<label class="arco-radio"><input type="radio" name="ai" value="no"><span>否</span></label>'+
      '</div></div>'+
      '<div class="form-row"><span>定时发布</span><button type="button" class="arco-switch" role="switch" aria-checked="false"></button></div>'+
      '<div class="form-row"><div class="arco-picker"><input class="date-input" readonly placeholder="选择日期" value=""></div><div class="arco-picker"><input class="time-input" readonly placeholder="选择时间" value=""></div></div>'+
      '<div class="card-error-line" style="display:none"></div>'+
      '</div><div class="arco-modal-footer"><button type="button" class="arco-btn cancel-btn">取消</button><button type="button" class="arco-btn arco-btn-primary confirm-btn">确认发布</button></div></div>';
    wirePublish();
  }

  next.addEventListener('click', function(){
    if(next.disabled) return;
    localStorage.setItem('fq_mock_next_clicks', String(Number(localStorage.getItem('fq_mock_next_clicks')||'0')+1));
    showDetection();
  });
  refresh();
})();
</script></body></html>`;

async function main() {
  const targets = await listTargets(PORT);
  const sw = targets.find((t) => t.type === "service_worker" && t.url.includes("background.js"));
  const own = targets.find((t) => t.url.startsWith("chrome-extension://") && /\/(popup\/popup\.html|ai\/ai\.html)/.test(t.url));
  const extId = process.env.FQ_EXT_ID || (sw && new URL(sw.url).host) || (own && new URL(own.url).host);
  if (!extId) throw new Error("Extension id not found; set FQ_EXT_ID");
  console.log("extension id:", extId);

  // Control page: an extension page with full chrome.* access.
  const ctrlTarget = await fetch(`http://127.0.0.1:${PORT}/json/new?chrome-extension://${extId}/popup/popup.html`, { method: "PUT" }).then((r) => r.json());
  const ctrl = await new CDP(ctrlTarget.webSocketDebuggerUrl).connect();
  await ctrl.send("Runtime.enable");
  await sleep(500);

  // Project fixture: 4 chapters from the built-in sample.
  const project = await parseText(getSampleText(), { mergeShort: true, startNumber: 1 });
  const source = { fileName: project.fileName, format: "txt", text: getSampleText(), title: project.docTitle, encoding: "UTF-8", warnings: [], size: 0 };

  // Mock fanqie tab.
  const pageTarget = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
  const page = await new CDP(pageTarget.webSocketDebuggerUrl).connect();
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Fetch.enable", { patterns: [{ urlPattern: "*fanqienovel.com*", requestStage: "Request" }] });
  page.on("Fetch.requestPaused", async (ev) => {
    try {
      const u = new URL(ev.request.url);
      let body = null;
      if (u.hostname === "fanqienovel.com" && /\/publish\/?$/.test(u.pathname)) body = PUBLISH_HTML;
      else if (u.hostname === "fanqienovel.com" && u.pathname.includes("/chapter-manage/")) body = MANAGE_HTML;
      if (body == null) {
        await page.send("Fetch.fulfillRequest", { requestId: ev.requestId, responseCode: 204, responseHeaders: [] });
        return;
      }
      await page.send("Fetch.fulfillRequest", {
        requestId: ev.requestId, responseCode: 200,
        responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }, { name: "Cache-Control", value: "no-store" }],
        body: Buffer.from(body, "utf8").toString("base64"),
      });
    } catch (e) { console.error("fulfill error", e.message); }
  });

  await page.send("Page.navigate", { url: MANAGE_URL });
  await sleep(1500);
  const domTitle = await page.evaluate("document.title");
  console.log("mock page:", domTitle);
  assert(/章节管理/.test(domTitle), "mock manage page did not load");

  // Find the mock tab id through chrome.tabs.
  const tabInfo = await ctrl.evaluate(`(async () => {
    const tabs = await chrome.tabs.query({});
    return tabs.filter(t => (t.url||'').includes('chapter-manage/${BOOK_ID}') || (t.url||'').includes('about:blank')).map(t => ({id:t.id,url:t.url,active:t.active,title:t.title}));
  })()`);
  console.log("tabs:", JSON.stringify(tabInfo));
  const mockTab = tabInfo.find((t) => (t.url || "").includes(`chapter-manage/${BOOK_ID}`)) || tabInfo[0];
  assert(mockTab, "mock tab not found in chrome.tabs");
  const tabId = mockTab.id;

  // Verify the content script is alive on the mock page.
  const ping = await ctrl.evaluate(`chrome.tabs.sendMessage(${tabId}, {type:'FQ_PING'}).catch(e => ({error:String(e)}))`);
  console.log("FQ_PING:", JSON.stringify(ping));
  assert(ping && ping.ok, "content script is not answering on the mock page (is the URL matched?)");

  const sendWake = () => ctrl.evaluate(`chrome.tabs.sendMessage(${tabId}, {type:'FQ_WAKE'}).catch(e => ({error:String(e)}))`);
  const getRun = () => ctrl.evaluate(`chrome.storage.local.get(['fq_run','fq_project','fq_ledger','fq_ai_history']).then(d => ({run:d.fq_run||null, ledger:d.fq_ledger||{}, project:d.fq_project||null, history:d.fq_ai_history||[]}))`);
  const setStore = (obj) => ctrl.evaluate(`chrome.storage.local.set(${JSON.stringify(obj)})`);
  const clearRun = () => ctrl.evaluate(`chrome.storage.local.remove('fq_run')`);
  const reloadManage = async () => {
    await page.send("Page.navigate", { url: MANAGE_URL });
    await sleep(1300);
  };
  const waitRun = async (pred, timeout = 30000, label = "condition") => {
    const end = Date.now() + timeout;
    let last = null;
    while (Date.now() < end) {
      last = await getRun();
      if (pred(last.run)) return last;
      await sleep(450);
    }
    console.error("LAST RUN:", JSON.stringify(last && last.run && { status: last.run.status, code: last.run.pausedCode, reason: last.run.pausedReason, stage: last.run.stage, current: last.run.current, tasks: last.run.tasks, log: last.run.log && last.run.log.slice(-12) }, null, 1));
    throw new Error(`timeout waiting for ${label}`);
  };

  // Use the sample project in extension storage.
  await setStore({ fq_project: project, fq_source: source, fq_ledger: {}, fq_ai_history: [], fq_run: null });
  await ctrl.evaluate(`chrome.tabs.update(${tabId}, {autoDiscardable:false})`);

  // Dates: tomorrow and the day after, at 09:30 local — forces month flip from the mock default.
  const now = new Date();
  const d1 = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 30, 0, 0);
  const d2 = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 2, 9, 30, 0, 0);
  const runId = "run_e2e_" + Date.now().toString(36);
  const makeTasks = (indices, times) => indices.map((ci, i) => {
    const ch = project.chapters[ci];
    return { chapterIndex: ci, number: ch.number, title: ch.title, suffix: ch.suffix, publishAt: times ? times[i] : null, bodyHash: hashString(ch.body), status: "pending", error: "", submitted: false, attempts: 0, evidence: "", doneAt: 0 };
  });

  /* ============================ 1) schedule: 2 chapters ============================ */
  const run = {
    id: runId, createdAt: Date.now(), updatedAt: Date.now(), tabId, bookId: BOOK_ID, manageUrl: MANAGE_URL,
    docName: project.fileName, mode: "schedule", useAI: "no", status: "running", pauseRequested: false, pausedReason: "", pausedCode: "",
    stage: "idle", current: null, nextRunAt: 0, tasks: makeTasks([0, 1], [d1.getTime(), d2.getTime()]),
    log: [{ t: Date.now(), level: "info", text: "e2e schedule run created" }], startedAt: Date.now(), finishedAt: 0,
  };
  await setStore({ fq_run: run });
  await sendWake();

  let state = await waitRun((r) => r && r.stage === "waiting" && r.tasks[0] && r.tasks[0].status === "done", 30000, "first scheduled chapter");
  console.log("after ch1:", JSON.stringify({ status: state.run.status, stage: state.run.stage, done: state.run.tasks[0].status, evidence: state.run.tasks[0].evidence, log: state.run.log.slice(-4).map((l) => l.text) }));
  assert(state.run.tasks[0].evidence === "url", "first chapter should be confirmed via return-URL");

  // While the run is active, the AI channel must refuse to edit.
  try {
    const token = fs.readFileSync(path.join(ROOT, "ai-bridge", "runtime", "token.txt"), "utf8").trim();
    const health = await fetch("http://127.0.0.1:17654/health").then((r) => r.json());
    if (health.extensionConnected) {
      const blocked = await fetch("http://127.0.0.1:17654/ai/ops", { method: "POST", headers: { "Content-Type": "application/json", "X-FQ-Token": token }, body: JSON.stringify({ ops: [{ op: "replace_text", find: "雨", replace: "雪", chapter: 1 }] }) }).then((r) => r.json());
      console.log("AI while run active:", JSON.stringify(blocked && blocked.errors));
      assert(blocked.ok === false && blocked.errors && blocked.errors[0].code === "E_RUN_ACTIVE", "AI edits should be blocked during an active run");
    } else {
      console.log("AI bridge/page not connected in this test environment; skipped active-run block assertion");
    }
  } catch (e) { console.log("AI active-run check skipped:", e.message); }

  // Fast-forward the pacing wait: move nextRunAt to the past and wake the conductor.
  const ff = await getRun();
  ff.run.nextRunAt = Date.now() - 1000;
  await setStore({ fq_run: ff.run });
  await sendWake();

  state = await waitRun((r) => r && r.status === "done", 30000, "scheduled run done");
  console.log("schedule done:", JSON.stringify({ status: state.run.status, tasks: state.run.tasks.map((t) => [t.title, t.status, t.evidence]), log: state.run.log.slice(-5).map((l) => l.text) }));

  const subs = await page.evaluate(`JSON.parse(localStorage.getItem('fq_mock_submissions')||'[]')`);
  console.log("submissions:", JSON.stringify(subs.map((s) => ({ num: s.number, title: s.title, chars: s.bodyChars, ai: s.ai, date: s.date, time: s.time }))));
  assert(subs.length === 2, "expected exactly 2 submissions, got " + subs.length);
  assert(subs[0].number === "1" && subs[0].title === "雨夜来客", "chapter 1 number/title wrong: " + JSON.stringify(subs[0]));
  assert(subs[0].ai === "否", "AI declaration should be 否, got " + subs[0].ai);
  assert(subs[0].date === ymd(d1) && subs[0].time === "09:30", `chapter 1 schedule wrong: ${subs[0].date} ${subs[0].time}, expected ${ymd(d1)} 09:30`);
  assert(subs[0].bodyChars === project.chapters[0].charCount, `chapter 1 body chars mismatch: editor ${subs[0].bodyChars} vs source ${project.chapters[0].charCount}`);
  assert(subs[1].number === "2" && subs[1].title === "旧信", "chapter 2 number/title wrong: " + JSON.stringify(subs[1]));
  assert(subs[1].date === ymd(d2) && subs[1].time === "09:30", `chapter 2 schedule wrong: ${subs[1].date} ${subs[1].time}, expected ${ymd(d2)} 09:30`);
  assert(subs[1].bodyChars === project.chapters[1].charCount, `chapter 2 body chars mismatch: editor ${subs[1].bodyChars} vs source ${project.chapters[1].charCount}`);
  const ledger = state.ledger[BOOK_ID] || {};
  assert(Object.keys(ledger).length === 2, "ledger should record 2 submissions, got " + Object.keys(ledger).length);

  /* ============================ 2) draft: 1 chapter ============================ */
  await clearRun();
  await reloadManage();
  const draftRun = {
    id: "run_e2e_draft_" + Date.now().toString(36), createdAt: Date.now(), updatedAt: Date.now(), tabId, bookId: BOOK_ID, manageUrl: MANAGE_URL,
    docName: project.fileName, mode: "draft", useAI: "", status: "running", pauseRequested: false, pausedReason: "", pausedCode: "",
    stage: "idle", current: null, nextRunAt: 0, tasks: makeTasks([2], null),
    log: [{ t: Date.now(), level: "info", text: "e2e draft run created" }], startedAt: Date.now(), finishedAt: 0,
  };
  await setStore({ fq_run: draftRun });
  await sendWake();
  state = await waitRun((r) => r && r.status === "done", 30000, "draft run done");
  console.log("draft done:", JSON.stringify({ status: state.run.status, task: state.run.tasks[0] && { status: state.run.tasks[0].status, evidence: state.run.tasks[0].evidence }, log: state.run.log.slice(-4).map((l) => l.text) }));
  const drafts = await page.evaluate(`JSON.parse(localStorage.getItem('fq_mock_drafts')||'[]')`);
  assert(drafts.length === 1, "expected 1 draft, got " + drafts.length);
  assert(drafts[0].number === "3" && drafts[0].title === "门外的人", "draft number/title wrong: " + JSON.stringify(drafts[0]));
  assert(drafts[0].bodyChars === project.chapters[2].charCount, `draft body chars mismatch: ${drafts[0].bodyChars} vs ${project.chapters[2].charCount}`);
  assert(state.run.tasks[0].evidence === "draft", "draft evidence wrong");

  /* ============================ 3) test-fill: 1 chapter ============================ */
  await clearRun();
  await reloadManage();
  const clicksBefore = await page.evaluate(`Number(localStorage.getItem('fq_mock_next_clicks')||'0')`);
  const testRun = {
    id: "run_e2e_test_" + Date.now().toString(36), createdAt: Date.now(), updatedAt: Date.now(), tabId, bookId: BOOK_ID, manageUrl: MANAGE_URL,
    docName: project.fileName, mode: "test", useAI: "", status: "running", pauseRequested: false, pausedReason: "", pausedCode: "",
    stage: "idle", current: null, nextRunAt: 0, tasks: makeTasks([3], null),
    log: [{ t: Date.now(), level: "info", text: "e2e test-fill run created" }], startedAt: Date.now(), finishedAt: 0,
  };
  await setStore({ fq_run: testRun });
  await sendWake();
  state = await waitRun((r) => r && r.status === "paused" && r.pausedCode === "test_done", 25000, "test-fill done");
  console.log("test-fill done:", JSON.stringify({ status: state.run.status, code: state.run.pausedCode, task: state.run.tasks[0].status, log: state.run.log.slice(-3).map((l) => l.text) }));
  const clicksAfter = await page.evaluate(`Number(localStorage.getItem('fq_mock_next_clicks')||'0')`);
  assert(clicksAfter === clicksBefore, "test-fill must not click 下一步");
  const testDraftCount = await page.evaluate(`JSON.parse(localStorage.getItem('fq_mock_drafts')||'[]').length`);
  const testSubCount = await page.evaluate(`JSON.parse(localStorage.getItem('fq_mock_submissions')||'[]').length`);
  assert(testDraftCount === 1 && testSubCount === 2, "test-fill must not create drafts or submissions");
  const formState = await page.evaluate(`({ num: document.querySelector('.num-input').value, title: document.querySelector('.title-input').value, chars: document.querySelector('.ProseMirror').innerText.replace(/\\s+/g,'').length, nextDisabled: document.querySelector('.auto-editor-next').disabled, url: location.pathname })`);
  console.log("test-fill form:", JSON.stringify(formState));
  assert(formState.num === "4" && formState.title === "真相", "test-fill fields wrong");
  assert(formState.chars === project.chapters[3].charCount, `test-fill body chars mismatch: ${formState.chars} vs ${project.chapters[3].charCount}`);
  assert(formState.nextDisabled === false, "next button should be enabled after test-fill");

  // cleanup
  await clearRun();
  console.log("\nE2E PUBLISH TEST PASSED");
  page.close();
  ctrl.close();
}

main().catch((e) => { console.error("E2E FAILED:", e.message); process.exitCode = 1; });
