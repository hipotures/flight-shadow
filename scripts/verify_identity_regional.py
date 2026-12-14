import asyncio
import json
from playwright.async_api import async_playwright

URL = "http://127.0.0.1:18080/"
SHOT_DIR = "/home/user/DEV/flight-shadow/docs/screenshots"


async def main():
    console_errors = []
    page_errors = []
    nearby_requests = []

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
        page.on("request", lambda r: nearby_requests.append(r.url) if "/api/v1/airports/nearby" in r.url else None)

        await page.goto(URL, wait_until="domcontentloaded")
        await page.wait_for_function(
            "() => window.__FS_APP__ && window.__FS_APP__.state.dataset && window.__FS_APP__.state.dataset.pointCount > 0",
            timeout=30000,
        )
        await page.wait_for_timeout(400)

        # 1. Verify favicon links and desktop Radar Shadow icon
        identity = await page.evaluate("""() => {
            const links = Array.from(document.querySelectorAll('link[rel*="icon"]')).map(l => ({ rel: l.rel, href: l.getAttribute('href'), type: l.type }));
            const img = document.querySelector('.fs-brand-icon');
            return {
                faviconLinks: links,
                headerIconLoaded: !!(img && img.complete && img.naturalWidth > 0),
                headerIconSrc: img ? img.getAttribute('src') : null,
            };
        }""")
        assert identity["headerIconLoaded"], f"Header icon failed to load: {identity}"
        assert any("favicon.svg" in l["href"] for l in identity["faviconLinks"]), f"Missing favicon.svg: {identity}"

        # 2. Switch to EPKK 100 km and verify EPKT appears & is selectable
        await page.evaluate("() => window.__FS_APP__.setConfig({ airport: 'EPKK', radiusKm: 100, windowStartHour: 12, windowWidthSec: 3600, nearbyMode: 'major', playing: true })")
        await page.wait_for_timeout(600)
        req_count_before_playback = len(nearby_requests)
        await page.wait_for_timeout(800) # Let playback tick several frames
        req_count_after_playback = len(nearby_requests)
        assert req_count_after_playback == req_count_before_playback, "Nearby airports must NOT refetch during playback ticks!"

        epkt_check = await page.evaluate("""() => {
            const app = window.__FS_APP__;
            const epkt = app.scene.nearbyMarkers.find(m => m.code === 'EPKT');
            if (epkt) app.handleSelectNearbyAirport(epkt.item);
            return {
                nearbyCount: app.scene.nearbyMarkers.length,
                hasEpkt: !!epkt,
                epktDistKm: epkt ? epkt.item.distance_km : null,
                inspectorVisible: !document.getElementById('airport-inspector').hidden,
            };
        }""")
        assert epkt_check["hasEpkt"] and epkt_check["inspectorVisible"], f"EPKT nearby check failed: {epkt_check}"
        await page.evaluate("() => window.__FS_APP__.setConfig({ playing: false, playheadSec: 3600 })")
        await page.wait_for_timeout(300)
        await page.screenshot(path=f"{SHOT_DIR}/m3.2-epkk-100km-nearby.png")
        await page.evaluate("() => window.__FS_APP__.clearSelectedNearbyAirport()")

        # 3. Verify 250 km and 500 km rendering + limit_hit banner disclosure
        await page.evaluate("() => window.__FS_APP__.setConfig({ airport: 'EPKK', radiusKm: 250, windowStartHour: 12, windowWidthSec: 3600, nearbyMode: 'major', playing: false, cameraPreset: 'fountain' })")
        await page.wait_for_timeout(700)
        m250 = await page.evaluate("() => ({ metrics: window.__FS_APP__.getMetrics(), nearbyCount: window.__FS_APP__.scene.nearbyMarkers.length, limitHidden: document.getElementById('limit-banner').hidden })")
        await page.screenshot(path=f"{SHOT_DIR}/m3.2-epkk-250km-regional.png")

        await page.evaluate("() => window.__FS_APP__.setConfig({ airport: 'EPKK', radiusKm: 500, windowStartHour: 12, windowWidthSec: 21600, nearbyMode: 'major', playing: false, cameraPreset: 'fountain' })")
        await page.wait_for_timeout(900)
        m500 = await page.evaluate("() => ({ metrics: window.__FS_APP__.getMetrics(), nearbyCount: window.__FS_APP__.scene.nearbyMarkers.length, limitHidden: document.getElementById('limit-banner').hidden })")
        assert m500["metrics"]["api"]["limitHit"] is True and m500["limitHidden"] is False, f"Expected explicit limit_hit disclosure at EPKK 500km 6h: {m500}"

        # 4. Verify VR panels with Radar Shadow icon, 6 radii, Nearby Airports control, and 0 widget overlaps
        await page.evaluate("() => window.__FS_APP__.setConfig({ airport: 'EPKK', radiusKm: 100, windowStartHour: 12, windowWidthSec: 3600, nearbyMode: 'major', playing: false })")
        await page.wait_for_timeout(500)
        await page.click("#btn-vr-preview")
        await page.wait_for_timeout(500)
        vr_check = await page.evaluate("""() => {
            const app = window.__FS_APP__;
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
            const navLabels = app.vrPanels.panels.nav.widgets.map(w => w.label);
            return {
                ctrlBrandIconLoaded: !!(ctrl.brandIcon && ctrl.brandIcon.complete && ctrl.brandIcon.naturalWidth > 0),
                ctrlOverlaps: overlaps,
                has250km: navLabels.includes('250 km'),
                has500km: navLabels.includes('500 km'),
            };
        }""")
        assert vr_check["ctrlBrandIconLoaded"] and vr_check["ctrlOverlaps"] == 0 and vr_check["has250km"] and vr_check["has500km"], f"VR panel check failed: {vr_check}"
        await page.screenshot(path=f"{SHOT_DIR}/m3.2-vr-panels-identity.png")

        print(json.dumps({
            "identity": identity,
            "epkt_check": epkt_check,
            "m250_gpu_mb": round(m250["metrics"]["gpu"]["gpuBytes"] / (1024*1024), 2),
            "m250_vertices": m250["metrics"]["gpu"]["vertexCount"],
            "m250_nearby": m250["nearbyCount"],
            "m500_6h_gpu_mb": round(m500["metrics"]["gpu"]["gpuBytes"] / (1024*1024), 2),
            "m500_6h_vertices": m500["metrics"]["gpu"]["vertexCount"],
            "m500_6h_limit_disclosed": not m500["limitHidden"],
            "m500_nearby": m500["nearbyCount"],
            "vr_check": vr_check,
            "console_errors": console_errors,
            "page_errors": page_errors,
        }, indent=2))
        await browser.close()
        assert len(console_errors) == 0 and len(page_errors) == 0


if __name__ == "__main__":
    asyncio.run(main())
