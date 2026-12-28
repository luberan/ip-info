import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";

/**
 * Exercise the actual static assets, CSP, Worker and browser fetch implementation.
 * Only the external providers are simulated.
 * @param {URL} url
 * @param {Record<"ipv4" | "ipv6", { ip: string, asn: string, hostname: string }>} fixtures
 */
export async function checkBrowser(url, fixtures) {
  const executablePath = process.env.CHROME_PATH || ["/usr/bin/google-chrome", "/usr/bin/chromium"].find(existsSync);
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: "chrome" });
  try {
    const page = await browser.newPage({ locale: "cs-CZ", serviceWorkers: "block" });
    page.setDefaultTimeout(10_000);
    /** @type {string[]} */
    const errors = [];
    let invalidV6 = false;
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    await page.route("**/*", async (route) => {
      const request = route.request();
      const target = new URL(request.url());
      if (target.origin === url.origin) return route.continue();
      const family =
        target.href === "https://api.ipify.org/?format=json" ? "ipv4" :
        target.href === "https://api6.ipify.org/?format=json" ? "ipv6" : null;
      if (!family) {
        errors.push("Unexpected browser destination");
        return route.abort();
      }
      const headers = await request.allHeaders();
      if (headers.cookie || headers.authorization || headers.referer) errors.push("Unexpected detector headers");
      await route.fulfill({
        headers: { "Access-Control-Allow-Origin": "*" },
        json: { ip: family === "ipv6" && invalidV6 ? "::1" : fixtures[family].ip },
      });
    });

    // Cloudflare recognizes a visitor who passed its challenge by this cookie.
    await page.context().addCookies([{ name: "cf_clearance", value: "local-smoke-test", url: url.origin }]);
    /** @type {import("playwright-core").Request[]} */
    const apiRequests = [];
    page.on("requestfinished", (request) => {
      if (request.url().startsWith(`${url.origin}/api/`)) apiRequests.push(request);
    });

    await page.goto(url.href);
    const ready = page.locator('#ip-app[data-loading="false"]');
    await ready.waitFor();
    for (const [family, expected] of Object.entries(fixtures)) {
      assert.equal(await page.locator(`#${family}-address`).innerText(), expected.ip);
      assert.equal(await page.locator(`#${family}-asn`).innerText(), expected.asn);
      assert.equal(await page.locator(`#${family}-dns`).innerText(), expected.hostname);
    }
    assert.equal(apiRequests.length, 3);
    for (const request of apiRequests) {
      assert.match((await request.allHeaders()).cookie ?? "", /\bcf_clearance=local-smoke-test\b/, "Missing clearance cookie");
    }
    for (const width of [320, 768, 1440]) {
      await page.setViewportSize({ width, height: 720 });
      assert.equal(await page.locator("body").evaluate((body) => body.scrollWidth), width);
      const copy = page.getByRole("button", { name: "Copy IPv6 address", exact: true });
      await copy.click();
      const feedback = page.locator('#copy-feedback[data-state="success"]');
      await feedback.waitFor();
      const box = await feedback.boundingBox();
      const button = await copy.boundingBox();
      assert.ok(box && button && box.y >= 0 && box.y + box.height <= 720);
      assert.ok(box.y + box.height <= button.y || button.y + button.height <= box.y);
    }

    invalidV6 = true;
    await page.getByRole("button", { name: "Refresh data" }).click();
    await ready.waitFor();
    assert.equal(await page.locator("#ipv4-asn").innerText(), fixtures.ipv4.asn);
    assert.equal(await page.locator("#ipv6-address").innerText(), "—");
    assert.equal(await page.locator("#ipv6-address").getAttribute("data-copy-value"), null);
    assert.ok(await page.getByRole("button", { name: "Copy IPv6 address", exact: true }).isDisabled());
    assert.deepEqual(errors, []);
    console.log("PASS browser detection, responsive copy feedback and refresh with invalid IPv6");

    const noScript = await browser.newPage({ javaScriptEnabled: false });
    await noScript.route("**/*", (route) =>
      new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort());
    await noScript.goto(url.href);
    const fallback = noScript.locator("#startup-notice a");
    assert.ok(await fallback.isVisible());
    assert.equal(await fallback.getAttribute("href"), "/api/connection");
    assert.ok(await noScript.locator("#refresh-button").isHidden());
    console.log("PASS connection fallback without JavaScript");
  } finally {
    await browser.close();
  }
}
