import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

interface DownloadProgress {
  downloaded: number;
  total: number;
  done?: boolean;
}

/** Kept in App so navigating between Setup and Settings cannot start two downloads. */
export function useModelDownload() {
  const [modelPath, setModelPath] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [active, setActive] = useState(false);
  const [progress, setProgress] = useState<DownloadProgress>({ downloaded: 0, total: 0 });
  const [error, setError] = useState("");
  const activeRef = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    invoke<string>("find_model")
      .then((path) => { if (mounted.current) setModelPath(path); })
      .catch(() => {})
      .finally(() => { if (mounted.current) setLoading(false); });
    return () => { mounted.current = false; };
  }, []);

  const start = useCallback(async () => {
    if (activeRef.current || modelPath) return;
    activeRef.current = true;
    setActive(true);
    setError("");
    setProgress({ downloaded: 0, total: 0 });
    let unlisten: (() => void) | undefined;
    try {
      // Subscribe before invoking: the initial progress event must not be lost.
      unlisten = await listen<DownloadProgress>("model-download-progress", (event) => {
        if (mounted.current) setProgress(event.payload);
      });
      const path = await invoke<string>("download_model");
      if (mounted.current) setModelPath(path);
    } catch (cause) {
      if (mounted.current) setError(String(cause));
    } finally {
      unlisten?.();
      activeRef.current = false;
      if (mounted.current) setActive(false);
    }
  }, [modelPath]);

  return { modelPath, loading, active, progress, error, start };
}

export type ModelDownload = ReturnType<typeof useModelDownload>;
