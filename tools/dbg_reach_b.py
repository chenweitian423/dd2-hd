import json
from playwright.sync_api import sync_playwright
OUT = r"C:/Users/47403/WorkBuddy/2026-12-28-17-18-06/dd2-hd/preview"
with sync_playwright() as p:
    b = p.chromium.launch(headless=True, args=["--use-gl=angle","--use-angle=swiftshader","--enable-unsafe-swiftshader","--ignore-gpu-blocklist","--mute-audio"])
    ctx = b.new_context(viewport={"width": 932, "height": 430}, device_scale_factor=1)
    page = ctx.new_page()
    errs = []
    page.on("pageerror", lambda e: errs.append(str(e)[:300]))
    page.goto("http://127.0.0.1:18080/index.html", wait_until="load", timeout=60000)
    page.wait_for_function("() => window.__dd2 && window.__dd2.state().booted", timeout=30000)
    page.wait_for_timeout(4300)
    for k in ("invincible", "oneHit", "infLives"):
        page.evaluate("(k) => window.__dd2.setCheat(k, true)", k)
    for i in range(5):
        page.keyboard.down("Enter"); page.wait_for_timeout(110); page.keyboard.up("Enter"); page.wait_for_timeout(1250)
        if page.evaluate("() => window.__dd2.state().panoOK"): break
    page.wait_for_timeout(800)
    last = 0
    for i in range(260):
        page.keyboard.down("ArrowRight")
        for _ in range(3):
            page.keyboard.down("KeyJ"); page.wait_for_timeout(60); page.keyboard.up("KeyJ"); page.wait_for_timeout(55)
        page.keyboard.up("ArrowRight")
        page.wait_for_timeout(30)
        st = page.evaluate("() => window.__dd2.state()")
        wx = st["worldX"]
        if wx - last >= 100:
            last = wx
            print("worldX", wx, "panoOK", st["panoOK"], "bgRatio", st["bgRatio"])
            if wx >= 240:
                break
    page.wait_for_timeout(400)
    page.screenshot(path=OUT + r"\v2_09_screen_b_full.png")
    print("final", page.evaluate("() => window.__dd2.state()"), "errs", errs[:3])
    b.close()
