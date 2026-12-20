import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { CheckCircle2, Cloud } from "lucide-react";
import { t } from "../lib/i18n";
import { isCloudConnection, type ServerConfig } from "../lib/setup";

export function CloudPairing({ config, onPaired }: {
  config: ServerConfig | null;
  onPaired: (config: ServerConfig) => void;
}) {
  const [code, setCode] = useState("");
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function pair() {
    if (busy || !consent || !code.trim()) return;
    setBusy(true);
    setError("");
    try {
      const next = await invoke<ServerConfig>("hub_pair_claim", { code: code.trim() });
      setCode("");
      onPaired(next);
    } catch {
      // Native HTTP errors can contain account details. Give a useful, safe retry message.
      setError(t("Nem sikerült párosítani. Kérj új kódot a Lavox webalkalmazásban, és ellenőrizd az internetkapcsolatot."));
    } finally {
      setBusy(false);
    }
  }

  if (isCloudConnection(config)) {
    return <div className="setup-success" role="status"><CheckCircle2 size={20} />
      <div><strong>{t("Felhős fiók párosítva")}</strong>
        <p>{t("A meetingek hangja a párosított Lavox-fiókban kerül feldolgozásra.")}</p>
        <p>{t("Párosítás után a Lavox a diktált szövegeket is a fiókod memóriájába továbbítja, hogy a csatlakoztatott AI-eszközeid visszakereshessék.")}</p>
      </div>
    </div>;
  }

  return <div className="cloud-pairing">
    <p><Cloud size={18} aria-hidden="true" /> {t("Párosítsd a Macet a Lavox webalkalmazásban kapott kóddal.")}</p>
    <button type="button" className="setup-text-button" onClick={() => openUrl("https://app.lavox.cloud").catch(() => setError(t("Nyisd meg a böngésződben: https://app.lavox.cloud")))}>{t("Lavox webalkalmazás megnyitása")}</button>
    <p className="setting-hint">{t("A felhős párosítás opcionális. A helyi diktálás nélküle is használható. A meeting-átirathoz Lavox-fiók vagy saját feldolgozószerver kell.")}</p>
    <p className="setting-hint">{t("Párosítás után a Lavox a diktált szövegeket is a fiókod memóriájába továbbítja, hogy a csatlakoztatott AI-eszközeid visszakereshessék.")}</p>
    <label className="setup-consent">
      <input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} disabled={busy} />
      <span>{t("Hozzájárulok a meetinghangok és a diktált szövegek felhős feldolgozásához a párosított Lavox-fiókomban.")}</span>
    </label>
    <form className="setup-pair-form" onSubmit={(event) => { event.preventDefault(); void pair(); }}>
      <label>{t("Párosító kód")}
        <input className="api-key-input" placeholder="E9MK-G3YD" value={code}
          autoComplete="off" autoCapitalize="characters" spellCheck={false}
          onChange={(event) => setCode(event.target.value.toUpperCase())} disabled={busy} />
      </label>
      <button className="btn-primary" type="submit" disabled={busy || !consent || !code.trim()}>
        {busy ? t("Párosítás folyamatban…") : t("Felhős fiók párosítása")}
      </button>
    </form>
    {error && <p className="setting-error" role="alert">{error}</p>}
  </div>;
}
