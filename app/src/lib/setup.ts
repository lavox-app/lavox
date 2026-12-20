export interface ServerConfig {
  url: string;
  api_key: string;
  workspace: string;
}

export const SETUP_STORAGE_KEY = "lavox-setup-status";
export type SetupPath = "dictation" | "meeting";
export interface SetupProgress { path: SetupPath; step: number }

export function shouldOpenSetup(status: string | null, hasModel: boolean, hasMeetingConfig: boolean, hasActivity: boolean): boolean {
  return status === "in-progress" || (!status && !hasModel && !hasMeetingConfig && !hasActivity);
}

export function restoreSetupProgress(raw: string | null, hasModel: boolean, hasMeetingConfig: boolean): SetupProgress {
  try {
    const value = JSON.parse(raw || "null");
    if (value && ["dictation", "meeting"].includes(value.path) && Number.isInteger(value.step) && value.step >= 0 && value.step <= 3) {
      const needsSetup = value.path === "dictation" ? !hasModel : !hasMeetingConfig;
      return { path: value.path, step: value.step === 3 && needsSetup ? 2 : value.step };
    }
  } catch { /* A damaged local preference must not prevent startup. */ }
  return { path: "dictation", step: 0 };
}

export function canAdvanceSetup(step: number, path: SetupPath, hasModel: boolean, hasMeetingConfig: boolean, busy: boolean): boolean {
  return !busy && (step !== 2 || (path === "dictation" ? hasModel : hasMeetingConfig));
}

/** The built-in localhost placeholder is not a configured meeting service. */
export function hasMeetingConnection(config: ServerConfig | null, saved = false): boolean {
  if (!config?.url.trim()) return false;
  try {
    const url = new URL(config.url.trim());
    if (!["http:", "https:"].includes(url.protocol)) return false;
    return saved || Boolean(config.api_key.trim()) || ![
      "http://127.0.0.1:8040", "http://localhost:8040",
    ].includes(url.href.replace(/\/+$/, ""));
  } catch {
    return false;
  }
}

export function isCloudConnection(config: ServerConfig | null): boolean {
  if (!config) return false;
  try {
    return new URL(config.url).origin === "https://api.lavox.cloud" && Boolean(config.api_key.trim());
  } catch {
    return false;
  }
}
