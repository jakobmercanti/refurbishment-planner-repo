"""Paid-account, authenticated and quota-bounded single-runner CFD service."""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import sqlite3
import threading
import time
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Annotated
from uuid import UUID, uuid4

from fastapi import Depends, FastAPI, Header, HTTPException, Query
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import Field
from starlette.requests import Request

from backend.app.cfd_mesh_inspection import MeshSectionRequest, inspection, inspection_response
from backend.app.cfd_slice_service import SliceRequest, inventory, remove_result_files, slice_data
from backend.app.commercial_entitlements import (
    CLIMOPTIX_WEEKLY_SIMULATIONS,
    can_use_climoptix,
    climoptix_weekly_limit,
)
from backend.app.openfoam_case import LIMITS, Submission, validate_submission
from backend.app.openfoam_runtime import JobCancelled, execute, runtime_available
from backend.app.openfoam_telemetry import telemetry
from backend.app.supabase_rest import InvalidAccessToken, SupabaseREST, SupabaseUnavailable, VerifiedUser
from geometry.climoptix_models import Contract, Id

TERMINAL = ("Completed", "Failed", "Cancelled", "Stale")
ACTIVE_SQL = "('Queued','Meshing','MeshCheck','Running','Postprocess')"
MAX_BODY = 4 * 1024**2
logger = logging.getLogger(__name__)


class ClearResultsRequest(Contract):
    projectId: UUID
    studyIds: list[Id] = Field(min_length=1, max_length=100)


def finite_json_number(value: str) -> float:
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("Non-finite JSON number")
    return number


class Store:
    def __init__(self, root: Path):
        self.root = root.resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        with self.connect() as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS jobs (
                    id TEXT PRIMARY KEY, owner TEXT NOT NULL, submission TEXT NOT NULL,
                    digest TEXT NOT NULL, payload TEXT NOT NULL, project TEXT NOT NULL,
                    study TEXT NOT NULL, revision TEXT NOT NULL, phase TEXT NOT NULL,
                    message TEXT NOT NULL DEFAULT '', cancelled INTEGER NOT NULL DEFAULT 0,
                    created REAL NOT NULL, updated REAL NOT NULL, expires REAL NOT NULL,
                    UNIQUE(owner,submission)
                );
                CREATE INDEX IF NOT EXISTS jobs_owner ON jobs(owner,created);
                CREATE TABLE IF NOT EXISTS simulation_completions (
                    job TEXT PRIMARY KEY, owner TEXT NOT NULL, completed REAL NOT NULL
                );
                CREATE INDEX IF NOT EXISTS completions_owner ON simulation_completions(owner);
                INSERT OR IGNORE INTO simulation_completions
                    SELECT id, owner, updated FROM jobs
                    WHERE phase='Completed' AND json_valid(payload)
                    AND json_extract(payload, '$.operation')='run';
            """)

    def connect(self):
        db = sqlite3.connect(self.root / "jobs.sqlite3", timeout=10)
        db.row_factory = sqlite3.Row
        return db

    def get(self, owner: str, job_id: str):
        with self.connect() as db:
            row = db.execute("SELECT * FROM jobs WHERE owner=? AND id=?", (owner, job_id)).fetchone()
        if row is None:
            raise HTTPException(404, "Job not found or expired.")
        return row

    def path(self, job_id: str) -> Path:
        return self.root / str(UUID(job_id))

    def checked_mesh_case(self, owner: str, request: Submission) -> Path | None:
        if request.operation != "run":
            return None
        with self.connect() as db:
            rows = db.execute(
                """SELECT id FROM jobs
                   WHERE owner=? AND project=? AND study=? AND revision=?
                     AND phase='Completed' AND expires>? AND json_valid(payload)
                     AND json_extract(payload, '$.sourceHash')=?
                     AND json_extract(payload, '$.configurationHash')=?
                   ORDER BY created DESC LIMIT 20""",
                (owner, request.project["projectId"], request.studyId, request.clientRevision,
                 time.time(), request.sourceHash, request.configurationHash),
            ).fetchall()
        for row in rows:
            case = self.path(row["id"])
            if (case / "result.json").is_file() and all(
                (case / "constant/polyMesh" / name).is_file()
                for name in ("points", "faces", "owner", "neighbour", "boundary")
            ):
                return case
        return None

    @staticmethod
    def weekly_quota(db, owner: str, weekly_limit: int | None) -> dict:
        now = datetime.now(UTC)
        start = (now - timedelta(days=now.weekday())).replace(hour=0, minute=0, second=0, microsecond=0)
        end = start + timedelta(days=7)
        completed = db.execute(
            "SELECT count(*) FROM simulation_completions WHERE owner=? AND completed>=? AND completed<?",
            (owner, start.timestamp(), end.timestamp()),
        ).fetchone()[0]
        return {"tier": "unlimited" if weekly_limit is None else "paid" if weekly_limit else "free",
                "period": "week", "limit": weekly_limit, "completed": completed,
                "remaining": None if weekly_limit is None else max(0, weekly_limit - completed),
                "resetsAt": end.isoformat()}

    def quota(self, owner: str, weekly_limit: int | None = CLIMOPTIX_WEEKLY_SIMULATIONS) -> dict:
        with self.connect() as db:
            return self.weekly_quota(db, owner, weekly_limit)

    def submit(self, owner: str, request: Submission, *, max_cpu: int | None = None,
               weekly_limit: int | None = CLIMOPTIX_WEEKLY_SIMULATIONS):
        payload = request.model_dump_json()
        digest = hashlib.sha256(
            json.dumps(json.loads(payload), sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute(
                "SELECT * FROM jobs WHERE owner=? AND submission=?", (owner, str(request.submissionId))
            ).fetchone()
            if existing:
                if existing["digest"] != digest:
                    raise HTTPException(409, "This submission ID already belongs to different immutable input.")
                return existing
            # Admission and completion accounting share SQLite's write lock.
            # One active job per owner reserves the final remaining completion.
            quota = self.weekly_quota(db, owner, weekly_limit)
            if weekly_limit == 0:
                raise HTTPException(403, "Climoptix requires an active paid plan. Choose a plan to run simulations.")
            if request.operation == "run" and quota["remaining"] == 0:
                raise HTTPException(429, "Weekly allowance used: 10 completed simulations. Resets Monday 00:00 UTC. "
                                    "Choose Climoptix Unlimited for unlimited simulations; price on request.")
            if db.execute(f"SELECT count(*) FROM jobs WHERE owner=? AND phase IN {ACTIVE_SQL}", (owner,)).fetchone()[0]:
                raise HTTPException(409, "This account already has an active job. Wait or cancel it first.")
            if db.execute(f"SELECT count(*) FROM jobs WHERE phase IN {ACTIVE_SQL}").fetchone()[0] >= 4:
                raise HTTPException(429, "The bounded worker queue is full.")
            if sum(p.stat().st_size for p in self.root.rglob("*") if p.is_file()) > 3 * 1000**3:
                raise HTTPException(507, "Worker storage is full. Wait for automatic retention cleanup.")
            # Recheck AFTER idempotent lookup so a retry returns its accepted job.
            validate_submission(request, max_cpu=max_cpu)
            job_id, now = str(uuid4()), time.time()
            db.execute(
                "INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?,?,?,0,?,?,?)",
                (
                    job_id,
                    owner,
                    str(request.submissionId),
                    digest,
                    payload,
                    request.project["projectId"],
                    request.studyId,
                    request.clientRevision,
                    "Queued",
                    "Waiting for the single worker",
                    now,
                    now,
                    now + request.scenario.resources.retentionDays * 86400,
                ),
            )
        return self.get(owner, job_id)

    def update(self, job_id: str, phase: str, message: str):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT owner, payload, expires, cancelled, phase FROM jobs WHERE id=?",
                             (job_id,)).fetchone()
            if not row or not row["payload"] or row["expires"] == 0 or row["phase"] in TERMINAL:
                return
            if row["cancelled"]:
                phase, message = "Cancelled", "Cancelled before final acceptance."
            if phase == "Completed" and json.loads(row["payload"])["operation"] == "run":
                # Durable and exactly once, even after cleanup, retries or restart.
                db.execute("INSERT OR IGNORE INTO simulation_completions VALUES (?,?,?)",
                           (job_id, row["owner"], time.time()))
            db.execute(
                "UPDATE jobs SET phase=?, message=?, updated=? WHERE id=?", (phase, message[:2000], time.time(), job_id)
            )

    def cancel(self, owner: str, job_id: str):
        # Cancellation and completion share the ledger transaction: whichever
        # wins is final, so an acknowledged cancellation can never be charged.
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT phase FROM jobs WHERE owner=? AND id=?", (owner, job_id)).fetchone()
            if row is None:
                raise HTTPException(404, "Job not found or expired.")
            if row["phase"] not in TERMINAL:
                db.execute("UPDATE jobs SET cancelled=1 WHERE id=? AND owner=?", (job_id, owner))
                if row["phase"] == "Queued":
                    db.execute("UPDATE jobs SET phase='Cancelled', message='Cancelled before execution.', updated=? "
                               "WHERE id=? AND owner=?", (time.time(), job_id, owner))
        return self.get(owner, job_id)

    def cancelled(self, job_id: str) -> bool:
        with self.connect() as db:
            row = db.execute("SELECT cancelled FROM jobs WHERE id=?", (job_id,)).fetchone()
            return not row or bool(row[0])

    def recover(self):
        with self.connect() as db:
            db.execute(
                "UPDATE jobs SET phase='Failed', message='Worker restarted; incomplete execution was not resumed.', "
                "updated=? WHERE phase NOT IN ('Queued','Completed','Failed','Cancelled','Stale')",
                (time.time(),),
            )

    def clear_results(self, owner: str, request: ClearResultsRequest) -> None:
        studies = list(set(request.studyIds))
        matches = "owner=? AND project=? AND study IN (" + ",".join("?" for _ in studies) + ")"
        scope = [owner, str(request.projectId), *studies]
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute(f"SELECT 1 FROM jobs WHERE {matches} AND phase IN {ACTIVE_SQL} LIMIT 1", scope).fetchone():
                raise HTTPException(
                    409, "Wait for active jobs in the affected simulations to finish before deleting results.")
            db.execute(f"UPDATE jobs SET expires=0 WHERE {matches} AND expires<>0", scope)
        self.cleanup()
        with self.connect() as db:
            pending = db.execute(f"SELECT 1 FROM jobs WHERE {matches} AND expires=0 AND payload<>'' LIMIT 1", scope)
            if pending.fetchone():
                raise HTTPException(
                    503, "Results were hidden, but file deletion is still pending. Retry to finish clearing them.")

    def cleanup(self):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            expired = db.execute(
                "SELECT id, expires FROM jobs WHERE expires<? AND payload<>'' "
                "AND phase IN ('Completed','Failed','Cancelled','Stale')",
                (time.time(),),
            ).fetchall()
            for row in expired:
                try:
                    remove_result_files(self.path(row["id"]))
                except OSError:
                    logger.exception("Could not remove CFD files for %s", row["id"])
                    continue
                # Keep a small idempotency tombstone; a late retry must never
                # charge for a second execution after its artifacts expire.
                db.execute(
                    "UPDATE jobs SET payload='', phase='Stale', "
                    "message=? WHERE id=?",
                    ("Results deleted; this submission will not run again." if row["expires"] == 0
                     else "Artifacts expired; this submission will not run again.", row["id"]),
                )


def public_job(row, root: Path | None = None) -> dict:
    from backend.app.openfoam_progress import phase_progress
    return {
        "id": row["id"],
        "studyId": row["study"],
        "clientRevision": row["revision"],
        "phase": row["phase"],
        "projectId": row["project"],
        "createdAt": row["created"],
        "name": json.loads(row["payload"])["scenario"]["name"] if row["payload"] else row["study"],
        **phase_progress(root, row["phase"], row["message"], row["payload"]),
        "message": row["message"],
    }


def authenticate(authorization: str | None = Header(default=None)) -> VerifiedUser:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "Sign in to use the CFD worker.")
    try:
        user = SupabaseREST().verify_user(authorization[7:], require_confirmed_email=True)
    except InvalidAccessToken:
        raise HTTPException(401, "Sign in again to continue.") from None
    except PermissionError:
        raise HTTPException(403, "Verify your account email first.") from None
    except SupabaseUnavailable:
        raise HTTPException(503, "Account verification is unavailable.") from None
    if not user.email_confirmed or not user.email:
        raise HTTPException(403, "Verify your account email before using Climoptix.")
    return user


WorkerUser = Annotated[VerifiedUser, Depends(authenticate)]


def account_plan(user: WorkerUser, authorization: str | None = Header(default=None)) -> dict:
    if not user.email_confirmed or not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(403, "Sign in with a verified account to use Climoptix.")
    try:
        result = SupabaseREST().user_rpc(authorization[7:], "climoptix_entitlement")
    except (SupabaseUnavailable, InvalidAccessToken):
        raise HTTPException(503, "Paid plan access could not be verified. Retry when services recover.") from None
    if (not isinstance(result, dict) or not isinstance(result.get("plan"), str)
            or not isinstance(result.get("status"), str)):
        raise HTTPException(503, "Paid plan access could not be verified.")
    return result


WorkerPlan = Annotated[dict, Depends(account_plan)]


def create_app(root: Path | None = None, *, start_runner: bool = True) -> FastAPI:
    store = Store(root or Path(os.environ.get("CFD_DATA_ROOT", "/data/cfd")))
    stop = threading.Event()
    state = {"ready": False, "reason": "OpenFOAM runtime acceptance is pending.", "processors": 1}

    def run_queue():
        try:
            store.recover()
            if not runtime_available():
                raise ValueError("The pinned OpenCFD v2312 runtime is unavailable.")
            from backend.app.openfoam_smoke import acceptance

            profile = acceptance(store.root / "acceptance", stop.is_set)
            processors = profile["processors"]
            state.update(
                ready=True,
                processors=processors,
                reason=(
                    f"OpenCFD v2312: steady isothermal SIMPLE; one job, up to {processors} processor(s), "
                    "1,000,000 cells, 4 GB RAM and 15 minutes."
                    + (" Two-processor MPI is unavailable on this deployment; serial execution is validated."
                       if processors < 2 else "")
                ),
            )
            while not stop.is_set():
                store.cleanup()
                with store.connect() as db:
                    row = db.execute("SELECT * FROM jobs WHERE phase='Queued' ORDER BY created LIMIT 1").fetchone()
                if not row:
                    stop.wait(1)
                    continue
                job_id = row["id"]
                if store.cancelled(job_id):
                    store.update(job_id, "Cancelled", "Cancelled before execution.")
                    continue
                try:
                    submission = Submission.model_validate_json(row["payload"])
                    report = validate_submission(submission, max_cpu=processors)
                    result = execute(
                        store.path(job_id),
                        submission,
                        report,
                        lambda phase, message, jid=job_id: store.update(jid, phase, message),
                        lambda jid=job_id: stop.is_set() or store.cancelled(jid),
                        store.checked_mesh_case(row["owner"], submission),
                    )
                    if store.cancelled(job_id) or stop.is_set():
                        raise JobCancelled("Cancelled before final acceptance.")
                    message = (
                        "Checked mesh completed." if submission.operation == "mesh"
                        else "Solve converged and conservation checks passed." if result["accepted"]
                        else "Steady convergence target not reached. Review the "
                        + submission.scenario.physics.turbulence + " flow model in Monitor."
                        if not result.get("convergence", {}).get("converged")
                        else "Flow-balance target not reached. See Monitor for the measured fluxes."
                    )
                    if result["accepted"] and result.get("mesh", {}).get("warnings"):
                        message += " Mesh shape warnings are available in Monitor."
                    store.update(
                        job_id,
                        "Completed" if result["accepted"] else "Failed",
                        message,
                    )
                except JobCancelled as error:
                    store.update(job_id, "Cancelled", str(error))
                except Exception as error:
                    logger.exception("CFD job %s failed", job_id)
                    store.update(job_id, "Failed", str(error)[:2000])
        except Exception:
            logger.exception("OpenFOAM acceptance/runner failed")
            store.recover()
            state.update(
                ready=False,
                reason="Worker runtime acceptance failed. Execution is disabled; administrator action required.",
            )

    @asynccontextmanager
    async def lifespan(app):
        # Volume-backed flock prevents two processes from running the same queue.
        lock = None
        if start_runner:
            import fcntl

            lock = (store.root / "runner.lock").open("w")
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            thread = threading.Thread(target=run_queue, daemon=True, name="openfoam-single-runner")
            thread.start()
        yield
        stop.set()
        if start_runner:
            thread.join(timeout=10)
            lock.close()

    app = FastAPI(title="Climoptix OpenFOAM worker", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    app.state.store, app.state.worker = store, state

    @app.middleware("http")
    async def bounded_json(request: Request, call_next):
        if request.method == "POST":
            if request.headers.get("content-type", "").split(";")[0] != "application/json":
                return JSONResponse({"detail": "JSON required."}, status_code=415)
            data = bytearray()
            async for chunk in request.stream():
                data.extend(chunk)
                if len(data) > MAX_BODY:
                    return JSONResponse({"detail": "Request exceeds 4 MB."}, status_code=413)
            try:
                parsed = json.loads(data or b"{}", parse_float=finite_json_number, parse_constant=finite_json_number)
                stack = [(parsed, 0)]
                nodes = 0
                while stack:
                    value, depth = stack.pop()
                    nodes += 1
                    if depth > 50 or nodes > 200000 or len(stack) > 200000:
                        raise ValueError("JSON nesting/node bound exceeded")
                    children = value.values() if isinstance(value, dict) else value if isinstance(value, list) else ()
                    stack.extend((child, depth + 1) for child in children)
            except (ValueError, UnicodeDecodeError, RecursionError):
                return JSONResponse({"detail": "Finite JSON required."}, status_code=422)
            request._body = bytes(data or b"{}")
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    @app.get("/health")
    def health():
        # Public policy only: never expose a user's usage, identity or jobs.
        # A ready old private-preview image must not look like a public release.
        return JSONResponse({
            "status": "ok", "release": "climoptix-paid-weekly-1",
            "meshCheckPolicy": "native-quality-v2",
            "solverPolicy": "steady-bounded-rans-v1",
            "executionReady": state["ready"], "access": "paid-accounts",
            "validatedProcessors": state["processors"] if state["ready"] else 0,
            "paidTier": {
                "period": "week", "completedSimulationLimit": CLIMOPTIX_WEEKLY_SIMULATIONS,
                "maxCells": LIMITS["maxCells"], "maxProcessors": LIMITS["cpu"], "maxMemoryGb": LIMITS["memoryGb"],
            },
        }, status_code=200 if state["ready"] else 503)

    prefix = "/climoptix/worker"

    @app.get(prefix + "/capabilities")
    def capabilities(user: WorkerUser, plan: WorkerPlan):
        from backend.app.climoptix_adjoint import CAPABILITY

        allowed = can_use_climoptix(plan["plan"], plan["status"])
        quota = store.quota(str(user.id), climoptix_weekly_limit(plan["plan"], plan["status"]))
        can_submit = allowed and quota["remaining"] != 0
        reason = ("Climoptix requires an active paid plan. Paid plans include 10 simulations per week, "
                  "up to 1,000,000 cells each. Climoptix Unlimited has pricing on request.") if not allowed else (
            state["reason"] if can_submit else
            "Weekly allowance used: 10 completed simulations. Resets Monday 00:00 UTC. "
            "Climoptix Unlimited is available with pricing on request.")
        return {
            "connected": True,
            "planAccess": allowed,
            "mesh": state["ready"] and allowed,
            "run": state["ready"] and can_submit,
            "reason": reason,
            "namespace": str(user.id),
            "limits": {**LIMITS, "cpu": state["processors"]},
            "simulationQuota": quota,
            "clearResults": True,
            "rotatedGrid": True,
            "optimisation": CAPABILITY,
        }

    @app.post(prefix + "/jobs")
    def submit(body: Submission, user: WorkerUser, plan: WorkerPlan):
        if not state["ready"]:
            raise HTTPException(503, state["reason"])
        try:
            row = store.submit(str(user.id), body, max_cpu=state["processors"],
                               weekly_limit=climoptix_weekly_limit(plan["plan"], plan["status"]))
            return public_job(row, store.path(row["id"]))
        except ValueError as error:
            raise HTTPException(422, str(error)[:2000]) from None

    @app.get(prefix + "/jobs")
    def jobs(projectId: UUID, user: WorkerUser):
        with store.connect() as db:
            rows = db.execute(
                "SELECT * FROM jobs WHERE owner=? AND project=? AND expires<>0 ORDER BY created DESC LIMIT 100",
                (str(user.id), str(projectId)),
            ).fetchall()
        return [public_job(row, store.path(row["id"])) for row in rows]

    @app.post(prefix + "/results/clear")
    def clear_results(body: ClearResultsRequest, user: WorkerUser):
        store.clear_results(str(user.id), body)
        return {"cleared": True}

    @app.get(prefix + "/jobs/{job_id}")
    def status(job_id: UUID, user: WorkerUser):
        return public_job(store.get(str(user.id), str(job_id)), store.path(str(job_id)))

    @app.post(prefix + "/jobs/{job_id}/cancel")
    def cancel(job_id: UUID, user: WorkerUser):
        return public_job(store.cancel(str(user.id), str(job_id)), store.path(str(job_id)))

    @app.get(prefix + "/jobs/{job_id}/logs")
    def logs(job_id: UUID, user: WorkerUser, cursor: int = Query(default=0, ge=0, le=8 * 1024**2),
             download: bool = Query(default=False)):
        row = store.get(str(user.id), str(job_id))
        if row["expires"] == 0:
            raise HTTPException(404, "Results were deleted.")
        path = store.path(str(job_id)) / "solver.log"
        if download:
            if not path.is_file():
                raise HTTPException(404, "No native solver log is available yet.")
            with path.open("rb") as stream:
                complete_log = stream.read(8 * 1024**2 + 1)
            if len(complete_log) > 8 * 1024**2:
                raise HTTPException(413, "Native log exceeds its 8 MB download bound.")
            return Response(content=complete_log, media_type="text/plain",
                            headers={"Content-Disposition": f'attachment; filename="{job_id}.log"'})
        size = min(path.stat().st_size, 8 * 1024**2) if path.exists() else 0
        if cursor > size:
            raise HTTPException(409, "Log cursor is no longer valid.")
        data = b""
        if size:
            with path.open("rb") as stream:
                stream.seek(cursor)
                data = stream.read(min(128 * 1024, size - cursor))
        return {
            **public_job(row, store.path(str(job_id))),
            "cursor": cursor,
            "nextCursor": cursor + len(data),
            "text": data.decode("utf-8", errors="replace"),
            "telemetry": telemetry(store.path(str(job_id))),
        }

    @app.get(prefix + "/jobs/{job_id}/result")
    def result(job_id: UUID, user: WorkerUser):
        row = store.get(str(user.id), str(job_id))
        path = store.path(str(job_id)) / "result.json"
        if row["expires"] == 0 or row["phase"] not in TERMINAL or not path.is_file():
            raise HTTPException(409, "No finalized result manifest is available.")
        manifest = json.loads(path.read_text())
        for artifact in manifest.get("artifacts", []):
            artifact.pop("path", None)
        return {**manifest, "jobId": str(job_id), "expiresAt": row["expires"]}

    @app.get(prefix + "/jobs/{job_id}/slices")
    def slices(job_id: UUID, projectId: UUID, user: WorkerUser):
        row = store.get(str(user.id), str(job_id))
        if row["project"] != str(projectId):
            raise HTTPException(404, "Run not found in this project.")
        try:
            return inventory(store.path(str(job_id)), row)
        except (ValueError, OSError, KeyError) as error:
            raise HTTPException(422, f"Cannot read retained slice inventory: {str(error)[:500]}") from None

    @app.post(prefix + "/slice-data")
    def sample_slices(body: SliceRequest, user: WorkerUser):
        return slice_data(store, str(user.id), body)

    @app.get(prefix + "/jobs/{job_id}/mesh")
    def mesh_metadata(job_id: UUID, projectId: UUID, user: WorkerUser):
        return inspection(store, str(user.id), str(job_id), str(projectId), metadata_only=True)

    @app.get(prefix + "/jobs/{job_id}/mesh-geometry")
    async def mesh_geometry(
        job_id: UUID, projectId: UUID, meshId: str, user: WorkerUser, request: Request, source: bool = False
    ):
        data = await inspection_response(request, lambda cancelled:
            inspection(store, str(user.id), str(job_id), str(projectId),
                       mesh_id=meshId, section_source=source, cancelled=cancelled))
        return Response(data, media_type="application/octet-stream", headers={"Cache-Control": "no-store"})

    @app.post(prefix + "/mesh-section")
    async def mesh_section(body: MeshSectionRequest, user: WorkerUser, request: Request, motion: bool = False):
        data = await inspection_response(request, lambda cancelled:
            inspection(store, str(user.id), str(body.jobId), str(body.projectId), mesh_id=body.meshId,
                       axis=body.axis, coordinate=body.coordinateMm, with_motion=motion, cancelled=cancelled))
        return Response(data, media_type="application/octet-stream", headers={"Cache-Control": "no-store"})

    @app.get(prefix + "/jobs/{job_id}/artifacts/{artifact_id}")
    def artifact(job_id: UUID, artifact_id: str, user: WorkerUser):
        row = store.get(str(user.id), str(job_id))
        root = store.path(str(job_id))
        if row["expires"] == 0 or row["phase"] not in TERMINAL or not (root / "result.json").is_file():
            raise HTTPException(404, "Artifact not found.")
        manifest = json.loads((root / "result.json").read_text())
        item = next((a for a in manifest.get("artifacts", []) if a["id"] == artifact_id), None)
        if not item:
            raise HTTPException(404, "Artifact not found.")
        path = (root / item["path"]).resolve()
        if (
            not path.is_relative_to(root)
            or path.is_symlink()
            or not path.is_file()
            or path.stat().st_size != item["size"]
        ):
            raise HTTPException(409, "Artifact integrity check failed.")
        if hashlib.sha256(path.read_bytes()).hexdigest() != item["sha256"]:
            raise HTTPException(409, "Artifact integrity check failed.")
        return FileResponse(
            path,
            filename=artifact_id + (".zip" if item["kind"] == "zip" else ".vtk"),
            media_type="application/zip" if item["kind"] == "zip" else "application/octet-stream",
        )

    return app


def factory():
    return create_app()
