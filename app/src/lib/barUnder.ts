// What falls out of the bar while dictating, drawn in its own click-through window:
//   Mist  (melyviz) = a small fluid simulation, heavy dark-green vapour
//   Glow  (sarki)   = the light of the curtain cast on whatever is below
// Both use plain alpha only: a window cannot blend with the desktop any other way,
// so the two-tone mist is what keeps it visible on white and on dark grey alike.
import { AURORA, type AuroraColor } from "./barStyle";
import { BarCore, N, PAD, clamp, gauss, noise, rgb, smooth, type RGB } from "./barScene";

/** How far the effect reaches below the notch (pt). */
export const REACH = 167;

const CELL = 4; // velocity grid; the density grid is 1 pt

export class Mist {
  readonly fw: number;
  readonly fh: number;
  private gw: number;
  private gh: number;
  private u: Float32Array;
  private v: Float32Array;
  private u2: Float32Array;
  private v2: Float32Array;
  private curl: Float32Array;
  private p: Float32Array;
  private div: Float32Array;
  private d: Float32Array;
  private d2: Float32Array;
  private inflow: Float32Array;
  private src = new Float32Array(N);
  private max = 0;
  private half = false;
  private img?: ImageData;

  constructor(core: BarCore) {
    this.fw = Math.round((core.W + 2 * PAD) / CELL) * CELL;
    this.fh = Math.round((core.geo.nh + REACH) / CELL) * CELL;
    this.gw = this.fw / CELL + 2;
    this.gh = this.fh / CELL + 1;
    const g = () => new Float32Array(this.gw * this.gh);
    [this.u, this.v, this.u2, this.v2, this.curl, this.p, this.div] = [g(), g(), g(), g(), g(), g(), g()];
    this.d = new Float32Array(this.fw * this.fh);
    this.d2 = new Float32Array(this.fw * this.fh);
    this.inflow = new Float32Array(this.gw);
  }
  get alive() {
    return this.max > 0;
  }
  step(core: BarCore, dt: number) {
    const talk = core.state === "talk";
    for (let i = 0; i < N; i++) {
      const x = i * core.dx;
      const g = talk && core.mix(x) > 0.5 ? 0.3 + 1.25 * core.voice(x) : 0;
      this.src[i] += (g - this.src[i]) * (g > this.src[i] ? 0.2 : 0.07);
    }
    // 30 steps a second; paint() blends the last two
    this.half = !this.half;
    if (this.half) return;
    if (!talk && this.max < 0.004) {
      if (this.max) for (const a of [this.d, this.d2, this.u, this.v]) a.fill(0);
      this.max = 0;
      return;
    }
    this.solve(core, dt * 2);
  }
  private sample(f: Float32Array, x: number, y: number) {
    const { gw, gh } = this;
    x = clamp(x, 0, gw - 1.001);
    y = clamp(y, 0, gh - 1.001);
    const i = x | 0;
    const j = y | 0;
    const fx = x - i;
    const fy = y - j;
    const k = j * gw + i;
    return (f[k] * (1 - fx) + f[k + 1] * fx) * (1 - fy) + (f[k + gw] * (1 - fx) + f[k + gw + 1] * fx) * fy;
  }
  private solve(core: BarCore, dt: number) {
    const { gw, gh, fw, fh, curl: w, p, div, inflow, src } = this;
    const { H, W, dx } = core;
    const t = core.T * core.motion;
    let { u, v } = this;
    const J0 = Math.max(1, ((H - 10) / CELL) | 0);
    const js = Math.round(H / CELL);
    const solid = (i: number, j: number) => {
      const x = i * CELL - PAD;
      return j * CELL < H - 1 && x > 8 && x < W - 8;
    };
    const each = (f: (i: number, j: number, k: number) => void, m = 1) => {
      for (let j = J0 + m - 1; j < gh - m; j++) for (let i = m; i < gw - m; i++) f(i, j, j * gw + i);
    };
    // Dense vapour is heavy; a slow turbulent field stirs it.
    each((i, j, k) => {
      const D = this.d[Math.min(fh - 1, j * CELL) * fw + Math.min(fw - 1, i * CELL)];
      const x = i * CELL;
      const y = j * CELL;
      const n = noise(x * 0.03 + 5, y * 0.03 - t * 0.5);
      const nx = noise(x * 0.03 + 5.35, y * 0.03 - t * 0.5);
      const ny = noise(x * 0.03 + 5, y * 0.03 + 0.35 - t * 0.5);
      const q = Math.min(1, D * 2);
      const drag = 1 - 1.5 * dt;
      v[k] = (v[k] + (105 * D - (nx - n) * 300 * q) * dt) * drag;
      u[k] = (u[k] + (ny - n) * 300 * q * dt) * drag;
    });
    // Vorticity confinement: keeps the curls alive on a coarse grid.
    each((_i, _j, k) => {
      w[k] = (v[k + 1] - v[k - 1] - u[k + gw] + u[k - gw]) * 0.5;
    });
    each((_i, _j, k) => {
      const gx = Math.abs(w[k + 1]) - Math.abs(w[k - 1]);
      const gy = Math.abs(w[k + gw]) - Math.abs(w[k - gw]);
      const l = Math.hypot(gx, gy) + 0.01;
      u[k] += (gy / l) * w[k] * 5.5 * dt;
      v[k] -= (gx / l) * w[k] * 5.5 * dt;
    }, 2);
    // The underside of the bar breathes out.
    inflow.fill(0);
    for (let i = 0; i < gw; i++) {
      const x = i * CELL - PAD;
      if (x < 12 || x > W - 12) continue;
      const s = src[clamp(Math.round(x / dx), 0, N - 1)] * smooth((x - 12) / 22) * smooth((W - 12 - x) / 22);
      inflow[i] = s * (5 + 62 * smooth((noise(x * 0.04, t * 0.7) - 0.22) / 0.6));
    }
    const wall = (i: number, j: number, k: number) => {
      if (solid(i, j)) {
        u[k] = 0;
        v[k] = j >= js - 2 ? inflow[i] : 0;
      }
    };
    each(wall);
    each((i, j, k) => {
      div[k] = solid(i, j) ? 0 : -0.5 * (u[k + 1] - u[k - 1] + v[k + gw] - v[k - gw]);
    });
    for (let q = 0; q < 14; q++) {
      for (let j = J0; j < gh - 1; j++) {
        for (let k = j * gw + 1, z = k + gw - 2; k < z; k++) {
          p[k] = (div[k] + p[k - 1] + p[k + 1] + p[k - gw] + p[k + gw]) * 0.25;
        }
      }
    }
    each((i, j, k) => {
      u[k] -= 0.5 * (p[k + 1] - p[k - 1]);
      v[k] -= 0.5 * (p[k + gw] - p[k - gw]);
      wall(i, j, k);
    });
    const h = dt / CELL;
    each((i, j, k) => {
      const x = i - u[k] * h;
      const y = j - v[k] * h;
      this.u2[k] = this.sample(u, x, y);
      this.v2[k] = this.sample(v, x, y);
    });
    [this.u, this.u2] = [this.u2, u];
    [this.v, this.v2] = [this.v2, v];
    u = this.u;
    v = this.v;
    // Carry the vapour; it thins out on the way down, and quickly once you stop.
    const d = this.d;
    const e = this.d2;
    const y0 = Math.max(1, (H - 9) | 0);
    const keep = core.state === "talk" ? 0.42 : 1.5;
    let max = 0;
    for (let y = y0; y < fh - 1; y++) {
      const gy = y / CELL;
      const j = Math.min(gh - 2, gy | 0);
      const fy = gy - j;
      const loss = Math.exp(-dt * (keep + 2.3 * smooth((y - H - 18) / 75)));
      for (let x = 1; x < fw - 1; x++) {
        const gx = x / CELL;
        const i = gx | 0;
        const fx = gx - i;
        const k = j * gw + i;
        const a = (1 - fx) * (1 - fy);
        const b = fx * (1 - fy);
        const c = (1 - fx) * fy;
        const g = fx * fy;
        const X = clamp(x - (u[k] * a + u[k + 1] * b + u[k + gw] * c + u[k + gw + 1] * g) * dt, 0, fw - 1.01);
        const Y = clamp(y - (v[k] * a + v[k + 1] * b + v[k + gw] * c + v[k + gw + 1] * g) * dt, y0 - 1, fh - 1.01);
        const I = X | 0;
        const J = Y | 0;
        const f = X - I;
        const q = Y - J;
        const m = J * fw + I;
        const r = ((d[m] * (1 - f) + d[m + 1] * f) * (1 - q) + (d[m + fw] * (1 - f) + d[m + fw + 1] * f) * q) * loss;
        e[y * fw + x] = r;
        if (r > max) max = r;
      }
    }
    for (let x = PAD + 12; x < PAD + W - 12; x++) {
      const X = x - PAD;
      const fi = X / dx;
      const i = Math.min(N - 2, fi | 0);
      const s =
        (src[i] + (src[i + 1] - src[i]) * (fi - i)) * smooth((X - 14) / 26) * smooth((W - 14 - X) / 26);
      if (s < 0.01) continue;
      const n = noise(X * 0.05 + t * 0.25, t * 0.9) * 0.62 + noise(X * 0.15 + 20, t * 2) * 0.38;
      const g = s * (0.16 + 1.2 * smooth((n - 0.28) / 0.42));
      for (let y = y0; y < H; y++) e[y * fw + x] += (g - e[y * fw + x]) * 0.3;
      max = Math.max(max, g * 0.3);
    }
    this.d = e;
    this.d2 = d;
    this.max = max;
  }
  paint(c: CanvasRenderingContext2D, core: BarCore) {
    const { fw, fh, d, d2 } = this;
    const img = (this.img ??= c.createImageData(fw, fh));
    const o = img.data;
    o.fill(0);
    if (this.max) {
      const H = core.H;
      const f = this.half ? 0.5 : 1;
      const mid = fw / 2;
      const edge = core.W / 2 - 27;
      for (let y = Math.max(4, (H - 8) | 0); y < fh - 1; y++) {
        const fade = smooth((fh - 4 - y) / 60);
        const lit = 0.3 * Math.exp(-(y - H) / 26);
        const corner = y > H + 12 ? 0 : 1 - smooth((y - H + 7) / 18);
        for (let x = 2; x < fw - 2; x++) {
          const k = y * fw + x;
          const D = d[k] * f + d2[k] * (1 - f);
          if (D < 0.006) continue;
          const up = d[k - 3 * fw] * 0.6 + d[k - 3 * fw - 2] * 0.2 + d[k - 3 * fw + 2] * 0.2;
          const side = x < 40 ? smooth(x / 40) : x > fw - 40 ? smooth((fw - x) / 40) : 1;
          const al =
            Math.min(0.52, 1 - 1 / (1 + D * 1.35)) *
            fade *
            side *
            (corner ? 1 - corner * smooth((Math.abs(x - mid) - edge) / 18) : 1);
          // lit from above by the bar: bright upper rims, deep green body
          const z = clamp(0.2 + lit + (D - up) * 3.2 - D * 0.3);
          const q = k * 4;
          o[q] = 2 + 26 * z;
          o[q + 1] = 78 + 112 * z;
          o[q + 2] = 48 + 58 * z;
          o[q + 3] = 255 * al;
        }
      }
    }
    c.putImageData(img, 0, 0);
  }
}

const GCELL = 3;

export class Glow {
  readonly fw: number;
  readonly fh: number;
  color: AuroraColor = "menta";
  private src = new Float32Array(N);
  private near = new Float32Array(N);
  private far = new Float32Array(N);
  private max = 0;
  private img?: ImageData;

  constructor(core: BarCore) {
    this.fw = Math.ceil((core.W + 2 * PAD) / GCELL);
    this.fh = Math.ceil((core.geo.nh + REACH) / GCELL);
  }
  get alive() {
    return this.max > 0.004;
  }
  step(core: BarCore) {
    const { W } = core;
    const st = core.state;
    this.max = 0;
    for (let i = 0; i < N; i++) {
      const x = i * core.dx;
      const edge = smooth((x - 12) / 26) * smooth((W - 12 - x) / 26);
      const g =
        edge *
        (st === "talk"
          ? 0.1 + 1.2 * core.voice(x) * (x > 84 && x < W - 84 ? 1.7 : 1)
          : st === "open"
            ? 0.16 + (core.hover < 0 ? 0 : 0.5 * gauss(x - core.iconX(core.hover), 20))
            : st === "gather"
              ? 0.5 * gauss(x - W + 42, 26) * Math.max(0.3, 1 - core.since() / 0.85)
              : 0);
      this.src[i] += (g - this.src[i]) * (g > this.src[i] ? 0.3 : 0.09);
      this.max = Math.max(this.max, this.src[i]);
    }
  }
  paint(c: CanvasRenderingContext2D, core: BarCore) {
    const { fw, fh, src, near, far } = this;
    const { H, W, T, dx, motion } = core;
    const img = (this.img ??= c.createImageData(fw, fh));
    const d = img.data;
    d.fill(0);
    if (this.alive) {
      const s = T * motion;
      // saturated, so the tint also holds on white
      const C = AURORA[this.color].ray.map((h) => {
        const v = rgb(h);
        const n = Math.min(...v) * 0.55;
        const m = 245 / (Math.max(...v) - n);
        return v.map((q) => (q - n) * m) as RGB;
      });
      let sum = 0;
      for (let i = 0; i < N; i++) {
        const x = i * dx;
        near[i] = src[i] * (0.5 + 0.85 * noise(x * 0.07 + s * 0.22, s * 0.5));
        sum += src[i];
        let a = 0;
        for (let j = -9; j <= 9; j++) a += src[clamp(i + j, 0, N - 1)];
        far[i] = (a / 19) * smooth(x / 34) * smooth((W - x) / 34);
      }
      const len = 26 + 46 * clamp((sum / N) * 1.6);
      // the beams widen past the window: fade before its edge, or it shows as a line
      const side = (X: number) => smooth((Math.min(X, fw - 1 - X) * GCELL) / 52);
      for (let y = Math.max(0, Math.floor((H - 14) / GCELL)); y < fh; y++) {
        const u = Math.max(0, y * GCELL + 1.5 - H);
        const spread = 1 + u * 0.0075;
        const mix = smooth(u / 58);
        const fall = Math.exp(-u / len) * smooth((REACH - 17 - u) / 60);
        for (let X = 0; X < fw; X++) {
          const x = X * GCELL - PAD + 1.5;
          const xs = (W / 2 + (x - W / 2) / spread) / dx;
          if (xs < 0 || xs >= N - 1) continue;
          const i = xs | 0;
          const f = xs - i;
          const v =
            ((near[i] * (1 - f) + near[i + 1] * f) * (1 - mix) + (far[i] * (1 - f) + far[i + 1] * f) * mix) *
            fall *
            side(X);
          if (v < 0.004) continue;
          const k = clamp(noise(i * dx * 0.011 + 4, s * 0.12) * 1.3 - 0.15);
          const m = mix * 0.35;
          const o = (y * fw + X) * 4;
          for (let q = 0; q < 3; q++) d[o + q] = (C[0][q] + (C[1][q] - C[0][q]) * k) * (1 - m) + C[2][q] * m;
          d[o + 3] = 255 * Math.min(0.55, v * 0.56);
        }
      }
    }
    c.putImageData(img, 0, 0);
  }
}
