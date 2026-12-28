import { fetchJson, UpstreamError } from "../lib/http";
import { parsePublicIp } from "../lib/ip";
import { connectionNetwork } from "../lib/metadata";
import type {
  AddressFamily,
  ConnectionResponse,
  DnsResult,
  FailureReason,
  NetworkResult,
} from "../lib/types";
import { isRecord } from "../lib/validation";
import { parseConnectionResponse, parseLookupResponse } from "./validation";

export const DETECTION_TIMEOUT_MS = 5_000;
const API_TIMEOUT_MS = 7_000;
const endpoints: Record<AddressFamily, string> = {
  ipv4: "https://api.ipify.org?format=json",
  ipv6: "https://api6.ipify.org?format=json",
};
const countryNames = new Intl.DisplayNames(["en"], { type: "region" });

interface CardState {
  family: AddressFamily;
  ip: string | null;
  detection: "loading" | "success" | "failed" | "fallback";
  failure: FailureReason | null;
  network: NetworkResult | null;
  dns: DnsResult | null;
  enrichmentPending: boolean;
}

interface Run {
  controller: AbortController;
  connection: ConnectionResponse | null;
  connectionLoading: boolean;
  cards: Record<AddressFamily, CardState>;
}

function element(id: string): HTMLElement {
  const result = document.getElementById(id);
  if (!result) throw new Error(`Required page element is missing: ${id}`);
  return result;
}

const root = element("ip-app");
const refreshButton = element("refresh-button");
const copyButtons = [...document.querySelectorAll<HTMLButtonElement>("button[data-copy-target]")];
const feedback = element("copy-feedback");
let current: Run | null = null;
let copyAttempt = 0;
let feedbackTimer: number | undefined;

function clearFeedback(): void {
  window.clearTimeout(feedbackTimer);
  feedback.textContent = "";
  delete feedback.dataset.state;
}

function announceCopy(button: HTMLButtonElement, state: "error" | "success", message: string): void {
  feedback.dataset.state = state;
  feedback.dataset.edge = button.getBoundingClientRect().top > window.innerHeight / 2 ? "top" : "bottom";
  feedback.textContent = message;
  feedbackTimer = window.setTimeout(clearFeedback, state === "error" ? 8_000 : 4_000);
}

function setValue(id: string, value: string | null, loading = false, copy = false): void {
  const target = element(id);
  target.textContent = loading ? "Loading…" : value ?? "Unavailable";
  target.classList.toggle("is-loading", loading);
  if (copy && value !== null && !loading) target.dataset.copyValue = value;
  else delete target.dataset.copyValue;
  for (const button of copyButtons) {
    if (button.dataset.copyTarget !== id) continue;
    button.disabled = !copy || value === null || loading;
    if (button.classList.contains("copy-value")) button.hidden = button.disabled;
  }
}

function countryLabel(code: string | null, name: string | null = null): string | null {
  if (!code) return name;
  const translated = countryNames.of(code);
  const label = translated === code ? name : translated ?? name;
  return label && label !== code ? `${label} (${code})` : code;
}

function failureReason(error: unknown): FailureReason {
  if (error instanceof UpstreamError) return error.reason;
  console.error("Unexpected error while loading data.");
  return "internal_error";
}

function isCurrent(run: Run): boolean {
  return current === run && !run.controller.signal.aborted;
}

function renderCard(run: Run, card: CardState): void {
  const family = card.family;
  const label = family === "ipv4" ? "IPv4" : "IPv6";
  const waitingForFallback = card.detection === "failed" && run.connectionLoading;
  const detecting = card.detection === "loading" || waitingForFallback;
  const loading = detecting || card.enrichmentPending;
  element(`${family}-card`).setAttribute("aria-busy", String(loading));
  setValue(`${family}-address`, card.ip ?? "—", detecting, card.ip !== null);
  if (detecting) element(`${family}-address`).textContent = "Detecting address…";
  const status = element(`${family}-status`);
  status.dataset.state = card.detection;
  if (waitingForFallback) {
    status.dataset.state = "loading";
    status.textContent = "Checking the Cloudflare connection";
    element(`${family}-note`).textContent = `The independent ${label} check failed. Waiting for the observed address.`;
  } else if (detecting) {
    status.textContent = `Checking ${label}`;
    element(`${family}-note`).textContent = `Independent check via ${family === "ipv4" ? "api.ipify.org" : "api6.ipify.org"}.`;
  } else if (card.detection === "success") {
    status.textContent = "Detected via ipify";
    element(`${family}-note`).textContent = `Address source: ${family === "ipv4" ? "api.ipify.org" : "api6.ipify.org"}.`;
  } else if (card.detection === "fallback") {
    status.textContent = "Address observed by Cloudflare";
    element(`${family}-note`).textContent = `${label} could not be verified via ipify. This address was observed directly by Cloudflare.`;
  } else {
    status.textContent = `${label} could not be verified`;
    const explanation =
      card.failure === "timeout" ? "The check did not respond within 5 seconds." :
      card.failure === "invalid_response" ? `ipify did not return a valid public ${label} address.` :
      "A network error or service blocker may have interrupted the check.";
    element(`${family}-note`).textContent = `${explanation} This does not prove that ${label} is disabled.`;
  }
  let data = card.network?.data ?? null;
  let source = card.network?.source ?? null;
  if (
    !loading &&
    card.ip !== null &&
    card.network?.status !== "ok" &&
    run.connection?.ip === card.ip
  ) {
    const fallback = connectionNetwork(run.connection, data);
    if (fallback) {
      data = fallback;
      source = "cloudflare";
    }
  }
  setValue(`${family}-organization`, data?.organization ?? null, loading, true);
  setValue(`${family}-asn`, data?.asn ?? null, loading, true);
  setValue(`${family}-domain`, data?.domain ?? null, loading, true);
  setValue(`${family}-country`, data ? countryLabel(data.countryCode, data.country) : null, loading, true);
  const dnsValue =
    card.dns?.status === "ok" ? card.dns.names.join(", ") :
    card.dns?.status === "none" ? "No PTR record found" :
    card.dns?.status === "error" ? "DNS lookup failed" : null;
  setValue(`${family}-dns`, dnsValue, loading, card.dns?.status === "ok");
  const networkSource =
    source === "cloudflare" ? "Network data from Cloudflare for this address." :
    card.network?.status === "ok" ? "Network data from IPinfo Lite." :
    card.network?.reason === "missing_token" ? "IPinfo is not configured for this installation." :
    "Network data is currently unavailable.";
  const dnsSource = card.dns?.status === "error" ? "Reverse DNS is unavailable." : "DNS: Cloudflare.";
  element(`${family}-source`).textContent =
    waitingForFallback ? "Waiting for connection data…" :
    loading ? "Loading network data and DNS…" :
    card.ip === null ? "Network data and DNS are unavailable without a detected address." :
    `${networkSource} ${dnsSource}`;
}

function renderConnection(run: Run): void {
  const connection = run.connection;
  const loading = run.connectionLoading;
  const cf = connection?.metadata;
  setValue("connection-family", connection?.family === "ipv4" ? "IPv4" : connection?.family === "ipv6" ? "IPv6" : null, loading);
  setValue("connection-ip", connection?.ip ?? null, loading, true);
  setValue("connection-asn", cf?.asn ? `AS${cf.asn}` : null, loading);
  setValue("connection-organization", cf?.asOrganization ?? null, loading);
  setValue("connection-timezone", cf?.timezone ?? null, loading);
  setValue("connection-colo", cf?.colo ?? null, loading);
  setValue("connection-http", cf?.httpProtocol ?? null, loading);
  setValue("connection-tls", cf?.tlsVersion ?? null, loading);
  const location = cf ? [...new Set([cf.city, cf.region, countryLabel(cf.country)].filter((part) => part !== null))].join(" · ") : "";
  setValue("connection-location", location || null, loading);
  element("connection-pseudo-row").hidden = !connection?.pseudoIpv4;
  setValue("connection-pseudo", connection?.pseudoIpv4 ?? null);
  element("connection-source").textContent =
    loading ? "Loading connection data from Cloudflare…" :
    !connection ? "The Cloudflare request failed. ipify detection runs independently." :
    connection.reason === "pseudo_ipv4_without_ipv6" ? "Cloudflare returned only Pseudo IPv4; the actual IPv6 address is unavailable." :
    !connection.ip ? "Cloudflare did not provide a client address in this environment. Some metadata may be unavailable." :
    "Source: Cloudflare · /api/connection · this connection only";
}

// The first-party requests send same-origin cookies. Otherwise Cloudflare would challenge
// them again even after the visitor has passed a challenge and received a clearance cookie.
async function enrich(run: Run, card: CardState): Promise<void> {
  const ip = card.ip;
  if (ip === null) return;
  card.enrichmentPending = true;
  renderCard(run, card);
  try {
    const data = await fetchJson("/api/lookup", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ [card.family]: ip }),
      signal: run.controller.signal,
      cache: "no-store",
      credentials: "same-origin",
    }, API_TIMEOUT_MS);
    if (!isCurrent(run)) return;
    const result = parseLookupResponse(data, card.family, ip);
    card.network = result.network;
    card.dns = result.reverseDns;
  } catch (error) {
    if (!isCurrent(run)) return;
    const reason = failureReason(error);
    card.network = { status: "error", source: "ipinfo", data: null, reason };
    card.dns = { status: "error", names: [], reason };
  } finally {
    if (isCurrent(run)) {
      card.enrichmentPending = false;
      renderCard(run, card);
    }
  }
}

async function connectionFallback(run: Run, card: CardState): Promise<void> {
  if (!isCurrent(run) || card.detection !== "failed" || card.ip !== null) return;
  const ip = parsePublicIp(run.connection?.ip, card.family);
  if (!ip) return;
  card.ip = ip.value;
  card.detection = "fallback";
  await enrich(run, card);
}

async function loadConnection(run: Run): Promise<void> {
  try {
    const data = await fetchJson("/api/connection", {
      headers: { Accept: "application/json" },
      signal: run.controller.signal,
      cache: "no-store",
      credentials: "same-origin",
    }, API_TIMEOUT_MS);
    if (!isCurrent(run)) return;
    run.connection = parseConnectionResponse(data);
  } catch (error) {
    if (!isCurrent(run)) return;
    failureReason(error);
  }
  if (!isCurrent(run)) return;
  run.connectionLoading = false;
  renderConnection(run);
  for (const card of Object.values(run.cards)) renderCard(run, card);
  await Promise.all(Object.values(run.cards).map((card) => connectionFallback(run, card)));
}

async function detect(run: Run, card: CardState): Promise<void> {
  try {
    const data = await fetchJson(endpoints[card.family], {
      headers: { Accept: "application/json" },
      signal: run.controller.signal,
      mode: "cors",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    }, DETECTION_TIMEOUT_MS);
    if (!isCurrent(run)) return;
    const ip = isRecord(data) ? parsePublicIp(data.ip, card.family) : null;
    if (!ip) throw new UpstreamError("invalid_response");
    card.ip = ip.value;
    card.detection = "success";
  } catch (error) {
    if (!isCurrent(run)) return;
    card.failure = failureReason(error);
    card.detection = "failed";
    renderCard(run, card);
    return connectionFallback(run, card);
  }
  await enrich(run, card);
}

function newCard(family: AddressFamily): CardState {
  return { family, ip: null, detection: "loading", failure: null, network: null, dns: null, enrichmentPending: false };
}

function resetPage(): Run {
  current?.controller.abort();
  const run: Run = {
    controller: new AbortController(),
    connection: null,
    connectionLoading: true,
    cards: { ipv4: newCard("ipv4"), ipv6: newCard("ipv6") },
  };
  current = run;
  copyAttempt++;
  root.dataset.loading = "true";
  refreshButton.setAttribute("aria-busy", "true");
  element("refresh-status").textContent = "Checking your connection…";
  clearFeedback();
  renderConnection(run);
  for (const card of Object.values(run.cards)) renderCard(run, card);
  return run;
}

export async function refresh(): Promise<void> {
  const run = resetPage();
  const results = await Promise.allSettled([
    loadConnection(run),
    detect(run, run.cards.ipv4),
    detect(run, run.cards.ipv6),
  ]);
  if (!isCurrent(run)) return;
  root.dataset.loading = "false";
  refreshButton.setAttribute("aria-busy", "false");
  if (results.some((result) => result.status === "rejected")) {
    console.error("Unexpected error while checking the connection.");
    element("refresh-status").textContent = "The check encountered an error. Try refreshing the data.";
  } else {
    const detected = Object.values(run.cards).filter((card) => card.ip !== null).length;
    element("refresh-status").textContent =
      detected === 0 ? "Could not detect any addresses. Try refreshing the data." :
      detected === 1 ? "Check complete · one address available" :
      `Updated at ${new Intl.DateTimeFormat("en", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(new Date())}`;
  }
}

// A restored document can outlive the network it was checked on.
window.addEventListener("pagehide", (event) => {
  if (event.persisted && root.isConnected) resetPage();
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted && root.isConnected) void refresh();
});

refreshButton.addEventListener("click", () => { void refresh(); });
for (const button of copyButtons) {
  button.addEventListener("click", async () => {
    const target = button.dataset.copyTarget;
    const value = target ? element(target).dataset.copyValue : undefined;
    if (!value) return;
    const attempt = ++copyAttempt;
    clearFeedback();
    try {
      if (!navigator.clipboard?.writeText) {
        announceCopy(button, "error", "Clipboard access is unavailable in this browser. Select and copy the value manually.");
        return;
      }
      await navigator.clipboard.writeText(value);
      if (attempt !== copyAttempt) return;
      announceCopy(button, "success", `${button.dataset.copyLabel ?? "Value"}: copied to clipboard.`);
    } catch {
      if (attempt !== copyAttempt) return;
      announceCopy(button, "error", "Could not copy the value. Check clipboard permissions or copy it manually.");
    }
  });
}

export const initialLoad = refresh();
