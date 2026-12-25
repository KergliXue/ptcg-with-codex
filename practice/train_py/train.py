"""Multi-run, multi-deck interleaved PPO training on Windows.

Usage:
  .venv\\Scripts\\python.exe -m practice.train_py.train --plan training/python_configs/quick_validation.json

Design:
  * one shared CUDA PyTorch learner process owns optimisation/checkpoints;
  * N persistent Bun child processes run the authoritative JS simulator,
    policy sampling and replay recording in parallel;
  * every active run contributes game tasks to one worker pool. An iteration
    is synchronous per run (all its games share one frozen actor snapshot),
    while different runs, models and matchups progress concurrently and
    interleave on the pool. Finished batches immediately trigger a GPU PPO
    update for that run before it contributes its next iteration.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
from collections import deque
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import platform
import sys
import time
from typing import Any

import numpy as np
import torch

from .model import STATE_DIM, TorchPolicy, atomic_write_json, read_json, utc_now
from .rollout import RolloutPool
from .rng import seeded_random
from .runs import append_jsonl, pad, RunJob

MAX_RECENT_RETURNS = 20


@dataclass
class Batch:
    job: RunJob
    iteration: int
    started: float
    games: dict[int, dict[str, Any]] = field(default_factory=dict)

    @property
    def key(self) -> str:
        return f"{self.job.run_id}:it{pad(self.iteration)}"


@dataclass
class InFlight:
    worker: int
    batch: Batch
    game: dict[str, Any]


def _memory_gib() -> float | None:
    try:
        import ctypes
        from ctypes import wintypes

        class MEMORYSTATUSEX(ctypes.Structure):
            _fields_ = [("dwLength", wintypes.DWORD), ("dwMemoryLoad", wintypes.DWORD),
                        ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                        ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                        ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                        ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]

        status = MEMORYSTATUSEX()
        status.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            return round(status.ullTotalPhys / 2 ** 30, 1)
    except Exception:
        pass
    return None


def collect_hardware(pool: RolloutPool, device: torch.device) -> dict[str, Any]:
    info: dict[str, Any] = {
        "cpus": os.cpu_count(), "cpuModel": platform.processor() or platform.machine(),
        "platform": f"{platform.system()} {platform.release()}", "arch": platform.machine(),
        "totalMemGiB": _memory_gib(), "bun": pool.workers[0].last_health.get("bun"),
        "python": platform.python_version(), "torch": torch.__version__, "torchCuda": torch.version.cuda,
        "torchDevice": str(device), "cudaAvailable": torch.cuda.is_available(),
        "workerPoolProcesses": pool.size, "learnerProcesses": 1,
    }
    if torch.cuda.is_available():
        props = torch.cuda.get_device_properties(0)
        info.update({
            "gpu": props.name, "gpuCapability": f"{props.major}.{props.minor}",
            "gpuMemoryGiB": round(props.total_memory / 2 ** 30, 2),
        })
    return info


def make_game(job: RunJob, iteration: int, game_index: int) -> dict[str, Any]:
    cfg = job.cfg
    game_seed = f"{job.seed}:{job.run_id}:it{iteration}:g{game_index}"
    game_id = f"{job.run_id}__it{pad(iteration)}__g{pad(game_index, 2)}"
    if job.mode == "self-play":
        deck_ids = list(job.decks)
        learner_seat = None
    else:
        # Balance Dragapult between seat 1 and seat 2 across the iteration.
        if game_index % 2 == 0:
            deck_ids = [job.learner_deck, job.decks[1]]
            learner_seat = 1
        else:
            deck_ids = [job.decks[1], job.learner_deck]
            learner_seat = 2
    return {
        "gameIndex": game_index,
        "gameSeed": game_seed,
        "gameId": game_id,
        "deckIds": deck_ids,
        "decks": [f"{d:02d}" for d in deck_ids],
        "learnerSeat": learner_seat,
        "recordFile": str((job.paths["games"] / f"iter-{pad(iteration)}" / f"{game_id}.json").resolve()),
    }


def make_rollout_payload(batch: Batch, game: dict[str, Any]) -> dict[str, Any]:
    job, cfg = batch.job, batch.job.cfg
    return {
        "runId": job.run_id,
        "iteration": batch.iteration,
        "mode": job.mode,
        "opponent": job.opponent or "scripted",
        "games": [game],
        "cfg": {
            "maxSteps": cfg["maxSteps"], "gamma": cfg["gamma"],
            "rewardConfig": {"prizeWeight": cfg["prizeWeight"], "damageWeight": cfg["damageWeight"], "terminalWeight": cfg["terminalWeight"]},
            "opponentLabel": "规则脚本 · 马长" if job.mode == "asymmetric" else None,
        },
    }


def decode_game_samples(game: dict[str, Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for raw in game["samples"]:
        # Observation features are produced by JS as Float32Array, then used
        # as exact numbers in its double-precision policy. Preserve that.
        x = np.frombuffer(base64.b64decode(raw["x"]), dtype="<f4").astype(np.float64, copy=True)
        if x.shape != (STATE_DIM,):
            raise ValueError(f"worker returned x shape {x.shape}, expected ({STATE_DIM},)")
        feats = []
        for f in raw["features"]:
            feats.append({"indices": np.asarray(f["i"], dtype=np.int64), "values": np.asarray(f["v"], dtype=np.float64)})
        out.append({
            "x": x, "features": feats, "chosen": int(raw["chosen"]),
            "oldLogp": float(raw["oldLogp"]), "oldValue": float(raw["oldValue"]),
            "target": float(raw["target"]), "seat": int(raw["seat"]),
        })
    return out


class Coordinator:
    def __init__(self, plan: dict[str, Any], *, root: Path, workers: int | None, device_name: str):
        self.plan = plan
        self.root = Path(root).resolve()
        self.worker_count = int(workers if workers is not None else plan.get("workers", 8))
        self.device_name = device_name
        self.device = torch.device("cuda" if device_name == "auto" and torch.cuda.is_available() else ("cpu" if device_name == "auto" else device_name))
        if self.device.type == "cuda" and not torch.cuda.is_available():
            raise RuntimeError("CUDA requested but not available")
        if self.device.type == "cpu" and device_name == "auto" and torch.cuda.is_available():
            self.device = torch.device("cuda")
        self.pool: RolloutPool | None = None
        self.hardware: dict[str, Any] = {}
        self.jobs: dict[str, RunJob] = {}
        self._t0 = 0.0

    def log(self, text: str) -> None:
        elapsed = time.perf_counter() - self._t0 if self._t0 else 0.0
        print(f"[{elapsed:7.2f}s] {text}", flush=True)

    def _source_ready(self, init_from: str) -> bool:
        try:
            source_run, source_iter = RunJob._parse_source(init_from)
        except Exception:
            return False
        manifest_file = self.root / "runs" / source_run / "manifest.json"
        if not manifest_file.exists():
            return False
        try:
            manifest = read_json(manifest_file)
        except Exception:
            return False
        cp = self.root / "runs" / source_run / "checkpoints" / f"iter-{pad(source_iter)}.json"
        return bool(cp.exists() and int(manifest.get("reachedIteration", -1)) >= source_iter
                    and manifest.get("status") in ("completed", "running"))

    async def initialize_ready_jobs(self, pending: deque[dict[str, Any]]) -> None:
        assert self.pool is not None
        iconfig = {"device": self.device}
        for spec in list(pending):
            run_id = str(spec["runId"])
            if run_id in self.jobs:
                continue
            init_from = spec.get("initFrom")
            if not spec.get("resume") and init_from and not self._source_ready(init_from):
                continue
            job = RunJob(spec, self.root)
            if job.resume or job.init_from:
                job.initialize(self.root, hardware=self.hardware, iconfig=iconfig, env_version=self.pool.workers[0].last_health.get("envVersion", "unknown"))
                note = f"resume from iter-{pad(job.start_iteration - 1)}" if job.resume else f"warm-start from {job.init_from}"
            else:
                cfg = job.cfg
                init_seed = f"{job.seed}:{job.run_id}"
                data = await self.pool.create_model(init_seed, hidden=cfg["hidden"], hidden2=cfg["hidden2"], meta={
                    "runId": job.run_id, "label": job.label, "seed": job.seed, "iteration": 0, "phase": "initial",
                })
                job.apply_fresh_model(data, hardware=self.hardware, iconfig=iconfig, env_version=self.pool.workers[0].last_health.get("envVersion", "unknown"))
                note = "fresh random initialisation via JS RNG"
            self.jobs[run_id] = job
            pending.remove(spec)
            self.log(f"RUN {run_id}: {note}; decks={job.decks} mode={job.mode}; target {job.cfg['iterations']} iters; "
                     f"progress {job.total_games} games / {job.total_steps} steps" + (" [completed already]" if job.done else ""))

    def finalize_batch(self, batch: Batch) -> dict[str, Any]:
        job, cfg, iteration = batch.job, batch.job.cfg, batch.iteration
        assert job.policy is not None
        ordered = [batch.games[i] for i in range(cfg["gamesPerIter"])]
        all_samples: list[dict[str, Any]] = []
        steps = turns = 0
        seat1_wins = seat2_wins = draws = truncated = games_finished = 0
        learner_wins = opponent_wins = 0
        rejected = 0
        for g in ordered:
            rec = g["record"]
            steps += int(g["envSteps"])
            turns += int(rec["turns"])
            rejected += int(g.get("rejectedCount", 0))
            winner = rec.get("winnerSeat")
            if winner == 1:
                seat1_wins += 1
            elif winner == 2:
                seat2_wins += 1
            elif not rec["truncated"]:
                draws += 1
            if rec["truncated"]:
                truncated += 1
            else:
                games_finished += 1
            if job.mode == "asymmetric":
                if winner == g["learnerSeat"]:
                    learner_wins += 1
                elif winner in (1, 2):
                    opponent_wins += 1
            job.recent_return_1.append(float(g["finalReturn"]["1"]))
            job.recent_return_2.append(float(g["finalReturn"]["2"]))
            course = decode_game_samples(g)
            all_samples.extend(course)

        job.recent_return_1 = job.recent_return_1[-MAX_RECENT_RETURNS:]
        job.recent_return_2 = job.recent_return_2[-MAX_RECENT_RETURNS:]
        rollout_wall = time.perf_counter() - batch.started
        entropy_beta = cfg["entropyBeta"] + (cfg["entropyBetaEnd"] - cfg["entropyBeta"]) * (
            (iteration - 1) / (cfg["iterations"] - 1) if cfg["iterations"] > 1 else 0.0
        )
        update_started = time.perf_counter()
        stats = job.policy.ppo_update(
            all_samples, gamma=cfg["gamma"], epochs=cfg["epochs"], minibatch=cfg["minibatch"], lr=cfg["lr"],
            entropy_beta=entropy_beta, value_coef=cfg["valueCoef"], clip=cfg["clip"],
            shuffle_rng=seeded_random(f"shuffle:{job.seed}:{job.run_id}:it{iteration}"),
        )
        if self.device.type == "cuda":
            torch.cuda.synchronize(self.device)
        update_seconds = time.perf_counter() - update_started
        iteration_seconds = time.perf_counter() - batch.started

        job.total_games += cfg["gamesPerIter"]
        job.total_steps += steps
        total_seconds = job.total_seconds_base + (time.perf_counter() - job.run_started_at)
        checkpoint_label: str | None = None
        if iteration % cfg["checkpointEvery"] == 0 or iteration == cfg["iterations"]:
            checkpoint_label = f"iter-{pad(iteration)}"
            cp_file = job.paths["checkpoints"] / f"{checkpoint_label}.json"
            cp_data = job.policy.checkpoint({
                "runId": job.run_id, "label": job.label, "seed": job.seed, "iteration": iteration,
                "totalGames": job.total_games, "totalSteps": job.total_steps,
                "checkpoint": checkpoint_label, "trainer": "python-pytorch",
                **({"learnerDeck": job.learner_deck, "mode": job.mode} if job.mode == "asymmetric" else {}),
            })
            atomic_write_json(cp_file, cp_data)
            job.checkpoints.append({"iteration": iteration, "label": checkpoint_label, "file": str(cp_file), "createdAt": cp_data["createdAt"]})

        finished_games = len(ordered)
        metric: dict[str, Any] = {
            "type": "iteration", "runId": job.run_id, "iteration": iteration,
            "games": finished_games, "steps": steps,
            "seconds": round(iteration_seconds, 2),
            "gamesPerSecond": round(finished_games / iteration_seconds, 3) if iteration_seconds > 0 else 0.0,
            "stepsPerSecond": round(steps / iteration_seconds, 1) if iteration_seconds > 0 else 0.0,
            "seat1Wins": seat1_wins, "seat2Wins": seat2_wins, "draws": draws, "truncated": truncated,
            "gamesFinished": games_finished,
            "winRateSeat1": round(seat1_wins / games_finished, 4) if games_finished else 0.0,
            "winRateSeat2": round(seat2_wins / games_finished, 4) if games_finished else 0.0,
            "avgTurns": round(turns / finished_games, 2) if finished_games else 0.0,
            "avgSteps": round(steps / finished_games, 2) if finished_games else 0.0,
            "meanReturnSeat1": round(float(np.mean(job.recent_return_1)), 4) if job.recent_return_1 else 0.0,
            "meanReturnSeat2": round(float(np.mean(job.recent_return_2)), 4) if job.recent_return_2 else 0.0,
            "policyLoss": stats["policyLoss"], "valueLoss": stats["valueLoss"], "entropy": stats["entropy"],
            "approxKL": stats["approxKL"], "clipFrac": stats["clipFrac"], "gradNorm": stats["gradNorm"],
            "lr": cfg["lr"], "entropyBeta": round(entropy_beta, 6), "epochs": cfg["epochs"],
            "totalGames": job.total_games, "totalSteps": job.total_steps, "totalSeconds": round(total_seconds, 2),
            "checkpoint": checkpoint_label, "timestamp": utc_now(),
            # Extra Python-run diagnostics (ignored by the existing viewer).
            "trainer": "python-pytorch", "device": str(self.device),
            "learnerSamples": len(all_samples), "rejectedActions": rejected,
            "rolloutWallSeconds": round(rollout_wall, 3), "updateSeconds": round(update_seconds, 3),
        }
        if job.mode == "asymmetric":
            metric.update({
                "learnerWins": learner_wins, "opponentWins": opponent_wins,
                "learnerWinRate": round(learner_wins / finished_games, 4) if finished_games else 0.0,
            })

        # Persist replay index, metrics, checkpoint/manifest in that order.
        for g in ordered:
            rec = g["record"]
            append_jsonl(job.paths["gamesIndex"], {
                "gameId": rec["gameId"], "iteration": iteration, "gameIndex": rec["gameIndex"],
                "seed": next(x["gameSeed"] for x in batch_game_specs(batch) if x["gameIndex"] == rec["gameIndex"]),
                "file": f"runs/{job.run_id}/games/iter-{pad(iteration)}/{rec['gameId']}.json",
                "steps": rec["steps"], "turns": rec["turns"], "winnerSeat": rec["winnerSeat"],
                "winnerName": rec["winnerName"], "truncated": rec["truncated"], "reason": rec["reason"],
                "durationMs": rec["durationMs"], "createdAt": rec["createdAt"],
            })
        append_jsonl(job.paths["metrics"], metric)
        job.reached_iteration = iteration
        job.manifest.update({
            "checkpoints": job.checkpoints, "totalGames": job.total_games, "totalSteps": job.total_steps,
            "totalSeconds": metric["totalSeconds"], "reachedIteration": iteration, "latest": metric,
            "updatedAt": utc_now(), "status": "completed" if iteration == cfg["iterations"] else "running",
        })
        if iteration == cfg["iterations"]:
            job.done = True
        atomic_write_json(job.paths["manifest"], job.manifest)
        extra = f" learner {learner_wins}:{opponent_wins}" if job.mode == "asymmetric" else ""
        self.log(
            f"{job.run_id:16s} it {iteration:3d}/{cfg['iterations']} games {finished_games} steps {steps:5d} "
            f"seats {seat1_wins}:{seat2_wins} trunc {truncated}{extra} | {metric['stepsPerSecond']:6.1f} env steps/s "
            f"({iteration_seconds:.2f}s, update {update_seconds*1000:.0f}ms) | policy {stats['policyLoss']} value {stats['valueLoss']} "
            f"ent {stats['entropy']} KL {stats['approxKL']} clip {stats['clipFrac']}" + (f" | saved {checkpoint_label}" if checkpoint_label else "")
        )
        return metric

    async def run(self) -> dict[str, Any]:
        self._t0 = time.perf_counter()
        self.pool = await RolloutPool(self.worker_count, self.root).start()
        try:
            self.hardware = collect_hardware(self.pool, self.device)
            gpu_text = f"CUDA {self.hardware.get('gpu')} cc{self.hardware.get('gpuCapability')} {self.hardware.get('gpuMemoryGiB')}GiB" if self.device.type == "cuda" else f"CPU {self.device}"
            self.log(f"START worker_pool={self.worker_count} Bun {self.hardware.get('bun')} | learner PyTorch {torch.__version__} on {gpu_text}")
            raw_runs = list(self.plan.get("runs") or [])
            if not raw_runs:
                raise ValueError("plan has no runs")
            pending: deque[dict[str, Any]] = deque(raw_runs)
            await self.initialize_ready_jobs(pending)
            iconfig = {"device": self.device}
            idle: deque[int] = deque(range(self.worker_count))
            pending_games: deque[tuple[Batch, dict[str, Any]]] = deque()
            batches: dict[str, Batch] = {}
            inflight: dict[asyncio.Task, InFlight] = {}
            spec_cache: dict[str, dict[int, dict[str, Any]]] = {k: {} for k in self.jobs}
            iterations_done = 0
            try:
                while True:
                    if pending:
                        await self.initialize_ready_jobs(pending)

                    # Start one frozen-policy batch for every idle run.
                    new_batches: list[Batch] = []
                    for job in self.jobs.values():
                        if job.done or job.run_id in batches:
                            continue
                        batch = Batch(job=job, iteration=job.reached_iteration + 1, started=time.perf_counter())
                        batches[job.run_id] = batch
                        new_batches.append(batch)
                        spec_cache[job.run_id] = {}
                    # Round-robin enqueue games so concurrent models interleave
                    # on the shared multi-process rollout pool.
                    max_games = max((b.job.cfg["gamesPerIter"] for b in new_batches), default=0)
                    for gi in range(max_games):
                        for batch in new_batches:
                            if gi < batch.job.cfg["gamesPerIter"]:
                                game = make_game(batch.job, batch.iteration, gi)
                                spec_cache[batch.job.run_id][gi] = game
                                pending_games.append((batch, game))

                    while idle and pending_games:
                        worker = idle.popleft()
                        batch, game = pending_games.popleft()
                        payload = make_rollout_payload(batch, game)
                        policy_key = f"{batch.job.run_id}:iter-{pad(batch.iteration - 1)}"
                        actor = batch.job.actor_payload()
                        task = asyncio.create_task(self.pool.rollout(worker, policy_key, actor, payload))
                        inflight[task] = InFlight(worker=worker, batch=batch, game=game)

                    if not inflight:
                        if pending_games:
                            raise RuntimeError("scheduler bug: pending games without in-flight workers")
                        if pending:
                            unfinished = [j.run_id for j in self.jobs.values() if not j.done]
                            if unfinished:
                                raise RuntimeError(f"scheduler deadlock: unfinished={unfinished}, waiting specs={[s['runId'] for s in pending]}")
                            raise RuntimeError(f"unmet warm-start dependency for pending runs {[s['runId'] for s in pending]}; source did not complete")
                        if all(j.done for j in self.jobs.values()):
                            break
                        raise RuntimeError("scheduler stalled")

                    done, _ = await asyncio.wait(inflight.keys(), timeout=1.0, return_when=asyncio.FIRST_COMPLETED)
                    for task in done:
                        flight = inflight.pop(task)
                        idle.append(flight.worker)
                        batch = flight.batch
                        try:
                            games = task.result()
                        except Exception as exc:
                            raise RuntimeError(f"rollout failed for {batch.job.run_id} iteration {batch.iteration} game {flight.game['gameIndex']}: {exc}") from exc
                        for g in games:
                            batch.games[int(g["gameIndex"])] = g
                        if len(batch.games) == batch.job.cfg["gamesPerIter"]:
                            batches.pop(batch.job.run_id, None)
                            self.finalize_batch(batch)
                            iterations_done += 1
            except BaseException as exc:
                for job in self.jobs.values():
                    if not job.done:
                        job.mark_failed(str(exc))
                raise
            summary = {
                "format": "ptcg-python-train-summary-v1", "completedAt": utc_now(),
                "elapsedSeconds": round(time.perf_counter() - self._t0, 2),
                "iterationsCompletedThisLaunch": iterations_done, "hardware": self.hardware,
                "device": str(self.device), "workerProcesses": self.worker_count,
                "runs": {
                    job.run_id: {
                        "status": job.manifest.get("status"), "reachedIteration": job.reached_iteration,
                        "totalGames": job.total_games, "totalSteps": job.total_steps,
                        "totalSeconds": job.manifest.get("totalSeconds"), "checkpoints": [c["label"] for c in job.checkpoints],
                        "decks": job.decks, "mode": job.mode, "learnerDeck": job.learner_deck if job.mode == "asymmetric" else None,
                    } for job in self.jobs.values()
                },
                "workers": {
                    str(w.index): {"tasks": w.tasks_done, "games": w.games_done} for w in self.pool.workers
                },
            }
            summary_file = self.root / "python_artifacts" / "last_train_summary.json"
            atomic_write_json(summary_file, summary, indent=2)
            return summary
        finally:
            if self.pool:
                await self.pool.close()


def batch_game_specs(batch: Batch) -> list[dict[str, Any]]:
    return [make_game(batch.job, batch.iteration, i) for i in range(batch.job.cfg["gamesPerIter"])]


def load_plan(path: str | Path) -> dict[str, Any]:
    plan = read_json(path)
    if plan.get("format") != "ptcg-python-plan-v1":
        raise ValueError(f"unsupported plan format: {plan.get('format')!r}")
    return plan


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Multi-run interleaved Python/PyTorch PPO trainer")
    parser.add_argument("--plan", required=True, help="JSON plan file (format ptcg-python-plan-v1)")
    parser.add_argument("--root", default=None, help="training root (default: plan.root or training)")
    parser.add_argument("--workers", type=int, default=None, help="number of Bun rollout worker processes")
    parser.add_argument("--device", default=None, help="auto | cuda | cpu (default: plan.device or auto)")
    args = parser.parse_args(argv)
    plan = load_plan(args.plan)
    root = Path(args.root or plan.get("root") or "training")
    device = args.device or plan.get("device") or "auto"
    coord = Coordinator(plan, root=root, workers=args.workers if args.workers is not None else plan.get("workers"), device_name=device)
    try:
        summary = asyncio.run(coord.run())
    except KeyboardInterrupt:
        print("interrupted", file=sys.stderr)
        return 130
    except Exception as exc:
        print(f"TRAIN FAILED: {type(exc).__name__}: {exc}", file=sys.stderr)
        import traceback
        traceback.print_exc()
        return 1
    print("PYTHON_TRAIN_DONE " + json.dumps(summary, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
