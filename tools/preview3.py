"""v2 smoke test: HD-2D panorama, scroll slide, shadow, HUD panel, cheats, 必杀 button."""
import json, sys
from pathlib import Path
from playwright.sync_api import sync_playwright

URL = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:18080/index.html"
OUT = Path(__file__).resolve().parent.parent / "preview"
OUT.mkdir(exist_ok=True)


def shot(page, name):
    page.screenshot(path=str(OUT / name))
    print("shot", name, json.dumps(page.evaluate("() => window.__dd2.state()")))


def press(page, key, ms=100):
    page.keyboard.down(key)
    page.wait_for_timeout(ms)
    page.keyboard.up(key)


with sync_playwright() as p:
    b = p.chromium.launch(headless=True, args=["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--autoplay-policy=no-user-gesture-required", "--ignore-gpu-blocklist", "--mute-audio"])
    ctx = b.new_context(viewport={"width": 932, "height": 430}, device_scale_factor=1)
    page = ctx.new_page()
    errs, logs = [], []
    page.on("pageerror", lambda e: errs.append(str(e)[:300]))
    page.on("console", lambda m: logs.append(m.type + ": " + m.text[:200]))
    page.goto(URL, wait_until="load", timeout=60000)
    page.wait_for_function("() => window.__dd2 && window.__dd2.state().booted", timeout=30000)
    page.wait_for_timeout(4300)
    shot(page, "v2_00_title.png")

    for k in ("invincible", "oneHit", "infLives"):
        page.evaluate("(k) => window.__dd2.setCheat(k, true)", k)
    page.wait_for_timeout(150)
    for i in range(5):
        press(page, "Enter", 110)
        page.wait_for_timeout(1250)
        st = page.evaluate("() => window.__dd2.state()")
        if st["panoOK"]:
            break
    page.wait_for_timeout(1000)
    shot(page, "v2_01_m1_start.png")

    # walk right + punch with cheats until the camera scrolls to screen B
    lastx = 0
    slide_shot = False
    for i in range(120):
        page.keyboard.down("ArrowRight")
        for _ in range(3):
            page.keyboard.down("KeyJ"); page.wait_for_timeout(70); page.keyboard.up("KeyJ")
            page.wait_for_timeout(70)
        page.keyboard.up("ArrowRight")
        page.wait_for_timeout(40)
        st = page.evaluate("() => window.__dd2.state()")
        wx = st["worldX"]
        if not slide_shot and 70 <= wx <= 200:
            slide_shot = True
            shot(page, "v2_02_slide.png")
        if wx >= 250:
            break
    page.wait_for_timeout(400)
    shot(page, "v2_03_screen_b.png")

    # 必杀 button (tap the on-screen button via DOM pointer event)
    box = page.evaluate("() => { const r = document.getElementById('btnSpecial').getBoundingClientRect(); return [r.x + r.width/2, r.y + r.height/2]; }")
    page.mouse.move(box[0], box[1]); page.mouse.down()
    page.wait_for_timeout(90)
    page.screenshot(path=str(OUT / "v2_04_special_a.png"))
    page.mouse.up()
    page.wait_for_timeout(180)
    page.screenshot(path=str(OUT / "v2_05_special_b.png"))
    print("mask during special:", page.evaluate("() => window.__dd2.state().mask"))

    # filters
    page.evaluate("() => window.__dd2.setFilter('pixel')"); page.wait_for_timeout(500)
    shot(page, "v2_06_pixel.png")
    page.evaluate("() => window.__dd2.setFilter('crt')"); page.wait_for_timeout(500)
    shot(page, "v2_07_crt.png")
    page.evaluate("() => window.__dd2.setFilter('hd2d')"); page.wait_for_timeout(400)

    page.evaluate("() => window.__dd2.openMenu()"); page.wait_for_timeout(400)
    shot(page, "v2_08_menu.png")
    print("fps:", page.evaluate("() => window.__dd2.fps"))
    print("errs:", errs[:8])
    print("logs:", [l for l in logs if "error" in l.lower() or "warn" in l.lower()][:8])
    b.close()
