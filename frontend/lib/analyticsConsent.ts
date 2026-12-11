const OPT_OUT_KEY = "ffp3d_analytics_opt_out";
const LEGACY_KEY = "freefloorplan3d:analytics";
const LEGACY_EXPIRY_KEY = "freefloorplan3d:analytics-expires";
const OPT_IN_KEY = "ffp3d_analytics_consent_v1";
export const ANALYTICS_CONSENT_CHANGED = "ffp3d:analytics-consent-changed";
export type AnalyticsPolicy = "consent" | "aggregate";
export type AnalyticsConsentStatus = "enabled" | "aggregate" | "disabled" | "unanswered" | "unavailable";
let policy: AnalyticsPolicy | undefined;
let policyRequest: Promise<void> | undefined;
let blockedForPage = false;

export function analyticsConsentStatus(currentPolicy = policy): AnalyticsConsentStatus {
  if (blockedForPage) return "disabled";
  try {
    if (localStorage.getItem(OPT_OUT_KEY) === "true" || localStorage.getItem(LEGACY_KEY) === "no") return "disabled";
    const saved = localStorage.getItem(OPT_IN_KEY);
    let consent: {version?:number;expiresAt?:number} | null;
    try { consent = JSON.parse(saved ?? "null"); } catch { consent = null; }
    if (consent?.version === 1 && typeof consent.expiresAt === "number" && consent.expiresAt > Date.now()) return "enabled";
    return currentPolicy === "aggregate" ? "aggregate" : currentPolicy === "consent" ? "unanswered" : "unavailable";
  } catch { return "unavailable"; }
}

export function analyticsEnabled() {
  const status = analyticsConsentStatus();
  return status === "enabled" || status === "aggregate";
}

export function initializeAnalyticsPolicy() {
  // Only Cloudflare's own edge country signal selects a reviewed region. No
  // location, identifier or browser information is included in an action event.
  policyRequest ??= (async () => {
    try {
      const response = await fetch(`${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/engineering-api/analytics/policy`, {
        credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", signal: AbortSignal.timeout(3000),
      });
      policy = response.ok && (await response.json()).mode === "aggregate" ? "aggregate" : "consent";
    } catch { policy = "consent"; }
    if (typeof window !== "undefined") window.dispatchEvent(new Event(ANALYTICS_CONSENT_CHANGED));
  })();
  return policyRequest;
}

export function subscribeAnalyticsConsent(refresh: () => void) {
  window.addEventListener("storage", refresh);
  window.addEventListener(ANALYTICS_CONSENT_CHANGED, refresh);
  return () => {
    window.removeEventListener("storage", refresh);
    window.removeEventListener(ANALYTICS_CONSENT_CHANGED, refresh);
  };
}

export function setAnalyticsEnabled(enabled: boolean) {
  // An unsaveable choice must never leave counting on after an objection.
  blockedForPage = true;
  try {
    if (enabled) {
      localStorage.removeItem(OPT_OUT_KEY);
    } else { localStorage.setItem(OPT_OUT_KEY, "true"); localStorage.removeItem(OPT_IN_KEY); }
    localStorage.removeItem(LEGACY_KEY);
    localStorage.removeItem(LEGACY_EXPIRY_KEY);
    if (enabled) localStorage.setItem(OPT_IN_KEY, JSON.stringify({version:1,expiresAt:Date.now()+180*24*60*60*1000}));
    blockedForPage = false;
    if (typeof window !== "undefined") window.dispatchEvent(new Event(ANALYTICS_CONSENT_CHANGED));
    return true;
  } catch {
    if (typeof window !== "undefined") window.dispatchEvent(new Event(ANALYTICS_CONSENT_CHANGED));
    return false;
  }
}
