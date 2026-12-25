"""Multi-process PyTorch CUDA dual-agent (Dragapult vs Grimmsnarl) PPO trainer.

Usage (Windows RTX 5070):
  $env:PYTHONIOENCODING = 'utf-8'
  .\\.venv\\Scripts\\python.exe -u -m practice.train_py.train_dual --plan training\\python_configs\\dual_5070_2h.json

Features:
  * Trains TWO independent 256x256 (or configurable) PolicyModels on CUDA:
      - Model A: Dragapult ex · Dusknoir (deck 1)
      - Model B: Marnie's Grimmsnarl ex · Froslass/Munkidori (deck 9)
  * Supports time-budgeted runs (--hours 2.0) AND iteration budgets, plus --resume.
  * Mixes co-evolution games (A vs B) with anchor games (A vs tactical B,
    B vs scripted A) every iteration so neither side collapses or forgets basics.
  * Saves standard ptcg-train-run-v1 manifests/metrics/checkpoints loadable by
    seat-bot.mjs, eval_matchup.mjs, and viewer.mjs.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
from pathlib import Path
import socket
import subprocess
import time
from typing import Any

import numpy as np
import torch

from .model import (
    ACTION_DIM, ACTION_VERSION, MODEL_FORMAT, STATE_DIM, STATE_VERSION,
    TorchPolicy, atomic_write_json, read_json, resolve_device, utc_now,
)
from .rollout import RolloutPool
from .rng import seeded_random
from .runs import TRAIN_FORMAT, append_jsonl, checkpoint_file, pad, run_paths
from .train import collect_hardware


def decode_samples(raw_samples: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for raw in raw_samples:
        x = np.frombuffer(base64.b64decode(raw["x"]), dtype="<f4").astype(np.float64, copy=True)
        if x.shape != (STATE_DIM,):
            raise ValueError(f"worker returned x shape {x.shape}, expected ({STATE_DIM},)")
        feats = [
            {"indices": np.asarray(f["i"], dtype=np.int64), "values": np.asarray(f["v"], dtype=np.float64)}
            for f in raw["features"]
        ]
        out.append({
            "x": x, "features": feats, "chosen": int(raw["chosen"]),
            "oldLogp": float(raw["oldLogp"]), "oldValue": float(raw["oldValue"]),
            "target": float(raw["target"]), "seat": int(raw["seat"]),
        })
    return out


async def load_or_create(
    pool: RolloutPool,
    root: Path,
    run_id: str,
    init_from: str | None,
    resume: bool,
    seed: str,
    hidden: int,
    hidden2: int,
    device: torch.device,
) -> tuple[TorchPolicy, int, list[dict[str, Any]], int, int, float]:
    paths = run_paths(root, run_id)
    paths["checkpoints"].mkdir(parents=True, exist_ok=True)
    (paths["games"] / "iter-000").mkdir(parents=True, exist_ok=True)

    if resume and paths["manifest"].exists():
        manifest = read_json(paths["manifest"])
        cps = sorted(manifest.get("checkpoints") or [], key=lambda c: int(c["iteration"]))
        if cps:
            cp = cps[-1]
            data = read_json(checkpoint_file(root, run_id, cp))
            pol = TorchPolicy(data, device=device)
            return (
                pol,
                int(cp["iteration"]) + 1,
                [c for c in cps if int(c["iteration"]) <= int(cp["iteration"])],
                int(manifest.get("totalGames") or 0),
                int(manifest.get("totalSteps") or 0),
                float(manifest.get("totalSeconds") or 0.0),
            )

    if init_from:
        src = Path(init_from)
        if src.is_file():
            data = read_json(src)
        else:
            src_run, _, src_iter = init_from.partition(":")
            src_manifest = read_json(run_paths(root, src_run)["manifest"])
            cps = sorted(src_manifest.get("checkpoints") or [], key=lambda c: int(c["iteration"]))
            cp = cps[-1] if not src_iter else next(c for c in cps if int(c["iteration"]) == int(src_iter))
            data = read_json(checkpoint_file(root, src_run, cp))
        data.pop("optimizer", None)  # warm-start weights only
        pol = TorchPolicy(data, device=device)
    else:
        raw = await pool.create_model(seed=seed, hidden=hidden, hidden2=hidden2, meta={"runId": run_id, "iteration": 0})
        pol = TorchPolicy(raw, device=device)

    init_file = paths["checkpoints"] / "iter-000.json"
    atomic_write_json(init_file, pol.checkpoint({"runId": run_id, "iteration": 0, "initFrom": init_from}))
    cps = [{"iteration": 0, "label": "iter-000", "file": str(init_file.resolve()), "createdAt": utc_now()}]
    return pol, 1, cps, 0, 0, 0.0


def maybe_start_viewer(bun: str, repo_root: Path, root: Path, port: int = 12100) -> subprocess.Popen | None:
    """Start the local training dashboard GUI if port is free."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.3)
        if sock.connect_ex(("127.0.0.1", port)) == 0:
            return None
    viewer = repo_root / "practice" / "train" / "viewer.mjs"
    if not viewer.is_file():
        return None
    log_dir = root / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    log_fh = open(log_dir / "viewer.log", "ab")
    return subprocess.Popen(
        [bun, str(viewer), "--root", str(root), "--port", str(port)],
        cwd=str(repo_root),
        stdout=log_fh,
        stderr=log_fh,
    )


async def run_dual(plan: dict[str, Any], *, root: Path, workers_override: int | None, device_override: str | None, hours_override: float | None, resume: bool) -> None:
    workers = int(workers_override or plan.get("workers") or 12)
    device = resolve_device(device_override or plan.get("device") or "auto")
    hours = hours_override if hours_override is not None else plan.get("hours")
    max_seconds = float(hours) * 3600.0 if hours else None

    run_a = str(plan.get("runA") or "dual-dragapult-256")
    run_b = str(plan.get("runB") or "dual-machamp-256")
    deck_a = int(plan.get("deckA") or 1)
    deck_b = int(plan.get("deckB") or 9)
    init_a = plan.get("initA")
    init_b = plan.get("initB")
    seed = str(plan.get("seed") or "dual-256-v1")

    cfg = {
        "iterations": int(plan.get("iterations") or 500),
        "dualGamesPerIter": int(plan.get("dualGamesPerIter") or 16),
        "anchorGamesA": int(plan.get("anchorGamesA") or 4),
        "anchorGamesB": int(plan.get("anchorGamesB") or 4),
        "maxSteps": int(plan.get("maxSteps") or 400),
        "epochs": int(plan.get("epochs") or 3),
        "minibatch": int(plan.get("minibatch") or 256),
        "lr": float(plan.get("lr") or 3e-4),
        "entropyBeta": float(plan.get("entropyBeta") or 0.012),
        "entropyBetaEnd": float(plan.get("entropyBetaEnd") or 0.002),
        "valueCoef": float(plan.get("valueCoef") or 0.5),
        "clip": float(plan.get("clip") or 0.2),
        "gamma": float(plan.get("gamma") or 0.995),
        "checkpointEvery": int(plan.get("checkpointEvery") or 10),
        "hidden": int(plan.get("hidden") or 256),
        "hidden2": int(plan.get("hidden2") or 256),
        "prizeWeight": float(plan.get("prizeWeight") if plan.get("prizeWeight") is not None else 0.1),
        "damageWeight": float(plan.get("damageWeight") if plan.get("damageWeight") is not None else 0.0003),
        "terminalWeight": float(plan.get("terminalWeight") if plan.get("terminalWeight") is not None else 1.0),
    }

    pool = await RolloutPool(workers, root).start()
    viewer_proc = maybe_start_viewer(pool.bun, pool.repo_root, root, port=12100)
    print(f"[dual-cuda] 训练仪表盘 GUI: http://127.0.0.1:12100/  (浏览器打开即可实时看曲线和回放)", flush=True)
    try:
        hw = collect_hardware(pool, device)
        pol_a, start_a, cps_a, tg_a, ts_a, tsec_a = await load_or_create(
            pool, root, run_a, init_a, resume, f"{seed}:{run_a}", cfg["hidden"], cfg["hidden2"], device,
        )
        pol_b, start_b, cps_b, tg_b, ts_b, tsec_b = await load_or_create(
            pool, root, run_b, init_b, resume, f"{seed}:{run_b}", cfg["hidden"], cfg["hidden2"], device,
        )
        start_iter = max(start_a, start_b)
        paths_a, paths_b = run_paths(root, run_a), run_paths(root, run_b)

        def make_base(run_id: str, label: str, learner_deck: int, side: str, pol: TorchPolicy, init_from: str | None, cps: list[dict[str, Any]]) -> dict[str, Any]:
            return {
                "format": TRAIN_FORMAT, "runId": run_id, "label": label, "seed": seed,
                "decks": [deck_a, deck_b], "deckNames": ["多龙巴鲁托 ex · 黑夜魔灵", "马长 · 谢米铁包袱"],
                "mode": "dual", "opponent": run_b if run_id == run_a else run_a,
                "learnerDeck": learner_deck, "learnerSide": side, "initFrom": init_from,
                "config": {**cfg, "reward": {"prizeWeight": cfg["prizeWeight"], "damageWeight": cfg["damageWeight"], "terminalWeight": cfg["terminalWeight"]}, "concurrency": workers},
                "hardware": hw, "workerProcesses": workers, "envVersion": "ptcg-train-env-v2",
                "model": {
                    "format": MODEL_FORMAT, "architecture": f"mlp2-tanh-{pol.hidden}-{pol.hidden2}",
                    "stateDim": STATE_DIM, "actionDim": ACTION_DIM,
                    "stateVersion": STATE_VERSION, "actionVersion": ACTION_VERSION,
                    "paramCount": pol.param_count, "cardNames": pol.card_names,
                },
                "status": "running", "createdAt": utc_now(), "checkpoints": cps,
            }

        base_a = make_base(run_a, f"5070双边 {pol_a.hidden}x{pol_a.hidden2} · 多龙方 (01)", deck_a, "Dragapult", pol_a, init_a, cps_a)
        base_b = make_base(run_b, f"5070双边 {pol_b.hidden}x{pol_b.hidden2} · 马长方 (09)", deck_b, "Grimmsnarl", pol_b, init_b, cps_b)
        atomic_write_json(paths_a["manifest"], base_a)
        atomic_write_json(paths_b["manifest"], base_b)

        rng_a = seeded_random(f"updA:{seed}")
        rng_b = seeded_random(f"updB:{seed}")
        wall_start = time.perf_counter()
        total_games = max(tg_a, tg_b)
        total_steps = max(ts_a, ts_b)
        total_seconds = max(tsec_a, tsec_b)
        games_per_iter = cfg["dualGamesPerIter"] + cfg["anchorGamesA"] + cfg["anchorGamesB"]

        budget_str = f"{hours}h" if hours else f"{cfg['iterations']} iters"
        print(
            f"[dual-cuda] workers={workers} device={device} ({hw.get('gpu', 'CPU')}) | "
            f"A={run_a}({pol_a.hidden}x{pol_a.hidden2}, {pol_a.param_count}p) vs "
            f"B={run_b}({pol_b.hidden}x{pol_b.hidden2}, {pol_b.param_count}p) | "
            f"budget={budget_str} | "
            f"per-iter: {cfg['dualGamesPerIter']} dual + {cfg['anchorGamesA']} A-anchor + {cfg['anchorGamesB']} B-anchor",
            flush=True,
        )

        last_iter = start_iter - 1
        for iteration in range(start_iter, cfg["iterations"] + 1):
            if max_seconds is not None and (time.perf_counter() - wall_start) >= max_seconds:
                print(f"[dual-cuda] 达到时间预算 ({hours}h)，正常结束。", flush=True)
                break
            iter_start = time.perf_counter()
            key_a = f"{run_a}:it{pad(iteration - 1)}"
            key_b = f"{run_b}:it{pad(iteration - 1)}"
            actor_a = pol_a.actor_payload()
            actor_b = pol_b.actor_payload()
            reward_cfg = {"prizeWeight": cfg["prizeWeight"], "damageWeight": cfg["damageWeight"], "terminalWeight": cfg["terminalWeight"]}

            tasks: list[tuple[str, dict[str, Any]]] = []
            # 1) Dual co-evolution games (A vs B)
            for g in range(cfg["dualGamesPerIter"]):
                seat_a = 1 if g % 2 == 0 else 2
                deck_ids = [deck_a, deck_b] if seat_a == 1 else [deck_b, deck_a]
                gid = f"dual__it{pad(iteration)}__g{pad(g, 2)}"
                tasks.append(("dual", {
                    "runIdA": run_a, "runIdB": run_b, "iteration": iteration,
                    "cfg": {"maxSteps": cfg["maxSteps"], "gamma": cfg["gamma"], "rewardConfig": reward_cfg},
                    "games": [{
                        "gameIndex": g, "gameSeed": f"{seed}:dual:it{iteration}:g{g}", "gameId": gid,
                        "seatA": seat_a, "deckIds": deck_ids, "decks": [f"{d:02d}" for d in deck_ids],
                        "recordFile": str((paths_a["games"] / f"iter-{pad(iteration)}" / f"{gid}.json").resolve()),
                    }],
                }))
            # 2) Anchor games for A (Dragapult vs tactical Machamp)
            for g in range(cfg["anchorGamesA"]):
                seat_a = 1 if g % 2 == 0 else 2
                deck_ids = [deck_a, deck_b] if seat_a == 1 else [deck_b, deck_a]
                gid = f"ancA__it{pad(iteration)}__g{pad(g, 2)}"
                tasks.append(("anchorA", {
                    "runId": run_a, "iteration": iteration, "mode": "asymmetric", "opponent": "tactical",
                    "cfg": {"maxSteps": cfg["maxSteps"], "gamma": cfg["gamma"], "rewardConfig": reward_cfg, "opponentLabel": "进阶战术 · 马长"},
                    "games": [{
                        "gameIndex": g, "gameSeed": f"{seed}:ancA:it{iteration}:g{g}", "gameId": gid,
                        "learnerSeat": seat_a, "deckIds": deck_ids, "decks": [f"{d:02d}" for d in deck_ids],
                        "recordFile": str((paths_a["games"] / f"iter-{pad(iteration)}" / f"{gid}.json").resolve()),
                    }],
                }))
            # 3) Anchor games for B (Machamp vs scripted Dragapult)
            for g in range(cfg["anchorGamesB"]):
                seat_b = 1 if g % 2 == 0 else 2
                deck_ids = [deck_b, deck_a] if seat_b == 1 else [deck_a, deck_b]
                gid = f"ancB__it{pad(iteration)}__g{pad(g, 2)}"
                tasks.append(("anchorB", {
                    "runId": run_b, "iteration": iteration, "mode": "asymmetric", "opponent": "scripted",
                    "cfg": {"maxSteps": cfg["maxSteps"], "gamma": cfg["gamma"], "rewardConfig": reward_cfg, "opponentLabel": "规则脚本 · 多龙"},
                    "games": [{
                        "gameIndex": g, "gameSeed": f"{seed}:ancB:it{iteration}:g{g}", "gameId": gid,
                        "learnerSeat": seat_b, "deckIds": deck_ids, "decks": [f"{d:02d}" for d in deck_ids],
                        "recordFile": str((paths_b["games"] / f"iter-{pad(iteration)}" / f"{gid}.json").resolve()),
                    }],
                }))

            queue: asyncio.Queue[tuple[int, str, dict[str, Any]]] = asyncio.Queue()
            for idx, (kind, payload) in enumerate(tasks):
                queue.put_nowait((idx, kind, payload))
            results: list[tuple[str, dict[str, Any]] | None] = [None] * len(tasks)

            async def worker_loop(w_idx: int) -> None:
                while True:
                    try:
                        idx, kind, payload = queue.get_nowait()
                    except asyncio.QueueEmpty:
                        return
                    if kind == "dual":
                        games_out = await pool.rollout_dual(w_idx, key_a, actor_a, key_b, actor_b, payload)
                    elif kind == "anchorA":
                        games_out = await pool.rollout(w_idx, key_a, actor_a, payload)
                    else:
                        games_out = await pool.rollout(w_idx, key_b, actor_b, payload)
                    results[idx] = (kind, games_out[0])

            await asyncio.gather(*(worker_loop(w) for w in range(workers)))
            roll_s = time.perf_counter() - iter_start

            samples_a: list[dict[str, Any]] = []
            samples_b: list[dict[str, Any]] = []
            dual_w_a = dual_w_b = anc_w_a = anc_w_b = trunc = iter_steps = rej = 0
            for item in results:
                assert item is not None
                kind, r = item
                iter_steps += int(r["envSteps"])
                rej += int(r["rejectedCount"])
                w = r["record"]["winnerSeat"]
                if r["record"]["truncated"]:
                    trunc += 1
                if kind == "dual":
                    append_jsonl(paths_a["gamesIndex"], r["record"])
                    if w == r["seatA"]:
                        dual_w_a += 1
                    elif w and w != r["seatA"]:
                        dual_w_b += 1
                    samples_a.extend(decode_samples(r["samplesA"]))
                    samples_b.extend(decode_samples(r["samplesB"]))
                elif kind == "anchorA":
                    append_jsonl(paths_a["gamesIndex"], r["record"])
                    if w == r["learnerSeat"]:
                        anc_w_a += 1
                    samples_a.extend(decode_samples(r["samples"]))
                else:
                    append_jsonl(paths_b["gamesIndex"], r["record"])
                    if w == r["learnerSeat"]:
                        anc_w_b += 1
                    samples_b.extend(decode_samples(r["samples"]))

            frac = (iteration - 1) / max(1, cfg["iterations"] - 1)
            cur_ent = cfg["entropyBeta"] + (cfg["entropyBetaEnd"] - cfg["entropyBeta"]) * frac
            upd_start = time.perf_counter()
            diag_a = pol_a.ppo_update(
                samples_a, gamma=cfg["gamma"], epochs=cfg["epochs"], minibatch=cfg["minibatch"], lr=cfg["lr"],
                clip=cfg["clip"], entropy_beta=cur_ent, value_coef=cfg["valueCoef"], shuffle_rng=rng_a,
            ) if samples_a else {"policyLoss": 0, "valueLoss": 0, "entropy": 0}
            diag_b = pol_b.ppo_update(
                samples_b, gamma=cfg["gamma"], epochs=cfg["epochs"], minibatch=cfg["minibatch"], lr=cfg["lr"],
                clip=cfg["clip"], entropy_beta=cur_ent, value_coef=cfg["valueCoef"], shuffle_rng=rng_b,
            ) if samples_b else {"policyLoss": 0, "valueLoss": 0, "entropy": 0}
            upd_s = time.perf_counter() - upd_start
            iter_s = time.perf_counter() - iter_start
            total_games += games_per_iter
            total_steps += iter_steps
            total_seconds += iter_s
            last_iter = iteration

            is_last_time = max_seconds is not None and (time.perf_counter() - wall_start) >= max_seconds
            cp_label = None
            if iteration % cfg["checkpointEvery"] == 0 or iteration == cfg["iterations"] or is_last_time:
                cp_label = f"iter-{pad(iteration)}"
                fa = paths_a["checkpoints"] / f"{cp_label}.json"
                fb = paths_b["checkpoints"] / f"{cp_label}.json"
                atomic_write_json(fa, pol_a.checkpoint({"runId": run_a, "iteration": iteration, "totalGames": total_games, "totalSteps": total_steps}))
                atomic_write_json(fb, pol_b.checkpoint({"runId": run_b, "iteration": iteration, "totalGames": total_games, "totalSteps": total_steps}))
                cps_a.append({"iteration": iteration, "label": cp_label, "file": str(fa.resolve()), "createdAt": utc_now()})
                cps_b.append({"iteration": iteration, "label": cp_label, "file": str(fb.resolve()), "createdAt": utc_now()})

            row_a = {
                "type": "iteration", "runId": run_a, "iteration": iteration, "games": games_per_iter,
                "steps": iter_steps, "seconds": round(iter_s, 2), "rolloutWallSeconds": round(roll_s, 2),
                "updateSeconds": round(upd_s, 3), "stepsPerSecond": round(iter_steps / max(0.01, iter_s), 1),
                "dualWins": dual_w_a, "dualLosses": dual_w_b, "anchorWins": anc_w_a, "truncated": trunc,
                "learnerWinRate": round(dual_w_a / max(1, cfg["dualGamesPerIter"]), 4),
                **diag_a, "lr": cfg["lr"], "entropyBeta": round(cur_ent, 6), "learnerSamples": len(samples_a),
                "rejectedActions": rej, "totalGames": total_games, "totalSteps": total_steps,
                "totalSeconds": round(total_seconds, 2), "checkpoint": cp_label, "timestamp": utc_now(),
            }
            row_b = {
                "type": "iteration", "runId": run_b, "iteration": iteration, "games": games_per_iter,
                "steps": iter_steps, "seconds": round(iter_s, 2), "rolloutWallSeconds": round(roll_s, 2),
                "updateSeconds": round(upd_s, 3), "stepsPerSecond": round(iter_steps / max(0.01, iter_s), 1),
                "dualWins": dual_w_b, "dualLosses": dual_w_a, "anchorWins": anc_w_b, "truncated": trunc,
                "learnerWinRate": round(dual_w_b / max(1, cfg["dualGamesPerIter"]), 4),
                **diag_b, "lr": cfg["lr"], "entropyBeta": round(cur_ent, 6), "learnerSamples": len(samples_b),
                "rejectedActions": rej, "totalGames": total_games, "totalSteps": total_steps,
                "totalSeconds": round(total_seconds, 2), "checkpoint": cp_label, "timestamp": utc_now(),
            }
            append_jsonl(paths_a["metrics"], row_a)
            append_jsonl(paths_b["metrics"], row_b)
            status = "completed" if (iteration == cfg["iterations"] or is_last_time) else "running"
            atomic_write_json(paths_a["manifest"], {**base_a, "status": status, "checkpoints": cps_a, "totalGames": total_games, "totalSteps": total_steps, "totalSeconds": round(total_seconds, 2), "reachedIteration": iteration, "updatedAt": utc_now(), "latest": row_a})
            atomic_write_json(paths_b["manifest"], {**base_b, "status": status, "checkpoints": cps_b, "totalGames": total_games, "totalSteps": total_steps, "totalSeconds": round(total_seconds, 2), "reachedIteration": iteration, "updatedAt": utc_now(), "latest": row_b})

            elapsed_m = (time.perf_counter() - wall_start) / 60.0
            print(
                f"[dual-cuda] it {pad(iteration)} ({elapsed_m:.1f}m) | dual D={dual_w_a}W M={dual_w_b}W | "
                f"ancD={anc_w_a}/{cfg['anchorGamesA']} ancM={anc_w_b}/{cfg['anchorGamesB']} | "
                f"{row_a['stepsPerSecond']}/s roll={roll_s:.1f}s upd={upd_s:.2f}s | "
                f"entD={diag_a['entropy']:.2f} entM={diag_b['entropy']:.2f} rej={rej}"
                f"{f' [{cp_label}]' if cp_label else ''}",
                flush=True,
            )

        # Ensure final checkpoint exists if stopped by time budget between multiples of checkpointEvery.
        if last_iter >= start_iter and (not cps_a or int(cps_a[-1]["iteration"]) != last_iter):
            cp_label = f"iter-{pad(last_iter)}"
            fa = paths_a["checkpoints"] / f"{cp_label}.json"
            fb = paths_b["checkpoints"] / f"{cp_label}.json"
            atomic_write_json(fa, pol_a.checkpoint({"runId": run_a, "iteration": last_iter, "totalGames": total_games, "totalSteps": total_steps}))
            atomic_write_json(fb, pol_b.checkpoint({"runId": run_b, "iteration": last_iter, "totalGames": total_games, "totalSteps": total_steps}))
            cps_a.append({"iteration": last_iter, "label": cp_label, "file": str(fa.resolve()), "createdAt": utc_now()})
            cps_b.append({"iteration": last_iter, "label": cp_label, "file": str(fb.resolve()), "createdAt": utc_now()})
            atomic_write_json(paths_a["manifest"], {**base_a, "status": "completed", "checkpoints": cps_a, "totalGames": total_games, "totalSteps": total_steps, "totalSeconds": round(total_seconds, 2), "reachedIteration": last_iter, "updatedAt": utc_now()})
            atomic_write_json(paths_b["manifest"], {**base_b, "status": "completed", "checkpoints": cps_b, "totalGames": total_games, "totalSteps": total_steps, "totalSeconds": round(total_seconds, 2), "reachedIteration": last_iter, "updatedAt": utc_now()})
    finally:
        await pool.close()


def main() -> None:
    p = argparse.ArgumentParser(description="Multi-process PyTorch CUDA dual-agent PPO trainer")
    p.add_argument("--plan", required=True, help="Path to dual training JSON plan")
    p.add_argument("--root", default="training")
    p.add_argument("--workers", type=int, default=None)
    p.add_argument("--device", default=None)
    p.add_argument("--hours", type=float, default=None, help="Wall-clock time budget in hours (e.g. 2.0)")
    p.add_argument("--resume", action="store_true")
    args = p.parse_args()
    plan = read_json(args.plan)
    asyncio.run(run_dual(
        plan,
        root=Path(args.root).resolve(),
        workers_override=args.workers,
        device_override=args.device,
        hours_override=args.hours,
        resume=args.resume,
    ))


if __name__ == "__main__":
    main()
