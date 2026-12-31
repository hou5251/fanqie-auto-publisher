// Runs in the page's MAIN world. Observes (never blocks or alters) the publish API
// response so the content script can tell success from failure more reliably than by DOM alone.

(function () {
  "use strict";
  if (window.__FQ_NET_HOOK__) return;
  window.__FQ_NET_HOOK__ = true;

  const TARGET = "/api/author/publish_article";

  function emit(url, status, bodyText) {
    let code = null;
    let message = "";
    try {
      const j = JSON.parse(bodyText);
      code = j.code ?? j.err_no ?? j.status_code ?? null;
      message = j.message || j.msg || j.err_tips || (j.data && j.data.message) || "";
    } catch (_) { /* not JSON */ }
    const ok = status >= 200 && status < 300 && (code === 0 || code === "0" || code == null);
    window.postMessage({ __fqNet: true, type: "publish-result", url, status, code, message: String(message || ""), ok, at: Date.now() }, "*");
  }

  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function (...args) {
      let url = "";
      try { url = typeof args[0] === "string" ? args[0] : (args[0] && args[0].url) || ""; } catch (_) { /* ignore */ }
      const p = origFetch.apply(this, args);
      if (url.includes(TARGET)) {
        p.then((res) => res.clone().text().then((t) => emit(url, res.status, t)).catch(() => {}))
          .catch(() => emit(url, 0, ""));
      }
      return p;
    };
  }

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    try { this.__fqUrl = String(url || ""); } catch (_) { /* ignore */ }
    return origOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    try {
      if (this.__fqUrl && this.__fqUrl.includes(TARGET)) {
        this.addEventListener("loadend", () => {
          let body = "";
          try {
            const rt = this.responseType;
            if (rt === "" || rt === "text") body = this.responseText;
            else if (rt === "json") body = JSON.stringify(this.response);
          } catch (_) { /* ignore */ }
          emit(this.__fqUrl, this.status || 0, body);
        });
      }
    } catch (_) { /* ignore */ }
    return origSend.apply(this, args);
  };
})();
