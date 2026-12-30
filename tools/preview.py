"""Local preview / smoke test for the DD2 HD-2D web engine (headless Chromium, software GL).

Usage: python tools/preview.py [url] [outdir]
"""
import json
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

URL = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8766/index.html"
OUT = Path(sys.argv[2] if len(sys.argv) > 2 else Path(__file__).resolve().parent.parent / "preview")
OUT.mkdir(parents=True, exist_ok=True)


def shot(page, name):
    page.screenshot(path=str(OUT / name))
    print("shot:", name)


def press_start(page):
    page.keyboard.down("Enter")
    page.wait_for_timeout(120)
    page.keyboard.up("Enter")


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, args=[
        "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
        "--autoplay-policy=no-user-gesture-required", "--ignore-gpu-blocklist",
        "--mute-audio",
    ])
    ctx = browser.new_context(viewport={"width": 932, "height": 430}, device_scale_factor=1)
    page = ctx.new_page()
    logs, errs = [], []
    page.on("console", lambda m: logs.append(f"[{m.type}] {m.text[:300]}"))
    page.on("pageerror", lambda e: errs.append(str(e)[:500]))
    page.goto(URL, wait_until="load", timeout=60000)
    t0 = time.time()
    try:
        page.wait_for_function("() => window.__dd2 && window.__dd2.state().booted", timeout=30000)
    except Exception as e:
        print("BOOT FAILED:", str(e)[:200])
    print("booted in %.2fs" % (time.time() - t0))
    page.wait_for_timeout(2500)
    print("state:", json.dumps(page.evaluate("() => window.__dd2.state()")))
    print("audio:", page.evaluate("() => { const a = window.__dd2; return { ctx: (window.AudioContext||window.webkitAudioContext)? 'yes':'no' }; }"))
    shot(page, "01_title_hd2d.png")
    page.wait_for_timeout(2000)
    print("fps:", page.evaluate("() => window.__dd2.fps"))

    # pixel mode
    page.evaluate("() => window.__dd2.setFilter('pixel')")
    page.wait_for_timeout(600)
    shot(page, "02_title_pixel.png")
    page.evaluate("() => window.__dd2.setFilter('crt')")
    page.wait_for_timeout(600)
    shot(page, "03_title_crt.png")
    page.evaluate("() => window.__dd2.setFilter('hd2d')")
    page.wait_for_timeout(400)

    # press start to enter the game
    press_start(page)
    page.wait_for_timeout(1500)
    shot(page, "04_after_start1.png")
    press_start(page)
    page.wait_for_timeout(2000)
    shot(page, "05_after_start2.png")
    press_start(page)
    page.wait_for_timeout(2500)
    shot(page, "06_after_start3.png")

    # menu
    page.click("#btnMenu")
    page.wait_for_timeout(500)
    shot(page, "07_menu.png")

    # save / load state
    page.evaluate("() => window.__dd2.saveState()")
    page.wait_for_timeout(300)
    size = page.evaluate("() => (localStorage.getItem('dd2hd.save.data.v1') || '').length")
    print("save json chars:", size)
    shot(page, "08_saved.png")
    press_start(page)  # possibly unpauses
    page.wait_for_timeout(800)
    page.evaluate("() => window.__dd2.loadState()")
    page.wait_for_timeout(1200)
    shot(page, "09_loaded.png")
    print("state after load:", json.dumps(page.evaluate("() => window.__dd2.state()")))
    print("errors:", errs[:10])
    print("logs:", logs[:15])
    browser.close()
