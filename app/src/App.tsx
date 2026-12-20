// Main window. Dashboard-like layout: left sidebar (4 modes + Settings) +
// right main-content with the active mode's view. Shared state (model,
// microphones) is loaded here once and passed down to the views.
import { useState, useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import "./App.css";
import { DEFAULT_MODE, type ModeId } from "./modes";
import { Sidebar } from "./components/Sidebar";
import { DictationView } from "./views/DictationView";
import { MeetingsView } from "./views/MeetingsView";
import { VideoView } from "./views/VideoView";
import { NotesView } from "./views/NotesView";
import { SettingsView } from "./views/SettingsView";
import { OnboardingView } from "./views/OnboardingView";
import { useModelDownload } from "./lib/useModelDownload";
import { hasMeetingConnection, shouldOpenSetup, SETUP_STORAGE_KEY, type ServerConfig } from "./lib/setup";
import { t } from "./lib/i18n";

type Route = ModeId | "settings" | "setup";

function App() {
  const [route, setRoute] = useState<Route>(DEFAULT_MODE);
  const [mics, setMics] = useState<string[]>([]);
  const model = useModelDownload();
  const [serverConfig, setServerConfig] = useState<ServerConfig | null>(null);
  const [hasSavedConfig, setHasSavedConfig] = useState(false);
  const [startupReady, setStartupReady] = useState(false);
  const [hasActivity, setHasActivity] = useState(false);
  const routed = useRef(false);

  // Load shared state once (via the frozen commands).
  useEffect(() => {
    let cancelled = false;
    Promise.allSettled([
      invoke<ServerConfig>("get_server_config"),
      invoke<unknown[]>("list_meetings"),
      invoke<unknown[]>("get_notes"),
      invoke<boolean>("has_server_config"),
    ]).then(([config, meetings, notes, savedConfig]) => {
      if (cancelled) return;
      if (config.status === "fulfilled") setServerConfig(config.value);
      if (savedConfig.status === "fulfilled") setHasSavedConfig(savedConfig.value);
      setHasActivity((meetings.status === "fulfilled" && meetings.value.length > 0)
        || (notes.status === "fulfilled" && notes.value.length > 0));
      setStartupReady(true);
    });
    invoke<string[]>("list_mics")
      .then((devices) => { if (!cancelled) setMics(devices); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const meetingConfigured = hasMeetingConnection(serverConfig, hasSavedConfig);

  useEffect(() => {
    if (!startupReady || model.loading || routed.current) return;
    routed.current = true;
    const status = localStorage.getItem(SETUP_STORAGE_KEY);
    if (shouldOpenSetup(status, Boolean(model.modelPath), meetingConfigured, hasActivity)) {
      setRoute("setup");
    }
  }, [startupReady, model.loading, model.modelPath, meetingConfigured, hasActivity]);

  const modelName = model.modelPath ? model.modelPath.split("/").pop() ?? null : null;
  const openSetup = () => setRoute("setup");
  const serverConfigChanged = (config: ServerConfig) => {
    setServerConfig(config);
    setHasSavedConfig(true);
  };
  const openSetupFor = (path: "dictation" | "meeting") => {
    localStorage.setItem("lavox-setup-progress", JSON.stringify({ path, step: 0 }));
    setRoute("setup");
  };

  function renderRoute() {
    switch (route) {
      case "dictation":
        return <DictationView model={model} mics={mics} onOpenSetup={() => openSetupFor("dictation")} />;
      case "meeting":
        return <MeetingsView connected={meetingConfigured} onOpenSetup={() => openSetupFor("meeting")} />;
      case "video":
        return <VideoView />;
      case "note":
        return <NotesView />;
      case "settings":
        return <SettingsView model={model} mics={mics} onOpenSetup={openSetup} onServerConfig={serverConfigChanged} serverConfigured={meetingConfigured} />;
      case "setup":
        return <OnboardingView model={model} serverConfig={serverConfig} meetingConfigured={meetingConfigured} onPaired={serverConfigChanged} onFinish={(next, completed) => {
          localStorage.setItem(SETUP_STORAGE_KEY, completed ? "complete" : "dismissed");
          if (completed) localStorage.removeItem("lavox-setup-progress");
          setRoute(next);
        }} />;
    }
  }

  return (
    <div className={`app-layout ${route === "setup" ? "app-layout-setup" : ""}`}>
      <Sidebar current={route} onSelect={setRoute} modelName={modelName} />
      <main className="main-content">{!startupReady || model.loading ? <p role="status">{t("Lavox előkészítése…")}</p> : renderRoute()}</main>
    </div>
  );
}

export default App;
