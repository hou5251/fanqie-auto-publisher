#!/usr/bin/env python3
"""Build self-contained preview pages (single HTML, inline CSS + bundled JS)."""
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "popup", "popup.html")
CSS = os.path.join(ROOT, "popup", "popup.css")
OUT_DIR = os.path.join(ROOT, "preview")
os.makedirs(OUT_DIR, exist_ok=True)

FRAME_CSS = """
  <style>
    html, body {
      width: 100% !important; height: auto !important; min-height: 100vh; overflow: auto !important;
      display: flex; align-items: center; justify-content: center; padding: 30px 24px;
      background:
        radial-gradient(600px 380px at 82% 12%, rgba(223, 74, 48, 0.16), transparent 65%),
        radial-gradient(620px 400px at 12% 88%, rgba(105, 74, 149, 0.12), transparent 65%),
        #efe7dc !important;
    }
    #app {
      flex: 0 0 auto; border-radius: 22px; overflow: hidden;
      box-shadow: 0 26px 70px rgba(68, 40, 22, 0.24), 0 2px 0 rgba(255, 255, 255, 0.7) inset;
      border: 1px solid rgba(255, 255, 255, 0.55);
    }
  </style>
"""


def bundle_js():
    exe = os.path.join(ROOT, "node_modules", ".bin", "esbuild.cmd" if os.name == "nt" else "esbuild")
    if not os.path.exists(exe):
        sys.exit("esbuild not found. Run: npm install --no-save --cache ./.npm-cache esbuild@0.25.10")
    out = os.path.join(OUT_DIR, ".bundle.js")
    subprocess.run(
        [exe, os.path.join("popup", "popup.js"), "--bundle", "--format=iife", "--minify", f"--outfile={out}"],
        cwd=ROOT, check=True,
    )
    with open(out, "r", encoding="utf-8") as f:
        js = f.read()
    os.remove(out)
    return js


def build(js, css, flag_js, out_name, extra_js=""):
    with open(SRC, "r", encoding="utf-8") as f:
        html = f.read()
    html = html.replace('<link rel="stylesheet" href="popup.css">', f"<style>\n{css}\n</style>\n{FRAME_CSS}")
    old = '<script type="module" src="popup.js"></script>'
    if old not in html:
        raise SystemExit("popup.html script tag not found")
    # Escape closing script sequences inside the bundle, just in case.
    safe_js = js.replace("</script", "<\\/script")
    new = f"<script>{flag_js}</script>\n<script>\n{safe_js}\n</script>\n<script>{extra_js}</script>"
    html = html.replace(old, new)
    out = os.path.join(OUT_DIR, out_name)
    with open(out, "w", encoding="utf-8") as f:
        f.write(html)
    print("wrote", out, os.path.getsize(out), "bytes")


def main():
    js = bundle_js()
    with open(CSS, "r", encoding="utf-8") as f:
        css = f.read()
    build(js, css, "window.__FQ_PREVIEW__ = true;", "setup.html")
    build(
        js, css, "window.__FQ_PREVIEW__ = true;", "settings.html",
        extra_js='setTimeout(function(){var m=document.getElementById("main"); if(m) m.scrollTop=m.scrollHeight;},700);',
    )
    build(js, css, 'window.__FQ_PREVIEW__ = true; window.__FQ_PREVIEW_VIEW__ = "run";', "run.html")


if __name__ == "__main__":
    main()
