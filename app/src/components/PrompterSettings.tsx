// Settings → Meeting prompter: service status, knowledge pack, auto-answer,
// hide hints from screen sharing. The service itself is lavox-prompter
// (127.0.0.1:8042); the share-hiding switch lives in the Hub (Rust).
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Lightbulb } from "lucide-react";
import { t } from "../lib/i18n";

// Requests go through Rust (prompter_request): the webview cannot reach the
// local http service directly in the release build.
const call = <T,>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> =>
  invoke<string>("prompter_request", { method, path, body: body === undefined ? null : JSON.stringify(body) }).then(
    (raw) => JSON.parse(raw) as T,
  );

type Packs = { packs: string[]; active: string; folder: string };
type Status = { state: string; recording: string | null; config: { auto: boolean; enabled: boolean } };

export function PrompterSettings() {
  const [online, setOnline] = useState<boolean | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [packs, setPacks] = useState<Packs | null>(null);
  const [hideOnShare, setHideOnShare] = useState(false);

  const refresh = () => {
    Promise.all([call<Status>("GET", "/status"), call<Packs>("GET", "/packs")])
      .then(([s, p]) => {
        setStatus(s);
        setPacks(p);
        setOnline(true);
      })
      .catch(() => setOnline(false));
  };

  useEffect(() => {
    refresh();
    invoke<{ hide_on_share: boolean }>("prompter_get_ui")
      .then((u) => setHideOnShare(u.hide_on_share))
      .catch(() => {});
    const iv = window.setInterval(refresh, 5000);
    return () => window.clearInterval(iv);
  }, []);

  const postConfig = (patch: Record<string, unknown>) =>
    call("POST", "/config", patch)
      .then(refresh)
      .catch(() => setOnline(false));

  const toggleHide = () => {
    const next = !hideOnShare;
    setHideOnShare(next);
    invoke("prompter_set_hide_on_share", { hidden: next }).catch(() => setHideOnShare(!next));
  };

  const auto = status?.config.auto ?? true;

  return (
    <>
      <h2 className="section-label" style={{ marginTop: "2rem" }}>
        <Lightbulb size={16} strokeWidth={1.75} style={{ marginRight: 6, verticalAlign: -2 }} />
        {t("Meeting-súgó")}
      </h2>
      <div className={`bridge-status ${online ? "ok" : "warn"}`}>
        <span className="bridge-dot" />
        <span>
          {online === null
            ? t("Állapot lekérése…")
            : !online
              ? t("A súgó-szolgáltatás nem fut (lavox-prompter, 8042-es port).")
              : status?.state === "listening"
                ? t("Figyel — a partner kérdéseire vázlatot ad.")
                : t("Készenlétben — meeting-felvételnél magától indul.")}
        </span>
      </div>

      <div className="setting-row" style={{ marginTop: 12 }}>
        <div className="setting-info">
          <span>{t("Automatikus válaszvázlat a partner kérdéseire")}</span>
        </div>
        <label className="toggle">
          <input type="checkbox" checked={auto} disabled={!online} onChange={() => postConfig({ auto: !auto })} />
          <span className="toggle-slider" />
        </label>
      </div>
      <p className="setting-hint">
        {auto
          ? t("Ha a partner kérdez, 1–3 pont jelenik meg a bár alatt. ⌃⇧K: kérdezés most / bezárás.")
          : t("Csak a ⌃⇧K gyorsbillentyűre ad vázlatot a partner utolsó mondataira.")}
      </p>

      <div className="setting-row" style={{ marginTop: 12 }}>
        <div className="setting-info">
          <span>{t("Tudáscsomag ehhez a meetinghez")}</span>
        </div>
        <select
          value={packs?.active ?? ""}
          disabled={!online || !packs}
          onChange={(e) => postConfig({ pack: e.target.value })}
        >
          {(packs?.packs ?? []).map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
      </div>
      <p className="setting-hint">
        {t("Egy csomag = egy mappa (PDF, Word, Markdown, szöveg). Helye:")}{" "}
        <code>{packs?.folder ?? "~/Documents/Lavox/prompter/packs"}</code>
      </p>

      <div className="setting-row" style={{ marginTop: 12 }}>
        <div className="setting-info">
          <span>{t("Jegyzetek elrejtése képernyőmegosztáskor")}</span>
        </div>
        <label className="toggle">
          <input type="checkbox" checked={hideOnShare} onChange={toggleHide} />
          <span className="toggle-slider" />
        </label>
      </div>
      <p className="setting-hint">
        {t("A megosztott képen nem látszanak a súgó pontjai, neked igen. Meeting-appnként ellenőrizd, mert nem minden rögzítő tartja be.")}
      </p>
    </>
  );
}
