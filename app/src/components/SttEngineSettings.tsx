// Settings → Dictation engine: live cloud transcription or the local model.
import { useEffect, useState } from "react";
import { AudioLines } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { t } from "../lib/i18n";

type Engine = "scribe" | "local";
interface Status {
  engine: Engine;
  has_key: boolean;
  last: { engine: Engine; wait_ms: number; fallback: string | null } | null;
}

export function SttEngineSettings() {
  const [status, setStatus] = useState<Status | null>(null);
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const load = () => invoke<Status>("stt_status").then(setStatus).catch(() => {});
  useEffect(() => {
    load();
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, []);
  if (!status) return null;

  const { engine, has_key, last } = status;
  const saveKey = (value: string) =>
    invoke("stt_key_set", { key: value })
      .then(() => {
        setKey("");
        setError("");
        return load();
      })
      .catch((e) => setError(String(e)));
  const name = (e: Engine) => (e === "scribe" ? "Scribe v3 Live" : t("helyi Whisper"));
  return (
    <>
      <h2 className="section-label" style={{ marginTop: "2rem" }}>
        <AudioLines size={16} strokeWidth={1.75} style={{ marginRight: 6, verticalAlign: -2 }} />
        {t("Diktálás motorja")}
      </h2>
      <div className="setting-row">
        <div className="setting-info">
          <span>{t("Beszédfelismerő")}</span>
        </div>
        <select
          value={engine}
          onChange={(e) => invoke("stt_engine_set", { engine: e.target.value }).then(load).catch(() => {})}
        >
          <option value="local">Whisper ({t("helyi")})</option>
          <option value="scribe">ElevenLabs Scribe v3 Live ({t("felhő")})</option>
        </select>
      </div>
      <p className="setting-hint">
        {engine === "local"
          ? t("A hang nem hagyja el a gépet.")
          : has_key
            ? t("Beszéd közben a hang az ElevenLabshez megy. Hiba vagy hálózat nélkül a helyi Whisper ír át.")
            : t("Nincs ElevenLabs-kulcs a Kulcskarikában, ezért most a helyi Whisper ír át.")}
      </p>
      {engine === "scribe" && (
        <div className="setting-row">
          {has_key ? (
            <>
              <div className="setting-info">
                <span>{t("Az ElevenLabs-kulcsod a Kulcskarikában van.")}</span>
              </div>
              <button className="btn-sm btn-outline" type="button" onClick={() => saveKey("")}>
                {t("Kulcs törlése")}
              </button>
            </>
          ) : (
            <>
              <input
                type="password"
                className="api-key-input"
                placeholder={t("ElevenLabs API kulcs")}
                aria-label={t("ElevenLabs API kulcs")}
                value={key}
                onChange={(e) => setKey(e.target.value)}
              />
              <button className="btn-sm btn-teal" type="button" disabled={!key.trim()} onClick={() => saveKey(key)}>
                {t("Mentés")}
              </button>
            </>
          )}
        </div>
      )}
      {error && <p className="setting-error">{error}</p>}
      {last && (
        <p className="setting-hint">
          {t("Legutóbb:")} {name(last.engine)}, {(last.wait_ms / 1000).toFixed(1)} s
          {last.fallback && ` (${t("a felhő nem válaszolt:")} ${last.fallback})`}
        </p>
      )}
    </>
  );
}
