import { CheckCircle2, Download, RefreshCw } from "lucide-react";
import { t } from "../lib/i18n";
import type { ModelDownload } from "../lib/useModelDownload";

export function ModelSetup({ model }: { model: ModelDownload }) {
  const { modelPath, active, progress, error, start } = model;
  const percent = progress.total > 0
    ? Math.min(100, Math.round(progress.downloaded / progress.total * 100))
    : null;

  if (modelPath) {
    return <div className="setup-success" role="status"><CheckCircle2 size={20} />
      <div><strong>{t("A beszédmodell készen áll")}</strong>
        <p>{t("A beszédfelismerés a Maceden fut. A diktálás kipróbálásához nem kell fiók.")}</p>
      </div>
    </div>;
  }

  return <div className="model-setup">
    <p>{t("Töltsd le egyszer a beszédmodellt (kb. 1,6 GB). Ezután internet nélkül is diktálhatsz.")}</p>
    <p className="setting-hint">{t("A letöltéshez internet és legalább 2 GB szabad hely kell. Tartsd nyitva a Lavoxot.")}</p>
    <button type="button" className="btn-primary" onClick={start} disabled={active}>
      {error ? <RefreshCw size={16} /> : <Download size={16} />}
      {active ? t("Letöltés folyamatban…") : error ? t("Letöltés újrapróbálása") : t("Beszédmodell letöltése")}
    </button>
    {active && <div className="setup-download-status" role="status" aria-live="polite">
      <progress max={100} value={percent ?? undefined} aria-label={t("Beszédmodell letöltése")} />
      <span>{percent === null ? t("Kapcsolódás a letöltéshez…") : `${percent}% · ${(progress.downloaded / 1e9).toFixed(2)} / ${(progress.total / 1e9).toFixed(2)} GB`}</span>
      <p className="setting-hint">{t("Közben átnézheted az engedélyeket, a letöltés folytatódik.")}</p>
    </div>}
    {error && <div className="setup-error" role="alert">
      <p>{t("A modell letöltése nem sikerült. Ellenőrizd az internetkapcsolatot és a szabad tárhelyet, majd próbáld újra.")}</p>
      <details><summary>{t("Technikai részletek")}</summary><p>{error}</p></details>
    </div>}
  </div>;
}
