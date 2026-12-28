import type { FailureReason } from "./types";

export const UPSTREAM_TIMEOUT_MS = 3_500;
export const REQUEST_BODY_TIMEOUT_MS = 5_000;
export const MAX_REQUEST_BYTES = 1_024;
export const MAX_UPSTREAM_BYTES = 32_768;

export class UpstreamError extends Error {
  constructor(public readonly reason: FailureReason) {
    super(reason);
    this.name = "UpstreamError";
  }
}

export class BodyError extends Error {
  constructor(public readonly code: "body_too_large" | "invalid_encoding" | "invalid_content_length") {
    super(code);
    this.name = "BodyError";
  }
}

export function mediaType(header: string | null): string {
  return header?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

export async function readTextLimited(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  signal?: AbortSignal,
  expectedBytes: number | null = null,
): Promise<string> {
  signal?.throwIfAborted();
  if (!body) {
    if (expectedBytes) throw new BodyError("invalid_content_length");
    return "";
  }
  const reader = body.getReader();
  // Canceling settles pending reads immediately. The source's cleanup can take longer.
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  // Copy as we read so that small views cannot retain large backing buffers.
  const bytes = new Uint8Array(maxBytes);
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      signal?.throwIfAborted();
      if (chunk.done) break;
      if (chunk.value.byteLength === 0) continue;
      if (total + chunk.value.byteLength > maxBytes) throw new BodyError("body_too_large");
      bytes.set(chunk.value, total);
      total += chunk.value.byteLength;
    }
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  if (expectedBytes !== null && total !== expectedBytes) throw new BodyError("invalid_content_length");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, total));
  } catch (error) {
    if (error instanceof TypeError) throw new BodyError("invalid_encoding");
    throw error;
  }
}

// Browsers report a failed transfer as a TypeError, but workerd throws a plain Error.
async function transfer<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw new UpstreamError(error instanceof BodyError ? "invalid_response" : "network_error");
  }
}

export async function fetchJson(
  url: string | URL,
  init: RequestInit = {},
  timeoutMs = UPSTREAM_TIMEOUT_MS,
): Promise<unknown> {
  const controller = new AbortController();
  const parent = init.signal;
  const abort = () => controller.abort();
  if (parent?.aborted) throw new UpstreamError("aborted");
  parent?.addEventListener("abort", abort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    // Workers reject redirect: "error"; manual 3xx responses are rejected below.
    const response = await transfer(() => fetch(url, { ...init, signal: controller.signal, redirect: "manual" }));
    const length = response.headers.get("Content-Length");
    const type = mediaType(response.headers.get("Content-Type"));
    const isJson = type === "application/json" || type === "application/dns-json";
    const invalidLength = length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_UPSTREAM_BYTES);
    if (response.status !== 200 || !isJson || invalidLength || controller.signal.aborted) {
      void response.body?.cancel().catch(() => {});
      throw new UpstreamError(response.ok ? "invalid_response" : "http_error");
    }
    const text = await transfer(() => readTextLimited(response.body, MAX_UPSTREAM_BYTES, controller.signal));
    try {
      return JSON.parse(text);
    } catch (error) {
      if (error instanceof SyntaxError) throw new UpstreamError("invalid_response");
      throw error;
    }
  } catch (error) {
    if (parent?.aborted) throw new UpstreamError("aborted");
    if (timedOut) throw new UpstreamError("timeout");
    throw error;
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", abort);
  }
}
