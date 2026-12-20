/** Raw microphone RMS → 0..1. Subtracts the noise floor, then a square-root curve:
 *  quiet speech shows, silence stays flat. */
export function micLevel(rms: unknown): number {
  const v = typeof rms === "number" ? rms : 0;
  return Math.min(1, Math.sqrt(Math.max(0, v - 0.004) * 7));
}
