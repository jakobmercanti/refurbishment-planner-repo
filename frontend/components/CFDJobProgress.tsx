import { convergenceFailure, terminalJob, type CFDOperation, type CFDWorkerJob } from "@/lib/climoptixJobs";

/** Never invent a time-based percentage when the worker has not reported one. */
export function CFDJobProgress({ job, name, operation, pending, onDetails }: { job?: CFDWorkerJob; name: string; operation?: CFDOperation; pending?: string; onDetails?: () => void }) {
  const idle = !job && !pending;
  const finished = !!job && terminalJob(job), failed = job?.phase === "Failed";
  const phase = convergenceFailure(job) ? "Not converged" : job ? ({ Meshing: "Mesh", MeshCheck: "Mesh check", Running: "Running", Postprocess: "Post-processing",
    Completed: operation === "mesh" || job.operation === "mesh" ? "Mesh completed" : "Completed" } as Record<string, string>)[job.phase] ?? job.phase : pending ?? "Not submitted";
  const value = idle ? 0 : job?.progress;
  const message = failed && job.message.length > 180 ? job.message.slice(0, 177) + "…" : job?.message;
  const progress = value == null ? "progress not reported" : `${Math.floor(value*10)/10}%`;
  const basis = job?.progressBasis === "iterationBudget" ? " of iteration budget" : job?.progressBasis === "steps" ? " of phase steps" : "";
  const text = [phase, finished ? null : progress + basis, message].filter(Boolean).join(" · ");
  const fillWidth = value == null ? "100%" : `${value}%`;
  return <div data-phase={job?.phase} className={`cfx-job-progress${failed ? " failed" : ""}${idle ? " idle" : value == null && !finished ? " indeterminate" : ""}`} role={finished ? "status" : "progressbar"} aria-label={`${name} ${finished ? "job status" : "phase progress"}`}
    aria-valuemin={finished ? undefined : 0} aria-valuemax={finished ? undefined : 100} aria-valuenow={finished ? undefined : value ?? undefined} aria-valuetext={finished ? undefined : text}>
    {!finished && <span aria-hidden="true" className="cfx-progress-fill" style={{ width: fillWidth }} />}
    <strong className="cfx-progress-label">{text}{failed && onDetails && <a className="cfx-progress-details" href="#cfx-worker-diagnostics"
      aria-label={`View failure details for ${name}`} onClick={event => { event.preventDefault(); onDetails(); }}>View details</a>}</strong>
  </div>;
}
