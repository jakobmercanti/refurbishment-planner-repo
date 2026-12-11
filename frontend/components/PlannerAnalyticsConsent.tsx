"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { analyticsConsentStatus, initializeAnalyticsPolicy, setAnalyticsEnabled, subscribeAnalyticsConsent, type AnalyticsConsentStatus } from "@/lib/analyticsConsent";

const serverConsent = (): AnalyticsConsentStatus => "unavailable";

export function PlannerAnalyticsConsent() {
  const status = useSyncExternalStore(subscribeAnalyticsConsent, analyticsConsentStatus, serverConsent);
  const [error, setError] = useState("");
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => { void initializeAnalyticsPolicy(); }, []);
  if (status !== "unanswered" && (status !== "aggregate" || dismissed)) return null;
  const aggregate = status === "aggregate";

  function choose(enabled: boolean) {
    if (!setAnalyticsEnabled(enabled)) setError("Your choice could not be saved. Counts remain off.");
  }

  return <section className="planner-analytics-consent" aria-labelledby="planner-analytics-consent-title">
    <h2 id="planner-analytics-consent-title">{aggregate ? "Anonymous action totals" : "Allow optional action counts?"}</h2>
    <p>We count plan creation and downloads, including file format, to improve the free planner. We send PostHog no visitor identifier or floorplan details. {aggregate ? "These anonymous statistical counts are on; you can switch them off below." : "Counts stay off until you allow them."}</p>
    <p><a href="/privacy/#analytics" target="_blank" rel="noopener noreferrer">How these counts work</a> · Change your choice anytime in Settings → Privacy and local saving.</p>
    {error && <p role="alert">{error}</p>}
    <div className="planner-analytics-consent-actions">
      <button type="button" onClick={() => choose(false)}>{aggregate ? "Turn counts off" : "No thanks"}</button>
      <button type="button" onClick={() => aggregate ? setDismissed(true) : choose(true)}>{aggregate ? "Got it" : "Allow counts"}</button>
    </div>
  </section>;
}
