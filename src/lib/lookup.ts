import { reverseDns } from "./dns";
import { fetchJson, UpstreamError } from "./http";
import { parseIp, parsePublicIp } from "./ip";
import type { ParsedIp } from "./ip";
import { connectionNetwork } from "./metadata";
import type {
  AddressLookup,
  ConnectionResponse,
  Env,
  NetworkData,
  NetworkResult,
} from "./types";
import { isNetworkData, isRecord } from "./validation";

function parseNetwork(value: unknown, ip: ParsedIp): NetworkData {
  if (
    !isRecord(value) || parseIp(value.ip)?.value !== ip.value ||
    (value.bogon !== undefined && value.bogon !== false)
  ) {
    throw new UpstreamError("invalid_response");
  }
  const data = {
    asn: value.asn ?? null,
    organization: value.as_name ?? null,
    domain: value.as_domain ?? null,
    countryCode: value.country_code ?? null,
    country: value.country ?? null,
    continentCode: value.continent_code ?? null,
    continent: value.continent ?? null,
  };
  if (!isNetworkData(data)) throw new UpstreamError("invalid_response");
  return data;
}

export async function lookupNetwork(ip: ParsedIp, env: Env, signal?: AbortSignal): Promise<NetworkResult> {
  if (!ip.isPublic) throw new TypeError("Network lookup requires a public IP address.");
  const token = env.IPINFO_TOKEN?.trim();
  if (!token) return { status: "unavailable", source: "ipinfo", data: null, reason: "missing_token" };
  try {
    const data = await fetchJson(`https://api.ipinfo.io/lite/${encodeURIComponent(ip.value)}`, {
      headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
      signal,
    });
    return { status: "ok", source: "ipinfo", data: parseNetwork(data, ip), reason: null };
  } catch (error) {
    if (error instanceof UpstreamError) {
      return { status: "error", source: "ipinfo", data: null, reason: error.reason };
    }
    throw error;
  }
}

export async function lookupAddress(
  value: string,
  env: Env,
  connection: ConnectionResponse,
  signal?: AbortSignal,
): Promise<AddressLookup> {
  const ip = parsePublicIp(value);
  if (!ip) throw new TypeError("Address lookup requires a public IP address.");
  const [networkResult, dnsResult] = await Promise.allSettled([
    lookupNetwork(ip, env, signal),
    reverseDns(ip.value, signal),
  ]);
  let network: NetworkResult;
  if (networkResult.status === "fulfilled") {
    network = networkResult.value;
  } else {
    console.error("Unexpected network lookup failure.");
    network = { status: "error", source: "ipinfo", data: null, reason: "internal_error" };
  }
  const fallback = connection.ip === ip.value ? connectionNetwork(connection) : null;
  if (network.status !== "ok" && network.status !== "fallback" && fallback) {
    network = { status: "fallback", source: "cloudflare", data: fallback, reason: network.reason };
  }
  if (dnsResult.status === "rejected") console.error("Unexpected DNS lookup failure.");
  return {
    ip: ip.value,
    family: ip.family,
    network,
    reverseDns:
      dnsResult.status === "fulfilled"
        ? dnsResult.value
        : { status: "error", names: [], reason: "internal_error" },
  };
}
