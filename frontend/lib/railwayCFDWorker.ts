"use client";

import { z } from "zod";
import { CLIMOPTIX_MAX_CELLS, CLIMOPTIX_WEEKLY_SIMULATIONS } from "./climoptixPolicy";
import { readBoundedResponse } from "./boundedResponse";
import { MAX_SAMPLING_PLANES, type CFDScenario } from "./climoptixDocument";
import type { CFDReport } from "./climoptixReport";
import { workerProfileIssues } from "./cfdWorkerProfile";
import { currentSession, storedAccountId } from "./commercialAuth";
import { matchesLocalStorageAccount } from "./localDatabase";
import { workerTelemetrySchema } from "./cfdWorkerTelemetry";
import { sliceDataSchema, sliceManifestSchema, type SliceRequest } from "./cfdSlices";
import { meshMetadataSchema, readMeshGeometry, type MeshSection } from "./cfdMeshInspection";
import { checkedWorkerJob, workerJobSchema, type CFDOperation, type CFDSubmission, type CFDWorkerAdapter, type CFDWorkerJob } from "./climoptixJobs";

export const workerCapabilitiesSchema = z.object({
  connected: z.boolean(), mesh: z.boolean(), run: z.boolean(), reason: z.string().max(2000), namespace: z.uuid(), planAccess: z.boolean().default(false),
  limits: z.object({cpu: z.number().int().positive().max(2), memoryGb: z.number().positive().max(4), wallTimeMinutes: z.number().positive().max(15),
    storageGb: z.number().positive(), retentionDays: z.number().positive(), maxCells: z.number().int().positive().max(CLIMOPTIX_MAX_CELLS), concurrentJobs: z.literal(1)}),
  simulationQuota: z.object({tier:z.enum(["free","paid","unlimited"]),period:z.literal("week"),limit:z.number().int().min(0).max(CLIMOPTIX_WEEKLY_SIMULATIONS).nullable(),
    completed:z.number().int().nonnegative(),remaining:z.number().int().min(0).max(CLIMOPTIX_WEEKLY_SIMULATIONS).nullable(),resetsAt:z.iso.datetime({offset:true})})
    .refine(q=>q.tier==="unlimited" ? q.limit===null && q.remaining===null : q.limit===(q.tier==="paid"?CLIMOPTIX_WEEKLY_SIMULATIONS:0) && q.remaining===Math.max(0,q.limit-q.completed),"Inconsistent simulation quota").optional(),
  clearResults: z.boolean().optional(),
  rotatedGrid: z.boolean().optional(),
});
export type WorkerCapabilities = z.infer<typeof workerCapabilitiesSchema>;
export class CFDWorkerError extends Error {
  constructor(message: string, readonly status: number) {super(message);}
}
const artifactSchema = z.object({id: z.string().regex(/^(native-case|postprocessing|slice-\d+)$/), kind: z.enum(["vtk", "zip"]),
  name: z.string().max(200).optional(),
  size: z.number().int().positive().max(128*1024**2), sha256: z.string().regex(/^[a-f0-9]{64}$/)});
const resultSchema = z.object({jobId: z.uuid(), studyId: z.string(), clientRevision: z.string(),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/), configurationHash: z.string().regex(/^[a-f0-9]{64}$/),
  pressureUnit: z.literal("m2/s2"), accepted: z.boolean(), artifacts: z.array(artifactSchema).max(MAX_SAMPLING_PLANES+2),
  expiresAt: z.number().finite().optional(),
  operation:z.enum(["mesh","run"]).optional(),
  turbulence:z.enum(["laminar","kEpsilon","kOmegaSST"]).optional(),
  mesh:z.object({cells:z.number().int().positive(),maxNonOrthogonality:z.number().finite().optional(),
    maxSkewness:z.number().finite().optional(),maxAspectRatio:z.number().finite().optional(),minVolumeM3:z.number().finite().optional(),
    concaveCells:z.int().min(0).max(CLIMOPTIX_MAX_CELLS).optional(), finiteVolumeQualityPassed:z.literal(true).optional(),
    extendedCheck:z.enum(["passed","concavityWarning"]).optional(), warnings:z.array(z.string().max(500)).max(8).optional()}).optional(),
  convergence:z.object({converged:z.boolean(),target:z.number().finite().positive().optional(),
    finalIteration:z.number().finite().nonnegative().nullable().optional(), maxIterations:z.int().positive().optional(),
    budgetExhausted:z.boolean().optional(), turbulence:z.enum(["laminar","kEpsilon","kOmegaSST"]).optional(),
    aboveTarget:z.array(z.string().max(100)).max(32).optional(), missingFields:z.array(z.string().max(100)).max(32).optional(),
    finalInitialResiduals:z.record(z.string().max(100),z.number().finite().nonnegative()).optional(),
    finalLinearResiduals:z.record(z.string().max(100),z.number().finite().nonnegative()).optional()}).optional(),
  conservation:z.object({passed:z.boolean(),relativeImbalance:z.number().finite().nonnegative(),
    tolerance:z.number().finite().positive(),fluxM3S:z.record(z.string().max(200),z.number().finite())}).optional(),
});
export type WorkerResult = z.infer<typeof resultSchema>;

function workerRejection(data: Uint8Array, status: number): string {
  const fallback = `CFD worker request failed (${status}).`;
  try {
    const { detail } = JSON.parse(new TextDecoder().decode(data));
    if (typeof detail === "string") return detail.slice(0, 2000);
    if (status === 422 && Array.isArray(detail)) {
      const fields = [...new Set(detail.flatMap(issue => {
        const field = Array.isArray(issue?.loc) ? issue.loc.at(-1) : undefined;
        return typeof field === "string" && /^[A-Za-z][A-Za-z0-9_]{0,49}$/.test(field) ? [field] : [];
      }))].slice(0, 6);
      if (fields.length) return `The worker rejected these submission fields: ${fields.join(", ")}.`;
    }
  } catch { /* Unstructured response. */ }
  return fallback;
}

async function workerRequest(base: string, path: string, signal: AbortSignal, body?: unknown, max = 1024**2, contentType?: string): Promise<Uint8Array<ArrayBuffer>> {
  signal.throwIfAborted();
  const session = await currentSession(); signal.throwIfAborted();
  if (!session) throw new CFDWorkerError("Sign in with a verified account and an active paid plan to use Climoptix.", 401);
  if (!matchesLocalStorageAccount(session.user.id) || storedAccountId() !== session.user.id)
    throw new CFDWorkerError("Account changed. Reopen your workspace.", 401);
  const response = await fetch(`${base.replace(/\/$/, "")}/climoptix/worker${path}`, {
    method: body === undefined ? "GET" : "POST", cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
    signal: AbortSignal.any([signal, AbortSignal.timeout(max > 25 * 1024**2 ? 120000 : 25000)]),
    headers: { Authorization: `Bearer ${session.access_token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await readBoundedResponse(response, response.ok ? max : 16384, "Worker response exceeded its size bound.");
  if (storedAccountId() !== session.user.id) throw new CFDWorkerError("Account changed. Reopen your workspace.", 401);
  if (!response.ok) throw new CFDWorkerError(workerRejection(data, response.status), response.status);
  if (contentType && response.headers.get("content-type")?.split(";")[0] !== contentType)
    throw new Error("The connected worker does not support complete log downloads. Refresh the workbench and retry.");
  return data;
}
export async function workerJSON(base: string, path: string, signal: AbortSignal, body?: unknown): Promise<unknown> {
  return JSON.parse(new TextDecoder().decode(await workerRequest(base, path, signal, body)));
}

function nativeReportIssue(report: CFDReport, operation: CFDOperation = "run") {
  if (operation === "run" && !report.patches.some(patch => ["supply", "extract"].includes(patch.kind)
      || ["pressure", "opening"].includes(patch.boundary.flow.type)))
    return "This ventilation worker needs an airflow boundary. Open Bounds > Objects to add a Supply and a pressure Extract before running. Mesh-only checks remain available.";
  const { supplyM3S: supply, extractM3S: extract, pressurePath } = report.flowBalance;
  if (operation === "run" && !pressurePath && Math.max(supply, extract) > 0
      && Math.abs(supply - extract) / Math.max(supply, extract) > 1e-6)
    return "Fixed supply and extract flows cannot balance. Open Bounds > Objects to balance the flows or add a pressure outlet before running.";
  if (report.surface.triangles.length > 100000 || report.domain.slabVoids.length) return "The prepared geometry exceeds this worker’s surface capabilities. Review the domain or use a compatible solver.";
  if (report.patches.some(({ kind, boundary: b }) => b.thermal.type !== "adiabatic" || b.roughnessM || b.scalarType !== "zeroFlux" ||
    (!["supply", "extract"].includes(kind) && ["velocity", "volumeFlow", "massFlow"].includes(b.flow.type))))
    return "Bounds: use adiabatic smooth surfaces with zero scalar flux. Assign airflow through a supply or extract object.";
  if (report.objects.some(obj => obj.mode === "porousProxy" || obj.heatW || obj.co2M3S))
    return "Objects: porous proxies, heat sources and scalar sources require a compatible solver.";
}

export function railwayCFDWorker(base: string, capabilities: WorkerCapabilities) {
  const jobPath = (id: string) => `/jobs/${z.uuid().parse(id)}`;
  return {
    namespace: capabilities.namespace,
    capabilities,
    configurationIssue: (scenario: CFDScenario) => workerProfileIssues(scenario, capabilities.limits, capabilities.rotatedGrid)[0],
    reportIssue: nativeReportIssue,
    async submit(request: CFDSubmission, signal: AbortSignal) {
      return checkedWorkerJob(await workerJSON(base, "/jobs", signal, request), request);
    },
    async status(id: string, signal: AbortSignal) { return workerJobSchema.parse(await workerJSON(base, jobPath(id), signal)); },
    async list(projectId: string, signal: AbortSignal) {
      return z.array(workerJobSchema).max(100).parse(await workerJSON(base, `/jobs?projectId=${z.uuid().parse(projectId)}`, signal));
    },
    clearResults: capabilities.clearResults ? async (projectId: string, studyIds: string[], signal: AbortSignal) => {
      z.object({cleared: z.literal(true)}).parse(await workerJSON(base, "/results/clear", signal, {projectId, studyIds}));
    } : undefined,
    async slices(jobId:string,projectId:string,signal:AbortSignal) {
      const data=sliceManifestSchema.parse(JSON.parse(new TextDecoder().decode(await workerRequest(base,`${jobPath(jobId)}/slices?projectId=${z.uuid().parse(projectId)}`,signal,undefined,8*1024**2))));
      if(data.runId!==jobId||data.projectId!==projectId)throw new Error("Slice inventory belongs to a different run/project.");
      return data;
    },
    async sliceData(request:SliceRequest,signal:AbortSignal) {
      const data=sliceDataSchema.parse(JSON.parse(new TextDecoder().decode(await workerRequest(base,"/slice-data",signal,request,48*1024**2))));
      if(data.baseline.run!==request.baseline.runId||data.baseline.asset!==request.baseline.assetId||data.option?.run!==request.option?.runId||data.option?.asset!==request.option?.assetId||data.field!==request.field||data.component!==request.component)throw new Error("Slice data does not match the current selection.");
      if(data.deltaMode!==request.deltaMode||data.epsilon!==request.epsilon||(request.point?(!data.point||data.point.some((value,i)=>value!==request.point![i])):data.point!==undefined))throw new Error("Slice sampling settings or picked coordinates do not match this request.");
      if(!request.point&&data.size!==request.size)throw new Error("Slice sampling resolution does not match this request.");
      return data;
    },
    async cancel(job: CFDWorkerJob, signal: AbortSignal) {
      return checkedWorkerJob(await workerJSON(base, `${jobPath(job.id)}/cancel`, signal, {}), job);
    },
    async mesh(job: CFDWorkerJob, projectId: string, signal: AbortSignal) {
      const data = meshMetadataSchema.parse(await workerJSON(base, `${jobPath(job.id)}/mesh?projectId=${z.uuid().parse(projectId)}`, signal));
      if (data.jobId !== job.id || data.studyId !== job.studyId || data.clientRevision !== job.clientRevision || data.projectId !== projectId)
        throw new Error("Mesh provenance does not match this simulation.");
      return data;
    },
    async meshGeometry(job: CFDWorkerJob, projectId: string, meshId: string, section: MeshSection | undefined, signal: AbortSignal) {
      const project = z.uuid().parse(projectId);
      z.string().regex(/^[a-f0-9]{64}$/).parse(meshId);
      const path = section ? "/mesh-section?motion=true" : `${jobPath(job.id)}/mesh-geometry?projectId=${project}&meshId=${meshId}`;
      const body = section ? {projectId: project, jobId: job.id, meshId, ...section} : undefined;
      const bytes = await workerRequest(base, path, signal, body, 48 * 1024**2);
      signal.throwIfAborted();
      return readMeshGeometry(bytes, meshId, section);
    },
    async meshSource(job: CFDWorkerJob, projectId: string, meshId: string, signal: AbortSignal) {
      z.string().regex(/^[a-f0-9]{64}$/).parse(meshId);
      const bytes = await workerRequest(base, `${jobPath(job.id)}/mesh-geometry?projectId=${z.uuid().parse(projectId)}&meshId=${meshId}&source=true`, signal, undefined, 64 * 1024**2);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    async logs(job: CFDWorkerJob, cursor: number, signal: AbortSignal) {
      const data = z.object({cursor: z.number().int().min(0), nextCursor: z.number().int().min(0).max(8*1024**2), text: z.string().max(128*1024),
        telemetry:workerTelemetrySchema.optional()})
        .and(workerJobSchema).parse(await workerJSON(base, `${jobPath(job.id)}/logs?cursor=${cursor}`, signal));
      checkedWorkerJob(data, job);
      if (data.cursor !== cursor || data.nextCursor < cursor) throw new Error("Out-of-order worker telemetry.");
      return data;
    },
    async downloadLog(job: CFDWorkerJob, signal: AbortSignal) {
      const bytes = await workerRequest(base, `${jobPath(job.id)}/logs?download=true`, signal, undefined, 8 * 1024**2, "text/plain");
      return new Blob([bytes], {type: "text/plain"});
    },
    async result(job: CFDWorkerJob, signal: AbortSignal) {
      const data = resultSchema.parse(await workerJSON(base, `${jobPath(job.id)}/result`, signal));
      if (data.jobId !== job.id || data.studyId !== job.studyId || data.clientRevision !== job.clientRevision)
        throw new Error("Result provenance does not match this job.");
      return data;
    },
    async download(job: CFDWorkerJob, artifact: WorkerResult["artifacts"][number], signal: AbortSignal) {
      const item = artifactSchema.parse(artifact);
      const bytes = await workerRequest(base, `${jobPath(job.id)}/artifacts/${item.id}`, signal, undefined, item.size);
      const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(b => b.toString(16).padStart(2,"0")).join("");
      signal.throwIfAborted();
      if (hash !== item.sha256 || bytes.length !== item.size) throw new Error("Downloaded artifact failed its integrity check.");
      const name = item.name?.replace(/[^a-z0-9_.-]/gi, "-") || `${job.id}-${item.id}.${item.kind === "zip" ? "zip" : "vtk"}`;
      return new File([bytes], name, {type: item.kind === "zip" ? "application/zip" : "application/octet-stream"});
    },
  } satisfies CFDWorkerAdapter & Record<string, unknown>;
}
export type RailwayCFDWorker = ReturnType<typeof railwayCFDWorker>;
