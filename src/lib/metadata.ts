import type { ConnectionResponse, NetworkData } from "./types";

export function connectionNetwork(
  connection: ConnectionResponse,
  lookupFallback: NetworkData | null = null,
): NetworkData | null {
  const cf = connection.metadata;
  const observedAsn = cf.asn === null ? null : `AS${cf.asn}`;
  // Two requests can observe different routing even for the same address.
  // Keep the lookup's ASN and organization together if the observations disagree.
  if (
    (lookupFallback?.asn && observedAsn && lookupFallback.asn !== observedAsn) ||
    (lookupFallback?.organization && cf.asOrganization && lookupFallback.organization !== cf.asOrganization)
  ) return lookupFallback;
  const asn = lookupFallback?.asn ?? observedAsn;
  const organization = lookupFallback?.organization ?? cf.asOrganization;
  const countryCode = lookupFallback?.countryCode ?? cf.country;
  if (asn === null && organization === null && countryCode === null) return null;
  return {
    asn,
    organization,
    domain: null,
    countryCode,
    country: null,
    continentCode: null,
    continent: null,
  };
}
