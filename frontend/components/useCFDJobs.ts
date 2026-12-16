"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ProjectDocument } from "@/lib/projectDocument";
import type { CFDScenario } from "@/lib/climoptixDocument";
import { readPendingCFD, savePendingCFD, removePendingCFD } from "@/lib/cfdSubmissionJournal";
import { CFDWorkerError } from "@/lib/railwayCFDWorker";
import {
  checkedWorkerJob,
  CFDValidationError,
  prepareWorkerSubmission,
  terminalJob,
  workerClientRevision,
  workerInput,
  type CFDOperation,
  type CFDSubmission,
  type CFDWorkerAdapter,
  type CFDWorkerJob,
} from "@/lib/climoptixJobs";

export type CFDJobEntry = {
  input: string;
  job?: CFDWorkerJob;
  error?: string;
  /** A definite schema/configuration rejection, never an uncertain dispatch. */
  validationRejected?: boolean;
  submitting?: boolean;
  submissionId?: string;
  operation?: CFDOperation;
  meshChecked?: boolean;
  /** Dispatch may have succeeded even if its response was lost. */
  dispatched?: boolean;
  cancelling?: boolean;
  cancelRequested?: boolean;
  cleaning?: boolean;
};

export function jobHasCheckedMesh(job?: CFDWorkerJob) {
  return job?.phase === "Running" || job?.phase === "Postprocess" || job?.phase === "Completed";
}

export function useCFDJobs(
  project: ProjectDocument,
  apiUrl: string,
  adapter: CFDWorkerAdapter | null,
) {
  const [entries, setEntries] = useState<Record<string, CFDJobEntry>>({});
  const latest = useRef({ project, adapter });
  const pending = useRef(new Map<string, AbortController>());
  const unresolved = useRef(new Map<string, CFDSubmission>());
  const submitAbort = useRef(new AbortController());
  const entriesRef = useRef(entries);
  const resultGeneration = useRef(0);
  const forgetResults = (studyIds: string[]) => {
    resultGeneration.current++;
    const next = { ...entriesRef.current };
    for (const id of studyIds) delete next[id];
    entriesRef.current = next;
    setEntries(next);
  };
  useEffect(() => {
    latest.current = { project, adapter };
  }, [project, adapter]);
  const update = useCallback((id: string, entry: CFDJobEntry) => {
    // The synchronous ref is the submission lock; React rendering is not a lock.
    const previous = entriesRef.current[id];
    const continuesCheckedMesh = (entry.job?.operation ?? entry.operation) === "run"
      && previous?.input === entry.input && previous.meshChecked;
    const meshChecked = !!(entry.meshChecked || jobHasCheckedMesh(entry.job) || continuesCheckedMesh);
    const next = { ...entriesRef.current, [id]: { ...entry, meshChecked } };
    entriesRef.current = next;
    setEntries(next);
  }, []);
  const validated = useCallback((id: string, input: string) => {
    const entry = entriesRef.current[id];
    // Fresh geometry checks supersede geometry failures. A changed setup also
    // supersedes definite worker validation rejections; submission still runs
    // the full worker preflight. Never clear accepted/uncertain dispatches.
    if (entry?.error && (entry.error.startsWith("Preflight blocked this submission.")
        || entry.validationRejected && entry.input !== input)
        && !entry.dispatched && !entry.submitting && !entry.job)
      update(id, {...entry, input, error: undefined, validationRejected: undefined});
  }, [update]);
  const cancel = async (id: string) => {
    const entry = entriesRef.current[id], worker = latest.current.adapter;
    if (!entry?.job || terminalJob(entry.job) || entry.cancelling || entry.cancelRequested || !worker?.cancel) return;
    const job = entry.job;
    update(id, {...entry, cancelling: true, error: undefined});
    try {
      const stopped = checkedWorkerJob(await worker.cancel(job, AbortSignal.any([submitAbort.current.signal, AbortSignal.timeout(25000)])), job);
      const live = entriesRef.current[id];
      if (live?.job?.id === job.id) update(id, {...live, job: stopped, cancelling: false, cancelRequested: !terminalJob(stopped)});
    } catch (cause) {
      const live = entriesRef.current[id];
      if (live?.job?.id === job.id) update(id, {...live, cancelling: false, error: cause instanceof Error ? cause.message : "Could not stop this simulation. Retry Cancel."});
    }
  };
  const clean = async (id: string) => {
    const entry = entriesRef.current[id], worker = latest.current.adapter;
    if (entry?.submitting || entry?.dispatched || entry?.cleaning || entry?.job && !terminalJob(entry.job))
      throw new Error("Cancel this simulation and wait for it to stop before cleaning it.");
    if (!worker?.capabilities.connected || !worker.clearResults)
      throw new Error("Connect the CFD worker to clean all saved mesh and simulation data.");
    update(id, {...entry, input: entry?.input ?? "", cleaning: true, error: undefined});
    resultGeneration.current++;
    try {
      await worker.clearResults(project.projectId, [id], AbortSignal.any([submitAbort.current.signal, AbortSignal.timeout(60000)]));
      for (const record of readPendingCFD(worker.namespace, project.projectId)) if (record.request.studyId === id)
        removePendingCFD(worker.namespace, project.projectId, id, record.request.submissionId);
      unresolved.current.delete(id);
      forgetResults([id]);
    } catch (cause) {
      if (entriesRef.current[id]?.cleaning) update(id, {...entriesRef.current[id], cleaning: false});
      throw cause;
    }
  };
  const projectId = useRef(project.projectId);
  const namespace = useRef(adapter?.namespace);
  const restorePending = useCallback(() => {
    for (const record of readPendingCFD(adapter?.namespace, project.projectId)) {
      const {request, input} = record;
      if (entriesRef.current[request.studyId]?.job || unresolved.current.has(request.studyId)) continue;
      unresolved.current.set(request.studyId, request);
      update(request.studyId, {input, submissionId:request.submissionId, operation:request.operation, dispatched:true,
        error:"A previous submission needs recovery. Retry the original operation to check its accepted job; no new job ID will be created."});
    }
  }, [adapter?.namespace, project.projectId, update]);
  useEffect(() => {
    const controller = new AbortController();
    submitAbort.current = controller;
    const submitting = pending.current;
    if (projectId.current !== project.projectId || namespace.current !== adapter?.namespace) {
      projectId.current = project.projectId;
      namespace.current = adapter?.namespace;
      entriesRef.current = {};
      unresolved.current.clear();
      setEntries({});
    } else {
      for (const [id, entry] of Object.entries(entriesRef.current)) {
        if (entry.submitting)
          update(id, {
            ...entry,
            submitting: false,
            error:
              "Connection changed before submission completed. Retry to check or resume this request.",
          });
      }
    }
    try { restorePending(); } catch (error) {
      for (const study of latest.current.project.cfdScenarios ?? [])
        update(study.id, {...entriesRef.current[study.id], input:entriesRef.current[study.id]?.input ?? "",
          error:error instanceof Error ? error.message : "Submission recovery unavailable."});
    }
    return () => {
      controller.abort();
      submitting.clear();
    };
  }, [project.projectId, adapter, update, restorePending]);
  useEffect(() => {
    if (!adapter?.list || !adapter.capabilities.connected) return;
    const controller = new AbortController();
    const generation = resultGeneration.current;
    void adapter.list(project.projectId, controller.signal).then(async jobs => {
      const recovered = new Set<string>();
      const checkedMeshes = new Set(jobs.filter(jobHasCheckedMesh).map(job => `${job.studyId}:${job.clientRevision}`));
      for (const job of jobs) {
        if (controller.signal.aborted || recovered.has(job.studyId)) continue;
        recovered.add(job.studyId);
        const sourceProject = latest.current.project;
        const study = sourceProject.cfdScenarios?.find(s => s.id === job.studyId);
        if (!study) continue;
        const revision = await workerClientRevision(sourceProject, study);
        if (controller.signal.aborted || generation !== resultGeneration.current || entriesRef.current[study.id] || pending.current.has(study.id)) continue;
        update(study.id, {job: checkedWorkerJob(job, {studyId: study.id, clientRevision: job.clientRevision}),
          meshChecked: checkedMeshes.has(`${job.studyId}:${job.clientRevision}`),
          input: revision === job.clientRevision ? workerInput(sourceProject, study) : `recovered-older:${job.clientRevision}`});
      }
    }).catch(() => { /* Existing submissions/status remain recoverable on a later connection. */ });
    return () => controller.abort();
  }, [adapter, project.projectId, update]);
  const submit = async (operation: CFDOperation, studies: CFDScenario[]) => {
    if (!adapter?.capabilities.connected)
      return;
    try { restorePending(); } catch (error) {
      for (const study of studies) update(study.id, {...entriesRef.current[study.id], input:entriesRef.current[study.id]?.input ?? "",
        error:error instanceof Error ? error.message : "Submission recovery unavailable."});
      return;
    }
    const controller = submitAbort.current;
    // Reserve the whole batch before awaiting preflight: rapid clicks cannot queue duplicates.
    const queue: {
      study: CFDScenario;
      input: string;
      submissionId: string;
      recovery?: CFDSubmission;
    }[] = [];
    for (const study of studies) {
      if (
        controller.signal.aborted ||
        study.archived ||
        pending.current.has(study.id)
      )
        continue;
      const existing = entriesRef.current[study.id];
      if (existing?.cleaning) continue;
      if (existing?.job && !terminalJob(existing.job)) continue;
      const recovery = unresolved.current.get(study.id);
      if (recovery && recovery.operation !== operation) {
        update(study.id, {
          ...existing!,
          error: `Recover the previous ${recovery.operation} submission before starting ${operation}.`,
        });
        continue;
      }
      if (!recovery && !adapter.capabilities[operation]) continue;
      pending.current.set(study.id, controller);
      const input = recovery ? existing!.input : workerInput(project, study);
      const submissionId =
        recovery?.submissionId ??
        (existing?.input === input &&
        existing.operation === operation &&
        existing.submissionId &&
        !existing.job
          ? existing.submissionId
          : crypto.randomUUID());
      update(study.id, {
        input,
        operation,
        submissionId,
        submitting: true,
        dispatched: !!recovery,
      });
      queue.push({
        study: structuredClone(study),
        input,
        submissionId,
        recovery,
      });
    }
    // Sequential preparation bounds resource use; worker jobs can run independently.
    let limitReached = false;
    for (const { study, input, submissionId, recovery } of queue) {
      if (controller.signal.aborted) return;
      try {
        const request =
          recovery ??
          (await prepareWorkerSubmission(
            apiUrl,
            project,
            study,
            operation,
            controller.signal,
            submissionId,
            adapter,
          ));
        const live = latest.current.project.cfdScenarios?.find(
          (s) => s.id === study.id,
        );
        if (controller.signal.aborted) return;
        if (
          !recovery &&
          (!live ||
            live.archived ||
            workerInput(latest.current.project, live) !== input)
        )
          throw new CFDValidationError(
            "Setup changed before submission. Select the updated study and submit again.",
          );
        // Persist BEFORE sending: access checks can unmount the entire workspace
        // during an outage, and a reload must not create a second paid job.
        savePendingCFD(adapter.namespace, project.projectId, {input, request});
        unresolved.current.set(study.id, request);
        update(study.id, {
          input,
          operation,
          submissionId,
          submitting: true,
          dispatched: true,
        });
        const job = checkedWorkerJob(
          await adapter.submit(structuredClone(request), controller.signal),
          { studyId: study.id, clientRevision: request.clientRevision },
        );
        if (!controller.signal.aborted) {
          unresolved.current.delete(study.id);
          removePendingCFD(adapter.namespace, project.projectId, study.id, submissionId);
          update(study.id, { input, operation, submissionId, job });
        }
      } catch (error) {
        // Validation and quota/queue rejections never enqueue a job. Neither
        // should leave a permanent "unknown submission" recovery journal.
        // A proxy timeout (503), however, can still hide an accepted job.
        const rejected = error instanceof CFDValidationError || error instanceof CFDWorkerError && [401, 403, 422, 429].includes(error.status);
        if (error instanceof CFDWorkerError && error.status === 429 && error.message.startsWith("Weekly allowance used:")) {
          limitReached = true;
        }
        if (rejected) {
          if (unresolved.current.get(study.id)?.submissionId === submissionId) unresolved.current.delete(study.id);
          removePendingCFD(adapter.namespace, project.projectId, study.id, submissionId);
        }
        if (!controller.signal.aborted)
          update(study.id, {
            input,
            submissionId: rejected ? undefined : submissionId,
            operation,
            dispatched: unresolved.current.has(study.id),
            validationRejected: error instanceof CFDValidationError || error instanceof CFDWorkerError && error.status === 422,
            error:
              error instanceof Error
                ? error.message
                : "Worker submission failed.",
          });
      } finally {
        if (pending.current.get(study.id) === controller)
          pending.current.delete(study.id);
      }
    }
    return limitReached;
  };
  // One bounded polling loop, not one interval per study. Failures retain the job ID for retry.
  useEffect(() => {
    if (!adapter?.capabilities.connected) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      for (const [id, entry] of Object.entries(entriesRef.current)) {
        if (!entry.job || terminalJob(entry.job) || controller.signal.aborted)
          continue;
        try {
          const job = checkedWorkerJob(
            await adapter.status(entry.job.id, controller.signal),
            entry.job,
          );
          if (!controller.signal.aborted && entriesRef.current[id]?.job?.id === entry.job.id && !entriesRef.current[id]?.cleaning)
            update(id, { ...entriesRef.current[id], job, error: undefined });
        } catch (error) {
          if (!controller.signal.aborted && entriesRef.current[id]?.job?.id === entry.job.id && !entriesRef.current[id]?.cleaning)
            update(id, {
              ...entriesRef.current[id],
              error:
                error instanceof Error
                  ? error.message
                  : "Worker status unavailable.",
            });
        }
      }
      if (!controller.signal.aborted)
        timer = setTimeout(() => void poll(), 2000);
    };
    timer = setTimeout(() => void poll(), 1000);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [adapter, project.projectId, update]);
  return { entries, submit, forgetResults, validated, cancel, clean };
}
