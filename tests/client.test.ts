// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isRecord } from "../src/lib/validation";
import { connection, IPV4, IPV6, lookupResponse, networkData } from "./fixtures";

const html = readFileSync(resolve("public", "index.html"), "utf8");
const fetchMock = vi.fn<typeof fetch>();
const ipifyUrls = {
  ipv4: "https://api.ipify.org?format=json",
  ipv6: "https://api6.ipify.org?format=json",
};
const ipifyRequests = new Set(Object.values(ipifyUrls));
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

function text(id: string): string | null {
  return document.getElementById(id)?.textContent ?? null;
}

function button(target: string): HTMLButtonElement {
  const result = document.querySelector(`button[data-copy-target="${target}"]`);
  if (!(result instanceof HTMLButtonElement)) throw new Error("The expected copy button is missing.");
  return result;
}

function defaultFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  if (url === ipifyUrls.ipv4) return Promise.resolve(Response.json({ ip: IPV4 }));
  if (url === ipifyUrls.ipv6) return Promise.resolve(Response.json({ ip: IPV6 }));
  if (url === "/api/connection") {
    return Promise.resolve(Response.json(connection(IPV4, {
      asn: 12345, asOrganization: "Cloudflare network", country: "CZ",
      colo: "PRG", httpProtocol: "HTTP/2", tlsVersion: "TLSv1.3", timezone: "Europe/Prague",
    })));
  }
  if (url === "/api/lookup") {
    const body: unknown = JSON.parse(String(init?.body));
    if (!isRecord(body)) throw new Error("The lookup body must be an object.");
    const ip = body.ipv4 ?? body.ipv6;
    if (typeof ip !== "string") throw new Error("The lookup must contain one IP address.");
    return Promise.resolve(Response.json(lookupResponse(ip, {
      status: "ok", source: "ipinfo", reason: null,
      data: networkData({ organization: body.ipv4 ? "IPv4 network" : "IPv6 network" }),
    })));
  }
  throw new Error("Unexpected browser request.");
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.resetModules();
  document.documentElement.innerHTML = html;
  document.documentElement.lang = new DOMParser().parseFromString(html, "text/html").documentElement.lang;
  fetchMock.mockReset();
  fetchMock.mockImplementation(defaultFetch);
  vi.stubGlobal("fetch", fetchMock);
  // Each test imports a fresh app module into the same jsdom window.
  const listeners = vi.spyOn(window, "addEventListener");
  return () => {
    for (const [type, handler, options] of listeners.mock.calls) {
      if (type === "pagehide" || type === "pageshow") window.removeEventListener(type, handler, options);
    }
    if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
    else Reflect.deleteProperty(navigator, "clipboard");
  };
});

afterEach(() => { vi.useRealTimers(); });

describe("independent browser detection and rendering", () => {
  it("contacts only the two detectors and the first-party API, with credentials only for the latter", async () => {
    const app = await import("../src/client/app");
    await app.initialLoad;
    const calls = fetchMock.mock.calls;
    expect(calls.map(([url]) => String(url)).sort()).toEqual([
      ...ipifyRequests, "/api/connection", "/api/lookup", "/api/lookup",
    ].sort());
    const submissions = [];
    for (const [url, init] of calls) {
      if (ipifyRequests.has(String(url))) {
        expect(init).toMatchObject({ mode: "cors", referrerPolicy: "no-referrer", credentials: "omit" });
      } else {
        // A Cloudflare clearance cookie must accompany API requests on a challenged connection.
        expect(init?.credentials).toBe("same-origin");
      }
      if (String(url) === "/api/lookup") {
        expect(init?.method).toBe("POST");
        submissions.push(JSON.parse(String(init?.body)));
      }
    }
    expect(submissions).toEqual(expect.arrayContaining([{ ipv4: IPV4 }, { ipv6: IPV6 }]));
  });

  it("offers the first-party connection link until the interactive checks start", async () => {
    const style = document.createElement("style");
    style.textContent = readFileSync(resolve("public", "styles.css"), "utf8");
    document.head.append(style);
    const notice = document.querySelector<HTMLElement>("#startup-notice")!;
    const controls = [...document.querySelectorAll<HTMLElement>("[data-requires-js]")];
    expect(getComputedStyle(notice).display).not.toBe("none");
    expect(notice.querySelector("a")?.getAttribute("href")).toBe("/api/connection");
    expect(controls).toHaveLength(3);
    for (const control of controls) expect(getComputedStyle(control).display).toBe("none");
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(getComputedStyle(notice).display).toBe("none");
    for (const control of controls) expect(getComputedStyle(control).display).not.toBe("none");
  });

  it("shows both families, distinct networks, reverse DNS, and English country labels", async () => {
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("ipv4-address")).toBe(IPV4);
    expect(text("ipv6-address")).toBe(IPV6);
    expect(text("ipv4-organization")).toBe("IPv4 network");
    expect(text("ipv6-organization")).toBe("IPv6 network");
    expect(text("ipv4-country")).toBe("Czechia (CZ)");
    expect(text("ipv6-dns")).toBe("resolver.example.net");
    expect(text("connection-family")).toBe("IPv4");
    expect(button("ipv4-address").disabled).toBe(false);
    expect(button("ipv6-address").disabled).toBe(false);
  });

  it("keeps country names and timestamps in English regardless of browser language", async () => {
    vi.spyOn(navigator, "language", "get").mockReturnValue("de-DE");
    vi.spyOn(navigator, "languages", "get").mockReturnValue(["de-DE"]);
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(document.documentElement.lang).toBe("en");
    expect(text("ipv4-country")).toBe("Czechia (CZ)");
    expect(text("refresh-status")).toMatch(/^Updated at \d{2}:\d{2}:\d{2}$/);
    expect(button("ipv4-address").getAttribute("aria-label")).toBe("Copy IPv4 address");
    expect(button("ipv6-organization").getAttribute("aria-label")).toBe("Copy IPv6 network organization");
  });

  it("displays and enriches IPv4 while IPv6 is still pending", async () => {
    const ipv6 = deferred<Response>();
    fetchMock.mockImplementation((input, init) =>
      String(input) === ipifyUrls.ipv6 ? ipv6.promise : defaultFetch(input, init),
    );
    const app = await import("../src/client/app");
    await vi.waitFor(() => expect(text("ipv4-organization")).toBe("IPv4 network"));
    expect(text("ipv4-address")).toBe(IPV4);
    expect(text("ipv6-status")).toBe("Checking IPv6");
    expect(fetchMock.mock.calls.some(([url]) => String(url) === ipifyUrls.ipv6)).toBe(true);
    ipv6.resolve(Response.json({ ip: IPV6 }));
    await app.initialLoad;
    expect(text("ipv6-address")).toBe(IPV6);
  });

  it("keeps IPv4 usable and explains that a failed IPv6 check is inconclusive", async () => {
    fetchMock.mockImplementation((input, init) =>
      String(input) === ipifyUrls.ipv6
        ? Promise.reject(new TypeError("Blocked"))
        : defaultFetch(input, init),
    );
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("ipv4-address")).toBe(IPV4);
    expect(text("ipv6-status")).toBe("IPv6 could not be verified");
    expect(text("ipv6-note")).toContain("does not prove");
    expect(button("ipv6-address").disabled).toBe(true);
  });

  it("supports IPv6-only connectivity when the IPv4 check fails", async () => {
    fetchMock.mockImplementation((input, init) => {
      if (String(input) === "/api/connection") return Promise.resolve(Response.json(connection(IPV6)));
      if (String(input) === ipifyUrls.ipv4) return Promise.reject(new TypeError("IPv4 unavailable"));
      return defaultFetch(input, init);
    });
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("ipv6-address")).toBe(IPV6);
    expect(text("ipv4-status")).toBe("IPv4 could not be verified");
    expect(text("connection-family")).toBe("IPv6");
    expect(button("ipv6-address").disabled).toBe(false);
  });

  it("uses the observed address as an explicitly labelled fallback, only for its own family", async () => {
    fetchMock.mockImplementation((input, init) => {
      if (ipifyRequests.has(String(input))) return Promise.reject(new TypeError("ipify unavailable"));
      if (String(input) === "/api/connection") {
        return Promise.resolve(Response.json(connection(IPV6, { asn: 12345, country: "CZ" })));
      }
      return defaultFetch(input, init);
    });
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("ipv6-address")).toBe(IPV6);
    expect(text("ipv6-status")).toBe("Address observed by Cloudflare");
    expect(text("ipv6-note")).toContain("IPv6 could not be verified via ipify");
    expect(text("ipv4-address")).toBe("—");
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/lookup")).toHaveLength(1);
  });

  it("waits for a late Cloudflare fallback and enriches it only once", async () => {
    const observed = deferred<Response>();
    fetchMock.mockImplementation((input, init) => {
      if (String(input) === "/api/connection") return observed.promise;
      if (ipifyRequests.has(String(input))) return Promise.reject(new TypeError("Unavailable"));
      return defaultFetch(input, init);
    });
    const app = await import("../src/client/app");
    await vi.waitFor(() => expect(text("ipv4-status")).toContain("Checking the Cloudflare connection"));
    expect(document.getElementById("ipv4-card")?.getAttribute("aria-busy")).toBe("true");
    observed.resolve(Response.json(connection(IPV4)));
    await app.initialLoad;
    expect(text("ipv4-address")).toBe(IPV4);
    expect(text("ipv6-address")).toBe("—");
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/lookup")).toHaveLength(1);
  });

  it("displays an added Pseudo IPv4 only in technical details", async () => {
    fetchMock.mockImplementation((input, init) => {
      if (String(input) === "/api/connection") {
        return Promise.resolve(Response.json({ ...connection(IPV6), pseudoIpv4: "240.1.2.3" }));
      }
      if (ipifyRequests.has(String(input))) return Promise.reject(new TypeError("Unavailable"));
      return defaultFetch(input, init);
    });
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("connection-ip")).toBe(IPV6);
    expect(text("connection-pseudo")).toBe("240.1.2.3");
    expect(document.getElementById("connection-pseudo-row")?.hidden).toBe(false);
    expect(text("ipv4-address")).toBe("—");
    expect(text("ipv6-address")).toBe(IPV6);
  });

  it("does not use a local or private observed address as a public fallback", async () => {
    fetchMock.mockImplementation((input, init) => {
      if (ipifyRequests.has(String(input))) return Promise.reject(new TypeError("Unavailable"));
      if (String(input) === "/api/connection") return Promise.resolve(Response.json(connection("127.0.0.1")));
      return defaultFetch(input, init);
    });
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("connection-ip")).toBe("127.0.0.1");
    expect(text("ipv4-address")).toBe("—");
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/lookup")).toBe(false);
  });

  it("shows a pseudo address only in technical details when the original IPv6 is unavailable", async () => {
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === "/api/connection") return Response.json({
        ...connection(null), pseudoIpv4: "240.1.2.3", reason: "pseudo_ipv4_without_ipv6",
      });
      return Response.json({}, { status: 503 });
    });
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("connection-pseudo")).toBe("240.1.2.3");
    expect(text("connection-source")).toContain("actual IPv6 address is unavailable");
    expect(text("refresh-status")).toContain("Could not detect any addresses");
    expect(document.querySelector("[data-copy-value]")).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/lookup")).toBe(false);
  });

  it("uses the observed IPv6 fallback when Cloudflare overwrites the address", async () => {
    fetchMock.mockImplementation((input, init) => {
      if (String(input) === "/api/connection") return Promise.resolve(Response.json({
        ...connection(IPV6, { city: "Prague", region: "Prague", country: "CZ" }),
        ipSource: "cf-connecting-ipv6", pseudoIpv4: "240.1.2.3",
      }));
      if (ipifyRequests.has(String(input))) return Promise.resolve(Response.json({}, { status: 503 }));
      return defaultFetch(input, init);
    });
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("connection-location")).toBe("Prague · Czechia (CZ)");
    expect(text("ipv6-address")).toBe(IPV6);
    expect(text("ipv4-address")).toBe("—");
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/lookup").map(([, init]) => init?.body))
      .toEqual([JSON.stringify({ ipv6: IPV6 })]);
  });

  it.each([
    null, { ...connection(), metadata: null }, connection(IPV4, { asn: -1 }),
    connection(IPV4, { city: "Hidden\u202Etext" }), { ...connection(), ipSource: "x-forwarded-for" },
    { ...connection(), family: "ipv6" }, { ...connection(), pseudoIpv4: "240.1.2.3" },
    { ...connection(IPV6), ipSource: "cf-connecting-ipv6" },
  ])("rejects inconsistent connection metadata without affecting detection (%#)", async (invalid) => {
    fetchMock.mockImplementation((input, init) => String(input) === "/api/connection"
      ? Promise.resolve(Response.json(invalid)) : defaultFetch(input, init));
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("connection-source")).toContain("failed");
    expect(button("connection-ip").hidden).toBe(true);
    expect(text("ipv4-address")).toBe(IPV4);
    expect(text("ipv6-address")).toBe(IPV6);
  });

  it.each([{ ip: "127.0.0.1" }, { ip: IPV6 }, { ip: "01.2.3.4" }, { ip: 123 }, {}])(
    "rejects invalid IPv4 detector data %j",
    async (invalid) => {
      fetchMock.mockImplementation((input, init) => {
        if (String(input) === ipifyUrls.ipv4) return Promise.resolve(Response.json(invalid));
        if (String(input) === "/api/connection") return Promise.resolve(Response.json(connection(null)));
        return defaultFetch(input, init);
      });
      const app = await import("../src/client/app");
      await app.initialLoad;
      expect(text("ipv4-status")).toBe("IPv4 could not be verified");
      expect(button("ipv4-address").disabled).toBe(true);
      expect(text("ipv6-address")).toBe(IPV6);
    },
  );

  it("times out a stalled detector after exactly five seconds without blocking IPv4", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation((input, init) => {
      if (String(input) === ipifyUrls.ipv6) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
      }
      return defaultFetch(input, init);
    });
    const app = await import("../src/client/app");
    await vi.advanceTimersByTimeAsync(4_999);
    expect(text("ipv4-address")).toBe(IPV4);
    expect(text("ipv6-status")).toBe("Checking IPv6");
    await vi.advanceTimersByTimeAsync(1);
    await app.initialLoad;
    expect(text("ipv6-status")).toBe("IPv6 could not be verified");
    expect(text("ipv6-note")).toContain("5 seconds");
  });

  it("keeps detected addresses when the first-party connection or enrichment API fails", async () => {
    fetchMock.mockImplementation((input, init) =>
      (String(input) === "/api/connection" || String(input) === "/api/lookup")
        ? Promise.reject(new TypeError("Worker unavailable"))
        : defaultFetch(input, init),
    );
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("ipv4-address")).toBe(IPV4);
    expect(text("ipv6-address")).toBe(IPV6);
    expect(text("ipv4-organization")).toBe("Unavailable");
    expect(text("ipv6-dns")).toBe("DNS lookup failed");
    expect(text("connection-source")).toContain("failed");
  });

  it("uses matching Cloudflare metadata without applying it to a different IPv6 address", async () => {
    fetchMock.mockImplementation((input, init) => {
      if (String(input) === "/api/lookup") {
        const body: unknown = JSON.parse(String(init?.body));
        if (!isRecord(body)) throw new Error("Invalid test body.");
        const ip = body.ipv4 ?? body.ipv6;
        if (typeof ip !== "string") throw new Error("Missing test IP.");
        return Promise.resolve(Response.json(lookupResponse(ip, {
          status: "unavailable", source: "ipinfo", data: null, reason: "missing_token",
        })));
      }
      return defaultFetch(input, init);
    });
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("ipv4-organization")).toBe("Cloudflare network");
    expect(text("ipv4-source")).toContain("Cloudflare for this address");
    expect(text("ipv6-organization")).toBe("Unavailable");
    expect(text("ipv6-source")).toContain("IPinfo is not configured");
    expect(text("ipv6-dns")).toBe("resolver.example.net");
  });

  it("distinguishes no PTR record from a failed DNS lookup", async () => {
    fetchMock.mockImplementation((input, init) => {
      if (String(input) !== "/api/lookup") return defaultFetch(input, init);
      const body: unknown = JSON.parse(String(init?.body));
      if (!isRecord(body)) throw new Error("Invalid test body.");
      const ip = body.ipv4 ?? body.ipv6;
      if (typeof ip !== "string") throw new Error("Missing test IP.");
      return Promise.resolve(Response.json(lookupResponse(ip, undefined,
        body.ipv4 ? { status: "none", names: [], reason: null } : { status: "error", names: [], reason: "dns_error" },
      )));
    });
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("ipv4-dns")).toBe("No PTR record found");
    expect(text("ipv6-dns")).toBe("DNS lookup failed");
    expect(button("ipv4-dns").hidden).toBe(true);
    expect(button("ipv6-dns").hidden).toBe(true);
  });

  it("preserves the fallback supplied by the lookup when the connection request has fewer fields", async () => {
    fetchMock.mockImplementation((input, init) => {
      if (String(input) === "/api/connection") return Promise.resolve(Response.json(connection(IPV4, { country: "CZ" })));
      if (String(input) === "/api/lookup" && JSON.parse(String(init?.body)).ipv4) {
        return Promise.resolve(Response.json(lookupResponse(IPV4, {
          status: "fallback", source: "cloudflare", reason: "missing_token",
          data: {
            asn: "AS15169", organization: "Observed during lookup", domain: null,
            country: null, countryCode: null, continent: null, continentCode: null,
          },
        })));
      }
      return defaultFetch(input, init);
    });
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("ipv4-organization")).toBe("Observed during lookup");
    expect(text("ipv4-asn")).toBe("AS15169");
    expect(text("ipv4-country")).toBe("Czechia (CZ)");
  });

  it("renders external organization text literally rather than injecting HTML", async () => {
    const organization = '<img src=x onerror="globalThis.pwned=true">';
    fetchMock.mockImplementation((input, init) => {
      if (String(input) !== "/api/lookup") return defaultFetch(input, init);
      const body: unknown = JSON.parse(String(init?.body));
      if (!isRecord(body)) throw new Error("Invalid test body.");
      const ip = body.ipv4 ?? body.ipv6;
      if (typeof ip !== "string") throw new Error("Missing test IP.");
      return Promise.resolve(Response.json(lookupResponse(ip, {
        status: "ok", source: "ipinfo", reason: null, data: networkData({ organization }),
      })));
    });
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("ipv4-organization")).toBe(organization);
    expect(document.querySelector("#ipv4-organization img")).toBeNull();
    expect(Reflect.get(window, "pwned")).toBeUndefined();
  });

  it("does not associate a lookup ASN with a different observed network's name", async () => {
    fetchMock.mockImplementation((input, init) => {
      if (String(input) === "/api/lookup" && JSON.parse(String(init?.body)).ipv4) {
        return Promise.resolve(Response.json(lookupResponse(IPV4, {
          status: "fallback", source: "cloudflare", reason: "missing_token",
          data: {
            asn: "AS15169", organization: null, domain: null, country: null,
            countryCode: null, continent: null, continentCode: null,
          },
        })));
      }
      return defaultFetch(input, init);
    });
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("ipv4-asn")).toBe("AS15169");
    expect(text("ipv4-organization")).toBe("Unavailable");
    expect(text("connection-asn")).toBe("AS12345");
    expect(text("connection-organization")).toBe("Cloudflare network");
  });

  it("rejects unsupported Cloudflare fallback fields without losing valid DNS", async () => {
    fetchMock.mockImplementation((input, init) => {
      if (String(input) === "/api/lookup" && JSON.parse(String(init?.body)).ipv6) {
        return Promise.resolve(Response.json(lookupResponse(IPV6, {
          status: "fallback", source: "cloudflare", reason: "http_error", data: networkData(),
        })));
      }
      return defaultFetch(input, init);
    });
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("ipv6-domain")).toBe("Unavailable");
    expect(button("ipv6-domain").hidden).toBe(true);
    expect(text("ipv6-dns")).toBe("resolver.example.net");
  });

  it("discards network and PTR results for a different address of the same family", async () => {
    fetchMock.mockImplementation((input, init) => {
      if (String(input) === "/api/lookup" && JSON.parse(String(init?.body)).ipv6 === IPV6) {
        return Promise.resolve(Response.json(lookupResponse("2606:4700:4700::1111")));
      }
      return defaultFetch(input, init);
    });
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("ipv6-address")).toBe(IPV6);
    expect(text("ipv6-organization")).toBe("Unavailable");
    expect(text("ipv6-dns")).toBe("DNS lookup failed");
    expect(text("ipv4-organization")).toBe("IPv4 network");
  });

  it("discards an unexpected second family in a single-address response", async () => {
    const extra = { ipv4: lookupResponse(IPV4).ipv4, ipv6: lookupResponse(IPV6).ipv6 };
    fetchMock.mockImplementation((input, init) => String(input) === "/api/lookup"
      ? Promise.resolve(Response.json(extra)) : defaultFetch(input, init));
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("ipv4-organization")).toBe("Cloudflare network");
    expect(text("ipv6-organization")).toBe("Unavailable");
    expect(text("ipv6-dns")).toBe("DNS lookup failed");
    expect(button("ipv4-dns").hidden).toBe(true);
  });

  it("rejects all-null network data even if an unrecognized extra field is present", async () => {
    fetchMock.mockImplementation((input, init) => {
      if (String(input) !== "/api/lookup" || typeof init?.body !== "string" || !init.body.includes('"ipv6"')) {
        return defaultFetch(input, init);
      }
      return Promise.resolve(Response.json({
        ipv4: null,
        ipv6: {
          ip: IPV6, family: "ipv6",
          network: {
            status: "ok", source: "ipinfo", reason: null,
            data: {
              asn: null, organization: null, domain: null, countryCode: null,
              country: null, continentCode: null, continent: null, unrecognized: true,
            },
          },
          reverseDns: { status: "none", names: [], reason: null },
        },
      }));
    });
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("ipv6-address")).toBe(IPV6);
    expect(text("ipv6-source")).toBe("Network data is currently unavailable. DNS: Cloudflare.");
    expect(text("ipv6-dns")).toBe("No PTR record found");
    expect(text("ipv4-organization")).toBe("IPv4 network");
  });

  it("keeps valid network data when the DNS part of the same lookup is malformed", async () => {
    fetchMock.mockImplementation((input, init) => {
      if (String(input) === "/api/lookup" && JSON.parse(String(init?.body)).ipv6) {
        const response = lookupResponse(IPV6);
        return Promise.resolve(Response.json({
          ...response, ipv6: { ...response.ipv6, reverseDns: { status: "ok", names: [] } },
        }));
      }
      return defaultFetch(input, init);
    });
    const app = await import("../src/client/app");
    await app.initialLoad;
    expect(text("ipv6-organization")).toBe("Test network");
    expect(text("ipv6-dns")).toBe("DNS lookup failed");
  });

  it("prevents stale results from overwriting a newer refresh", async () => {
    const oldIpv4 = deferred<Response>();
    fetchMock.mockImplementation((input, init) =>
      String(input) === ipifyUrls.ipv4 ? oldIpv4.promise : defaultFetch(input, init),
    );
    const app = await import("../src/client/app");
    fetchMock.mockImplementation((input, init) =>
      String(input) === ipifyUrls.ipv4
        ? Promise.resolve(Response.json({ ip: "9.9.9.9" }))
        : defaultFetch(input, init),
    );
    await app.refresh();
    expect(text("ipv4-address")).toBe("9.9.9.9");
    oldIpv4.resolve(Response.json({ ip: IPV4 }));
    await app.initialLoad;
    expect(text("ipv4-address")).toBe("9.9.9.9");
    expect(document.getElementById("refresh-button")?.getAttribute("aria-busy")).toBe("false");
  });

  it("clears personal data before history caching and rechecks on restoration", async () => {
    const app = await import("../src/client/app");
    await app.initialLoad;
    fetchMock.mockClear();
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    expect(document.querySelector("[data-copy-value]")).toBeNull();
    expect(document.body.textContent).not.toContain(IPV4);
    expect(document.body.textContent).not.toContain("Cloudflare network");
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockImplementation((input, init) =>
      String(input) === ipifyUrls.ipv4 ? Promise.resolve(Response.json({ ip: "9.9.9.9" })) : defaultFetch(input, init),
    );
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    await vi.waitFor(() => expect(document.getElementById("ip-app")?.dataset.loading).toBe("false"));
    expect(text("ipv4-address")).toBe("9.9.9.9");
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});

describe("copy actions", () => {
  it("expires feedback and handles browsers that throw when accessing the clipboard", async () => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true, get() { throw new DOMException("Denied", "SecurityError"); },
    });
    const app = await import("../src/client/app");
    await app.initialLoad;
    button("ipv4-address").click();
    expect(text("copy-feedback")).toContain("Could not copy");
    await vi.advanceTimersByTimeAsync(8_000);
    expect(text("copy-feedback")).toBe("");
  });

  it("keeps an old clipboard operation from announcing success after a refresh", async () => {
    const pending = deferred<void>();
    const writeText = vi.fn(() => pending.promise);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const app = await import("../src/client/app");
    await app.initialLoad;
    button("ipv4-address").click();
    expect(writeText).toHaveBeenCalledOnce();
    await app.refresh();
    pending.resolve();
    await pending.promise;
    expect(text("copy-feedback")).toBe("");
  });
  it("copies the displayed address and announces success", async () => {
    const writeText = vi.fn<(value: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const app = await import("../src/client/app");
    await app.initialLoad;
    button("ipv6-address").click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(IPV6));
    expect(text("copy-feedback")).toBe("IPv6 address: copied to clipboard.");
  });

  it("reports a clipboard permission failure without claiming success", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new DOMException("Denied", "NotAllowedError")) },
      configurable: true,
    });
    const app = await import("../src/client/app");
    await app.initialLoad;
    button("ipv4-address").click();
    await vi.waitFor(() => expect(text("copy-feedback")).toContain("Could not copy the value"));
    expect(document.getElementById("copy-feedback")?.dataset.state).toBe("error");
  });

  it("explains when the Clipboard API is unavailable", async () => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    const app = await import("../src/client/app");
    await app.initialLoad;
    button("ipv4-address").click();
    expect(text("copy-feedback")).toContain("Clipboard access is unavailable in this browser");
  });
});
