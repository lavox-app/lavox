// Drawing engine of the two notch-bar styles:
//   melyviz = liquid in dark glass, a real 1D wave simulation
//   sarki   = a curtain of light in dark glass
// Pure canvas 2D, no framework. Everything is measured from the real notch
// (it is 156x28 pt on one display setting and 186x37 on another).
//
// `BarCore` holds what the bar window and the effect window under it share:
// state, clock, voice, geometry. Both windows read the same wall clock, so the
// light under the bar follows the curtain inside it without sending frames around.
import { AURORA, type AuroraColor } from "./barStyle";

export type BarState = "closed" | "open" | "talk" | "gather";
export type SceneKind = "melyviz" | "sarki";
export type RGB = [number, number, number];

export interface Geometry {
  /** Width and height of the notch (pt). On a display without one `nw` is 0 and
   *  `nh` is the height of the top row. */
  nw: number;
  nh: number;
  /** Extra height below the buttons (language / device panel). */
  extra: number;
}

export const WING = 72; // glass on each side of the notch
/** Without a notch the bar hangs from the screen edge: narrow at rest, as wide as
 *  around a notch while in use. */
export const FREE = { closed: 138, recording: 190, active: 312, row: 24 };
export const PAD = 60; // the effect window is this much wider on each side
export const N = 83; // columns across the bar
export const STEP = 1 / 60;

const MINT = { hi: "#b9ffd2", mid: "#5fe29a", deep: "#12805a", ink: "#0a2116" };
const DANGER = "#ff7466";

export const rgb = (h: string): RGB => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as RGB;
export const clamp = (v: number, a = 0, b = 1) => (v < a ? a : v > b ? b : v);
export const gauss = (x: number, s: number) => Math.exp((-x * x) / (2 * s * s));
export const smooth = (x: number) => {
  x = clamp(x);
  return x * x * (3 - 2 * x);
};
const hash = (n: number) => {
  n = Math.sin(n * 127.1) * 43758.5453;
  return n - Math.floor(n);
};
/** Smooth 2D value noise, 0..1. */
export function noise(x: number, y: number): number {
  const i = Math.floor(x);
  const j = Math.floor(y);
  const u = smooth(x - i);
  const v = smooth(y - j);
  const a = hash(i + j * 57);
  const b = hash(i + 1 + j * 57);
  const c = hash(i + j * 57 + 57);
  const d = hash(i + 58 + j * 57);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

/** 0.25 when the user asked for less motion. */
export const calm = () => (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? 0.25 : 1);

const BANDS = 12;
/** Shared clock of the windows. Wrapped, so the noise keeps its precision. */
const wallClock = () => (Date.now() / 1000) % 7200;

export class BarCore {
  state: BarState = "closed";
  prev: BarState = "closed";
  t0 = -10;
  T = wallClock();
  geo: Geometry = { nw: 186, nh: 37, extra: 0 };
  /** Hovered button (0..3) or -1. */
  hover = -1;
  H = 43;
  vH = 0;
  motion = calm();
  readonly bands = new Float32Array(BANDS);
  private level = 0;
  /** Width without a notch, animated like the height. */
  private fw = FREE.closed;
  private vfw = 0;
  /** The effect window draws only under the bar in use, so it keeps the full width. */
  wide = false;
  /** Room for the recording timer in the closed bar without a notch. */
  timer = false;

  get free() {
    return this.geo.nw === 0;
  }
  /** Width of the canvas: the widest the bar gets. */
  get full() {
    return this.free ? FREE.active : this.geo.nw + 2 * WING;
  }
  get W() {
    return this.free && !this.wide ? this.fw : this.full;
  }
  private restWidth() {
    return this.state !== "closed" ? FREE.active : this.timer ? FREE.recording : FREE.closed;
  }
  get dx() {
    return this.W / (N - 1);
  }
  iconX(i: number) {
    return this.W * 0.2 * (i + 1);
  }
  heightOf(s: BarState) {
    const { nh, extra } = this.geo;
    return s === "open" ? nh + 59 + extra : s === "talk" ? nh + 12 : s === "gather" ? nh + 8 : nh + 6;
  }
  /** Microphone level 0..1 (about 20 times a second). */
  hear(level: number) {
    this.level = clamp(level);
  }
  go(s: BarState) {
    if (s === this.state) return;
    this.prev = this.state;
    this.state = s;
    this.t0 = this.T;
    this.hover = -1;
  }
  since() {
    return this.T - this.t0;
  }
  /** How far column x has switched from the previous state: changes run along the bar. */
  mix(x: number) {
    const W = this.W;
    const late =
      this.state === "talk"
        ? x / 620
        : this.state === "gather"
          ? (W - x) / 2600
          : this.state === "open"
            ? Math.abs(x - W / 2) / 2600
            : this.prev === "gather"
              ? (W - x) / 900
              : 0;
    return smooth((this.since() - late) / 0.09);
  }
  /** Loudness at column x. The two wings move on their own, the middle less. */
  voice(x: number) {
    const W = this.W;
    if (this.free) {
      const u = clamp(x / W) * (BANDS - 1.01);
      const i = u | 0;
      return clamp(this.bands[i] + (this.bands[i + 1] - this.bands[i]) * (u - i));
    }
    const u = x < W / 2 ? ((x - 10) / 62) * 5 : 6 + ((x - W + WING) / 62) * 5;
    const i = clamp(Math.floor(u), 0, BANDS - 2);
    const f = clamp(u - i);
    const b = this.bands;
    return clamp(b[i] + (b[i + 1] - b[i]) * f) * (x > WING + 12 && x < W - WING - 12 ? 0.45 : 1);
  }
  tick(dt: number) {
    this.T += dt;
    // Keep to the wall clock (throttled frames), but never jump during a change.
    const w = wallClock();
    if (Math.abs(w - this.T) > 1) {
      this.t0 += w - this.T;
      this.T = w;
    }
    const lv = this.state === "talk" ? this.level : 0;
    for (let i = 0; i < BANDS; i++) {
      const v = clamp(lv * (0.3 + 1.05 * noise(i * 0.9 + 3, this.T * 7)));
      this.bands[i] += (v - this.bands[i]) * (1 - Math.exp(-dt * (v > this.bands[i] ? 26 : 8)));
    }
    this.vH += (260 * (this.heightOf(this.state) - this.H) - 23 * this.vH) * dt;
    this.H += this.vH * dt;
    this.vfw += (260 * (this.restWidth() - this.fw) - 26 * this.vfw) * dt;
    this.fw += this.vfw * dt;
  }
  /** Skip the opening animation (first paint, display change). */
  settle() {
    this.H = this.heightOf(this.state);
    this.vH = 0;
    this.fw = this.restWidth();
    this.vfw = 0;
    this.t0 = this.T - 10;
  }
}

// Icons on a 24x24 grid: language, video, meeting, notes.
const ICONS = [
  "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18",
  "M6 6h6a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V9a3 3 0 0 1 3-3M15 11l6-4v10l-6-4",
  "M12.5 8a3.500 3.500 0 1 1-7 0 3.500 3.500 0 0 1 7 0M3 20c0-4 2.500-6 6-6s6 2 6 6M16 5a3.500 3.500 0 0 1 0 6.500M18 14.500c2 .8 3 2.700 3 5.500",
  "M5 4h14v10l-5 6H5zM14 20v-6h5",
];

/** What the bar shows besides the state. */
export interface SceneFlags {
  /** Draw the four buttons (false when an HTML row takes their place). */
  icons: boolean;
  /** Draw the Lavox mark (false when the recording timer takes its place). */
  mark: boolean;
  /** The left dot is red: a meeting / video is being recorded, or an error. */
  alert: boolean;
}

interface Bubble {
  x: number;
  y: number;
  r: number;
  v: number;
}

export class BarScene {
  readonly core = new BarCore();
  kind: SceneKind = "melyviz";
  color: AuroraColor = "menta";
  flags: SceneFlags = { icons: true, mark: true, alert: false };
  private b = new Float32Array(N).fill(31); // surface of the liquid, or strength of the light
  private vb = new Float32Array(N);
  private w = new Float32Array(N); // waves on top of it
  private vw = new Float32Array(N);
  private lag = new Float32Array(N).fill(31); // the darker back layer
  private ys = new Float32Array(N);
  private bubbles: Bubble[] = [];
  private talkMix = 0;
  private lightMix = 0;
  private iconMix = [0, 0, 0, 0];
  private hoverMix = [0, 0, 0, 0];
  private bars = [17.4, 15, 12.4];
  private paths = ICONS.map((d) => new Path2D(d));
  private small?: { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; img: ImageData };

  setKind(kind: SceneKind, color: AuroraColor) {
    this.color = color;
    if (kind !== this.kind) {
      this.kind = kind;
      this.settle();
    }
  }
  settle() {
    this.core.settle();
    for (let i = 0; i < N; i++) {
      this.b[i] = this.want(i * this.core.dx, this.core.state);
      this.lag[i] = this.b[i];
    }
    this.vb.fill(0);
    this.w.fill(0);
    this.vw.fill(0);
  }
  go(s: BarState) {
    if (s === this.core.state) return;
    this.core.go(s);
    if (this.kind !== "melyviz") return;
    const W = this.core.W;
    const hit = (x0: number, sd: number, f: number) => {
      for (let i = 0; i < N; i++) this.vw[i] += f * this.core.motion * gauss(i * this.core.dx - x0, sd);
    };
    if (s === "talk") hit(42, 9, 420);
    if (s === "gather") hit(60, 40, 160);
    if (s === "closed") hit(W / 2, 60, -120);
    if (s === "open") {
      hit(40, 26, -170);
      hit(W - 40, 26, -170);
      hit(W / 2, 40, 120);
    }
  }
  /** Nothing moves visibly any more: the caller may draw rarely. */
  get quiet() {
    return this.core.state === "closed" && this.core.since() > 2.5;
  }

  private want(x: number, s: BarState): number {
    const c = this.core;
    const k = c.geo.nh / 37;
    const v = s === "talk" ? c.voice(x) : 0;
    const bump = (sd: number) => (c.hover < 0 ? 0 : gauss(x - c.iconX(c.hover), sd));
    if (this.kind === "melyviz") {
      const r = (Math.sin(x * 0.045 + c.T * 1.5) * 1.3 + Math.sin(x * 0.021 - c.T * 0.9) * 1.1) * c.motion;
      const h = c.heightOf(s);
      if (s === "talk") return h - 23 * k + r * 1.2 - 21 * k * v;
      if (s === "gather") return h - 6 - 30 * k * smooth((x - c.W + 105) / 60) + r;
      if (s === "open") return h - 15 + r * 1.3 - (c.hover < 0 ? 0 : 34 * bump(19) - 5);
      return h - 12 + r;
    }
    if (s === "talk") return 9 + 36 * k * v;
    if (s === "gather") return 1 + 34 * k * gauss(x - c.W + 42, 22);
    if (s === "open") return 17 + (c.hover < 0 ? 0 : 34 * bump(17) - 4);
    return 10 * k;
  }

  step(dt: number) {
    const c = this.core;
    c.tick(dt);
    const water = this.kind === "melyviz";
    const talk = c.state === "talk";
    const { b, vb, w, vw, lag } = this;
    const K = water ? 230 : 200;
    const D = water ? 20 : 24;
    for (let i = 0; i < N; i++) {
      const x = i * c.dx;
      const m = c.mix(x);
      const g = m >= 1 ? this.want(x, c.state) : this.want(x, c.prev) * (1 - m) + this.want(x, c.state) * m;
      vb[i] += (K * (g - b[i]) - D * vb[i]) * dt;
      b[i] += vb[i] * dt;
      // rising glass lifts the liquid with it
      if (water && b[i] > c.H - 6) {
        b[i] = c.H - 6;
        if (vb[i] > c.vH) vb[i] = Math.min(vb[i], c.vH);
      }
    }
    if (water) {
      const h = dt / 3;
      for (let q = 0; q < 3; q++) {
        for (let i = 0; i < N; i++) {
          const l = w[i ? i - 1 : 0];
          const r = w[i < N - 1 ? i + 1 : i];
          vw[i] += ((l + r - 2 * w[i]) * 19600 - 14 * w[i] - 2.6 * vw[i]) * h;
        }
        for (let i = 0; i < N; i++) w[i] += vw[i] * h;
      }
      if (talk) {
        const at: [number, number][] = [[26, 1], [56, 4], [c.W - 56, 7], [c.W - 24, 10]];
        for (const [x, j] of at) {
          const f = -(c.bands[j] ** 2) * 900 * dt * c.motion;
          for (let i = 0; i < N; i++) vw[i] += f * gauss(i * c.dx - x, 7) * Math.sin(c.T * 23 + j * 2);
        }
      }
      for (let i = 0; i < N; i++) lag[i] += (b[i] - w[i] * 0.9 - lag[i]) * (1 - Math.exp(-dt * 9));
      const chance = talk ? dt * 9 * c.bands[3] : c.state === "open" ? dt * 1.6 : 0;
      if (Math.random() < chance && this.bubbles.length < 14) {
        const side = 16 + Math.random() * 52;
        this.bubbles.push({
          x: talk ? (Math.random() < 0.5 ? side : c.W - side) : 20 + Math.random() * (c.W - 40),
          y: c.H - 2,
          r: 0.7 + Math.random() * 1.3,
          v: 9 + Math.random() * 13,
        });
      }
      this.bubbles = this.bubbles.filter((p) => {
        p.y -= p.v * dt;
        p.x += Math.sin(p.y * 0.6) * 0.12;
        const i = clamp(Math.round(p.x / c.dx), 0, N - 1);
        return p.y > Math.max(3, b[i] + w[i]) + p.r;
      });
    }
    const ease = (k: number) => 1 - Math.exp(-dt * k);
    this.talkMix += ((talk ? 1 : 0) - this.talkMix) * ease(15);
    this.lightMix += ((talk || c.state === "gather" ? 1 : 0) - this.lightMix) * ease(12);
    for (let i = 0; i < 4; i++) {
      const on = this.flags.icons && c.state === "open" && c.since() > 0.07 + Math.abs(i - 1.5) * 0.045;
      this.iconMix[i] += ((on ? 1 : 0) - this.iconMix[i]) * ease(on ? 13 : 24);
      this.hoverMix[i] += ((c.hover === i && on ? 1 : 0) - this.hoverMix[i]) * ease(16);
    }
    const m = [c.bands[1], c.bands[5], c.bands[8]];
    for (let i = 0; i < 3; i++) {
      const to = talk ? [9, 14, 11][i] + m[i] * [16, 24, 18][i] : [17.4, 15, 12.4][i];
      this.bars[i] += (to - this.bars[i]) * ease(20);
    }
  }

  private surface() {
    const y = this.ys;
    for (let i = 0; i < N; i++) y[i] = this.b[i] + this.w[i];
    for (let q = 0; q < 3; q++) {
      let a = y[0];
      for (let i = 1; i < N - 1; i++) {
        const v = y[i];
        y[i] = (a + 2 * v + y[i + 1]) / 4;
        a = v;
      }
    }
    return (i: number) => clamp(y[i], 3, this.core.H - 2);
  }
  private line(get: (i: number) => number, fill: boolean) {
    const p = new Path2D();
    const { dx, W, H } = this.core;
    p.moveTo(0, get(0));
    for (let i = 1; i < N - 1; i++) {
      const a = get(i);
      p.quadraticCurveTo(i * dx, a, (i + 0.5) * dx, (a + get(i + 1)) / 2);
    }
    p.lineTo(W, get(N - 1));
    if (fill) {
      p.lineTo(W, H + 20);
      p.lineTo(0, H + 20);
      p.closePath();
    }
    return p;
  }
  /** The glass: grows out of the screen edge with small concave shoulders. */
  private shape(r: number) {
    const { W, H } = this.core;
    const R = W - 10;
    const p = new Path2D();
    p.moveTo(0, 0);
    p.bezierCurveTo(9, 0, 10, 3, 10, 11);
    p.lineTo(10, H - r);
    p.bezierCurveTo(10, H - r * 0.4, 10 + r * 0.4, H, 10 + r, H);
    p.lineTo(R - r, H);
    p.bezierCurveTo(R - r * 0.4, H, R, H - r * 0.4, R, H - r);
    p.lineTo(R, 11);
    p.bezierCurveTo(R, 3, W - 9, 0, W, 0);
    return p;
  }
  get radius() {
    return clamp(15 + (this.core.H - this.core.geo.nh) * 0.14, 14, 24);
  }

  private marks(c: CanvasRenderingContext2D, mic: string, mark: string, icon: string) {
    const { nh } = this.core.geo;
    const { W } = this.core;
    const k = clamp(nh / 37, 0.78, 1.1);
    const m = this.talkMix;
    const cy = nh / 2 - 1;
    const s = (10 - m) * k;
    c.fillStyle = mic;
    c.beginPath();
    c.roundRect(42 - s / 2, cy - s / 2, s, s, (5 - 2.9 * m) * k);
    c.fill();
    if (this.flags.mark) {
      c.save();
      c.translate(W - 43, cy - 0.6);
      c.scale(k, k);
      c.fillStyle = mark;
      const dim = [1, 0.78, 0.58];
      for (let i = 0; i < 3; i++) {
        const w = this.bars[i];
        c.globalAlpha = dim[i] + (1 - dim[i]) * m;
        c.beginPath();
        c.roundRect(-w / 2, -8 + i * 4.7, w, 2.6, 1.3);
        c.fill();
      }
      c.globalAlpha = 1;
      c.beginPath();
      c.arc(0, 7.6, 1.75, 0, 7);
      c.fill();
      c.restore();
    }
    c.strokeStyle = icon;
    c.lineCap = c.lineJoin = "round";
    for (let i = 0; i < 4; i++) {
      const o = this.iconMix[i];
      if (o < 0.01) continue;
      const z = 0.71 * (0.8 + 0.2 * o + 0.1 * this.hoverMix[i]);
      c.save();
      c.globalAlpha = o;
      c.translate(this.core.iconX(i), nh + 20.5 - 9 * (1 - o));
      c.scale(z, z);
      c.translate(-12, -12);
      c.lineWidth = 1.35 / z;
      c.stroke(this.paths[i]);
      c.restore();
    }
  }

  /** Draws in points; the caller has set the pixel scale. */
  draw(c: CanvasRenderingContext2D) {
    const { W, H, geo } = this.core;
    c.save();
    c.translate((this.core.full - W) / 2, 0);
    const shape = this.shape(this.radius);
    const water = this.kind === "melyviz";
    c.save();
    c.clip(shape);
    c.fillStyle = water ? "rgba(8,13,12,.42)" : "rgba(6,9,13,.46)";
    c.fillRect(0, 0, W, H + 4);
    // the shoulders have no blurred glass behind them
    c.fillStyle = "rgba(8,12,12,.6)";
    c.fillRect(0, 0, 10, 12);
    c.fillRect(W - 10, 0, 10, 12);
    if (water) this.water(c);
    else this.aurora(c);
    const g = c.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0.2, "rgba(255,255,255,0)");
    g.addColorStop(1, "rgba(255,255,255,.5)");
    c.strokeStyle = g;
    c.lineWidth = 2;
    c.stroke(shape);
    c.restore();
    if (geo.nw) {
      // the hardware notch covers this; it matters in screenshots only
      c.fillStyle = "#000";
      c.beginPath();
      c.roundRect(WING, -10, geo.nw, geo.nh + 10, 9);
      c.fill();
    }
    const alert = this.flags.alert && this.core.state !== "talk";
    if (water) {
      const f = this.surface();
      this.marks(c, alert ? DANGER : MINT.mid, MINT.mid, "#f1f6f3");
      c.save();
      c.clip(this.line(f, true));
      // whatever the liquid covers turns dark
      this.marks(c, alert ? "#7a1410" : MINT.ink, MINT.ink, MINT.ink);
      c.restore();
    } else {
      const q = rgb(AURORA[this.color].ray[0]).map((v) => Math.round(v + (255 - v) * this.lightMix));
      this.marks(c, alert ? DANGER : `rgb(${q})`, `rgb(${q})`, "#fff");
    }
    c.restore();
  }

  private water(c: CanvasRenderingContext2D) {
    const { W, H, T } = this.core;
    const f = this.surface();
    const area = this.line(f, true);
    const line = this.line(f, false);
    const back = this.line((i) => Math.max(3, this.lag[i] - 2.5 + Math.sin(i * 0.23 - T * 1.1) * 1.6), true);
    let top = 999;
    for (let i = 2; i < N - 2; i++) top = Math.min(top, f(i));
    const [r, g, b] = rgb(MINT.mid);
    c.lineJoin = "round";
    c.strokeStyle = `rgba(${r},${g},${b},.021)`;
    for (let w = 34; w > 1; w -= 1.5) {
      c.lineWidth = w;
      c.stroke(line);
    }
    c.globalAlpha = 0.62;
    c.fillStyle = MINT.deep;
    c.fill(back);
    const grad = c.createLinearGradient(0, Math.min(top, H - 8), 0, H);
    grad.addColorStop(0, MINT.hi);
    grad.addColorStop(0.36, MINT.mid);
    grad.addColorStop(1, MINT.deep);
    c.globalAlpha = 0.95;
    c.fillStyle = grad;
    c.fill(area);
    c.globalAlpha = 1;
    c.save();
    c.clip(area);
    c.globalCompositeOperation = "soft-light";
    for (let i = 0; i < 5; i++) {
      const x = W * (0.12 + i * 0.194) + Math.sin(T * 0.5 + i * 2) * 26;
      const y = H - 6 + Math.cos(T * 0.7 + i) * 5;
      const q = c.createRadialGradient(x, y, 0, x, y, 34);
      q.addColorStop(0, "rgba(255,255,255,.75)");
      q.addColorStop(1, "rgba(255,255,255,0)");
      c.fillStyle = q;
      c.fillRect(x - 34, y - 34, 68, 68);
    }
    c.globalCompositeOperation = "source-over";
    c.strokeStyle = "rgba(255,255,255,.75)";
    c.lineWidth = 0.6;
    for (const p of this.bubbles) {
      c.beginPath();
      c.arc(p.x, p.y, p.r, 0, 7);
      c.stroke();
    }
    c.restore();
    c.strokeStyle = "rgba(255,255,255,.9)";
    c.lineWidth = 1.1;
    c.stroke(line);
  }

  /** The curtain is computed at half size per pixel and scaled up, which also softens it. */
  private aurora(c: CanvasRenderingContext2D) {
    const { W, H, T, geo, motion } = this.core;
    const cw = Math.ceil(this.core.full / 2);
    const ch = Math.ceil((geo.nh + 59 + geo.extra + 14) / 2);
    if (!this.small || this.small.canvas.width !== cw || this.small.canvas.height !== ch) {
      const canvas = document.createElement("canvas");
      canvas.width = cw;
      canvas.height = ch;
      // filled pixel by pixel, so it stays in memory instead of on the GPU
      const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
      this.small = { canvas, ctx, img: ctx.createImageData(cw, ch) };
    }
    const { canvas, ctx, img } = this.small;
    const d = img.data;
    d.fill(0);
    const C = AURORA[this.color].ray.map(rgb);
    const e = this.core.since();
    const st = this.core.state;
    const front = st === "talk" ? e * 620 : st === "gather" ? W - e * 500 : -999;
    const k = geo.nh / 37;
    const tall = H > geo.nh + 23;
    const s = T * motion;
    const I = [0, 0, 0];
    const Y = [0, 0, 0];
    const L = [0, 0, 0];
    for (let X = 0; X < cw; X++) {
      const x = X * 2 + 1;
      if (x > W + 2) break;
      const fi = clamp(x / this.core.dx, 0, N - 1.01);
      const ii = fi | 0;
      const A = Math.max(0, this.b[ii] + (this.b[ii + 1] - this.b[ii]) * (fi - ii));
      const flash = e < 0.9 ? gauss(x - front, 30) * (1 - e / 0.9) : 0;
      for (let q = 0; q < 3; q++) {
        const xx = x + 15 * Math.sin(x * 0.017 + s * (0.3 + q * 0.13) + q * 2.1) + 7 * Math.sin(x * 0.05 - s * 0.5 + q);
        const big = noise(xx * 0.028 + q * 9, s * 0.32 + q * 5);
        const ray = noise(xx * 0.13 + q * 31, s * 0.8 + q);
        I[q] =
          (0.22 + 0.95 * big * big + 0.65 * ray * ray) *
            (q ? 0.62 : 0.95) *
            clamp(0.35 + A / 26, 0, 1.45) *
            (A < 4 ? A / 4 : 1) +
          flash * 0.55;
        Y[q] = H - 1 - q * 2.2 - 3 * Math.sin(x * 0.03 + s * 0.6 + q * 1.7);
        L[q] = (A * (0.42 + 0.6 * ray + 0.35 * big) + flash * 20) * (q === 1 ? 1.25 : 0.9) + 1;
      }
      const hue = noise(x * 0.011 + 4, s * 0.12);
      const hue2 = noise(x * 0.016 + 40, s * 0.16);
      for (let y = 0; y < ch; y++) {
        const py = y * 2 + 1;
        if (py > H + 2) break;
        let r = 0;
        let g = 0;
        let b = 0;
        let sum = 0;
        for (let q = 0; q < 3; q++) {
          const u = Y[q] - py;
          const v = I[q] * (u > 0 ? Math.exp(-u / L[q]) : Math.exp(u / 5));
          if (v < 0.004) continue;
          const m = clamp(u / (L[q] * 1.9));
          const k1 = clamp(hue * 1.3 - 0.15 + (q === 1 ? 0.25 : 0));
          r += v * ((C[0][0] + (C[1][0] - C[0][0]) * k1) * (1 - m) + (C[2][0] + (C[3][0] - C[2][0]) * hue2) * m);
          g += v * ((C[0][1] + (C[1][1] - C[0][1]) * k1) * (1 - m) + (C[2][1] + (C[3][1] - C[2][1]) * hue2) * m);
          b += v * ((C[0][2] + (C[1][2] - C[0][2]) * k1) * (1 - m) + (C[2][2] + (C[3][2] - C[2][2]) * hue2) * m);
          sum += v;
        }
        if (!sum) continue;
        // calmer behind the mark and the mic, so they stay readable
        const dim = tall ? 1 : 0.5 + 0.5 * smooth((py - 12 * k) / (24 * k));
        const white = clamp((sum - 1.1) * 0.22, 0, 0.3);
        const o = (y * cw + X) * 4;
        d[o] = r / sum + (255 - r / sum) * white;
        d[o + 1] = g / sum + (255 - g / sum) * white;
        d[o + 2] = b / sum + (255 - b / sum) * white;
        d[o + 3] = 255 * dim * (1 - Math.exp(-1.35 * sum));
      }
    }
    ctx.putImageData(img, 0, 0);
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = "high";
    c.drawImage(canvas, 0, 0, cw * 2, ch * 2);
  }
}
