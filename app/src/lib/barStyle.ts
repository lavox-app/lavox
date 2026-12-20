// The look of the notch bar: which style, which colour, and the effect under it.
// Stored by Rust (bar_style.json), so it survives a reinstall; every window gets
// "bar-style-changed" when it changes.
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type BarStyleId = "melyviz" | "sarki" | "klasszikus";
export type AuroraColor = "menta" | "zold" | "lime" | "jeg" | "ibolya" | "borostyan" | "korall";

export interface BarStyle {
  style: BarStyleId;
  /** Colour of the aurora (the liquid is always mint). */
  color: AuroraColor;
  /** Mist / light under the bar while dictating. */
  fx: boolean;
}

export const DEFAULT_BAR_STYLE: BarStyle = { style: "melyviz", color: "menta", fx: true };

/** Four stops: two for the bottom of the curtain, two for its top. */
export const AURORA: Record<AuroraColor, { name: string; ray: [string, string, string, string] }> = {
  menta: { name: "Menta", ray: ["#7dffae", "#4be3c1", "#5aa8ff", "#b58cff"] },
  zold: { name: "Tiszta zöld", ray: ["#5cf08f", "#2fd37a", "#19a866", "#8dffb4"] },
  lime: { name: "Zöld és lime", ray: ["#58f08a", "#b6f45a", "#2fd39a", "#e9ff8a"] },
  jeg: { name: "Jég", ray: ["#8fe9ff", "#58b7ff", "#5a7dff", "#9fffe0"] },
  ibolya: { name: "Ibolya", ray: ["#c3a6ff", "#8f7bff", "#5aa0ff", "#ff8fd8"] },
  borostyan: { name: "Borostyán", ray: ["#ffd36b", "#ff9b45", "#ff6a5a", "#ffef9e"] },
  korall: { name: "Korall", ray: ["#ff9a7a", "#ff6a8a", "#c85cff", "#ffc07a"] },
};

const STYLES: BarStyleId[] = ["melyviz", "sarki", "klasszikus"];

/** Anything unknown (older or newer file) falls back to the default. */
export function cleanBarStyle(v: Partial<BarStyle> | null | undefined): BarStyle {
  return {
    style: STYLES.includes(v?.style as BarStyleId) ? (v!.style as BarStyleId) : DEFAULT_BAR_STYLE.style,
    color: v?.color && v.color in AURORA ? v.color : DEFAULT_BAR_STYLE.color,
    fx: v?.fx ?? DEFAULT_BAR_STYLE.fx,
  };
}

/** The current style, live. `null` until the first answer (no flash of the wrong look). */
export function useBarStyle(): [BarStyle | null, (next: BarStyle) => void] {
  const [style, setStyle] = useState<BarStyle | null>(null);
  useEffect(() => {
    invoke<Partial<BarStyle>>("bar_style_get")
      .then((s) => setStyle(cleanBarStyle(s)))
      .catch(() => setStyle(DEFAULT_BAR_STYLE));
    const un = listen<Partial<BarStyle>>("bar-style-changed", (e) => setStyle(cleanBarStyle(e.payload)));
    return () => {
      un.then((f) => f()).catch(() => {});
    };
  }, []);
  const save = (next: BarStyle) => {
    setStyle(next);
    invoke("bar_style_set", { style: next }).catch(() => {});
  };
  return [style, save];
}
