// The effect window under the notch bar: mist (liquid style) or cast light (aurora style).
// Click-through and left out of screen sharing; it exists on screen only while there is
// something to draw. It runs its own copy of the bar's state, fed by the same events.
import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { BarCore, PAD, STEP } from "./lib/barScene";
import { Glow, Mist } from "./lib/barUnder";
import { REACH } from "./lib/barUnder";
import { micLevel } from "./lib/micLevel";
import { useBarStyle } from "./lib/barStyle";
import type { BarFxState } from "./components/LiquidBar";

export default function BarFx() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [look] = useBarStyle();

  useEffect(() => {
    document.documentElement.style.background = "transparent";
    document.body.style.cssText += ";margin:0;overflow:hidden;background:transparent";
  }, []);

  const on = !!look?.fx && look.style !== "klasszikus";
  const kind = look?.style;
  const color = look?.color;

  useEffect(() => {
    if (!on || !color) return;
    const el = canvas.current!;
    const ctx = el.getContext("2d")!;
    const core = new BarCore();
    core.wide = true;
    let mist: Mist | null = null;
    let glow: Glow | null = null;
    let shown = false;
    let raf = 0;
    let before = 0;
    let debt = 0;

    const fit = () => {
      if (kind === "sarki") {
        glow = new Glow(core);
        glow.color = color;
      } else mist = new Mist(core);
      const fx = (glow ?? mist)!;
      el.width = fx.fw;
      el.height = fx.fh;
      el.style.width = `${core.W + 2 * PAD}px`;
      el.style.height = `${core.geo.nh + REACH}px`;
    };
    const frame = (now: number) => {
      debt += Math.min(0.05, (now - before) / 1000);
      before = now;
      let n = 0;
      while (debt >= STEP && n++ < 3) {
        core.tick(STEP);
        mist?.step(core, STEP);
        glow?.step(core);
        debt -= STEP;
      }
      if (n) (mist ?? glow)?.paint(ctx, core);
      const busy = core.state === "talk" || (kind === "sarki" && core.state === "open") || core.since() < 0.5;
      if (busy || mist?.alive || glow?.alive) raf = requestAnimationFrame(frame);
      else {
        raf = 0;
        shown = false;
        ctx.clearRect(0, 0, el.width, el.height);
        invoke("bar_fx_hide").catch(() => {});
      }
    };
    const start = () => {
      if (!shown) {
        shown = true;
        invoke("bar_fx_show", { width: core.W + 2 * PAD, height: core.geo.nh + REACH }).catch(() => {});
      }
      if (!raf) {
        before = performance.now();
        raf = requestAnimationFrame(frame);
      }
    };

    const unState = listen<BarFxState>("bar-fx-state", ({ payload: p }) => {
      const g = core.geo;
      const resized = g.nw !== p.nw || g.nh !== p.nh;
      core.geo = { nw: p.nw, nh: p.nh, extra: p.extra };
      if (resized || !(mist ?? glow)) {
        core.settle();
        fit();
        shown = false;
      }
      core.go(p.state);
      core.hover = p.hover;
      if (raf) return;
      if (p.state === "talk" || (kind === "sarki" && p.state === "open")) start();
      else core.settle(); // nothing to draw, stay in step with the bar
    });
    const unLevel = listen<number>("mic-level", (e) => core.hear(micLevel(e.payload)));
    return () => {
      cancelAnimationFrame(raf);
      if (shown) invoke("bar_fx_hide").catch(() => {});
      unState.then((f) => f()).catch(() => {});
      unLevel.then((f) => f()).catch(() => {});
    };
  }, [on, kind, color]);

  return <canvas ref={canvas} style={{ display: "block", pointerEvents: "none" }} aria-hidden />;
}
