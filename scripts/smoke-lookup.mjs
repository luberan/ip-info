import assert from "node:assert/strict";
import { mock } from "node:test";
import { createTestHarness } from "wrangler";

process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";

const fixtures = {
  ipv4: { ip: "8.8.8.8", ptr: "8.8.8.8.in-addr.arpa", hostname: "v4.example.net", asn: "AS64500" },
  ipv6: {
    ip: "2001:4860:4860::8888", hostname: "v6.example.net", asn: "AS64501",
    ptr: [..."20014860486000000000000000008888"].reverse().join(".") + ".ip6.arpa",
  },
};
const token = "local-smoke-test";
/** @type {string[]} */
const calls = [];
let ipinfoUnavailable = false;

const runtime = createTestHarness({
  workers: [{
    configPath: new URL("../wrangler.jsonc", import.meta.url),
    prebuiltWorkerDir: new URL("../.wrangler/build/", import.meta.url),
    secrets: { IPINFO_TOKEN: token },
  }],
});

// Wrangler forwards Worker subrequests to Node's global fetch.
/** @type {typeof fetch} */
const handleOutboundFetch = async (input, init) => {
  const request = new Request(input, init);
  calls.push(request.url);
  assert.equal(request.method, "GET");
  for (const fixture of Object.values(fixtures)) {
    if (request.url === ipinfoUrl(fixture.ip)) {
      assert.equal(request.headers.get("Authorization"), `Bearer ${token}`);
      return ipinfoUnavailable
        ? new Response(null, { status: 503 })
        : Response.json({ ip: fixture.ip, asn: fixture.asn });
    }
    if (request.url === dnsUrl(fixture.ptr)) {
      assert.equal(request.headers.get("Authorization"), null);
      assert.equal(request.headers.get("Accept"), "application/dns-json");
      return Response.json({
        Status: 0, Question: [{ name: fixture.ptr, type: 12 }],
        Answer: [{ name: fixture.ptr, type: 12, data: fixture.hostname + "." }],
      }, { headers: { "Content-Type": "application/dns-json" } });
    }
  }
  throw new Error("Unexpected lookup destination");
};

/** @param {string} ip */
function ipinfoUrl(ip) { return `https://api.ipinfo.io/lite/${encodeURIComponent(ip)}`; }

/** @param {string} ptr */
function dnsUrl(ptr) { return `https://cloudflare-dns.com/dns-query?name=${ptr}&type=PTR`; }

/** @param {{ipv4?: string, ipv6?: string}} body */
async function lookup(body) {
  const response = await runtime.fetch("https://example.test/api/lookup", {
    method: "POST", headers: { "Content-Type": "application/json", Origin: "https://example.test" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const content = await response.text();
  assert.ok(!content.includes(token));
  return JSON.parse(content);
}

const fetchMock = mock.method(globalThis, "fetch", handleOutboundFetch);
try {
  const { url } = await runtime.listen();
  const result = await lookup({ ipv4: fixtures.ipv4.ip, ipv6: fixtures.ipv6.ip });
  for (const [family, fixture] of Object.entries(fixtures)) {
    const row = result[family];
    assert.equal(row.ip, fixture.ip);
    assert.equal(row.family, family);
    assert.equal(row.network.status, "ok");
    assert.equal(row.network.source, "ipinfo");
    assert.equal(row.network.data.asn, fixture.asn);
    assert.deepEqual(row.reverseDns, { status: "ok", names: [fixture.hostname], reason: null });
  }
  assert.deepEqual(calls.sort(), Object.values(fixtures).flatMap(({ ip, ptr }) => [ipinfoUrl(ip), dnsUrl(ptr)]).sort());
  console.log("PASS dual-stack lookup through the deployment bundle");

  ipinfoUnavailable = true;
  calls.length = 0;
  const partial = await lookup({ ipv4: fixtures.ipv4.ip });
  assert.equal(partial.ipv6, null);
  assert.deepEqual(partial.ipv4.network, { status: "error", source: "ipinfo", data: null, reason: "http_error" });
  assert.deepEqual(partial.ipv4.reverseDns, result.ipv4.reverseDns);
  assert.deepEqual(calls.sort(), [ipinfoUrl(fixtures.ipv4.ip), dnsUrl(fixtures.ipv4.ptr)].sort());
  console.log("PASS reverse DNS survives an IPinfo outage");

  if (process.argv.includes("--browser")) {
    ipinfoUnavailable = false;
    calls.length = 0;
    const { checkBrowser } = await import("./smoke-browser.mjs");
    await checkBrowser(url, fixtures);
    const expected = Object.values(fixtures).flatMap(({ ip, ptr }) => [ipinfoUrl(ip), dnsUrl(ptr)]);
    assert.deepEqual(calls.sort(), [...expected, ipinfoUrl(fixtures.ipv4.ip), dnsUrl(fixtures.ipv4.ptr)].sort());
  }
} finally {
  await runtime.close().finally(() => fetchMock.mock.restore());
}
