"""Cross-language RNG parity and checkpoint rollback tests."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess

from practice.train_py.rng import seeded_random
from practice.train_py.rollout import find_bun
from practice.train_py.runs import RunJob, read_jsonl

REPO = Path(__file__).resolve().parents[3]


def test_python_rng_matches_js_double_outputs():
    seeds = ["dragapult01-a-v1:dragapult01-a:it41:g0", "sample:abc", "中文种子"]
    bun = find_bun()
    for seed in seeds:
        script = (
            "import { seededRandom } from './practice/rng.mjs';"
            f"const r = seededRandom({json.dumps(seed, ensure_ascii=False)});"
            "console.log(JSON.stringify(Array.from({length:32},()=>r())));"
        )
        proc = subprocess.run([bun, "-e", script], cwd=REPO, capture_output=True, text=True, encoding="utf-8", check=True)
        js_values = json.loads(proc.stdout.strip())
        rng = seeded_random(seed)
        py_values = [rng() for _ in range(32)]
        assert py_values == js_values


def test_trim_to_checkpoint_rolls_back_into_quarantine(tmp_path):
    root = tmp_path
    spec = {"runId": "trim-unit", "resume": True, "iterations": 3, "gamesPerIter": 2}
    paths = root / "runs" / "trim-unit"
    (paths / "checkpoints").mkdir(parents=True)
    (paths / "manifest.json").write_text(json.dumps({"runId": "trim-unit", "checkpoints": [{"iteration": 1, "label": "iter-001"}]}), encoding="utf-8")
    metrics = [
        {"iteration": 1, "games": 2, "steps": 100, "totalSeconds": 5.0},
        {"iteration": 2, "games": 2, "steps": 200, "totalSeconds": 11.0},
        {"iteration": 3, "games": 2, "steps": 300, "totalSeconds": 18.0},
    ]
    (paths / "metrics.jsonl").write_text("".join(json.dumps(r) + "\n" for r in metrics), encoding="utf-8")
    index = [{"gameId": f"g{i}", "iteration": it} for i, it in enumerate([1, 1, 2, 2, 3, 3, 3])]
    (paths / "games").mkdir(parents=True)
    (paths / "games" / "index.jsonl").write_text("".join(json.dumps(r) + "\n" for r in index), encoding="utf-8")
    for it in (1, 2, 3):
        d = paths / "games" / f"iter-{it:03d}"
        d.mkdir()
        (d / "game.json").write_text("{}", encoding="utf-8")

    job = RunJob(spec, root)
    result = job.trim_to_checkpoint(2)
    assert result["totalGames"] == 4
    assert result["totalSteps"] == 300
    assert result["totalSeconds"] == 11.0
    assert [m["iteration"] for m in read_jsonl(paths / "metrics.jsonl")] == [1, 2]
    kept_index = read_jsonl(paths / "games" / "index.jsonl")
    assert [g["iteration"] for g in kept_index] == [1, 1, 2, 2]
    # Only iterations strictly newer than the latest checkpoint are moved.
    assert not (paths / "games" / "iter-003").exists()
    assert (paths / "games" / "iter-001").exists() and (paths / "games" / "iter-002").exists()
    moved = list((paths / "rolled-back").glob("*/iter-003/game.json"))
    assert len(moved) == 1
