import json
import sys
from pathlib import Path

from camoufox.sync_api import Camoufox


def collect():
    with Camoufox(headless=True) as browser:
        page = browser.new_page(locale="en-US", viewport={"width": 1440, "height": 1000})
        with page.expect_response("https://api.windscribe.com/WebsiteStatus*") as response:
            page.goto("https://windscribe.com/vpn-servers", wait_until="domcontentloaded")
        if not response.value.ok:
            raise RuntimeError(f"WebsiteStatus returned HTTP {response.value.status}")
        locations = response.value.json()["data"]["locations"]
        count = sum(len(location["pops"]) for location in locations.values())
        if not count:
            raise ValueError("Empty Windscribe inventory")

        expand = page.locator('[data-testid^="location-expand-"]')
        expand.nth(len(locations) - 1).wait_for(state="attached")
        expand.evaluate_all("""buttons => {
            for (const button of buttons) {
                if (button.ariaExpanded !== 'true') button.click();
            }
        }""")
        page.locator('tr[data-testid^="pop-row-"]').nth(count - 1).wait_for(state="attached")
        rows = page.locator('[data-testid="server-locations"] table').evaluate_all("""tables =>
            tables.flatMap(table => {
                const headers = [...table.querySelectorAll('thead th')].slice(1)
                    .map(th => th.textContent.trim());
                return [...table.querySelectorAll('tbody tr')].map(row => {
                    const [label, ...cells] = row.cells;
                    if (!headers.length || cells.length !== headers.length) {
                        throw Error('Incomplete Windscribe table');
                    }
                    const features = Object.fromEntries(cells.map((cell, i) => {
                        const icon = cell.querySelector('[data-testid$="-icon"]');
                        const value = icon?.dataset.testid.replace(/-icon$/, '') ||
                            cell.innerText.trim() || cell.querySelector('[aria-label]')?.ariaLabel;
                        if (!value || !headers[i]) throw Error('Unreadable server feature');
                        return [headers[i], value];
                    }));
                    const badges = [...label.querySelectorAll('[aria-label]')]
                        .filter(el => !el.matches('[data-testid^="location-expand-"], [data-testid^="pop-status-"], [data-testid^="load-ring-"]'))
                        .map(el => el.ariaLabel).sort();
                    return {
                        id: row.dataset.testid || label.dataset.testid,
                        status: label.querySelector('[data-testid^="pop-status-"]')?.ariaLabel,
                        features, badges
                    };
                });
            })
        """)
        return {"locations": locations, "rows": rows}


if __name__ == "__main__":
    Path(sys.argv[1]).write_text(json.dumps(collect()))
