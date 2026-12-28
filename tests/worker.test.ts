import { beforeEach, describe, expect, it, vi } from "vitest";
import worker, * as entry from "../src/index";
import { MAX_REQUEST_BYTES, REQUEST_BODY_TIMEOUT_MS, UPSTREAM_TIMEOUT_MS } from "../src/lib/http";
import { ptrName } from "../src/lib/ip";
import { dnsResponse, ipinfoResponse, IPV4, IPV6 } from "./fixtures";

const fetchMock = vi.fn<typeof fetch>();

function upstreamResponse(input: RequestInfo | URL): Response {
  const url = new URL(String(input));
  if (url.origin === "https://api.ipinfo.io") {
    const ip = decodeURIComponent(url.pathname.slice("/lite/".length));
    return Response.json(ipinfoResponse(ip));
  }
  if (url.origin === "https://cloudflare-dns.com") {
    return Response.json(dnsResponse(url.searchParams.get("name") ?? ""));
  }
  throw new Error("An unexpected upstream endpoint was used.");
}

function lookupRequest(body: unknown, headers: HeadersInit = {}): Request {
  const requestHeaders = new Headers(headers);
  if (!requestHeaders.has("Content-Type")) requestHeaders.set("Content-Type", "application/json");
  return new Request("https://ip.lukasberan.cz/api/lookup", {
    method: "POST", headers: requestHeaders, body: JSON.stringify(body),
  });
}

function withCf(request: Request, cf: Partial<IncomingRequestCfProperties>): Request {
  Object.defineProperty(request, "cf", { value: cf });
  return request;
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input) => upstreamResponse(input));
  vi.stubGlobal("fetch", fetchMock);
});

describe("GET /api/connection", () => {
  it("handles missing headers and missing request.cf without invented data", async () => {
    const response = await worker.fetch(new Request("https://ip.lukasberan.cz/api/connection"), {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ip: null, family: null, ipSource: null, pseudoIpv4: null, reason: "client_ip_unavailable",
      metadata: {
        asn: null, asOrganization: null, country: null, region: null, city: null,
        timezone: null, colo: null, httpProtocol: null, tlsVersion: null,
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses only the trusted connection header and documented metadata fields", async () => {
    const request = withCf(new Request("https://ip.lukasberan.cz/api/connection", {
      headers: { "CF-Connecting-IP": IPV4, "X-Forwarded-For": "1.1.1.1", "X-Real-IP": "9.9.9.9" },
    }), {
      asn: 15169, asOrganization: "Observed network", country: "CZ", city: "Prague",
      region: "Prague", timezone: "Europe/Prague", colo: "PRG", httpProtocol: "HTTP/2",
      tlsVersion: "TLSv1.3", latitude: "50.0", longitude: "14.0",
    });
    const response = await worker.fetch(request, {});
    expect(await response.json()).toEqual({
      ip: IPV4, family: "ipv4", ipSource: "cf-connecting-ip", pseudoIpv4: null, reason: null,
      metadata: {
        asn: 15169, asOrganization: "Observed network", country: "CZ", city: "Prague",
        region: "Prague", timezone: "Europe/Prague", colo: "PRG", httpProtocol: "HTTP/2", tlsVersion: "TLSv1.3",
      },
    });
  });

  it("restores IPv6 when Cloudflare Pseudo IPv4 overwrites the primary header", async () => {
    const response = await worker.fetch(new Request("https://ip.lukasberan.cz/api/connection", {
      headers: { "CF-Connecting-IP": "240.1.2.3", "CF-Connecting-IPv6": "2001:4860:4860:0:0:0:0:8888" },
    }), {});
    expect(await response.json()).toMatchObject({
      ip: IPV6, family: "ipv6", ipSource: "cf-connecting-ipv6", pseudoIpv4: "240.1.2.3", reason: null,
    });
  });

  it("does not present an unrecoverable Pseudo IPv4 as a real client address", async () => {
    const response = await worker.fetch(new Request("https://ip.lukasberan.cz/api/connection", {
      headers: { "CF-Connecting-IP": "240.1.2.3", "CF-Connecting-IPv6": "invalid" },
    }), {});
    expect(await response.json()).toMatchObject({
      ip: null, family: null, pseudoIpv4: "240.1.2.3", reason: "pseudo_ipv4_without_ipv6",
    });
  });

  it("keeps the native IPv6 source in Pseudo IPv4 Add Header mode", async () => {
    const response = await worker.fetch(new Request("https://ip.lukasberan.cz/api/connection", {
      headers: { "CF-Connecting-IP": IPV6, "CF-Pseudo-IPv4": "240.1.2.3" },
    }), {});
    expect(await response.json()).toMatchObject({
      ip: IPV6, family: "ipv6", ipSource: "cf-connecting-ip", pseudoIpv4: "240.1.2.3", reason: null,
    });
  });

  it("ignores an unrelated IPv6 header when the actual connection is ordinary IPv4", async () => {
    const response = await worker.fetch(new Request("https://ip.lukasberan.cz/api/connection", {
      headers: { "CF-Connecting-IP": IPV4, "CF-Connecting-IPv6": IPV6, "CF-Pseudo-IPv4": "240.1.2.3" },
    }), {});
    expect(await response.json()).toMatchObject({ ip: IPV4, family: "ipv4", pseudoIpv4: null });
  });

  it("does not trust X-Forwarded-For when CF-Connecting-IP is absent", async () => {
    const response = await worker.fetch(new Request("https://ip.lukasberan.cz/api/connection", {
      headers: { "X-Forwarded-For": IPV4 },
    }), {});
    expect(await response.json()).toMatchObject({ ip: null, family: null });
  });
});

describe("POST /api/lookup", () => {
  it("enriches both families using only fixed authenticated IPinfo and DoH endpoints", async () => {
    const response = await worker.fetch(lookupRequest({ ipv4: IPV4, ipv6: IPV6 }), {
      IPINFO_TOKEN: "unit-test-token",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ipv4: { ip: IPV4, family: "ipv4", network: { status: "ok", source: "ipinfo" }, reverseDns: { status: "ok" } },
      ipv6: { ip: IPV6, family: "ipv6", network: { status: "ok", source: "ipinfo" }, reverseDns: { status: "ok" } },
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    for (const [input, init] of fetchMock.mock.calls) {
      const url = new URL(String(input));
      expect(["https://api.ipinfo.io", "https://cloudflare-dns.com"]).toContain(url.origin);
      expect(init?.redirect).toBe("manual");
      expect(url.searchParams.has("token")).toBe(false);
      if (url.origin === "https://api.ipinfo.io") {
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer unit-test-token");
      } else {
        expect(new Headers(init?.headers).has("Authorization")).toBe(false);
      }
    }
  });

  it("starts all four independent subrequests without waiting for the first response", async () => {
    const release: (() => void)[] = [];
    fetchMock.mockImplementation((input) => new Promise<Response>((resolve) => {
      release.push(() => resolve(upstreamResponse(input)));
    }));
    const pending = worker.fetch(lookupRequest({ ipv4: IPV4, ipv6: IPV6 }), { IPINFO_TOKEN: "test-token" });
    await vi.waitFor(() => expect(release).toHaveLength(4));
    for (const resolve of release) resolve();
    expect((await pending).status).toBe(200);
  });

  it("keeps reverse DNS and addresses working without an IPinfo token", async () => {
    const response = await worker.fetch(lookupRequest({ ipv4: IPV4 }), {});
    const body = await response.text();
    expect(JSON.parse(body)).toMatchObject({
      ipv4: {
        ip: IPV4,
        network: { status: "unavailable", data: null, reason: "missing_token" },
        reverseDns: { status: "ok", names: ["resolver.example.net"] },
      },
      ipv6: null,
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("https://cloudflare-dns.com/");
    expect(body).not.toContain("IPINFO_TOKEN");
  });

  it("accepts sparse IPinfo records without attributing unsupported fields to the provider", async () => {
    fetchMock.mockImplementation(async (input) => new URL(String(input)).origin === "https://api.ipinfo.io"
      ? Response.json({ ip: IPV4, country_code: "CZ", bogon: false })
      : upstreamResponse(input));
    const request = withCf(lookupRequest({ ipv4: IPV4 }, { "CF-Connecting-IP": IPV4 }), { asn: 12345 });
    const response = await worker.fetch(request, { IPINFO_TOKEN: "test-token" });
    expect(await response.json()).toMatchObject({
      ipv4: { network: { status: "ok", source: "ipinfo", data: {
        asn: null, organization: null, domain: null, countryCode: "CZ",
        country: null, continentCode: null, continent: null,
      } } },
    });
  });

  it("uses only matching fallback data on timeout and preserves completed DNS results", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementation((input, init) => {
        if (new URL(String(input)).origin !== "https://api.ipinfo.io") return Promise.resolve(upstreamResponse(input));
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
      });
      const request = withCf(lookupRequest({ ipv4: IPV4, ipv6: IPV6 }, { "CF-Connecting-IP": IPV4 }), { asn: 12345 });
      const pending = worker.fetch(request, { IPINFO_TOKEN: "test-token" });
      await vi.advanceTimersByTimeAsync(UPSTREAM_TIMEOUT_MS);
      const response = await pending;
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ipv4: {
          network: { status: "fallback", source: "cloudflare", reason: "timeout", data: { asn: "AS12345" } },
          reverseDns: { status: "ok" },
        },
        ipv6: { network: { status: "error", reason: "timeout", data: null }, reverseDns: { status: "ok" } },
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["network", "DNS"])("isolates unexpected %s exceptions and logs no sensitive input", async (service) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockImplementation(async (input) => {
      const network = new URL(String(input)).hostname === "api.ipinfo.io";
      const response = upstreamResponse(input);
      if (network === (service === "network")) {
        Object.defineProperty(response, "headers", { get() { throw new Error("sensitive provider details"); } });
      }
      return response;
    });
    const response = await worker.fetch(lookupRequest({ ipv4: IPV4 }), { IPINFO_TOKEN: "secret-test-token" });
    const content = await response.text();
    expect(response.status).toBe(200);
    expect(content).not.toMatch(/sensitive provider details|secret-test-token/);
    const failure = { status: "error", reason: "internal_error" };
    expect(JSON.parse(content).ipv4).toMatchObject({
      network: service === "network" ? failure : { status: "ok" },
      reverseDns: service === "DNS" ? failure : { status: "ok" },
    });
    expect(log).toHaveBeenCalledExactlyOnceWith(`Unexpected ${service} lookup failure.`);
  });

  it("reports a connection lost in the Workers runtime as a network error without logging it", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockRejectedValue(new Error("Network connection lost."));
    const response = await worker.fetch(lookupRequest({ ipv4: IPV4 }), { IPINFO_TOKEN: "test-token" });
    expect(await response.json()).toMatchObject({
      ipv4: { network: { status: "error", reason: "network_error" }, reverseDns: { status: "error", reason: "network_error" } },
    });
    expect(log).not.toHaveBeenCalled();
  });

  it("uses Cloudflare network metadata only for the directly observed address", async () => {
    const request = withCf(lookupRequest({ ipv4: IPV4, ipv6: IPV6 }, { "CF-Connecting-IP": IPV4 }), {
      asn: 12345, asOrganization: "Observed network", country: "CZ",
    });
    const response = await worker.fetch(request, {});
    expect(await response.json()).toMatchObject({
      ipv4: {
        network: {
          status: "fallback", source: "cloudflare", reason: "missing_token",
          data: { asn: "AS12345", organization: "Observed network", countryCode: "CZ", country: null },
        },
      },
      ipv6: { network: { status: "unavailable", source: "ipinfo", data: null } },
    });
  });

  it("matches canonical IPv6 addresses when selecting the Cloudflare fallback", async () => {
    const request = withCf(lookupRequest({ ipv6: IPV6 }, {
      "CF-Connecting-IP": "240.1.2.3", "CF-Connecting-IPv6": "2001:4860:4860:0:0:0:0:8888",
    }), { asn: 12345 });
    expect(await (await worker.fetch(request, {})).json()).toMatchObject({
      ipv6: { network: { status: "fallback", source: "cloudflare", data: { asn: "AS12345" } } },
    });
  });

  it("returns separate partial failures without discarding the other family or DNS result", async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.origin === "https://api.ipinfo.io" && url.pathname.endsWith(IPV4)) {
        return Response.json({}, { status: 503 });
      }
      if (url.origin === "https://cloudflare-dns.com" && url.searchParams.get("name") === ptrName(IPV6)) {
        return Response.json({ Status: 2 });
      }
      return upstreamResponse(input);
    });
    const response = await worker.fetch(lookupRequest({ ipv4: IPV4, ipv6: IPV6 }), { IPINFO_TOKEN: "test-token" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ipv4: { network: { status: "error", reason: "http_error" }, reverseDns: { status: "ok" } },
      ipv6: { network: { status: "ok" }, reverseDns: { status: "error", reason: "dns_error" } },
    });
  });

  it.each([
    { asn: "not-an-asn" }, { asn: "AS4294967296" }, { country_code: "CZE" },
    { as_domain: "https://untrusted.example/" }, { as_name: "" }, { ip: "1.1.1.1" },
    { bogon: true }, { bogon: "true" }, { as_name: "Test\u202EAS123" },
    { as_name: "Test\u0085network" }, { country: "Test\u2028country" }, { as_name: "\uD800" },
  ])("rejects malformed IPinfo data instead of inventing metadata", async (invalid) => {
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input));
      return url.origin === "https://api.ipinfo.io"
        ? Response.json({ ...ipinfoResponse(IPV4), ...invalid })
        : upstreamResponse(input);
    });
    const response = await worker.fetch(lookupRequest({ ipv4: IPV4 }), { IPINFO_TOKEN: "test-token" });
    expect(await response.json()).toMatchObject({
      ipv4: { network: { status: "error", data: null, reason: "invalid_response" }, reverseDns: { status: "ok" } },
    });
  });

  it("does not forward unsupported IPinfo city, VPN, proxy, or location fields", async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input));
      return url.origin === "https://api.ipinfo.io"
        ? Response.json({ ...ipinfoResponse(IPV4), city: "Invented city", is_vpn: true, is_proxy: true, loc: "50,14" })
        : upstreamResponse(input);
    });
    const body = await (await worker.fetch(lookupRequest({ ipv4: IPV4 }), { IPINFO_TOKEN: "test-token" })).text();
    expect(body).not.toMatch(/Invented city|is_vpn|is_proxy|"loc"/);
    expect(body).toContain("Test network");
  });

  it("accepts a full-length organization domain", async () => {
    const domain = [63, 63, 63, 61].map((size) => "a".repeat(size)).join(".");
    fetchMock.mockImplementation(async (input) => new URL(String(input)).origin === "https://api.ipinfo.io"
      ? Response.json({ ...ipinfoResponse(IPV4), as_domain: domain })
      : upstreamResponse(input));
    const response = await worker.fetch(lookupRequest({ ipv4: IPV4 }), { IPINFO_TOKEN: "unit-test-token" });
    expect(await response.json()).toMatchObject({ ipv4: { network: { status: "ok", data: { domain } } } });
  });

  it.each([
    null, [], 4, "8.8.8.8", {}, { ipv4: null }, { ipv4: [IPV4] }, { ipv4: 123 },
    { ipv4: "127.0.0.1" }, { ipv4: "100.64.0.1" }, { ipv4: "01.2.3.4" },
    { ipv4: IPV6 }, { ipv6: IPV4 }, { ipv6: "2001:db8::1" }, { ipv6: "::ffff:8.8.8.8" },
    { ipv4: IPV4, url: "https://untrusted.example/" }, { ipv4: IPV4, extra: IPV6 },
    { ipv4: IPV4, ipv6: "::1" }, { ipv4: "192.168.0.1", ipv6: IPV6 },
  ])("rejects an invalid request body %j before making any subrequests", async (body) => {
    const response = await worker.fetch(lookupRequest(body), { IPINFO_TOKEN: "test-token" });
    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects malformed JSON", async () => {
    const request = new Request("https://ip.lukasberan.cz/api/lookup", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{",
    });
    const response = await worker.fetch(request, {});
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_json" } });
  });

  it.each([
    '{"ipv4":"1.1.1.1","ipv4":"8.8.8.8"}',
    '{"ipv6":"::1","ipv\\u0036":"2001:4860::1"}',
    '{"ipv4":{"ignored":"value"},"ipv4":"8.8.8.8"}',
  ])("rejects ambiguous duplicate fields in %s", async (body) => {
    const request = new Request("https://ip.lukasberan.cz/api/lookup", {
      method: "POST", headers: { "Content-Type": "application/json" }, body,
    });
    const response = await worker.fetch(request, {});
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_body" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("counts bytes before removing the UTF-8 BOM and accepts escaped field names", async () => {
    const body = '\uFEFF{"ipv\\u0036":"2001:4860::1"}';
    const request = new Request("https://ip.lukasberan.cz/api/lookup", {
      method: "POST", body,
      headers: { "Content-Type": "application/json", "Content-Length": String(new TextEncoder().encode(body).length) },
    });
    expect((await worker.fetch(request, {})).status).toBe(200);
  });

  it.each(["0", "1", "200"])("rejects a mismatched declared length of %s", async (length) => {
    const response = await worker.fetch(lookupRequest({ ipv4: IPV4 }, { "Content-Length": length }), {});
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_content_length" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts exactly 1024 body bytes and rejects 1025 even without Content-Length", async () => {
    const body = JSON.stringify({ ipv4: IPV4 });
    for (const size of [MAX_REQUEST_BYTES, MAX_REQUEST_BYTES + 1]) {
      const request = new Request("https://ip.lukasberan.cz/api/lookup", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: body + " ".repeat(size - body.length),
      });
      expect((await worker.fetch(request, {})).status).toBe(size === MAX_REQUEST_BYTES ? 200 : 413);
    }
  });

  it("rejects oversized declared bodies without calling any upstream", async () => {
    const response = await worker.fetch(lookupRequest({ ipv4: IPV4 }, {
      "Content-Length": String(MAX_REQUEST_BYTES + 1),
    }), {});
    expect(response.status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns 408 for an unfinished request body and cancels the reader", async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn(() => new Promise<void>(() => {}));
      const init = {
        method: "POST", headers: { "Content-Type": "application/json" }, duplex: "half",
        body: new ReadableStream<Uint8Array>({ cancel }),
      };
      const pending = worker.fetch(new Request("https://ip.lukasberan.cz/api/lookup", init), {});
      await vi.advanceTimersByTimeAsync(REQUEST_BODY_TIMEOUT_MS);
      const response = await pending;
      expect(response.status).toBe(408);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toMatchObject({ error: { code: "request_timeout" } });
      expect(cancel).toHaveBeenCalledOnce();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports an interrupted upload without exposing the stream error", async () => {
    const init = {
      method: "POST", headers: { "Content-Type": "application/json" }, duplex: "half",
      body: new ReadableStream<Uint8Array>({
        start(controller) { controller.error(new Error("Transport details")); },
      }),
    };
    const response = await worker.fetch(new Request("https://ip.lukasberan.cz/api/lookup", init), {});
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: "incomplete_body", message: "The request body could not be read." },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cancels both enrichment services when the incoming request is aborted", async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }));
    const request = new Request(lookupRequest({ ipv4: IPV4 }), { signal: controller.signal });
    const pending = worker.fetch(request, { IPINFO_TOKEN: "unit-test-token" });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    controller.abort();
    expect(await (await pending).json()).toMatchObject({
      ipv4: { network: { reason: "aborted" }, reverseDns: { reason: "aborted" } },
    });
  });

  it.each(["", "invalid", "-1", "1.5"])("rejects malformed Content-Length %j as invalid rather than oversized", async (length) => {
    const response = await worker.fetch(lookupRequest({ ipv4: IPV4 }, { "Content-Length": length }), {});
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_content_length" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["text/plain", "application/x-www-form-urlencoded"])("requires JSON rather than %s", async (type) => {
    expect((await worker.fetch(lookupRequest({ ipv4: IPV4 }, { "Content-Type": type }), {})).status).toBe(415);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects compressed request bodies", async () => {
    expect((await worker.fetch(lookupRequest({ ipv4: IPV4 }, { "Content-Encoding": "gzip" }), {})).status).toBe(415);
  });

  it.each([
    ["Origin", "https://untrusted.example"], ["Origin", "null"],
    ["Sec-Fetch-Site", "cross-site"], ["Sec-Fetch-Site", "same-site"],
  ])("rejects cross-origin browser use with %s: %s", async (name, value) => {
    const response = await worker.fetch(lookupRequest({ ipv4: IPV4 }, { [name]: value }), {});
    expect(response.status).toBe(403);
    expect(response.headers.has("Access-Control-Allow-Origin")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts the site's own origin", async () => {
    const response = await worker.fetch(lookupRequest({ ipv4: IPV4 }, {
      Origin: "https://ip.lukasberan.cz", "Sec-Fetch-Site": "same-origin",
    }), {});
    expect(response.status).toBe(200);
  });
});

describe("API routing and response security", () => {
  it("exports only the Worker handler from the runtime entrypoint", () => {
    expect(Object.keys(entry)).toEqual(["default"]);
  });

  it("returns a no-store 500 with a generic diagnostic for unexpected internal errors", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const request = new Request("https://ip.lukasberan.cz/api/connection");
    Object.defineProperty(request, "cf", {
      get() { throw new Error("Sensitive internal detail must not be logged."); },
    });
    const response = await worker.fetch(request, {});
    expect(response.status).toBe(500);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: { code: "internal_error", message: "The request could not be processed." },
    });
    expect(log).toHaveBeenCalledExactlyOnceWith("Unexpected API failure.");
  });

  it.each([
    ["/api/connection", "GET", 200, null],
    ["/api/connection", "HEAD", 200, null],
    ["/api/connection", "POST", 405, "GET, HEAD"],
    ["/api/lookup", "GET", 405, "POST"],
    ["/api/lookup", "HEAD", 405, "POST"],
    ["/api/lookup", "OPTIONS", 405, "POST"],
    ["/api/unknown", "GET", 404, null],
  ])("uses a proper response for %s %s", async (path, method, status, allow) => {
    const response = await worker.fetch(new Request(`https://ip.lukasberan.cz${path}`, { method }), {});
    expect(response.status).toBe(status);
    expect(response.headers.get("Allow")).toBe(allow);
  });

  it("sets no-store and security headers on successes and every API error path", async () => {
    const requests = [
      new Request("https://ip.lukasberan.cz/api/connection"),
      lookupRequest({ ipv4: IPV4 }),
      lookupRequest({ ipv4: "127.0.0.1" }),
      lookupRequest({ ipv4: IPV4 }, { "Content-Type": "text/plain" }),
      lookupRequest({ ipv4: IPV4 }, { Origin: "https://untrusted.example" }),
      new Request("https://ip.lukasberan.cz/api/missing"),
      new Request("https://ip.lukasberan.cz/api/lookup"),
    ];
    for (const request of requests) {
      const response = await worker.fetch(request, {});
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("CDN-Cache-Control")).toBe("no-store");
      expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
      expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(response.headers.get("X-Frame-Options")).toBe("DENY");
      expect(response.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
      expect(response.headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
      expect(response.headers.has("Set-Cookie")).toBe(false);
    }
  });
});
