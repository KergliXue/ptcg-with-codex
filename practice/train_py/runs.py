"""Run configuration, JS-compatible persistence and checkpoint rollback."""
from __future__ import annotations

import copy
import json
import os
from pathlib import Path
import re
import time
from typing import Any

from .model import (
    ACTION_DIM, ACTION_VERSION, ARCHITECTURE, MODEL_FORMAT, PARAM_NAMES,
    STATE_DIM, STATE_VERSION, TorchPolicy, atomic_write_json, read_json, utc_now,
)

RUN_ID_RE = re.compile(r"^[A-Za-z0-9_-]+$")
TRAIN_FORMAT = "ptcg-train-run-v1"
DECK_NAMES = {
    1: "多龙巴鲁托 ex · 黑夜魔灵",
    9: "马长 · 谢米铁包袱",
}
DEFAULT_CONFIG: dict[str, Any] = {
    "iterations": 60,
    "gamesPerIter": 8,
    "maxSteps": 400,
    "epochs": 3,
    "minibatch": 256,
    "lr": 3e-4,
    "entropyBeta": 0.01,
    "entropyBetaEnd": 0.004,
    "valueCoef": 0.5,
    "clip": 0.2,
    "gamma": 0.995,
    "checkpointEvery": 5,
    "hidden": 64,
    "hidden2": 64,
    "damageWeight": 0.0,
    "prizeWeight": 0.1,
    "terminalWeight": 1.0,
}


def pad(n: int, width: int = 3) -> str:
    return str(n).zfill(width)


def read_jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.exists():
        return []
    rows = []
    with open(path, "r", encoding="utf-8") as fh:
        for line in fh:
            if line.strip():
                rows.append(json.loads(line))
    return rows


def append_jsonl(path: Path, row: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a", encoding="utf-8", newline="\n") as fh:
        fh.write(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n")


def rewrite_jsonl(path: Path, rows: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
        for row in rows:
            fh.write(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n")
    os.replace(tmp, path)


def run_paths(root: Path, run_id: str) -> dict[str, Path]:
    if not RUN_ID_RE.match(run_id):
        raise ValueError("runId 需要是字母数字/下划线/连字符")
    directory = Path(root) / "runs" / run_id
    return {
        "dir": directory,
        "manifest": directory / "manifest.json",
        "metrics": directory / "metrics.jsonl",
        "gamesIndex": directory / "games" / "index.jsonl",
        "checkpoints": directory / "checkpoints",
        "games": directory / "games",
    }


def checkpoint_file(root: Path, run_id: str, cp_or_iter: dict[str, Any] | int) -> Path:
    if isinstance(cp_or_iter, int):
        label = f"iter-{pad(cp_or_iter)}"
        cp = None
    else:
        cp = cp_or_iter
        label = cp.get("label") or f"iter-{pad(int(cp.get('iteration', 0)))}"
    local = Path(root) / "runs" / run_id / "checkpoints" / f"{label}.json"
    if local.exists():
        return local
    if cp and cp.get("file") and Path(cp["file"]).exists():
        return Path(cp["file"])
    return local


def _float_or(value: Any, fallback: float) -> float:
    return float(value) if value is not None else float(fallback)


def normalize_config(raw: dict[str, Any] | None = None, prior: dict[str, Any] | None = None) -> dict[str, Any]:
    """Merge manifest/plan settings over defaults, preserving the JS key names."""
    raw = raw or {}
    prior = prior or {}
    out = copy.deepcopy(DEFAULT_CONFIG)
    for key in DEFAULT_CONFIG:
        if key in prior and prior[key] is not None:
            out[key] = prior[key]
        elif key in raw and raw[key] is not None:
            out[key] = raw[key]
    # Old manifests nest reward weights under config.reward.
    reward_prior = prior.get("reward") or {}
    reward_raw = raw.get("reward") or {}
    for key in ("damageWeight", "prizeWeight", "terminalWeight"):
        if key in reward_prior and key not in raw:
            out[key] = reward_prior[key]
        if key in reward_raw and key not in raw:
            out[key] = reward_raw[key]
    for key in ("iterations", "gamesPerIter", "maxSteps", "epochs", "minibatch", "checkpointEvery", "hidden", "hidden2"):
        out[key] = int(out[key])
    for key in ("lr", "entropyBeta", "entropyBetaEnd", "valueCoef", "clip", "gamma", "damageWeight", "prizeWeight", "terminalWeight"):
        out[key] = float(out[key])
    if out["iterations"] < 1 or out["gamesPerIter"] < 1 or out["maxSteps"] < 1 or out["epochs"] < 1 or out["minibatch"] < 1:
        raise ValueError("iterations/gamesPerIter/maxSteps/epochs/minibatch 必须为正整数")
    return out


class RunJob:
    """One policy/run configuration plus its resumable training state."""

    def __init__(self, spec: dict[str, Any], root: Path):
        self.spec = copy.deepcopy(spec)
        self.root = Path(root).resolve()
        self.run_id = str(spec["runId"])
        if not RUN_ID_RE.match(self.run_id):
            raise ValueError(f"非法 runId: {self.run_id}")
        self.paths = run_paths(self.root, self.run_id)
        self.resume = bool(spec.get("resume", False))
        self.existing_manifest: dict[str, Any] | None = None
        if self.paths["manifest"].exists():
            if not self.resume:
                raise FileExistsError(f"run {self.run_id} 已存在；续训请在计划里设置 resume: true")
            self.existing_manifest = read_json(self.paths["manifest"])
        elif self.resume:
            raise FileNotFoundError(f"run {self.run_id} 标记为 resume 但没有 manifest")

        prior = self.existing_manifest or {}
        prior_cfg = prior.get("config") or {}
        self.cfg = normalize_config(spec, prior_cfg if self.existing_manifest else None)
        # A resumed run keeps its original experiment identity and budget.
        if self.existing_manifest:
            self.label = str(spec.get("label") or prior.get("label") or self.run_id)
            self.seed = str(spec.get("seed") or prior.get("seed") or self.run_id)
            self.decks = list(spec.get("decks") or prior.get("decks") or [1, 1])
            self.deck_names = list(spec.get("deckNames") or prior.get("deckNames") or [DECK_NAMES.get(d, f"deck-{d}") for d in self.decks])
            self.mode = str(spec.get("mode") or prior.get("mode") or ("self-play" if len(set(self.decks)) == 1 else "asymmetric"))
            self.opponent = str(spec.get("opponent") or prior.get("opponent") or ("scripted" if self.mode == "asymmetric" else ""))
            self.init_from = spec.get("initFrom") or prior.get("initFrom")
            self.learner_deck = int(spec.get("learnerDeck") or prior.get("learnerDeck") or (self.decks[0] if self.mode == "asymmetric" else 0))
            self.algorithm = prior.get("config", {}).get("algorithm") or str(spec.get("algorithm") or "")
        else:
            self.algorithm = str(spec.get("algorithm") or "")
            self.label = str(spec.get("label") or f"多龙01 · {self.run_id}")
            self.seed = str(spec.get("seed") or self.run_id)
            self.decks = [int(d) for d in spec.get("decks", [1, 1])]
            if len(self.decks) != 2:
                raise ValueError("decks 需要两项 [seat1 deck, seat2 deck] 作为标准对阵")
            self.deck_names = list(spec.get("deckNames") or [DECK_NAMES.get(d, f"deck-{d}") for d in self.decks])
            self.mode = str(spec.get("mode") or ("self-play" if self.decks[0] == self.decks[1] else "asymmetric"))
            self.opponent = str(spec.get("opponent") or ("scripted" if self.mode == "asymmetric" else ""))
            self.init_from = spec.get("initFrom")
            self.learner_deck = int(spec.get("learnerDeck") or self.decks[0])
            if self.mode == "asymmetric":
                if self.decks[0] != self.learner_deck:
                    raise ValueError("非对称训练的标准 decks[0] 必须是受控方卡组")
                if self.opponent != "scripted":
                    raise ValueError("当前非对称验证 run 的固定对手仅支持 scripted")
            elif self.mode != "self-play":
                raise ValueError(f"未知 mode: {self.mode}")
            if not self.algorithm:
                self.algorithm = (
                    "self-play PPO (A2C-style reward, clipped objective)" if self.mode == "self-play"
                    else "asymmetric PPO: learner plays Dragapult seat only vs scripted opponent"
                )

        self.policy: TorchPolicy | None = None
        self.start_iteration = 1
        self.checkpoints: list[dict[str, Any]] = []
        self.total_games = 0
        self.total_steps = 0
        self.total_seconds_base = 0.0
        self.recent_return_1: list[float] = []
        self.recent_return_2: list[float] = []
        self.manifest: dict[str, Any] = {}
        self.created_at: str | None = None
        self.reached_iteration = 0
        self.run_started_at = time.perf_counter()
        self.done = False

    # ---------------------------------------------------- initialisation
    def trim_to_checkpoint(self, cp_iteration: int) -> dict[str, Any]:
        paths = self.paths
        metrics = read_jsonl(paths["metrics"])
        kept_metrics = [m for m in metrics if int(m.get("iteration", 0)) <= cp_iteration]
        if len(kept_metrics) != len(metrics):
            rewrite_jsonl(paths["metrics"], kept_metrics)
        index = read_jsonl(paths["gamesIndex"])
        kept_index = [g for g in index if not (int(g.get("iteration", 0)) > cp_iteration)]
        if len(kept_index) != len(index):
            rewrite_jsonl(paths["gamesIndex"], kept_index)

        moved: list[str] = []
        if paths["games"].is_dir():
            rollback_dir = paths["dir"] / "rolled-back" / str(int(time.time() * 1000))
            for child in sorted(paths["games"].iterdir(), key=lambda p: p.name):
                match = re.match(r"^iter-(\d+)$", child.name)
                if not match or int(match.group(1)) <= cp_iteration or not child.is_dir():
                    continue
                rollback_dir.mkdir(parents=True, exist_ok=True)
                destination = rollback_dir / child.name
                if destination.exists():
                    raise FileExistsError(f"rollback destination exists: {destination}")
                os.replace(child, destination)
                moved.append(str(destination))
        total_games = sum(int(m.get("games", 0)) for m in kept_metrics)
        total_steps = sum(int(m.get("steps", 0)) for m in kept_metrics)
        total_seconds = float(kept_metrics[-1].get("totalSeconds", 0.0)) if kept_metrics else 0.0
        return {"totalGames": total_games, "totalSteps": total_steps, "totalSeconds": total_seconds, "moved": moved}

    def initialize(self, root: Path, *, hardware: dict[str, Any], iconfig: dict[str, Any], env_version: str) -> None:
        paths = self.paths
        (paths["games"] / "iter-000").mkdir(parents=True, exist_ok=True)
        paths["checkpoints"].mkdir(parents=True, exist_ok=True)
        model_meta: dict[str, Any]
        if self.resume and self.existing_manifest:
            manifest = self.existing_manifest
            cps = sorted(manifest.get("checkpoints") or [], key=lambda c: int(c["iteration"]))
            if not cps:
                raise RuntimeError(f"{self.run_id}: 没有可恢复的 checkpoint")
            latest = cps[-1]
            cp_iter = int(latest["iteration"])
            cp_file = checkpoint_file(root, self.run_id, latest)
            if not cp_file.exists():
                raise FileNotFoundError(f"{self.run_id}: checkpoint 不存在 {cp_file}")
            data = read_json(cp_file)
            self.policy = TorchPolicy(data, device=iconfig["device"])
            self.checkpoints = [c for c in cps if int(c["iteration"]) <= cp_iter]
            trimmed = self.trim_to_checkpoint(cp_iter)
            self.total_games = trimmed["totalGames"]
            self.total_steps = trimmed["totalSteps"]
            self.total_seconds_base = trimmed["totalSeconds"]
            self.start_iteration = cp_iter + 1
            self.reached_iteration = cp_iter
            self.created_at = manifest.get("createdAt") or utc_now()
            model_meta = self._model_manifest(self.policy)
            self.manifest = {
                **self._manifest_base(hardware=hardware, env_version=env_version, model_meta=model_meta),
                "status": "running",
                "createdAt": self.created_at,
            }
            # Preserve useful provenance from JS runs and our own runs.
            for key in ("optimizerNote", "initializedFrom", "progressHistory"):
                if key in manifest:
                    self.manifest[key] = manifest[key]
            old_workers = manifest.get("workerProcesses", 1)
            self.manifest["resumedFrom"] = {
                "checkpoint": latest.get("label"), "iteration": cp_iter,
                "previousStatus": manifest.get("status"), "previousWorkerProcesses": old_workers,
                "rolledBack": trimmed["moved"], "restoredAdam": self.policy.has_restored_adam,
                "at": utc_now(),
            }
        elif self.init_from:
            # Warm start from an already completed run/checkpoint. Optimizer
            # moments are deliberately reset: the objective changed.
            source_run, source_iter = self._parse_source(self.init_from)
            source_file = checkpoint_file(root, source_run, int(source_iter))
            if not source_file.exists():
                raise FileNotFoundError(f"{self.run_id}: warm-start checkpoint missing {source_file}")
            source = read_json(source_file)
            self.policy = TorchPolicy(source, device=iconfig["device"])
            self.policy.reset_optimizer()
            self.policy.model_seed = f"{self.seed}:{self.run_id}"
            self.created_at = utc_now()
            init_meta = {
                "runId": self.run_id, "label": self.label, "seed": self.seed, "iteration": 0,
                "phase": "warm-start", "initializedFrom": self.init_from,
            }
            cp_data = self.policy.checkpoint(init_meta)
            cp_file = paths["checkpoints"] / "iter-000.json"
            atomic_write_json(cp_file, cp_data)
            self.checkpoints = [{"iteration": 0, "label": "iter-000", "file": str(cp_file), "createdAt": cp_data["createdAt"]}]
            self.start_iteration = 1
            self.reached_iteration = 0
            model_meta = self._model_manifest(self.policy)
            self.manifest = {
                **self._manifest_base(hardware=hardware, env_version=env_version, model_meta=model_meta),
                "status": "running", "createdAt": self.created_at, "initializedFrom": self.init_from,
                "optimizerNote": "Warm-start resets Adam moments; weights transfer from the source checkpoint.",
            }
        else:
            raise RuntimeError(f"{self.run_id}: fresh models must be initialised via initialise_fresh_model()")

        self.manifest.update({
            "checkpoints": self.checkpoints, "totalGames": self.total_games, "totalSteps": self.total_steps,
            "totalSeconds": self.total_seconds_base, "reachedIteration": self.reached_iteration,
            "updatedAt": utc_now(),
        })
        if self.start_iteration > self.cfg["iterations"]:
            self.done = True
            self.manifest["status"] = "completed"
            self.manifest["updatedAt"] = utc_now()
        # The manifest is now authoritative; avoid reusing stale existing data.
        self.existing_manifest = None
        atomic_write_json(paths["manifest"], self.manifest)

    @staticmethod
    def _parse_source(spec: str) -> tuple[str, int]:
        if ":" not in spec:
            raise ValueError(f"initFrom 应为 RUN:ITERATION，得到 {spec!r}")
        run_id, raw_iter = spec.rsplit(":", 1)
        if not RUN_ID_RE.match(run_id):
            raise ValueError(f"非法 initFrom run: {run_id}")
        return run_id, int(raw_iter)

    def source_iteration(self) -> tuple[str, int] | None:
        return self._parse_source(self.init_from) if self.init_from else None

    def apply_fresh_model(self, data: dict[str, Any], *, hardware: dict[str, Any], iconfig: dict[str, Any], env_version: str) -> None:
        """Install a JS-initialised random model and persist iter-000."""
        self.policy = TorchPolicy(data, device=iconfig["device"])
        self.created_at = utc_now()
        self.start_iteration = 1
        self.reached_iteration = 0
        cp_file = self.paths["checkpoints"] / "iter-000.json"
        atomic_write_json(cp_file, data)
        self.checkpoints = [{"iteration": 0, "label": "iter-000", "file": str(cp_file), "createdAt": data.get("createdAt") or utc_now()}]
        self.manifest = {
            **self._manifest_base(hardware=hardware, env_version=env_version, model_meta=self._model_manifest(self.policy)),
            "checkpoints": self.checkpoints, "totalGames": 0, "totalSteps": 0, "totalSeconds": 0,
            "reachedIteration": 0, "status": "running", "createdAt": self.created_at, "updatedAt": utc_now(),
        }
        atomic_write_json(self.paths["manifest"], self.manifest)

    def _model_manifest(self, policy: TorchPolicy) -> dict[str, Any]:
        return {
            "format": MODEL_FORMAT, "architecture": ARCHITECTURE,
            "stateDim": STATE_DIM, "actionDim": ACTION_DIM,
            "stateVersion": STATE_VERSION, "actionVersion": ACTION_VERSION,
            "paramCount": policy.param_count, "cardNames": policy.card_names,
        }

    def _manifest_base(self, *, hardware: dict[str, Any], env_version: str, model_meta: dict[str, Any]) -> dict[str, Any]:
        cfg = self.cfg
        return {
            "format": TRAIN_FORMAT,
            "runId": self.run_id,
            "label": self.label,
            "seed": self.seed,
            "decks": self.decks,
            "deckNames": self.deck_names,
            "mode": self.mode,
            "opponent": self.opponent or None,
            "learnerDeck": self.learner_deck if self.mode == "asymmetric" else None,
            "learnerSide": "Dragapult" if self.mode == "asymmetric" else "both seats (shared self-play policy)",
            "initFrom": self.init_from,
            "config": {
                **{k: cfg[k] for k in ("iterations", "gamesPerIter", "maxSteps", "epochs", "minibatch", "lr",
                                        "entropyBeta", "entropyBetaEnd", "valueCoef", "clip", "gamma", "checkpointEvery",
                                        "hidden", "hidden2")},
                "reward": {"prizeWeight": cfg["prizeWeight"], "damageWeight": cfg["damageWeight"], "terminalWeight": cfg["terminalWeight"]},
                "concurrency": int(hardware.get("workerPoolProcesses", 1)),
                "algorithm": self.algorithm,
                "learner": "PyTorch PPO, CUDA/CPU learner; JS/Bun environment and rollout workers",
            },
            "hardware": hardware,
            "workerProcesses": int(hardware.get("workerPoolProcesses", 1)),
            "envVersion": env_version,
            "model": model_meta,
        }

    def actor_payload(self) -> dict[str, Any]:
        assert self.policy is not None
        return self.policy.actor_payload()

    def mark_failed(self, error: str) -> None:
        if not self.manifest:
            return
        self.manifest["status"] = "failed"
        self.manifest["error"] = error
        self.manifest["updatedAt"] = utc_now()
        try:
            atomic_write_json(self.paths["manifest"], self.manifest)
        except Exception:
            pass
