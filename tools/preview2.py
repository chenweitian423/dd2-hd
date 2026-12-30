"""Second smoke pass: walk into actual gameplay and exercise touch input + save/load."""
import json
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

URL = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:18080/index.html"
OUT = Path(__file__).resolve().parent.parent / "preview"
OUT.mkdir(parents=True, exist_ok=True)


def shot(page, name):
    page.screenshot(path=str(OUT / name))
    print("shot:", name)


def press(page, key, ms=110):
    page.keyboard.down(key)
    page.wait_for_timeout(ms)
    page.keyboard.up(key)


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, args=[
        "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
        "--autoplay-policy=no-user-gesture-required", "--ignore-gpu-blocklist", "--mute-audio",
    ])
    ctx = browser.new_context(viewport={"width": 932, "height": 430}, device_scale_factor=1)
    page = ctx.new_page()
    errs = []
    page.on("pageerror", lambda e: errs.append(str(e)[:400]))
    page.goto(URL, wait_until="load", timeout=60000)
    page.wait_for_function("() => window.__dd2 && window.__dd2.state().booted", timeout=30000)
    page.wait_for_timeout(4000)  # title sequence

    for i in range(5):
        press(page, "Enter")
        page.wait_for_timeout(1400)
        shot(page, f"10_step{i}.png")

    # touch d-pad: drag right (pointer events via mouse)
    box = page.evaluate("() => { const r = document.getElementById('dpad').getBoundingClientRect(); return {x: r.x + r.width/2, y: r.y + r.height/2, w: r.width}; }")
    page.mouse.move(box["x"], box["y"])
    page.mouse.down()
    page.mouse.move(box["x"] + box["w"] * 0.4, box["y"], steps=4)
    page.wait_for_timeout(200)
    print("mask while holding right:", page.evaluate("() => window.__dd2.state().mask"))
    page.wait_for_timeout(1200)
    shot(page, "11_holding_right.png")
    page.mouse.up()
    page.wait_for_timeout(100)
    print("mask after release:", page.evaluate("() => window.__dd2.state().mask"))

    # tap A (touch button)
    ab = page.evaluate("() => { const r = document.querySelector('.tbtn.a').getBoundingClientRect(); return {x: r.x + r.width/2, y: r.y + r.height/2}; }")
    page.mouse.move(ab["x"], ab["y"])
    page.mouse.down()
    page.wait_for_timeout(200)
    print("mask while A down:", page.evaluate("() => window.__dd2.state().mask"))
    page.mouse.up()
    page.wait_for_timeout(60)
    press(page, "KeyJ")
    page.wait_for_timeout(60)
    press(page, "KeyJ")
    page.wait_for_timeout(300)
    shot(page, "12_after_ab.png")

    # save in gameplay, advance 2s, load, compare canvas frames
    page.evaluate("() => window.__dd2.saveState()")
    page.wait_for_timeout(200)
    f1 = page.evaluate("() => document.getElementById('screen').toDataURL().length")
    press(page, "ArrowRight", 600)
    page.wait_for_timeout(600)
    page.evaluate("() => window.__dd2.loadState()")
    page.wait_for_timeout(600)
    shot(page, "13_after_load.png")
    print("save size:", page.evaluate("() => (localStorage.getItem('dd2hd.save.data.v1') || '').length"))
    print("errors:", errs[:10])
    browser.close()
