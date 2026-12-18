"use client";

import { useEffect, useId, useState } from "react";
import { downloadCFD, preparationPackage, preparationSummary, type CFDReport } from "@/lib/climoptix";
import type { CFDScenario } from "@/lib/climoptixDocument";
import { WindowHelpButton } from "./WindowHelpButton";
import { CFDCollapseAll } from "./CFDCollapseAll";
import { diagnosticCopy, diagnosticTarget } from "@/lib/climoptixDiagnostics";

const TABS = [["warnings", "Review & warnings"], ["transfer", "Import / export"]] as const;

export function ClimoptixReview({ scenario, report, revision, stale, blocked, onChange, onImport, onExport, onError, onRefresh, onInspect, onHighlight, openingNames, issuesRequest = 0, preparationIssue, submissionError, configurationIssue, workerIssue, onAirflowCopy, onVentilationModel, workerConnected=false }: {
  scenario: CFDScenario; report: CFDReport | null; revision: string; stale: boolean; blocked: boolean;
  openingNames: ReadonlyMap<string, string>;
  onChange: (scenario: CFDScenario) => void; onImport: (file: File) => void; onExport: () => void;
  onError: (message: string) => void; onRefresh: () => void; onInspect: (id: string, group: string) => void;
  onHighlight: (id: string | null) => void;
  issuesRequest?: number;
  submissionError?: string;
  preparationIssue?: string;
  configurationIssue?: string;
  workerIssue?: string;
  onAirflowCopy?: () => void;
  onVentilationModel?: () => void;
  workerConnected?:boolean;
}) {
  const [tab, setTab] = useState<(typeof TABS)[number][0]>("warnings");
  const [severity, setSeverity] = useState("all");
  const [hovered, setHovered] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const prefix = useId();
  useEffect(() => { onHighlight(tab === "warnings" ? hovered ?? focused : null); }, [focused, hovered, onHighlight, tab]);
  useEffect(() => () => onHighlight(null), [onHighlight]);
  const clearHighlight = () => { setHovered(null); setFocused(null); };
  useEffect(() => {
    if (!issuesRequest) return;
    document.getElementById(`${prefix}-warnings`)?.focus({ preventScroll: true });
  }, [issuesRequest, prefix]);
  const current = stale ? [] : report?.diagnostics.filter(d => !(workerConnected && d.code === "preparation-only")) ?? [];
  const diagnostics = current.filter(d => severity === "all" || d.severity === severity);
  const issueCount = current.filter(d => d.severity !== "info").length
    + [preparationIssue, workerIssue, submissionError || configurationIssue].filter(Boolean).length;
  const save = (kind: "zip" | "summary") => {
    if (!report || stale || blocked) return;
    try {
      downloadCFD(kind === "zip" ? preparationPackage(scenario, report, revision) : new Blob([preparationSummary(scenario, report, revision)], { type: "text/plain;charset=utf-8" }),
        kind === "zip" ? `${scenario.name}.climoptix.zip` : `${scenario.name}-preflight.txt`);
    } catch (error) { onError(error instanceof Error ? error.message : "Export failed."); }
  };
  return <div className="cfx-review" data-cfx-collapse-root>
    <header className="cfx-inline-toolbar">
      <div className="cfx-review-tabs" role="tablist" aria-label="Review and transfer">
        {TABS.map(([id, title], index) => <button key={id} role="tab" aria-label={title} id={`${prefix}-${id}`} aria-controls={`${prefix}-panel-${id}`}
          aria-selected={tab === id} tabIndex={tab === id ? 0 : -1} onClick={() => setTab(id)} onKeyDown={event => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const at = event.key === "Home" ? 0 : event.key === "End" ? TABS.length - 1 : (index + (event.key === "ArrowLeft" ? TABS.length - 1 : 1)) % TABS.length;
            setTab(TABS[at][0]); document.getElementById(`${prefix}-${TABS[at][0]}`)?.focus();
          }}>{title}{id === "warnings" && (issueCount || (report && !stale)) ? ` (${issueCount})` : ""}</button>)}
      </div>
      <WindowHelpButton title="Simulation review and transfer" steps={[
        { heading: "Checks and exports", text: "Checks refresh after committed edits. Use Refresh checks to retry. JSON transfers editable simulation settings; Import creates a separate simulation. Preparation ZIP and preflight exports are handoffs, not runnable OpenFOAM cases or computed results. Stale reports cannot be exported as current preparation." },
        ...((report?.limitations ?? []).map(text => ({ heading: "Provider limitation", text }))),
      ]} />
      <CFDCollapseAll/>
    </header>
    <section role="tabpanel" id={`${prefix}-panel-warnings`} aria-labelledby={`${prefix}-warnings`} hidden={tab !== "warnings"}>
      {preparationIssue && <article className="cfx-diagnostic error" role="alert"><strong>Setup needs attention</strong><p>{preparationIssue}</p>
        <div className="cfx-equal-actions"><button onClick={() => onInspect("domain", "domain")}>Open domain &amp; geometry</button><button onClick={onRefresh}>Refresh checks</button></div></article>}
      <details open><summary>Notes &amp; preparation outcome</summary>
      <label>Simulation notes<textarea rows={2} value={scenario.description} maxLength={2000} onChange={e => onChange({ ...scenario, description: e.target.value })} /></label>
      {report && !stale && <div className="cfx-review-outcome" role="status">
        {!scenario.seed ? <p>Choose a seed room in Domain to define the simulation&apos;s connected air volume.</p> :
          !report.surface.exportable && !report.validation.errors ? <p>No exportable boundary is available. Refresh checks and review the geometry diagnostics.</p> : null}
        {!!report.validation.errors && <p>Review the blocking issues in Preflight diagnostics.</p>}
        {report.surface.exportable && !report.validation.errors && <p>Preparation passed · {report.domain.includedRoomIds.length} {report.domain.includedRoomIds.length === 1 ? "room" : "rooms"} · {report.surface.triangleCount} boundary triangles. Meshing and solving are separate steps.</p>}
      </div>}
      </details>
      {workerIssue && <article className="cfx-diagnostic error" role="alert"><strong>Worker cannot start a solver run</strong><p>{workerIssue}</p>
        <button onClick={()=>onInspect("solver","solver")}>Open simulation &amp; resources</button></article>}
      {(submissionError || configurationIssue) && <article className="cfx-diagnostic error" role="alert"><strong>{submissionError ? "Simulation was not accepted by the worker" : "Review settings before submitting"}</strong><p>{submissionError ?? configurationIssue}</p>
        <p>Current configuration: {scenario.physics.mode}; {scenario.physics.numerics.coupling}; energy {scenario.physics.energy?"ON":"off"}; CO₂ {scenario.physics.co2?"ON":"off"}; buoyancy {scenario.physics.boussinesq?"ON":"off"}. The connected native worker supports steady isothermal U/p ventilation only.</p>
        <div className="cfx-inline-toolbar"><button onClick={()=>onInspect("physics","physics")}>Review physics settings</button><button onClick={()=>onInspect("solver","solver")}>Review solver settings</button>{onAirflowCopy && <button type="button" onClick={onAirflowCopy}>Create airflow copy</button>}</div></article>}
      <details open onToggle={event => { if (!event.currentTarget.open) clearHighlight(); }}><summary>Preflight diagnostics</summary><div className="cfx-inline-toolbar cfx-diagnostic-filters">
        <select aria-label="CFD diagnostic severity" value={severity} onChange={e => { clearHighlight(); setSeverity(e.target.value); }}>
          <option value="all">All severities</option><option value="error">Blocking errors</option><option value="warning">Warnings</option><option value="info">Information</option>
        </select><button onClick={onRefresh}>Refresh checks</button>
      </div>
      {stale && <p className="cfx-stale">Checks out of date</p>}
      {diagnostics.map((d, index) => {
        const target = diagnosticTarget(d.objectId, scenario, report);
        const copy = diagnosticCopy(d, target, scenario, report, openingNames);
        const message = copy.message;
        const nextStep = copy.repair;
        const nextStepId = nextStep ? `${prefix}-diagnostic-${index}` : undefined;
        return <article className={`cfx-diagnostic cfx-diagnostic-row ${d.severity}`} key={`${d.code}:${d.objectId}:${index}`}
          onPointerEnter={() => setHovered(target ? d.objectId : null)} onPointerLeave={() => setHovered(null)}
          onFocus={() => setFocused(target ? d.objectId : null)} onBlur={() => setFocused(null)}
          tabIndex={d.objectId ? undefined : 0} aria-describedby={nextStepId}>
          <div className="cfx-diagnostic-copy">
            <strong>{d.severity === "error" ? "Blocking" : d.severity === "warning" ? "Warning" : "Info"} · {d.group}{copy.label && ` · ${copy.label}`}</strong>
            <p>{message}</p>
            {nextStep && <small id={nextStepId}>{nextStep}</small>}
          </div>
          <div className="cfx-diagnostic-actions">
            <button aria-describedby={nextStepId} aria-label={copy.label ? `Inspect ${copy.label}` : `Inspect ${d.group} settings`} data-field-help={`${message} ${nextStep}`} onClick={() => { clearHighlight(); onInspect(d.objectId ?? d.group, d.group); }}>Inspect</button>
            {d.code === "laminar-inlet-reynolds" && onVentilationModel && <button onClick={onVentilationModel}>Use k-epsilon ventilation model</button>}
          </div>
        </article>;
      })}
      {!report ? <p>No validation report yet.</p> : !stale && !diagnostics.length &&
        <p>{current.length ? "No diagnostics for this filter." : "No preflight diagnostics to show."}</p>}
      </details>
    </section>
    <section role="tabpanel" id={`${prefix}-panel-transfer`} aria-labelledby={`${prefix}-transfer`} hidden={tab !== "transfer"}>
      <details open><summary>Simulation transfer &amp; preparation exports</summary><div className="cfx-grid cfx-transfer-actions">
        <button onClick={onExport}>Export simulation JSON</button>
        <label className="cfx-file">Import simulation<input aria-label="Import CFD scenario" type="file" accept=".json,application/json"
          onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; if (file) onImport(file); }} /></label>
        <button className="cfx-primary" disabled={!report || stale || blocked} onClick={() => save("zip")}>Export preparation ZIP</button>
        <button disabled={!report || stale || blocked} onClick={() => save("summary")}>Download settings &amp; preflight</button>
      </div></details>
    </section>
  </div>;
}
