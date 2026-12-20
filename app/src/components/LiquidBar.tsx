// The notch bar in the two drawn styles (liquid / aurora). The canvas draws the glass
// content, the mic dot, the Lavox mark and the four icons; the HTML on top of it only
// carries the hit areas and the rows the canvas does not know (meeting prompt, video
// menu, recording row, pickers), so every function of the classic bar is still here.
import { useEffect, useRef } from "react";
import { emitTo } from "@tauri-apps/api/event";
import { AnimatePresence, motion } from "framer-motion";
import { BarContent, BarPanel, type BarContentProps } from "./BarContent";
import { BarScene, FREE, STEP, WING, type BarState } from "../lib/barScene";
import type { BarStyle } from "../lib/barStyle";
import { t } from "../lib/i18n";
import "./LiquidBar.css";

/** Window height for a state (the bar plus room for the spring). */
export function liquidHeight(state: BarState, notchH: number, extra: number): number {
  return state === "open" ? notchH + 65 + extra : notchH + 18;
}

/** Window width: constant around a notch, so nothing shifts; narrow at rest without one,
 *  where the window would otherwise take the clicks of the menu bar. */
export function liquidWidth(state: BarState, notchW: number, recording: boolean): number {
  if (notchW) return notchW + 2 * WING;
  return state !== "closed" ? FREE.active : recording ? FREE.recording : FREE.closed;
}

/** What the effect window needs to follow the bar. */
export interface BarFxState {
  state: BarState;
  hover: number;
  nw: number;
  nh: number;
  extra: number;
}

interface Props {
  look: BarStyle;
  state: BarState;
  notchW: number;
  notchH: number;
  /** Height of the open picker panel (0 = none). */
  extra: number;
  error: boolean;
  content: BarContentProps;
}

export function LiquidBar({ look, state, notchW, notchH, extra, error, content }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const glass = useRef<HTMLDivElement>(null);
  const scene = useRef<BarScene>(null);
  scene.current ??= new BarScene();
  const wake = useRef<() => void>(() => {});
  const last = content.levels[content.levels.length - 1] ?? 0;
  const { meetRec, meetPrompt, videoMenu } = content;
  // The canvas shows the four buttons; any other row comes from BarContent.
  const row = state === "open" && (videoMenu || !!meetPrompt || !!meetRec);
  const width = liquidWidth("open", notchW, false);
  // where the bar starts inside the canvas (it is narrower at rest without a notch)
  const inset = (width - liquidWidth(state, notchW, !!meetRec)) / 2;
  const tall = notchH + 59 + extra + 14;

  scene.current.core.hear(last);

  useEffect(() => {
    const s = scene.current!;
    s.setKind(look.style === "sarki" ? "sarki" : "melyviz", look.color);
    s.flags = { icons: !row, mark: !meetRec, alert: !!meetRec || error };
    s.core.timer = !!meetRec;
    wake.current();
  }, [look.style, look.color, row, meetRec, error]);

  useEffect(() => {
    const s = scene.current!;
    const moved = s.core.geo.nw !== notchW || s.core.geo.nh !== notchH;
    s.core.geo = { nw: notchW, nh: notchH, extra };
    if (extra > 0) s.core.hover = -1;
    if (moved) s.settle();
    wake.current();
  }, [notchW, notchH, extra]);

  const tell = (hover: number) =>
    emitTo("bar-fx", "bar-fx-state", { state, hover, nw: notchW, nh: notchH, extra } satisfies BarFxState).catch(() => {});

  useEffect(() => {
    scene.current!.go(state);
    wake.current();
    tell(-1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, notchW, notchH, extra]);

  const hover = (over: number) => {
    const s = scene.current!;
    // With a list open under the buttons the light would rise behind its rows.
    const i = extra > 0 ? -1 : over;
    if (s.core.hover === i) return;
    s.core.hover = i;
    tell(i);
  };

  // The draw loop. At rest the picture only drifts, so a timer draws it about 10
  // times a second (the costlier northern lights 6) instead of the display rate.
  useEffect(() => {
    const el = canvas.current!;
    const ctx = el.getContext("2d")!;
    const scale = Math.max(1, window.devicePixelRatio || 1);
    el.width = Math.round(width * scale);
    el.height = Math.round(tall * scale);
    const s = scene.current!;
    let raf = 0;
    let timer = 0;
    let before = performance.now();
    let debt = 0;
    const frame = (now: number) => {
      raf = 0;
      debt += Math.min(0.2, (now - before) / 1000);
      before = now;
      let n = 0;
      while (debt >= STEP && n++ < 12) {
        s.step(STEP);
        debt -= STEP;
      }
      if (n) {
        ctx.setTransform(scale, 0, 0, scale, 0, 0);
        ctx.clearRect(0, 0, width, tall);
        s.draw(ctx);
        if (glass.current) {
          const side = `${((width - s.core.W) / 2 + 10).toFixed(1)}px`;
          glass.current.style.left = side;
          glass.current.style.right = side;
          glass.current.style.height = `${s.core.H.toFixed(1)}px`;
          glass.current.style.borderRadius = `0 0 ${s.radius.toFixed(1)}px ${s.radius.toFixed(1)}px`;
        }
      }
      if (s.quiet) timer = window.setTimeout(() => (raf = requestAnimationFrame(frame)), look.style === "sarki" ? 150 : 80);
      else raf = requestAnimationFrame(frame);
    };
    wake.current = () => {
      window.clearTimeout(timer);
      if (!raf) raf = requestAnimationFrame(frame);
    };
    wake.current();
    return () => {
      wake.current = () => {};
      window.clearTimeout(timer);
      cancelAnimationFrame(raf);
    };
  }, [width, tall, look.style]);

  const buttons = [
    { title: t("Nyelv"), run: () => content.onTogglePanel("language") },
    { title: t("Videó felvétel"), run: content.onOpenVideoMenu },
    { title: t("Meeting felvétel"), run: content.onStartMeetingManual },
    { title: t("Lavox Notes — jegyzetfüzet"), run: content.onNotebook },
  ];
  const quick = content.reduceMotion ? { duration: 0 } : { duration: 0.18, ease: "easeOut" as const };
  const micTitle = state === "talk" ? t("Leállítás") : t("Diktálás");

  return (
    <div className="lq" data-style={look.style} style={{ width, height: tall }}>
      <div className="lq-glass" ref={glass} />
      <canvas ref={canvas} className="lq-canvas" style={{ width, height: tall }} aria-hidden />
      <button
        className="lq-hit lq-mic"
        style={{ height: notchH, left: inset + 12 }}
        onClick={content.onMic}
        disabled={state === "gather"}
        title={micTitle}
        aria-label={micTitle}
      />
      {meetRec && (
        <span className="lq-time" style={{ height: notchH, right: inset + 14 }}>
          {content.fmtElapsed}
        </span>
      )}
      {state === "open" &&
        !row &&
        buttons.map((b, i) => (
          <button
            key={b.title}
            className="lq-hit lq-ic"
            style={{ left: width * 0.2 * (i + 1) - 24, top: notchH + 2 }}
            onClick={b.run}
            onMouseEnter={() => hover(i)}
            onMouseLeave={() => hover(-1)}
            onFocus={() => hover(i)}
            onBlur={() => hover(-1)}
            title={b.title}
            aria-label={b.title}
          />
        ))}
      <AnimatePresence>
        {row && (
          <motion.div
            key="row"
            className="lq-row"
            style={{ top: notchH }}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={quick}
          >
            <BarContent {...content} />
          </motion.div>
        )}
        {state === "open" && content.panel && (
          <motion.div key="panel" className="lq-panel" style={{ top: notchH + 42 }} exit={{ opacity: 0 }} transition={quick}>
            <BarPanel {...content} />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
