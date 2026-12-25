// A small, from-scratch neural policy/value network implemented in TypeScript-
// free JavaScript with explicit forward/backward passes and Adam. No ML
// framework, no pretrained weights, no external data.

import { seededRandom, normalizeSeed } from '../rng.mjs';
import {
  STATE_DIM, ACTION_DIM, STATE_VERSION, ACTION_VERSION, CARD_NAMES,
} from './features.mjs';

export const MODEL_FORMAT = 'ptcg-policy-v1';
export const ARCHITECTURE = 'mlp2-tanh-64-64';
export const HIDDEN = 64;
export const HIDDEN2 = 64;

function rngFor(seed) {
  return seededRandom(normalizeSeed(seed));
}
function randn(rng) {
  let u = 0, v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
function zeros(n) { return new Float64Array(n); }
function arraysEqual(a, b) { return a.length === b.length && a.every((v, i) => v === b[i]); }

function softmax(logits, temperature = 1) {
  const n = logits.length;
  const out = new Float64Array(n);
  let max = -Infinity;
  for (let i = 0; i < n; i++) {
    const z = temperature === 1 ? logits[i] : logits[i] / temperature;
    if (z > max) max = z;
  }
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const z = temperature === 1 ? logits[i] : logits[i] / temperature;
    out[i] = Math.exp(z - max);
    sum += out[i];
  }
  for (let i = 0; i < n; i++) out[i] /= sum;
  return out;
}
function entropyOf(probs) {
  let h = 0;
  for (let i = 0; i < probs.length; i++) {
    const p = probs[i];
    if (p > 0) h -= p * Math.log(p);
  }
  return h;
}

export class PolicyModel {
  constructor({ seed = 'model', hidden = HIDDEN, hidden2 = HIDDEN2 } = {}) {
    this.seed = String(seed);
    this.hidden = hidden;
    this.hidden2 = hidden2;
    this.dim = STATE_DIM;
    this.actions = ACTION_DIM;
    this.version = 0;
    const rng = rngFor('init:' + this.seed);
    const sd1 = Math.sqrt(1 / this.dim);
    const sd2 = Math.sqrt(1 / hidden);
    const sdA = Math.sqrt(1 / hidden2);
    const W1 = zeros(hidden * this.dim), b1 = zeros(hidden);
    const W2 = zeros(hidden2 * hidden), b2 = zeros(hidden2);
    const wv = zeros(hidden2), bv = zeros(1);
    const Wa = zeros(hidden2 * this.actions), ba = zeros(this.actions);
    for (let i = 0; i < W1.length; i++) W1[i] = randn(rng) * sd1;
    for (let i = 0; i < W2.length; i++) W2[i] = randn(rng) * sd2;
    for (let i = 0; i < Wa.length; i++) Wa[i] = randn(rng) * sdA * 0.5;
    for (let i = 0; i < ba.length; i++) ba[i] = (rng() - 0.5) * 0.01;
    this.params = { W1, b1, W2, b2, wv, bv, Wa, ba };
    this.grads = this._zeroGrads();
    this.adamM = this._zeroGrads();
    this.adamV = this._zeroGrads();
    this.adamT = 0;
    this.gradSteps = 0;
  }

  _zeroGrads() {
    const g = {};
    for (const k of Object.keys(this.params)) g[k] = zeros(this.params[k].length);
    return g;
  }

  paramCount() {
    return Object.values(this.params).reduce((n, p) => n + p.length, 0);
  }

  encodeState(x) {
    const { W1, b1, W2, b2 } = this.params;
    const D = this.dim, H = this.hidden, H2 = this.hidden2;
    const h1 = new Float64Array(H), h2 = new Float64Array(H2);
    for (let h = 0; h < H; h++) {
      let z = b1[h];
      const base = h * D;
      for (let d = 0; d < D; d++) z += W1[base + d] * x[d];
      h1[h] = Math.tanh(z);
    }
    for (let k = 0; k < H2; k++) {
      let z = b2[k];
      const base = k * H;
      for (let i = 0; i < H; i++) z += W2[base + i] * h1[i];
      h2[k] = Math.tanh(z);
    }
    return { h1, h2 };
  }

  scoreActions(h2, features) {
    const { Wa, ba } = this.params;
    const H2 = this.hidden2, A = this.actions;
    const logits = new Float64Array(features.length);
    for (let a = 0; a < features.length; a++) {
      const f = features[a];
      let z = 0;
      for (let j = 0; j < f.indices.length; j++) {
        const idx = f.indices[j], val = f.values[j];
        let w = ba[idx];
        for (let k = 0; k < H2; k++) w += Wa[k * A + idx] * h2[k];
        z += w * val;
      }
      logits[a] = z;
    }
    return logits;
  }

  valueOf(h2) {
    const { wv, bv } = this.params;
    let v = bv[0];
    for (let k = 0; k < this.hidden2; k++) v += wv[k] * h2[k];
    return v;
  }

  forward(x, features) {
    const { h1, h2 } = this.encodeState(x);
    const logits = this.scoreActions(h2, features);
    return { h1, h2, logits, value: this.valueOf(h2) };
  }

  // Choose an action. sample=false is deterministic argmax. Returns the index,
  // log-probability and value so a collector can reuse them for PPO.
  choose(x, features, rng = null, { sample = true, temperature = 1 } = {}) {
    const { h1, h2, logits, value } = this.forward(x, features);
    const probs = softmax(logits, temperature);
    let index = 0;
    if (sample) {
      if (!rng) throw Error('sampling requires rng');
      let r = rng(), acc = 0;
      for (let i = 0; i < probs.length; i++) {
        acc += probs[i];
        if (r <= acc) { index = i; break; }
        index = i;
      }
    } else {
      let best = -Infinity;
      for (let i = 0; i < logits.length; i++) {
        if (logits[i] > best) { best = logits[i]; index = i; }
      }
    }
    const logp = Math.log(Math.max(1e-300, probs[index]));
    const ent = entropyOf(probs);
    return { index, logp, value, entropy: ent, probs, logits, h1, h2 };
  }

  zeroGrad() {
    for (const k of Object.keys(this.grads)) this.grads[k].fill(0);
  }

  // Accumulate one PPO sample's gradients. `scale` should be 1/batchSteps so
  // gradients are averaged over the batch. Returns scalar diagnostics.
  accumulatePPO({ x, features, chosen, oldLogp, advantage, target, clip = 0.2,
    entropyBeta = 0.01, valueCoef = 0.5, scale = 1 }) {
    const { h1, h2, logits, value } = this.forward(x, features);
    const probs = softmax(logits, 1);
    const newLogp = Math.log(Math.max(1e-300, probs[chosen]));
    const ratio = Math.exp(Math.max(-20, Math.min(20, newLogp - oldLogp)));
    const entropy = entropyOf(probs);
    const { W1, b1, W2, b2, wv, bv, Wa, ba } = this.params;
    const g = this.grads;
    const H = this.hidden, H2 = this.hidden2, A = this.actions;
    const dh2 = new Float64Array(H2);

    let clipped = false;
    let coef = advantage * ratio;
    if ((advantage > 0 && ratio > 1 + clip) || (advantage < 0 && ratio < 1 - clip)) {
      clipped = true;
      coef = 0;
    }
    const policyLoss = -Math.min(advantage * ratio, advantage * Math.max(1 - clip, Math.min(1 + clip, ratio)));

    // Policy gradient wrt action logits + entropy bonus. The action score is
    // bilinear in h2 and sparse features, so both Wa and h2 receive gradients.
    for (let a = 0; a < features.length; a++) {
      const p = probs[a];
      const logp = p > 0 ? Math.log(p) : -1e9;
      let ga = (coef * (p - (a === chosen ? 1 : 0)) +
        entropyBeta * p * (logp + entropy)) * scale;
      if (ga === 0) continue;
      const f = features[a];
      for (let j = 0; j < f.indices.length; j++) {
        const idx = f.indices[j], val = f.values[j];
        for (let k = 0; k < H2; k++) {
          const w = Wa[k * A + idx];
          g.Wa[k * A + idx] += ga * h2[k] * val;
          dh2[k] += ga * w * val;
        }
        g.ba[idx] += ga * val;
      }
    }

    // Value head and MSE loss.
    const dv = valueCoef * (value - target) * scale;
    for (let k = 0; k < H2; k++) {
      g.wv[k] += dv * h2[k];
      dh2[k] += dv * wv[k];
    }
    g.bv[0] += dv;

    // Backprop through the two tanh layers.
    const dz2 = new Float64Array(H2);
    for (let k = 0; k < H2; k++) dz2[k] = dh2[k] * (1 - h2[k] * h2[k]);
    const dh1 = new Float64Array(H);
    for (let k = 0; k < H2; k++) {
      const dz = dz2[k];
      if (dz === 0) continue;
      g.b2[k] += dz;
      const base = k * H;
      for (let i = 0; i < H; i++) {
        g.W2[base + i] += dz * h1[i];
        dh1[i] += W2[base + i] * dz;
      }
    }
    for (let i = 0; i < H; i++) {
      const dz = dh1[i] * (1 - h1[i] * h1[i]);
      if (dz === 0) continue;
      g.b1[i] += dz;
      const base = i * this.dim;
      for (let d = 0; d < this.dim; d++) {
        if (x[d] !== 0) g.W1[base + d] += dz * x[d];
      }
    }

    const kl = (ratio - 1) - Math.log(Math.max(1e-12, ratio));
    return {
      policyLoss, valueLoss: 0.5 * (value - target) ** 2, entropy,
      clipFrac: clipped ? 1 : 0, approxKL: kl, ratio,
    };
  }

  // Supervised behavior-cloning gradient (cross-entropy on a human/expert action).
  accumulateBC({ x, features, chosen, scale = 1 }) {
    const { h1, h2, logits } = this.forward(x, features);
    const probs = softmax(logits, 1);
    const pChosen = Math.max(1e-300, probs[chosen]);
    const loss = -Math.log(pChosen);
    const entropy = entropyOf(probs);
    const { W1, W2, Wa } = this.params;
    const g = this.grads;
    const H = this.hidden, H2 = this.hidden2, A = this.actions;
    const dh2 = new Float64Array(H2);

    for (let a = 0; a < features.length; a++) {
      const ga = (probs[a] - (a === chosen ? 1 : 0)) * scale;
      if (ga === 0) continue;
      const f = features[a];
      for (let j = 0; j < f.indices.length; j++) {
        const idx = f.indices[j], val = f.values[j];
        for (let k = 0; k < H2; k++) {
          const w = Wa[k * A + idx];
          g.Wa[k * A + idx] += ga * h2[k] * val;
          dh2[k] += ga * w * val;
        }
        g.ba[idx] += ga * val;
      }
    }

    const dz2 = new Float64Array(H2);
    for (let k = 0; k < H2; k++) dz2[k] = dh2[k] * (1 - h2[k] * h2[k]);
    const dh1 = new Float64Array(H);
    for (let k = 0; k < H2; k++) {
      const dz = dz2[k];
      if (dz === 0) continue;
      g.b2[k] += dz;
      const base = k * H;
      for (let i = 0; i < H; i++) {
        g.W2[base + i] += dz * h1[i];
        dh1[i] += W2[base + i] * dz;
      }
    }
    for (let i = 0; i < H; i++) {
      const dz = dh1[i] * (1 - h1[i] * h1[i]);
      if (dz === 0) continue;
      g.b1[i] += dz;
      const base = i * this.dim;
      for (let d = 0; d < this.dim; d++) {
        if (x[d] !== 0) g.W1[base + d] += dz * x[d];
      }
    }
    let best = 0;
    for (let a = 1; a < probs.length; a++) if (probs[a] > probs[best]) best = a;
    return { loss, entropy, correct: best === chosen ? 1 : 0 };
  }

  applyGradients({ lr = 3e-4, clipNorm = 1, weightDecay = 0 } = {}) {
    let norm = 0;
    for (const k of Object.keys(this.grads)) {
      const g = this.grads[k];
      for (let i = 0; i < g.length; i++) norm += g[i] * g[i];
    }
    norm = Math.sqrt(norm);
    const scale = norm > clipNorm ? clipNorm / norm : 1;
    this.adamT += 1;
    const beta1 = 0.9, beta2 = 0.999, eps = 1e-8;
    const bc1 = 1 - Math.pow(beta1, this.adamT);
    const bc2 = 1 - Math.pow(beta2, this.adamT);
    for (const k of Object.keys(this.params)) {
      const p = this.params[k], g = this.grads[k], m = this.adamM[k], v = this.adamV[k];
      for (let i = 0; i < p.length; i++) {
        const gi = g[i] * scale;
        m[i] = beta1 * m[i] + (1 - beta1) * gi;
        v[i] = beta2 * v[i] + (1 - beta2) * gi * gi;
        const mh = m[i] / bc1, vh = v[i] / bc2;
        p[i] -= lr * (mh / (Math.sqrt(vh) + eps) + weightDecay * p[i]);
      }
    }
    this.gradSteps += 1;
    return norm;
  }

  toJSON(meta = {}) {
    const weights = {};
    for (const k of Object.keys(this.params)) weights[k] = Array.from(this.params[k]);
    // Adam's first/second moments are part of the training state: without
    // them a resumed run restarts bias correction and changes its next
    // updates even though the weights are restored correctly.
    const adamM = {};
    const adamV = {};
    for (const k of Object.keys(this.params)) {
      adamM[k] = Array.from(this.adamM[k]);
      adamV[k] = Array.from(this.adamV[k]);
    }
    return {
      format: MODEL_FORMAT,
      architecture: ARCHITECTURE,
      stateDim: this.dim,
      actionDim: this.actions,
      stateVersion: STATE_VERSION,
      actionVersion: ACTION_VERSION,
      cardNames: CARD_NAMES,
      config: { hidden: this.hidden, hidden2: this.hidden2 },
      seed: this.seed,
      weights,
      optimizer: { adamT: this.adamT, gradSteps: this.gradSteps, adamM, adamV },
      meta,
      createdAt: new Date().toISOString(),
    };
  }

  static fromJSON(data) {
    if (data.format !== MODEL_FORMAT) throw Error(`未知模型格式 ${data.format}`);
    if (data.stateDim !== STATE_DIM || data.actionDim !== ACTION_DIM) throw Error('模型与当前特征维度不匹配');
    if (data.stateVersion !== STATE_VERSION || data.actionVersion !== ACTION_VERSION) throw Error('模型与当前特征版本不匹配');
    if (!arraysEqual(data.cardNames || [], CARD_NAMES)) throw Error('模型与当前卡牌词表不匹配');
    const model = new PolicyModel({ seed: data.seed || 'loaded', hidden: data.config?.hidden, hidden2: data.config?.hidden2 });
    for (const k of Object.keys(model.params)) {
      if (!data.weights?.[k] || data.weights[k].length !== model.params[k].length) {
        throw Error(`模型权重 ${k} 缺失或长度不匹配`);
      }
      model.params[k].set(data.weights[k]);
    }
    // Older checkpoints predate optimizer persistence: keep the untouched
    // zeroed Adam state for those and continue from the weights only.
    if (data.optimizer?.adamM && data.optimizer?.adamV) {
      for (const k of Object.keys(model.params)) {
        const m = data.optimizer.adamM[k];
        const v = data.optimizer.adamV[k];
        if (!m || !v || m.length !== model.params[k].length || v.length !== model.params[k].length) {
          throw Error(`模型优化器状态 ${k} 缺失或长度不匹配`);
        }
        model.adamM[k].set(m);
        model.adamV[k].set(v);
      }
      model.adamT = data.optimizer.adamT || 0;
      model.gradSteps = data.optimizer.gradSteps || 0;
    }
    model.meta = data.meta || {};
    model.createdAt = data.createdAt;
    return model;
  }
}

export function createModel(seed = 'model') {
  return new PolicyModel({ seed });
}
export function deserializeModel(data) {
  return PolicyModel.fromJSON(data);
}
export { softmax, entropyOf };
