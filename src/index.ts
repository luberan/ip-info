import { getConnection } from "./lib/connection";
import { BodyError, MAX_REQUEST_BYTES, REQUEST_BODY_TIMEOUT_MS, mediaType, readTextLimited } from "./lib/http";
import { parsePublicIp } from "./lib/ip";
import { lookupAddress } from "./lib/lookup";
import { ApiError, errorResponse, jsonResponse } from "./lib/response";
import type { AddressFamily, Env, LookupResponse } from "./lib/types";
import { isRecord } from "./lib/validation";

async function readLookupText(request: Request): Promise<string> {
  if (mediaType(request.headers.get("Content-Type")) !== "application/json") {
    throw new ApiError(415, "unsupported_media_type", "Use application/json.");
  }
  const encoding = request.headers.get("Content-Encoding");
  if (encoding && encoding.toLowerCase() !== "identity") {
    throw new ApiError(415, "unsupported_encoding", "Compressed request bodies are not accepted.");
  }
  const length = request.headers.get("Content-Length");
  if (length !== null && !/^\d+$/.test(length)) {
    throw new ApiError(400, "invalid_content_length", "Content-Length must be a decimal byte count.");
  }
  const expectedBytes = length === null ? null : Number(length);
  const sizeError = `The request body must not exceed ${MAX_REQUEST_BYTES} bytes.`;
  if (expectedBytes !== null && expectedBytes > MAX_REQUEST_BYTES) {
    throw new ApiError(413, "body_too_large", sizeError);
  }
  const deadline = new AbortController();
  const signal = AbortSignal.any([request.signal, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(), REQUEST_BODY_TIMEOUT_MS);
  try {
    return await readTextLimited(request.body, MAX_REQUEST_BYTES, signal, expectedBytes);
  } catch (error) {
    if (deadline.signal.aborted) throw new ApiError(408, "request_timeout", "Timed out reading the request body.");
    if (error instanceof BodyError) {
      if (error.code === "invalid_content_length") {
        throw new ApiError(400, error.code, "Content-Length does not match the request body.");
      }
      if (error.code === "body_too_large") throw new ApiError(413, error.code, sizeError);
      throw new ApiError(400, error.code, "Use UTF-8 JSON.");
    }
    throw new ApiError(400, "incomplete_body", "The request body could not be read.");
  } finally {
    clearTimeout(timer);
  }
}

function parseLookupBody(json: string): Partial<Record<AddressFamily, string>> {
  let body: unknown;
  try {
    body = JSON.parse(json);
  } catch {
    throw new ApiError(400, "invalid_json", "The request body is not valid JSON.");
  }
  if (!isRecord(body) || Object.keys(body).some((key) => key !== "ipv4" && key !== "ipv6")) {
    throw new ApiError(400, "invalid_body", "Provide only optional ipv4 and ipv6 string fields.");
  }
  const result: Partial<Record<AddressFamily, string>> = {};
  for (const family of ["ipv4", "ipv6"] as const) {
    if (!Object.hasOwn(body, family)) continue;
    const ip = parsePublicIp(body[family], family);
    if (!ip) throw new ApiError(400, "invalid_ip", `The ${family} field must contain a public ${family} address.`);
    result[family] = ip.value;
  }
  if (!result.ipv4 && !result.ipv6) {
    throw new ApiError(400, "empty_lookup", "Provide at least one public IP address.");
  }
  // JSON.parse keeps only the last occurrence of a key. In a flat string
  // object each colon outside a JSON string must represent one unique field.
  const fields = json.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length - 1;
  if (fields !== Object.keys(result).length) {
    throw new ApiError(400, "invalid_body", "Provide each address family only once.");
  }
  return result;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const methods =
      url.pathname === "/api/connection" ? ["GET", "HEAD"] : url.pathname === "/api/lookup" ? ["POST"] : null;
    if (!methods) return errorResponse(new ApiError(404, "not_found", "Endpoint not found."));
    if (!methods.includes(request.method)) {
      return errorResponse(new ApiError(405, "method_not_allowed", `Use ${methods.join(" or ")}.`), {
        Allow: methods.join(", "),
      });
    }
    try {
      if (url.pathname === "/api/connection") return jsonResponse(getConnection(request));
      const origin = request.headers.get("Origin");
      const fetchSite = request.headers.get("Sec-Fetch-Site");
      if (
        (origin !== null && origin !== url.origin) ||
        (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none")
      ) {
        throw new ApiError(403, "cross_origin_denied", "Cross-origin lookup requests are not allowed.");
      }
      const ips = parseLookupBody(await readLookupText(request));
      const connection = getConnection(request);
      const [ipv4, ipv6] = await Promise.all([
        ips.ipv4 ? lookupAddress(ips.ipv4, env, connection, request.signal) : null,
        ips.ipv6 ? lookupAddress(ips.ipv6, env, connection, request.signal) : null,
      ]);
      const response: LookupResponse = { ipv4, ipv6 };
      return jsonResponse(response);
    } catch (error) {
      if (error instanceof ApiError) return errorResponse(error);
      console.error("Unexpected API failure.");
      return errorResponse(new ApiError(500, "internal_error", "The request could not be processed."));
    }
  },
} satisfies ExportedHandler<Env>;
