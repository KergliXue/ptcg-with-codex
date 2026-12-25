"""Async pool of persistent Bun rollout worker processes."""
from __future__ import annotations

import asyncio
from collections import OrderedDict
import json
import os
from pathlib import Path
import shutil
import sys
from typing import Any

MAX_CACHED_POLICIES = 24  # keep in sync with practice/train/python_worker.mjs


class WorkerFailure(RuntimeError):
    pass


def find_bun() -> str:
    """Locate Bun 1.3.14 without requiring it on PATH."""
    candidates: list[str] = []
    if os.environ.get("PTCG_BUN"):
        candidates.append(os.environ["PTCG_BUN"])
    for name in ("bun.exe", "bun"):
        found = shutil.which(name)
        if found:
            candidates.append(found)
    local = os.environ.get("LOCALAPPDATA")
    if local:
        npx_root = Path(local) / "npm-cache" / "_npx"
        if npx_root.is_dir():
            # Prefer the npx package entry (not the optional baseline build).
            for p in sorted(npx_root.glob("*/node_modules/bun/bin/bun.exe")):
                candidates.append(str(p))
    for candidate in candidates:
        if Path(candidate).is_file():
            return candidate
    raise FileNotFoundError(
        "找不到 Bun 1.3.14。先运行 `npx.cmd --yes bun@1.3.14 --version`，或设置 PTCG_BUN 指向 bun.exe。"
    )


class Worker:
    def __init__(self, index: int, proc: asyncio.subprocess.Process, log_handle, log_path: Path):
        self.index = index
        self.proc = proc
        self.log_handle = log_handle
        self.log_path = log_path
        self.loaded: "OrderedDict[str, None]" = OrderedDict()
        self.tasks_done = 0
        self.games_done = 0
        self.total_service_s = 0.0
        self.last_health: dict[str, Any] = {}

    def log_tail(self, limit: int = 2000) -> str:
        try:
            data = self.log_path.read_bytes()
            return data[-limit:].decode("utf-8", errors="replace")
        except OSError:
            return ""


class RolloutPool:
    def __init__(self, size: int, root: Path, *, repo_root: Path | None = None, bun: str | None = None):
        self.size = int(size)
        if self.size < 1:
            raise ValueError("worker pool size must be >= 1")
        self.root = Path(root).resolve()
        self.repo_root = Path(repo_root).resolve() if repo_root else Path(__file__).resolve().parents[2]
        self.bun = bun or find_bun()
        self.log_dir = self.root / "python_artifacts" / "worker-logs"
        self.workers: list[Worker] = []
        self._next_id = 0

    async def start(self) -> "RolloutPool":
        self.log_dir.mkdir(parents=True, exist_ok=True)
        worker_script = self.repo_root / "practice" / "train" / "python_worker.mjs"
        for index in range(self.size):
            log_path = self.log_dir / f"worker-{index:02d}.log"
            handle = open(log_path, "wb", buffering=0)
            env = dict(os.environ)
            env.setdefault("PYTHONIOENCODING", "utf-8")
            proc = await asyncio.create_subprocess_exec(
                self.bun, str(worker_script),
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=handle,
                cwd=str(self.repo_root),
                env=env,
                limit=256 * 1024 * 1024,
            )
            worker = Worker(index, proc, handle, log_path)
            self.workers.append(worker)
        # Verify every process can speak the protocol before any training runs.
        health = await asyncio.gather(*(self._request(w, {"op": "ping"}, timeout=60.0) for w in self.workers))
        for worker, response in zip(self.workers, health):
            worker.last_health = {k: response.get(k) for k in ("bun", "envVersion", "pid")}
        return self

    def _id(self) -> int:
        self._next_id += 1
        return self._next_id

    async def _request(self, worker: Worker, payload: dict[str, Any], timeout: float | None = None) -> dict[str, Any]:
        if worker.proc.returncode is not None:
            raise WorkerFailure(f"worker {worker.index} exited with {worker.proc.returncode}: {worker.log_tail()}")
        req = dict(payload)
        req["id"] = self._id()
        data = json.dumps(req, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n"
        try:
            worker.proc.stdin.write(data)
            await worker.proc.stdin.drain()
            raw = await (asyncio.wait_for(worker.proc.stdout.readline(), timeout) if timeout else worker.proc.stdout.readline())
        except (BrokenPipeError, ConnectionResetError) as exc:
            raise WorkerFailure(f"worker {worker.index} pipe failed: {exc}; log: {worker.log_tail()}") from exc
        except asyncio.TimeoutError as exc:
            raise WorkerFailure(f"worker {worker.index} timed out; log: {worker.log_tail()}") from exc
        if not raw:
            raise WorkerFailure(f"worker {worker.index} closed stdout (exit {worker.proc.returncode}): {worker.log_tail()}")
        try:
            response = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise WorkerFailure(f"worker {worker.index} emitted non-protocol output: {raw[:300]!r}; log: {worker.log_tail()}") from exc
        if not response.get("ok"):
            raise WorkerFailure(f"worker {worker.index} request failed: {response.get('error')}")
        return response

    async def create_model(self, seed: str, *, hidden: int = 64, hidden2: int = 64, meta: dict[str, Any] | None = None) -> dict[str, Any]:
        response = await self._request(self.workers[0], {
            "op": "create_model", "seed": seed, "hidden": hidden, "hidden2": hidden2, "meta": meta or {},
        }, timeout=120.0)
        return response["model"]

    async def _ensure_policy(self, worker: Worker, key: str, actor_payload: dict[str, Any]) -> None:
        if key in worker.loaded:
            worker.loaded.move_to_end(key)
            return
        # Re-serialise for each worker so only wire-sized data is copied.
        await self._request(worker, {"op": "load_policy", "key": key, "model": actor_payload}, timeout=120.0)
        worker.loaded[key] = None
        while len(worker.loaded) > MAX_CACHED_POLICIES:
            worker.loaded.popitem(last=False)

    async def rollout(self, worker_index: int, policy_key: str, actor_payload: dict[str, Any], payload: dict[str, Any]) -> list[dict[str, Any]]:
        worker = self.workers[worker_index]
        await self._ensure_policy(worker, policy_key, actor_payload)
        req = dict(payload)
        req["op"] = "rollout"
        req["policyKey"] = policy_key
        response = await self._request(worker, req)
        worker.tasks_done += 1
        worker.games_done += len(response["games"])
        return response["games"]

    async def rollout_dual(
        self,
        worker_index: int,
        policy_key_a: str,
        actor_a: dict[str, Any],
        policy_key_b: str,
        actor_b: dict[str, Any],
        payload: dict[str, Any],
    ) -> list[dict[str, Any]]:
        worker = self.workers[worker_index]
        await self._ensure_policy(worker, policy_key_a, actor_a)
        await self._ensure_policy(worker, policy_key_b, actor_b)
        req = dict(payload)
        req["op"] = "rollout_dual"
        req["policyKeyA"] = policy_key_a
        req["policyKeyB"] = policy_key_b
        response = await self._request(worker, req)
        worker.tasks_done += 1
        worker.games_done += len(response["games"])
        return response["games"]

    async def close(self) -> None:
        for worker in self.workers:
            try:
                if worker.proc.returncode is None:
                    # Best-effort graceful quit; never hang shutdown on a dead child.
                    try:
                        worker.proc.stdin.write(json.dumps({"id": self._id(), "op": "quit"}).encode() + b"\n")
                        await asyncio.wait_for(worker.proc.stdin.drain(), timeout=2.0)
                        await asyncio.wait_for(worker.proc.wait(), timeout=5.0)
                    except Exception:
                        worker.proc.terminate()
                        try:
                            await asyncio.wait_for(worker.proc.wait(), timeout=5.0)
                        except asyncio.TimeoutError:
                            worker.proc.kill()
                            await worker.proc.wait()
            finally:
                try:
                    worker.log_handle.close()
                except Exception:
                    pass
