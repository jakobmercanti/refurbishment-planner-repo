"use client";

import type { CFDReport } from "@/lib/climoptix";

export function CFDWorkbenchStatus({ checking, stale, report, failure, runIssue, limitReached, onIssues, onDismissFailure, showFailure = true }: {
  checking: boolean; stale: boolean; report: CFDReport | null; failure: string; onIssues: () => void;
  showFailure?: boolean;
  runIssue?: string;
  limitReached?: boolean;
  onDismissFailure?: () => void;
}) {
  const errors = report?.validation.errors ?? 0, warnings = report?.validation.warnings ?? 0;
  const [tone, label] = failure ? ["error", "Changes need attention"]
    : limitReached ? ["error", "Simulation limit reached"]
    : checking ? ["checking", "Checking current setup…"]
    : stale ? ["pending", "Checks out of date"]
    : runIssue ? ["error", "Run settings need attention"]
    : errors ? ["error", `${errors} blocking ${errors === 1 ? "issue" : "issues"}`]
    : report?.surface.exportable ? [warnings ? "warning" : "ready", "Geometry ready"]
    : ["pending", "Domain not ready"];
  return <section className={`cfx-workbench-status${tone === "error" ? " has-issues" : ""}`} data-tone={tone} aria-label="Simulation readiness">
    <div><strong role="status">{label}</strong>{failure && showFailure ? <div className="cfx-input-failure" role="alert"><small>Review the setup before continuing.</small>
      {failure.startsWith("Changes not applied") && onDismissFailure && <button onClick={onDismissFailure}>Keep saved values</button>}</div>
      : !checking && !stale && warnings > 0 ? <small>{warnings} {warnings === 1 ? "warning" : "warnings"} · review before running</small> : null}
    </div>
    <button onClick={onIssues}>Review issues</button>
  </section>;
}
