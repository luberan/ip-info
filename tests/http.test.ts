import { afterEach, describe, expect, it, vi } from "vitest";
import { BodyError, fetchJson, MAX_UPSTREAM_BYTES, mediaType, readTextLimited } from "../src/lib/http";

afterEach(() => { vi.useRealTimers(); });

describe("bounded JSON transport", () => {
  it("recognizes JSON media types with parameters", () => {
    expect(mediaType("Application/JSON; charset=utf-8")).toBe("application/json");
    expect(mediaType(null)).toBe("");
  });

  it("measures actual UTF-8 bytes rather than character count", async () => {
    const exact = "\u00e9".repeat(512);
    expect(await readTextLimited(new Response(exact).body, 1024)).toBe(exact);
    await expect(readTextLimited(new Response(`${exact}\u00e9`).body, 1024)).rejects.toMatchObject({
      code: "body_too_large",
    });
  });

  it("limits chunked bodies and cancels the stream when the limit is exceeded", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(700));
        controller.enqueue(new Uint8Array(700));
        controller.enqueue(new Uint8Array(700));
      },
      cancel,
    });
    await expect(readTextLimited(stream, 1024)).rejects.toBeInstanceOf(BodyError);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("rejects invalid UTF-8", async () => {
    const body = new Response(new Uint8Array([0xc3, 0x28])).body;
    await expect(readTextLimited(body, 1024)).rejects.toMatchObject({ code: "invalid_encoding" });
  });

  it("distinguishes an empty body from a missing declared payload", async () => {
    expect(await readTextLimited(null, 10, undefined, 0)).toBe("");
    await expect(readTextLimited(null, 10, undefined, 1)).rejects.toMatchObject({ code: "invalid_content_length" });
  });

  it("decodes a multi-byte character split across chunks and ignores empty chunks", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(0xc3));
        controller.enqueue(new Uint8Array());
        controller.enqueue(Uint8Array.of(0xa9));
        controller.close();
      },
    });
    expect(await readTextLimited(body, 2, undefined, 2)).toBe("\u00e9");
    expect(body.locked).toBe(false);
  });

  it("copies each chunk before the stream reuses the underlying memory", async () => {
    const bytes = new Uint8Array(1);
    let remaining = 2;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!remaining) return controller.close();
        bytes[0] = 48 + remaining--;
        controller.enqueue(bytes);
      },
    }, { highWaterMark: 0 });
    expect(await readTextLimited(stream, 2)).toBe("21");
  });

  it("releases the reader and reports the byte limit even if source cleanup stalls", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(2)); },
      cancel,
    });
    await expect(readTextLimited(stream, 1)).rejects.toMatchObject({ code: "body_too_large" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it("reports an HTTP error even if discarding its body stalls", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream<Uint8Array>({ cancel });
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status: 503 })));
    await expect(fetchJson("https://example.net/data")).rejects.toMatchObject({ reason: "http_error" });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("uses the Worker-supported manual redirect mode and validates successful JSON", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ value: 1 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await fetchJson("https://example.net/data")).toEqual({ value: 1 });
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
  });

  it("rejects a redirect without forwarding credentials to its Location", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({}, {
      status: 302, headers: { Location: "https://untrusted.example/" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchJson("https://example.net/data", {
      headers: { Authorization: "Bearer unit-test-token" },
    })).rejects.toMatchObject({ reason: "http_error" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://example.net/data");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
  });

  it.each([
    [Response.json({}, { status: 503 }), "http_error"],
    [Response.json({}, { status: 206 }), "invalid_response"],
    [Response.json({}, { status: 202 }), "invalid_response"],
    [Response.json({}, { headers: { "Content-Length": "broken" } }), "invalid_response"],
    [new Response("{}", { headers: { "Content-Type": "text/html" } }), "invalid_response"],
    [new Response("{", { headers: { "Content-Type": "application/json" } }), "invalid_response"],
    [new Response("x".repeat(MAX_UPSTREAM_BYTES + 1), { headers: { "Content-Type": "application/json" } }), "invalid_response"],
    [new Response("{}", { headers: { "Content-Type": "application/json", "Content-Length": String(MAX_UPSTREAM_BYTES + 1) } }), "invalid_response"],
  ])("reports an upstream failure without returning success-shaped data", async (response, reason) => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(response));
    await expect(fetchJson("https://example.net/data")).rejects.toMatchObject({ reason });
  });

  // Browsers throw a TypeError. The Workers runtime throws a plain Error.
  it.each([new TypeError("Failed to fetch"), new Error("Network connection lost.")])(
    "reports transport failures explicitly for %s",
    async (failure) => {
      vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockRejectedValue(failure));
      await expect(fetchJson("https://example.net/data")).rejects.toMatchObject({ reason: "network_error" });
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode("{")); },
        pull(controller) { controller.error(failure); },
      }, { highWaterMark: 2 });
      vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(body, {
        headers: { "Content-Type": "application/json" },
      })));
      await expect(fetchJson("https://example.net/data")).rejects.toMatchObject({ reason: "network_error" });
    },
  );

  it("aborts a stalled fetch at its deadline", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation((_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      }),
    ));
    const assertion = expect(fetchJson("https://example.net/data", {}, 50)).rejects.toMatchObject({ reason: "timeout" });
    await vi.advanceTimersByTimeAsync(50);
    await assertion;
  });

  it("also bounds the time spent reading a stalled response body", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("{")); },
      cancel,
    });
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(body, {
      headers: { "Content-Type": "application/json" },
    })));
    const assertion = expect(fetchJson("https://example.net/data", {}, 50)).rejects.toMatchObject({ reason: "timeout" });
    await vi.advanceTimersByTimeAsync(50);
    await assertion;
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("distinguishes caller cancellation from an upstream timeout", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchJson("https://example.net/data", { signal: controller.signal })).rejects.toMatchObject({
      reason: "aborted",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
