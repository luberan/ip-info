import type { NetworkData } from "./types";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isText(value: unknown, maxLength = 200): value is string {
  return (
    typeof value === "string" &&
    value.length <= maxLength &&
    value.trim().length > 0 &&
    !/[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)
  );
}

export function isCountryCode(value: unknown): value is string {
  return typeof value === "string" && /^[A-Z]{2}$/.test(value) && value !== "XX";
}

export function isAsnNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 4_294_967_295;
}

export function isAsn(value: unknown): value is string {
  if (typeof value !== "string" || !/^AS[1-9]\d{0,9}$/.test(value)) return false;
  return isAsnNumber(Number(value.slice(2)));
}

export function isDnsName(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const name = value.endsWith(".") ? value.slice(0, -1) : value;
  return (
    name.length > 0 &&
    name.length <= 253 &&
    name.split(".").every((label) => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/i.test(label))
  );
}

export function nullableText(value: unknown): value is string | null {
  return value === null || isText(value);
}

export function isNetworkData(value: unknown): value is NetworkData {
  return (
    isRecord(value) &&
    (value.asn === null || isAsn(value.asn)) &&
    nullableText(value.organization) &&
    (value.domain === null || isDnsName(value.domain)) &&
    (value.countryCode === null || isCountryCode(value.countryCode)) &&
    nullableText(value.country) &&
    (value.continentCode === null ||
      (typeof value.continentCode === "string" && /^(AF|AN|AS|EU|NA|OC|SA)$/.test(value.continentCode))) &&
    nullableText(value.continent) &&
    [
      value.asn, value.organization, value.domain, value.countryCode,
      value.country, value.continentCode, value.continent,
    ].some((field) => field !== null)
  );
}
