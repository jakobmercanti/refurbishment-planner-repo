"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { downloadCFD } from "@/lib/climoptix";
import { CFDCollapseAll } from "./CFDCollapseAll";
import {
  LEVEL_COLOURS,
  parseResidualLog,
  type ResidualSample,
} from "@/lib/climoptixWorkflow";

interface ConvergenceLog {
  file: File | null;
  samples: ResidualSample[];
  reading: boolean;
  error: string;
  truncated: boolean;
  request?: symbol;
}
const EMPTY_LOG: ConvergenceLog = {
  file: null,
  samples: [],
  reading: false,
  error: "",
  truncated: false,
};

/** Session-only external logs: never saved as verified results or solver state. */
export function useConvergenceLogs() {
  const [logs, setLogs] = useState(new Map<string, ConvergenceLog>());
  const reads = useRef(new Map<string, symbol>());
  useEffect(() => {
    const pending = reads.current;
    return () => pending.clear();
  }, []);

  const importLog = async (studyId: string, file: File) => {
    const request = Symbol();
    reads.current.set(studyId, request);
    setLogs(
      (previous) =>
        new Map([
          ...[...previous].filter(([id]) => id !== studyId).slice(-2),
          [
            studyId,
            {
              ...(previous.get(studyId) ?? EMPTY_LOG),
              reading: true,
              error: "",
              request,
            },
          ],
        ]),
    );
    try {
      if (file.size > 8 * 1024 * 1024)
        throw new Error("Solver logs must be at most 8 MB.");
      const text = await file.text();
      if (reads.current.get(studyId) !== request) return;
      const result = parseResidualLog(text);
      if (!result.samples.length)
        throw new Error(
          "No OpenFOAM residual records were found in this file.",
        );
      setLogs((previous) =>
        previous.get(studyId)?.request === request
          ? new Map(previous).set(studyId, {
              file,
              ...result,
              reading: false,
              error: "",
            })
          : previous,
      );
    } catch (error) {
      if (reads.current.get(studyId) !== request) return;
      setLogs((previous) =>
        previous.get(studyId)?.request === request
          ? new Map(previous).set(studyId, {
              ...previous.get(studyId)!,
              reading: false,
              error:
                error instanceof Error
                  ? error.message
                  : "Cannot read this log.",
            })
          : previous,
      );
    } finally {
      if (reads.current.get(studyId) === request) reads.current.delete(studyId);
    }
  };
  const clearLog = (studyId: string) => {
    reads.current.delete(studyId);
    setLogs((previous) => {
      const next = new Map(previous);
      next.delete(studyId);
      return next;
    });
  };
  return { logs, importLog, clearLog };
}

export function ClimoptixConvergence({
  state = EMPTY_LOG,
  onImport,
  onClear,
  name,
  workerSource,
  emptyMessage,
  target,
}: {
  state?: ConvergenceLog;
  onImport: (file: File) => void;
  onClear: () => void;
  name?: string;
  workerSource?: string;
  emptyMessage?: string;
  target?: number;
}) {
  const [selectedFields, setSelectedFields] = useState<string[] | null>(null);
  const [metric, setMetric] = useState<"initial" | "final">("initial");
  const { series, maxIteration } = useMemo(() => {
    const grouped = new Map<string, ResidualSample[]>();
    let maxIteration = 1;
    for (const sample of state.samples) {
      const values = grouped.get(sample.field) ?? [];
      const previous = values[values.length - 1];
      // OpenFOAM can solve p repeatedly within one outer iteration. Joining all
      // corrections produces the misleading vertical fan shown in the report.
      if (previous?.iteration === sample.iteration) values[values.length - 1] = { ...previous, final: sample.final };
      else values.push({ ...sample });
      grouped.set(sample.field, values);
      maxIteration = Math.max(maxIteration, sample.iteration);
    }
    return { series: [...grouped], maxIteration };
  }, [state.samples]);
  const defaults = series.filter(([field]) => ["Ux", "Uy", "Uz", "p"].includes(field)).map(([field]) => field);
  const activeFields = selectedFields ?? (defaults.length ? defaults : series.slice(0,4).map(([field]) => field));
  const shown = series.filter(([field]) => activeFields.includes(field));
  const grid = useRef<HTMLDivElement>(null);
  const [plotWidth, setPlotWidth] = useState(360);
  useEffect(() => {
    const element = grid.current;
    if (!element) return;
    const measure = () => setPlotWidth(Math.max(240, element.firstElementChild?.getBoundingClientRect().width ?? 360));
    const observer = new ResizeObserver(measure);
    observer.observe(element); measure();
    return () => observer.disconnect();
  }, [shown.length]);
  const plotHeight = Math.min(300, Math.max(220, plotWidth * .55));
  const right = plotWidth - 16, bottom = plotHeight - 35;
  return (
    <section
      className="cfx-convergence"
      aria-label={workerSource ? "Worker convergence history" : "Imported convergence history"}
      data-cfx-collapse-root={workerSource?undefined:true}
    >
      {!workerSource&&<div className="cfx-inline-toolbar"><h3>Convergence monitor</h3><CFDCollapseAll/></div>}
      <details open><summary>{workerSource ? "Convergence & residuals" : `Convergence${name ? ` · ${name}` : ""} · residuals`}</summary>
      <p className="cfx-caption">{workerSource || "External log · unverified · session only"}</p>
      {!workerSource && <p className="cfx-caption">Import an OpenFOAM log to inspect external residuals; imported logs are not verified worker results.</p>}
      {!workerSource && <label className="cfx-file">
        {state.reading ? "Reading solver log…" : "Import solver log"}
        <input
          type="file"
          accept=".log,.txt,text/plain"
          aria-label="Import solver log"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) onImport(file);
          }}
        />
      </label>}
      {state.reading && <p role="status">Reading solver log…</p>}
      {state.error && (
        <p role="alert" className="cfx-error">
          {state.error}
        </p>
      )}
      {state.truncated && (
        <p role="status" className="cfx-caption">
          Display limited to 20,000 records and 32 fields. Download keeps the
          complete imported log.
        </p>
      )}
      {(state.file || state.reading) && (
        <div className="cfx-actions">
          {state.file && (
            <>
              <span className="cfx-log-name">{state.file.name}</span>
              <button
                onClick={() => {
                  if (state.file) downloadCFD(state.file, state.file.name);
                }}
              >
                Download original log
              </button>
            </>
          )}
          <button onClick={onClear}>Clear log</button>
        </div>
      )}
      {!state.samples.length ? (
        <p className="cfx-caption">{emptyMessage ?? "No residual samples."}</p>
      ) : (
        <>
          <div className="cfx-grid cfx-residual-controls"><label>Residuals to display<select aria-label="Residuals to display" value="" onChange={event => {
            const field=event.target.value;
            setSelectedFields(field==="all"?series.map(([name])=>name):field==="defaults"?null:activeFields.includes(field)?activeFields.filter(name=>name!==field):[...activeFields,field]);
          }}>
            <option value="">Choose residual graphs…</option><option value="defaults">Restore default graphs · Ux, Uy, Uz, p</option><option value="all">Show all residual graphs</option>
            {series.map(([field]) => <option key={field} value={field}>{activeFields.includes(field)?"✓ ":""}{field}</option>)}
          </select></label><label>Residual measure<select aria-label="Residual measure" value={metric} onChange={event=>setMetric(event.target.value as typeof metric)}><option value="initial">Initial residuals</option><option value="final">Final linear-solver residuals</option></select></label></div>
          <p className="cfx-caption">{metric === "initial" ? "Each point shows the initial residual at the start of an outer step." : "Each point shows the final residual of the last correction in an outer step."} Zeros plot at 10⁻¹². The log retains the original values.</p>
          {!shown.length && <p>Select a field from the residuals menu to show its graph.</p>}
          <div ref={grid} className="cfx-residual-grid">
            {shown.map(([field, data]) => {
              const i = series.findIndex(([name]) => name === field);
              const colour = LEVEL_COLOURS[i % LEVEL_COLOURS.length];
              const latest = data[data.length - 1][metric].toExponential(2);
              const stride = Math.max(1, Math.ceil(data.length / 1000));
              const point = (sample: ResidualSample) => [
                47 + (sample.iteration / maxIteration) * (right - 47),
                bottom -
                  (Math.max(
                    -12,
                    Math.min(0, Math.log10(Math.max(1e-12, sample[metric]))),
                  ) +
                    12) *
                    (bottom - 29) / 12,
              ];
              const points = data
                .filter((_, j) => j % stride === 0 || j === data.length - 1)
                .map((sample) => point(sample).join(","))
                .join(" ");
              const [x, y] = point(data[data.length - 1]);
              return (
                <figure key={field}>
                  <figcaption>
                    <span><i aria-hidden="true" style={{ background: colour }} />{field} · {metric === "initial" ? "Initial residuals" : "Final linear-solver residuals"}</span>
                    <strong title="Latest residual"><span className="sr-only">Latest residual </span>{latest}</strong>
                  </figcaption>
                  <svg
                    viewBox={`0 0 ${plotWidth} ${plotHeight}`}
                    role="img"
                    aria-label={`${metric === "initial" ? "Residual" : "Final residual"} graph for ${field}`}
                  >
                    {[-12, -9, -6, -3, 0].map((tick) => {
                      const y = bottom - (tick + 12) * (bottom - 29) / 12;
                      return (
                        <g key={tick}>
                          <line
                            x1="47"
                            x2={right}
                            y1={y}
                            y2={y}
                            stroke="currentColor"
                            opacity=".15"
                          />
                          <text x="3" y={y + 4} fill="currentColor" fontSize="11">
                            10<tspan baselineShift="super" fontSize="8">{tick}</tspan>
                          </text>
                        </g>
                      );
                    })}
                    {metric === "initial" && target != null && Number.isFinite(target) && target >= 1e-12 && target < 1 && <g className="cfx-residual-target">
                      <line x1="47" x2={right} y1={bottom - (Math.log10(target) + 12) * (bottom - 29) / 12}
                        y2={bottom - (Math.log10(target) + 12) * (bottom - 29) / 12} stroke="currentColor" strokeDasharray="5 4" opacity=".7" />
                      <text x={right} y={bottom - (Math.log10(target) + 12) * (bottom - 29) / 12 - 5} textAnchor="end" fill="currentColor" fontSize="11">Target {target.toExponential(0)}</text>
                    </g>}
                    <polyline
                      points={points}
                      fill="none"
                      stroke={colour}
                      strokeWidth="2"
                    />
                    <circle cx={x} cy={y} r="2.5" fill={colour}>
                      <title>{`${field}: ${latest}`}</title>
                    </circle>
                    <text x="47" y={plotHeight - 10} fill="currentColor" fontSize="11">
                      0
                    </text>
                    <text
                      x={right}
                      y={plotHeight - 10}
                      textAnchor="end"
                      fill="currentColor"
                      fontSize="11"
                    >
                      {maxIteration} iterations / time steps
                    </text>
                  </svg>
                </figure>
              );
            })}
          </div>
        </>
      )}
      </details>
    </section>
  );
}
