import { UpstreamError } from "../lib/http";
import { isPseudoIpv4, parseIp, parsePublicIp } from "../lib/ip";
import type {
  AddressFamily,
  AddressLookup,
  ConnectionResponse,
  DnsResult,
  FailureReason,
  NetworkResult,
} from "../lib/types";
import { isAsnNumber, isCountryCode, isDnsName, isNetworkData, isRecord, nullableText } from "../lib/validation";

function isReason(value: unknown): value is FailureReason {
  return [
    "missing_token", "timeout", "http_error", "network_error",
    "invalid_response", "dns_error", "internal_error", "aborted",
  ].some((reason) => reason === value);
}

function isNetworkResult(value: unknown): value is NetworkResult {
  if (!isRecord(value)) return false;
  if (value.status === "ok") {
    return value.source === "ipinfo" && value.reason === null && isNetworkData(value.data);
  }
  if (value.status === "fallback") {
    return (
      value.source === "cloudflare" && isReason(value.reason) && isNetworkData(value.data) &&
      value.data.domain === null && value.data.country === null &&
      value.data.continentCode === null && value.data.continent === null
    );
  }
  return (
    (value.status === "error" || value.status === "unavailable") &&
    value.source === "ipinfo" &&
    value.data === null &&
    isReason(value.reason)
  );
}

function isDnsResult(value: unknown): value is DnsResult {
  if (!isRecord(value) || !Array.isArray(value.names) || value.names.length > 64) return false;
  if (value.status === "ok") {
    return value.reason === null && value.names.length > 0 && value.names.every(isDnsName);
  }
  if (value.status === "none") return value.names.length === 0 && value.reason === null;
  return value.status === "error" && value.names.length === 0 && isReason(value.reason);
}

export function parseConnectionResponse(value: unknown): ConnectionResponse {
  if (!isRecord(value) || !isRecord(value.metadata)) throw new UpstreamError("invalid_response");
  const cf = value.metadata;
  const validMetadata =
    (cf.asn === null || isAsnNumber(cf.asn)) &&
    nullableText(cf.asOrganization) &&
    (cf.country === null || isCountryCode(cf.country)) &&
    nullableText(cf.region) && nullableText(cf.city) && nullableText(cf.timezone) &&
    nullableText(cf.colo) && nullableText(cf.httpProtocol) && nullableText(cf.tlsVersion);
  const ip = parseIp(value.ip);
  const pseudo = parseIp(value.pseudoIpv4, "ipv4");
  const { ipSource } = value;
  if (ipSource !== null && ipSource !== "cf-connecting-ip" && ipSource !== "cf-connecting-ipv6") {
    throw new UpstreamError("invalid_response");
  }
  const validPseudo = value.pseudoIpv4 === null || (pseudo !== null && isPseudoIpv4(pseudo));
  const validAddress = ip
    ? ip.value === value.ip &&
      ip.family === value.family &&
      value.reason === null &&
      !isPseudoIpv4(ip) &&
      ((ipSource === "cf-connecting-ip" && (pseudo === null || ip.family === "ipv6")) ||
        (ipSource === "cf-connecting-ipv6" && ip.family === "ipv6" && pseudo !== null))
    : value.ip === null &&
      value.family === null &&
      ipSource === null &&
      ((value.reason === "client_ip_unavailable" && value.pseudoIpv4 === null) ||
        (value.reason === "pseudo_ipv4_without_ipv6" && pseudo !== null));
  if (!validMetadata || !validPseudo || !validAddress) throw new UpstreamError("invalid_response");
  return {
    ip: ip?.value ?? null,
    family: ip?.family ?? null,
    ipSource,
    pseudoIpv4: pseudo?.value ?? null,
    reason: ip ? null : pseudo ? "pseudo_ipv4_without_ipv6" : "client_ip_unavailable",
    metadata: {
      asn: typeof cf.asn === "number" ? cf.asn : null,
      asOrganization: typeof cf.asOrganization === "string" ? cf.asOrganization : null,
      country: typeof cf.country === "string" ? cf.country : null,
      region: typeof cf.region === "string" ? cf.region : null,
      city: typeof cf.city === "string" ? cf.city : null,
      timezone: typeof cf.timezone === "string" ? cf.timezone : null,
      colo: typeof cf.colo === "string" ? cf.colo : null,
      httpProtocol: typeof cf.httpProtocol === "string" ? cf.httpProtocol : null,
      tlsVersion: typeof cf.tlsVersion === "string" ? cf.tlsVersion : null,
    },
  };
}

export function parseLookupResponse(value: unknown, family: AddressFamily, ip: string): AddressLookup {
  if (!isRecord(value) || value[family === "ipv4" ? "ipv6" : "ipv4"] !== null) {
    throw new UpstreamError("invalid_response");
  }
  const result = value[family];
  if (
    !isRecord(result) ||
    result.family !== family ||
    parsePublicIp(result.ip, family)?.value !== ip
  ) {
    throw new UpstreamError("invalid_response");
  }
  return {
    ip, family,
    network: isNetworkResult(result.network)
      ? result.network
      : { status: "error", source: "ipinfo", data: null, reason: "invalid_response" },
    reverseDns: isDnsResult(result.reverseDns)
      ? result.reverseDns
      : { status: "error", names: [], reason: "invalid_response" },
  };
}
