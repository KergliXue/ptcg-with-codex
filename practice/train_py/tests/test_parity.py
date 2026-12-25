"""End-to-end JS-reference vs Python/CUDA PPO parity and artifact compatibility."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys

import numpy as np
import pytest

from practice.train_py.model import PARAM_NAMES
from practice.train_py.rollout import find_bun

REPO = Path(__file__).resolve().parents[3]


def _read_metrics(path: Path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def _train_both(tmp_path: Path):
    """Fresh random model, identical seed: JS original vs Python/Bun/CUDA learner."""
    bun = find_bun()
    js_root = tmp_path / "js"
    py_root = tmp_path / "py"
    common = ["--run", "parity", "--seed", "parity-v1", "--iterations", "2", "--games", "2",
              "--max-steps", "80", "--epochs", "2", "--minibatch", "64", "--checkpoint-every", "1", "--label", "parity"]
    js = subprocess.run([bun, "practice/train/train.mjs", "--root", str(js_root), *common], cwd=REPO,
                        capture_output=True, text=True, encoding="utf-8", timeout=120)
    assert js.returncode == 0, js.stderr + js.stdout
    plan = {
        "format": "ptcg-python-plan-v1", "workers": 2, "device": "cuda" if _cuda_available() else "cpu",
        "runs": [{
            "runId": "parity", "label": "parity", "seed": "parity-v1", "decks": [1, 1],
            "iterations": 2, "gamesPerIter": 2, "maxSteps": 80, "epochs": 2, "minibatch": 64, "checkpointEvery": 1,
        }],
    }
    plan_file = tmp_path / "plan.json"
    plan_file.write_text(json.dumps(plan), encoding="utf-8")
    env = dict(os.environ, PYTHONIOENCODING="utf-8")
    py = subprocess.run([sys.executable, "-m", "practice.train_py.train", "--plan", str(plan_file), "--root", str(py_root),
                         "--workers", "2", "--device", plan["device"]], cwd=REPO, env=env,
                        capture_output=True, text=True, encoding="utf-8", timeout=180)
    assert py.returncode == 0, py.stderr + py.stdout
    return js_root, py_root


def _cuda_available() -> bool:
    import torch
    return torch.cuda.is_available()


def test_js_and_python_ppo_match_to_double_precision(tmp_path):
    js_root, py_root = _train_both(tmp_path)
    js_run, py_run = js_root / "runs" / "parity", py_root / "runs" / "parity"
    js_metrics, py_metrics = _read_metrics(js_run / "metrics.jsonl"), _read_metrics(py_run / "metrics.jsonl")
    assert [m["iteration"] for m in js_metrics] == [1, 2]
    assert [m["iteration"] for m in py_metrics] == [1, 2]
    for a, b in zip(js_metrics, py_metrics):
        # Same frozen actor produced identical counts/returns; lucky seeds are
        # fully checked by the deterministic RNG test.
        assert a["steps"] == b["steps"] and a["games"] == b["games"]
        for key in ("policyLoss", "valueLoss", "entropy", "approxKL", "gradNorm"):
            assert abs(a[key] - b[key]) < 1.05e-5, (key, a[key], b[key])
        assert abs(a["clipFrac"] - b["clipFrac"]) < 1.05e-5

    for name in ("iter-000.json", "iter-001.json", "iter-002.json"):
        js_cp = json.loads((js_run / "checkpoints" / name).read_text(encoding="utf-8"))
        py_cp = json.loads((py_run / "checkpoints" / name).read_text(encoding="utf-8"))
        assert js_cp["format"] == py_cp["format"] == "ptcg-policy-v1"
        for key in PARAM_NAMES:
            a, b = np.array(js_cp["weights"][key]), np.array(py_cp["weights"][key])
            assert a.shape == b.shape
            diff = float(np.abs(a - b).max())
            assert diff < 1e-10, (name, key, diff)
        if name != "iter-000.json":
            assert py_cp["optimizer"]["adamT"] == js_cp["optimizer"]["adamT"] > 0
            assert py_cp["optimizer"]["gradSteps"] == js_cp["optimizer"]["gradSteps"] > 0
            for moment in ("adamM", "adamV"):
                for key in ("W1", "Wa", "ba"):
                    a, b = np.array(js_cp["optimizer"][moment][key]), np.array(py_cp["optimizer"][moment][key])
                    assert float(np.abs(a - b).max()) < 1e-13, (name, moment, key)


def test_python_artifacts_load_replay_and_resume_in_js(tmp_path):
    _js_root, py_root = _train_both(tmp_path)
    bun = find_bun()
    # 1) JS carries the REPLAY audit for all four Python-generated games.
    replay = subprocess.run([bun, "practice/train/validate.mjs", "--root", str(py_root), "--run", "parity"], cwd=REPO,
                            capture_output=True, text=True, encoding="utf-8", timeout=60)
    assert replay.returncode == 0, replay.stderr + replay.stdout
    report = json.loads(replay.stdout)
    assert report == {**report, "checked": 4, "pass": 4, "fail": 0}

    # 2) Native JS PolicyModel can load the Python checkpoint including Adam.
    script = (
        "import fs from 'node:fs'; import path from 'node:path';"
        "import { PolicyModel } from './practice/train/model.mjs';"
        "const root = process.env.PTCG_TEST_ROOT;"
        "const cp = JSON.parse(fs.readFileSync(path.join(root,'runs/parity/checkpoints/iter-002.json'),'utf8'));"
        "const m = PolicyModel.fromJSON(cp);"
        "console.log(JSON.stringify({params:m.paramCount(), adamT:m.adamT, gradSteps:m.gradSteps}));"
    )
    proc = subprocess.run([bun, "-e", script], cwd=REPO, env=dict(os.environ, PTCG_TEST_ROOT=str(py_root)),
                          capture_output=True, text=True, encoding="utf-8", timeout=60)
    assert proc.returncode == 0, proc.stderr + proc.stdout
    assert json.loads(proc.stdout.strip()) == {"params": 72969, "adamT": 12, "gradSteps": 12}

    # 3) JS --resume loads Python's weights+Adam and can continue by itself.
    cont = subprocess.run([bun, "practice/train/train.mjs", "--run", "parity", "--root", str(py_root), "--resume"], cwd=REPO,
                          capture_output=True, text=True, encoding="utf-8", timeout=120)
    assert cont.returncode == 0, cont.stderr + cont.stdout
    manifest = json.loads((py_root / "runs/parity/manifest.json").read_text(encoding="utf-8"))
    assert manifest["status"] == "completed" and manifest["reachedIteration"] == 2
