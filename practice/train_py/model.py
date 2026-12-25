"""PyTorch implementation of the JS ptcg-policy-v1 MLP (64-64, tanh).

Architecture / checkpoint schema follow practice/train/model.mjs. Parameter
updates intentionally mirror its clipped-PPO objective and Adam recipe so old
JS runs can resume with their weights and Adam moments, and new checkpoints are
directly loadable by the existing Bun viewer/evaluator.
"""
from __future__ import annotations

import copy
from datetime import datetime, timezone
import json
import os
from pathlib import Path
from typing import Any

import numpy as np
import torch

STATE_DIM = 1222
ACTION_DIM = 324
STATE_VERSION = "view-v2"
ACTION_VERSION = "action-v2"
MODEL_FORMAT = "ptcg-policy-v1"
ARCHITECTURE = "mlp2-tanh-64-64"
PARAM_NAMES = ("W1", "b1", "W2", "b2", "wv", "bv", "Wa", "ba")
BETA1 = 0.9
BETA2 = 0.999
ADAM_EPS = 1e-8
# The reference JS actor/learner is entirely IEEE-754 double. Keeping the
# tiny 73k-parameter learner in float64 costs little on CUDA and reproduces
# the JS objective closely; float32 Adam amplified 1e-8 softmax noise on
# shared action-kind features into spurious ~lr-sized updates.
DTYPE = torch.float64


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def atomic_write_json(path: str | os.PathLike[str], value: Any, *, indent: int | None = None) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    # ensure_ascii=False preserves Chinese labels, as the JS trainer does.
    with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(value, fh, ensure_ascii=False, indent=indent, separators=None if indent else (",", ":"))
    os.replace(tmp, path)


def read_json(path: str | os.PathLike[str]) -> Any:
    # utf-8-sig transparently accepts Windows PowerShell's UTF-8 BOM as well
    # as the plain UTF-8 written by JS/Python.
    with open(path, "r", encoding="utf-8-sig") as fh:
        return json.load(fh)


def resolve_device(name: str = "auto") -> torch.device:
    if name == "auto":
        return torch.device("cuda" if torch.cuda.is_available() else "cpu")
    device = torch.device(name)
    if device.type == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("CUDA requested but torch.cuda.is_available() is False")
    return device


def _shapes(hidden: int, hidden2: int) -> dict[str, tuple[int, ...]]:
    return {
        "W1": (hidden, STATE_DIM), "b1": (hidden,),
        "W2": (hidden2, hidden), "b2": (hidden2,),
        "wv": (hidden2,), "bv": (1,),
        "Wa": (ACTION_DIM, hidden2), "ba": (ACTION_DIM,),
    }


class TorchPolicy:
    """Trainable policy/value network with faithful JS-compatible state."""

    def __init__(self, data: dict[str, Any], device: torch.device | str = "cpu"):
        if data.get("format") != MODEL_FORMAT:
            raise ValueError(f"unknown model format: {data.get('format')!r}")
        if data.get("stateDim") != STATE_DIM or data.get("actionDim") != ACTION_DIM:
            raise ValueError("model feature dimensions do not match Python learner")
        if data.get("stateVersion") != STATE_VERSION or data.get("actionVersion") != ACTION_VERSION:
            raise ValueError("model feature versions do not match Python learner")
        cfg = data.get("config") or {}
        self.hidden = int(cfg.get("hidden", 64))
        self.hidden2 = int(cfg.get("hidden2", 64))
        self.device = torch.device(device)
        self.dim = STATE_DIM
        self.actions = ACTION_DIM
        self.shapes = _shapes(self.hidden, self.hidden2)
        self.card_names = list(data.get("cardNames") or [])
        self.model_seed = str(data.get("seed", "model"))
        self.source_created_at = data.get("createdAt")
        self.source_meta = copy.deepcopy(data.get("meta") or {})

        weights = data.get("weights") or {}
        params: dict[str, torch.Tensor] = {}
        for name in PARAM_NAMES:
            if name not in weights:
                raise ValueError(f"missing weight tensor {name}")
            arr = np.asarray(weights[name], dtype=np.float64)
            if arr.size != int(np.prod(self.shapes[name])):
                raise ValueError(f"weight {name} has {arr.size} values, expected {int(np.prod(self.shapes[name]))}")
            if name == "Wa":
                # JS stores Wa[k * ACTION_DIM + actionFeature] (hidden-major);
                # PyTorch keeps (ACTION_DIM, hidden2) so h2 @ Wa.T works.
                arr = arr.reshape(self.hidden2, ACTION_DIM).T
            else:
                arr = arr.reshape(self.shapes[name])
            t = torch.from_numpy(arr.copy()).to(device=self.device, dtype=DTYPE)
            t.requires_grad_(True)
            params[name] = t
        self.params = params
        self._parameters = [params[n] for n in PARAM_NAMES]

        # Optimizer moments. Older JS checkpoints predate persistence: their
        # moments restart at zero (documented handoff trade-off), weights stay.
        opt = data.get("optimizer") or {}
        self.adam_m = {n: torch.zeros(self.shapes[n], dtype=DTYPE, device=self.device) for n in PARAM_NAMES}
        self.adam_v = {n: torch.zeros(self.shapes[n], dtype=DTYPE, device=self.device) for n in PARAM_NAMES}
        self.adam_t = int(opt.get("adamT") or 0)
        self.grad_steps = int(opt.get("gradSteps") or 0)
        if opt.get("adamM") and opt.get("adamV"):
            for name in PARAM_NAMES:
                m = np.asarray(opt["adamM"][name], dtype=np.float64)
                v = np.asarray(opt["adamV"][name], dtype=np.float64)
                if m.size != self.params[name].numel() or v.size != self.params[name].numel():
                    raise ValueError(f"optimizer state {name} size mismatch")
                if name == "Wa":
                    m = m.reshape(self.hidden2, ACTION_DIM).T
                    v = v.reshape(self.hidden2, ACTION_DIM).T
                else:
                    m = m.reshape(self.shapes[name])
                    v = v.reshape(self.shapes[name])
                self.adam_m[name].copy_(torch.from_numpy(m.copy()))
                self.adam_v[name].copy_(torch.from_numpy(v.copy()))
        self.has_restored_adam = bool(opt.get("adamM") and opt.get("adamV"))
        self.param_count = sum(p.numel() for p in self._parameters)

    @staticmethod
    def _js_flat(name: str, tensor: torch.Tensor) -> np.ndarray:
        """Flatten a parameter/moment back to the JS checkpoint layout."""
        arr = tensor.detach().cpu().numpy()
        # Wa is transposed on the PyTorch side; JS/JSON is hidden-major.
        if name == "Wa":
            arr = arr.T
        return np.ascontiguousarray(arr).reshape(-1).astype(np.float64)

    def reset_optimizer(self) -> None:
        """Fresh Adam trajectory (used when warm-starting a new objective)."""
        for n in PARAM_NAMES:
            self.adam_m[n].zero_()
            self.adam_v[n].zero_()
        self.adam_t = 0
        self.grad_steps = 0
        self.has_restored_adam = False
        self.source_meta = {}

    # ------------------------------------------------------------------ IO
    def actor_payload(self) -> dict[str, Any]:
        """Checkpoint subset the Bun rollout PolicyModel needs (no Adam arrays)."""
        return {
            "format": MODEL_FORMAT,
            "architecture": ARCHITECTURE,
            "stateDim": STATE_DIM,
            "actionDim": ACTION_DIM,
            "stateVersion": STATE_VERSION,
            "actionVersion": ACTION_VERSION,
            "cardNames": self.card_names,
            "config": {"hidden": self.hidden, "hidden2": self.hidden2},
            "seed": self.model_seed,
            "weights": self._weights_as_lists(),
        }

    def _weights_as_lists(self) -> dict[str, list[float]]:
        return {n: self._js_flat(n, self.params[n]).tolist() for n in PARAM_NAMES}

    def checkpoint(self, meta: dict[str, Any]) -> dict[str, Any]:
        weights = self._weights_as_lists()
        adam_m = {n: self._js_flat(n, self.adam_m[n]).tolist() for n in PARAM_NAMES}
        adam_v = {n: self._js_flat(n, self.adam_v[n]).tolist() for n in PARAM_NAMES}
        return {
            "format": MODEL_FORMAT,
            "architecture": ARCHITECTURE,
            "stateDim": STATE_DIM,
            "actionDim": ACTION_DIM,
            "stateVersion": STATE_VERSION,
            "actionVersion": ACTION_VERSION,
            "cardNames": self.card_names,
            "config": {"hidden": self.hidden, "hidden2": self.hidden2},
            "seed": self.model_seed,
            "weights": weights,
            "optimizer": {"adamT": self.adam_t, "gradSteps": self.grad_steps, "adamM": adam_m, "adamV": adam_v},
            "meta": meta,
            "createdAt": utc_now(),
        }

    # ----------------------------------------------------------- forward
    def forward_batch(self, x: torch.Tensor, features: torch.Tensor, mask: torch.Tensor) -> dict[str, torch.Tensor]:
        """Batched forward.

        x: (B, 870); features: (B, M, 200) sparse action features made
        dense; mask: (B, M) bool, true for real candidate actions.
        """
        p = self.params
        h1 = torch.tanh(x @ p["W1"].t() + p["b1"])
        h2 = torch.tanh(h1 @ p["W2"].t() + p["b2"])
        value = (h2 @ p["wv"] + p["bv"][0])
        # JS indexes Wa[k * A + idx]: idx is the action-feature column, k hidden.
        # Equivalent: each of the 200 action-feature indices owns a Wa row.
        scores = h2 @ p["Wa"].t() + p["ba"]  # (B, 200)
        logits = torch.einsum("bma,ba->bm", features, scores)
        logits = logits.masked_fill(~mask, -1.0e9)
        return {"logits": logits, "value": value}

    # ------------------------------------------------------------- update
    def ppo_update(
        self,
        samples: list[dict[str, Any]],
        *,
        gamma: float,
        epochs: int,
        minibatch: int,
        lr: float,
        entropy_beta: float,
        value_coef: float,
        clip: float,
        shuffle_rng,
    ) -> dict[str, Any]:
        """Clipped PPO update with JS-identical accumulation and Adam.

        Advantages are normalised in float64 over the whole iteration. Each
        minibatch is mean-normalised by its size, its gradient norm clipped to
        1.0 and applied with one Adam step. The entropy term and KL/clip
        diagnostics follow practice/train/model.mjs.
        """
        if not samples:
            raise ValueError("PPO update requires at least one sample")
        n = len(samples)
        x_all = np.empty((n, STATE_DIM), dtype=np.float64)
        chosen_all = np.empty(n, dtype=np.int64)
        old_logp_all = np.empty(n, dtype=np.float64)
        old_value_all = np.empty(n, dtype=np.float64)
        target_all = np.empty(n, dtype=np.float64)
        for i, s in enumerate(samples):
            x_all[i] = s["x"]
            chosen_all[i] = s["chosen"]
            old_logp_all[i] = s["oldLogp"]
            old_value_all[i] = s["oldValue"]
            target_all[i] = s["target"]
        advantages_raw = target_all - old_value_all
        adv_mean = float(np.mean(advantages_raw))
        adv_std = float(np.std(advantages_raw))  # population std, like JS helper
        if not np.isfinite(adv_std) or adv_std < 1e-8:
            adv_std = 1.0
        adv_all = ((advantages_raw - adv_mean) / adv_std).astype(np.float64)

        device = self.device
        x_dev = torch.from_numpy(x_all).to(device)
        target_dev = torch.from_numpy(target_all.astype(np.float64)).to(device)
        old_logp_dev = torch.from_numpy(old_logp_all.astype(np.float64)).to(device)
        adv_dev = torch.from_numpy(adv_all).to(device)
        chosen_dev = torch.from_numpy(chosen_all).to(device)

        policy_losses: list[float] = []
        value_losses: list[float] = []
        entropies: list[float] = []
        kls: list[float] = []
        clips: list[float] = []
        grad_norms: list[float] = []

        # JS keeps one `order` array and Fisher-Yates shuffles it in place each
        # epoch with the continuing seeded RNG. Reproduce that exactly.
        order = list(range(n))
        for _epoch in range(epochs):
            for i in range(n - 1, 0, -1):
                j = int(shuffle_rng() * (i + 1))
                order[i], order[j] = order[j], order[i]
            for start in range(0, n, minibatch):
                batch_idx = order[start:start + minibatch]
                bsz = len(batch_idx)
                idx_tensor = torch.tensor(batch_idx, dtype=torch.long, device=device)
                xb = x_dev.index_select(0, idx_tensor)
                chosen_b = chosen_dev.index_select(0, idx_tensor)
                old_logp_b = old_logp_dev.index_select(0, idx_tensor)
                adv_b = adv_dev.index_select(0, idx_tensor)
                target_b = target_dev.index_select(0, idx_tensor)

                # Densify only the candidate actions in this minibatch.
                max_actions = max(len(samples[i]["features"]) for i in batch_idx)
                dense = np.zeros((bsz, max_actions, ACTION_DIM), dtype=np.float64)
                mask_np = np.zeros((bsz, max_actions), dtype=bool)
                for row, sample_index in enumerate(batch_idx):
                    feats = samples[sample_index]["features"]
                    for a, feat in enumerate(feats):
                        dense[row, a, feat["indices"]] = feat["values"]
                        mask_np[row, a] = True
                features_b = torch.from_numpy(dense).to(device)
                mask_b = torch.from_numpy(mask_np).to(device)

                self.zero_grad()
                out = self.forward_batch(xb, features_b, mask_b)
                logits, value = out["logits"], out["value"]
                log_probs = torch.log_softmax(logits, dim=1)
                probs = torch.exp(log_probs)
                new_logp = log_probs.gather(1, chosen_b.unsqueeze(1)).squeeze(1)
                entropy = -(probs * log_probs).sum(dim=1)
                # A forced (single-candidate) decision has p=1, logp=0 and
                # entropy=0 exactly in the JS reference, so both policy and
                # entropy gradients are exactly zero. Float32 softmax with
                # padded rows can leave ~1e-8 residue; Adam would amplify that
                # noise into a full-size spurious update, so enforce the exact
                # mathematical zero for these rows.
                forced = (mask_b.sum(dim=1) == 1)
                new_logp = torch.where(forced, torch.zeros_like(new_logp), new_logp)
                entropy = torch.where(forced, torch.zeros_like(entropy), entropy)
                ratio = torch.exp(torch.clamp(new_logp - old_logp_b, min=-20.0, max=20.0))

                # Exact JS clipped-surrogate coefficients, treated as constants
                # for backprop (their dependence on logits is not differentiated).
                coef = adv_b * ratio
                clipped = ((adv_b > 0) & (ratio > 1.0 + clip)) | ((adv_b < 0) & (ratio < 1.0 - clip))
                coef = torch.where(clipped, torch.zeros_like(coef), coef)
                one_hot = torch.nn.functional.one_hot(chosen_b, num_classes=max_actions).to(probs.dtype)
                ga = coef.unsqueeze(1) * (probs - one_hot) + entropy_beta * probs * (log_probs + entropy.unsqueeze(1))
                ga = torch.where(forced.unsqueeze(1), torch.zeros_like(ga), ga)
                policy_surrogate = (ga.detach() * logits).sum() / float(bsz)
                value_loss = 0.5 * value_coef * ((value - target_b) ** 2).mean()
                loss = policy_surrogate + value_loss
                loss.backward()
                grad_norms.append(self._apply_adam(lr=lr, clip_norm=1.0))

                with torch.no_grad():
                    ratio_d = ratio.detach().double()
                    unclipped = (adv_b.double() * ratio_d)
                    clipped_value = (adv_b.double() * torch.clamp(ratio_d, 1.0 - clip, 1.0 + clip))
                    policy_loss_per = -torch.minimum(unclipped, clipped_value)
                    value_loss_per = 0.5 * ((value.detach().double() - target_b.double()) ** 2)
                    kl_per = (ratio_d - 1.0) - torch.log(torch.clamp(ratio_d, min=1e-12))
                    policy_losses.extend(policy_loss_per.cpu().tolist())
                    value_losses.extend(value_loss_per.cpu().tolist())
                    entropies.extend(entropy.detach().double().cpu().tolist())
                    kls.extend(kl_per.cpu().tolist())
                    clips.extend(clipped.detach().double().cpu().tolist())

        def _mean(values: list[float]) -> float:
            return float(sum(values) / len(values)) if values else 0.0

        return {
            "policyLoss": round(_mean(policy_losses), 5),
            "valueLoss": round(_mean(value_losses), 5),
            "entropy": round(_mean(entropies), 5),
            "approxKL": round(_mean(kls), 6),
            "clipFrac": round(_mean(clips), 5),
            "gradNorm": round(_mean(grad_norms), 4),
            "advantageMean": adv_mean,
            "advantageStd": adv_std,
            "samples": n,
        }

    # ---------------------------------------------------------- optimizer
    def zero_grad(self) -> None:
        for p in self._parameters:
            p.grad = None

    @torch.no_grad()
    def _apply_adam(self, lr: float, clip_norm: float = 1.0) -> float:
        grads = [p.grad for p in self._parameters]
        norm_sq = torch.zeros((), dtype=DTYPE, device=self.device)
        for g in grads:
            if g is not None:
                norm_sq = norm_sq + (g * g).sum()
        norm = float(torch.sqrt(norm_sq).item())
        scale = clip_norm / norm if norm > clip_norm else 1.0
        self.adam_t += 1
        bc1 = 1.0 - BETA1 ** self.adam_t
        bc2 = 1.0 - BETA2 ** self.adam_t
        for name, p in zip(PARAM_NAMES, self._parameters):
            g = p.grad
            if g is None:
                continue
            m = self.adam_m[name]
            v = self.adam_v[name]
            if scale != 1.0:
                g = g * scale
            m.mul_(BETA1).add_(g, alpha=1.0 - BETA1)
            v.mul_(BETA2).addcmul_(g, g, value=1.0 - BETA2)
            m_hat = m / bc1
            v_hat = v / bc2
            p.addcdiv_(m_hat, torch.sqrt(v_hat) + ADAM_EPS, value=-lr)
        self.grad_steps += 1
        return norm
