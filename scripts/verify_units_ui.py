import asyncio
import json
from playwright.async_api import async_playwright

URL = "http://127.0.0.1:18080/"


async def main():
    console_errors = []
    page_errors = []
    track_urls = []

    async with async_playwright() as p:
        browser = await p.chromium.launch(
            headless=True,
            args=[
                "--use-gl=angle",
                "--use-angle=swiftshader",
                "--enable-unsafe-swiftshader",
                "--ignore-gpu-blocklist",
            ],
        )
        page = await browser.new_page(viewport={"width": 1280, "height": 760})
        page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: page_errors.append(str(e)))
        page.on("request", lambda r: track_urls.append(r.url) if "/api/v1/tracks/regional.bin" in r.url else None)

        await page.goto(URL, wait_until="domcontentloaded")
        await page.wait_for_function(
            "() => window.__FS_APP__ && window.__FS_APP__.state.dataset && window.__FS_APP__.state.dataset.pointCount > 0",
            timeout=30000,
        )
        await page.wait_for_timeout(300)

        # 1. Default profile = metric
        metric_ui = await page.evaluate("""() => ({
            profile: window.__FS_APP__.state.unitProfile,
            altLabel: document.getElementById('alt-filter-label').textContent,
            widthVal: document.getElementById('width-val').textContent,
            coords: document.getElementById('airport-coords').textContent,
            r50Text: document.querySelector('#radius-select option[value="50"]').textContent,
        })""")
        assert metric_ui["profile"] == "metric", metric_ui
        assert "(m)" in metric_ui["altLabel"], metric_ui
        assert metric_ui["widthVal"] == "340 m", metric_ui
        assert "241 m" in metric_ui["coords"] and "2,550 m" in metric_ui["coords"], metric_ui
        assert metric_ui["r50Text"] == "50 km", metric_ui

        # 2. Type 3000 m in Min Alt filter, switch to Aviation -> preserves physical value (~9843 ft)
        await page.fill("#min-alt-input", "3000")
        await page.select_option("#units-select", "aviation")
        await page.wait_for_timeout(200)
        aviation_ui = await page.evaluate("""() => ({
            profile: window.__FS_APP__.state.unitProfile,
            altLabel: document.getElementById('alt-filter-label').textContent,
            minVal: document.getElementById('min-alt-input').value,
            widthVal: document.getElementById('width-val').textContent,
            coords: document.getElementById('airport-coords').textContent,
            r50Text: document.querySelector('#radius-select option[value="50"]').textContent,
        })""")
        assert aviation_ui["profile"] == "aviation", aviation_ui
        assert "(ft)" in aviation_ui["altLabel"], aviation_ui
        assert abs(int(aviation_ui["minVal"]) - 9843) <= 1, aviation_ui
        assert aviation_ui["widthVal"] == "0.18 NM", aviation_ui
        assert "791 ft" in aviation_ui["coords"] and "2,550 m" in aviation_ui["coords"], aviation_ui
        assert aviation_ui["r50Text"] == "27 NM", aviation_ui

        # Submit filter -> verify API receives canonical min_alt_ft=9843
        track_urls.clear()
        await page.click("#btn-apply-filter")
        await page.wait_for_timeout(400)
        assert any("min_alt_ft=9843" in u for u in track_urls), f"Expected canonical min_alt_ft=9843 in {track_urls}"

        # 3. Switch to Imperial -> runway length becomes ft, distance becomes mi, persisted in localStorage
        await page.select_option("#units-select", "imperial")
        await page.wait_for_timeout(200)
        imperial_ui = await page.evaluate("""() => ({
            profile: window.__FS_APP__.state.unitProfile,
            stored: localStorage.getItem('fs.units.profile.v1'),
            widthVal: document.getElementById('width-val').textContent,
            coords: document.getElementById('airport-coords').textContent,
            r50Text: document.querySelector('#radius-select option[value="50"]').textContent,
        })""")
        assert imperial_ui["stored"] == "imperial", imperial_ui
        assert imperial_ui["widthVal"] == "0.21 mi", imperial_ui
        assert "791 ft" in imperial_ui["coords"] and "8,366 ft" in imperial_ui["coords"], imperial_ui
        assert imperial_ui["r50Text"] == "31 mi", imperial_ui

        # 4. Reload page -> verify persistence
        await page.reload(wait_until="domcontentloaded")
        await page.wait_for_function("() => window.__FS_APP__ && window.__FS_APP__.state.airport", timeout=30000)
        persisted = await page.evaluate("() => window.__FS_APP__.state.unitProfile")
        assert persisted == "imperial", f"Unit profile did not persist across reload: {persisted}"

        # 5. Verify VR panels have 0 widget overlaps and cycleUnitProfile works
        vr_res = await page.evaluate("""() => {
            const app = window.__FS_APP__;
            app.vrControls.onEnterVr();
            app.vrPanels.markDirty();
            app.vrPanels.update();
            const ctrl = app.vrPanels.panels.ctrl;
            let overlaps = 0;
            for (let i = 0; i < ctrl.widgets.length; i++) {
                for (let j = i + 1; j < ctrl.widgets.length; j++) {
                    const a = ctrl.widgets[i], b = ctrl.widgets[j];
                    if (a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y) overlaps++;
                }
            }
            const beforeLbl = ctrl.widgets.find(w => w.label && w.label.startsWith('Units:')).label;
            app.vrActions.cycleUnitProfile();
            app.vrPanels.markDirty();
            app.vrPanels.update();
            const afterLbl = ctrl.widgets.find(w => w.label && w.label.startsWith('Units:')).label;
            app.vrControls.onExitVr();
            return { overlaps, beforeLbl, afterLbl };
        }""")
        assert vr_res["overlaps"] == 0, vr_res
        assert vr_res["beforeLbl"] == "Units: Imperial" and vr_res["afterLbl"] == "Units: Metric", vr_res

        print(json.dumps({
            "metric_ui": metric_ui,
            "aviation_ui": aviation_ui,
            "imperial_ui": imperial_ui,
            "persisted_after_reload": persisted,
            "vr_res": vr_res,
            "console_errors": console_errors,
            "page_errors": page_errors,
        }, indent=2))
        await browser.close()
        assert len(console_errors) == 0 and len(page_errors) == 0


if __name__ == "__main__":
    asyncio.run(main())
