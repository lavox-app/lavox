// Settings → Bar look: style, aurora colour, effect under the bar.
import { Palette } from "lucide-react";
import { AURORA, useBarStyle, type AuroraColor, type BarStyleId } from "../lib/barStyle";
import { t } from "../lib/i18n";

export function BarStyleSettings() {
  const [look, save] = useBarStyle();
  if (!look) return null;
  const drawn = look.style !== "klasszikus";
  return (
    <>
      <h2 className="section-label" style={{ marginTop: "2rem" }}>
        <Palette size={16} strokeWidth={1.75} style={{ marginRight: 6, verticalAlign: -2 }} />
        {t("A sáv kinézete")}
      </h2>
      <div className="setting-row">
        <div className="setting-info">
          <span>{t("Stílus")}</span>
        </div>
        <select value={look.style} onChange={(e) => save({ ...look, style: e.target.value as BarStyleId })}>
          <option value="melyviz">{t("Mélyvíz")}</option>
          <option value="sarki">{t("Sarki fény")}</option>
          <option value="klasszikus">{t("Klasszikus")}</option>
        </select>
      </div>
      {look.style === "sarki" && (
        <div className="setting-row" style={{ marginTop: 12 }}>
          <div className="setting-info">
            <span>{t("A fény színe")}</span>
          </div>
          <select value={look.color} onChange={(e) => save({ ...look, color: e.target.value as AuroraColor })}>
            {(Object.keys(AURORA) as AuroraColor[]).map((c) => (
              <option key={c} value={c}>
                {t(AURORA[c].name)}
              </option>
            ))}
          </select>
        </div>
      )}
      {drawn && (
        <>
          <div className="setting-row" style={{ marginTop: 12 }}>
            <div className="setting-info">
              <span>{look.style === "sarki" ? t("Vetülő fény a sáv alatt") : t("Köd a sáv alatt")}</span>
            </div>
            <label className="toggle">
              <input type="checkbox" checked={look.fx} onChange={() => save({ ...look, fx: !look.fx })} />
              <span className="toggle-slider" />
            </label>
          </div>
          <p className="setting-hint">
            {t("Diktálás közben látszik, a kattintás átmegy rajta. Képernyőmegosztásnál el van rejtve, de nem minden rögzítő tartja be.")}
          </p>
        </>
      )}
    </>
  );
}
