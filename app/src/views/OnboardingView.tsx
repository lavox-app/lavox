import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowLeft, ArrowRight, Check, Mic, ShieldCheck, Users } from "lucide-react";
import { t, getUiLang, setUiLang, type UiLang } from "../lib/i18n";
import { formatCombo, getHotkey } from "../lib/hotkey";
import type { TranscriptResult } from "../lib/types";
import { canAdvanceSetup, restoreSetupProgress, SETUP_STORAGE_KEY, type SetupPath, type ServerConfig } from "../lib/setup";
import type { ModelDownload } from "../lib/useModelDownload";
import { ModelSetup } from "../components/ModelSetup";
import { CloudPairing } from "../components/CloudPairing";
import "./OnboardingView.css";

export function OnboardingView({ model, serverConfig, meetingConfigured, onPaired, onFinish }: {
  model: ModelDownload;
  serverConfig: ServerConfig | null;
  meetingConfigured: boolean;
  onPaired: (config: ServerConfig) => void;
  onFinish: (route: SetupPath | "settings", completed: boolean) => void;
}) {
  const savedProgress = () => restoreSetupProgress(localStorage.getItem("lavox-setup-progress"), Boolean(model.modelPath), meetingConfigured);
  const [path, setPath] = useState<SetupPath>(() => savedProgress().path);
  const [step, setStep] = useState(() => savedProgress().step);
  const [hotkey, setHotkey] = useState("");
  const [micState, setMicState] = useState<"idle" | "recording" | "ready" | "error">("idle");
  const [error, setError] = useState("");
  const [testPhase, setTestPhase] = useState<"idle" | "recording" | "transcribing">("idle");
  const [testText, setTestText] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const busy = micState === "recording" || testPhase !== "idle";
  const labels = [t("Kezdés"), t("Engedélyek"), path === "dictation" ? t("Beszédmodell") : t("Kapcsolódás"), t("Első próba")];

  useEffect(() => { getHotkey().then((combo) => setHotkey(formatCombo(combo))); }, []);
  useEffect(() => { heading.current?.focus(); setError(""); }, [step]);
  useEffect(() => {
    localStorage.setItem(SETUP_STORAGE_KEY, "in-progress");
    localStorage.setItem("lavox-setup-progress", JSON.stringify({ path, step }));
  }, [path, step]);

  async function openSettings(panel: string) {
    setError("");
    try { await invoke("open_onboarding_settings", { panel }); }
    catch { setError(t("Nyisd meg a Rendszerbeállításokban az Adatvédelem és biztonság részt, majd válaszd ki a lent jelzett engedélyt.")); }
  }

  async function checkMicrophone() {
    if (busy) return;
    setMicState("recording");
    setError("");
    try {
      await invoke<string>("record_mic", { seconds: 5 });
      setMicState("ready");
    } catch {
      setMicState("error");
      setError(t("Nem sikerült rögzíteni. Csatlakoztass mikrofont, és engedélyezd a Lavox hozzáférését a Rendszerbeállításokban."));
    }
  }

  async function tryDictation() {
    if (busy || !model.modelPath) return;
    setTestPhase("recording");
    setTestText("");
    setError("");
    try {
      const wavPath = await invoke<string>("record_mic", { seconds: 5 });
      setTestPhase("transcribing");
      const transcript = await invoke<TranscriptResult>("transcribe_wav", { wavPath, modelPath: model.modelPath });
      if (transcript.full_text.trim()) setTestText(transcript.full_text.trim());
      else setError(t("Nem hallottam beszédet. Próbáld újra, és beszélj közelebb a mikrofonhoz."));
    } catch {
      setError(t("A próba nem sikerült. Ellenőrizd a mikrofonengedélyt, majd próbáld újra."));
    } finally { setTestPhase("idle"); }
  }

  return <section className="setup-view" aria-label={t("Első lépések")}>
    <header className="setup-topbar">
      <span className="setup-brand">LAVOX <span>{t("Első lépések")}</span></span>
      <select aria-label={t("Felület nyelve")} value={getUiLang()} onChange={(event) => setUiLang(event.target.value as UiLang)} disabled={model.active || busy}>
        <option value="en">English</option><option value="hu">Magyar</option>
      </select>
    </header>
    <ol className="setup-steps" aria-label={t("Beállítási lépések")}>
      {labels.map((label, index) => <li key={index} aria-current={index === step ? "step" : undefined} className={index < step ? "setup-step-done" : ""}>
        <span>{index < step ? <Check size={14} /> : index + 1}</span>{label}
      </li>)}
    </ol>

    <div className="setup-body">
      <p className="setup-eyebrow">{t("{current}. lépés / {total}").replace("{current}", String(step + 1)).replace("{total}", "4")}</p>
      <h1 ref={heading} tabIndex={-1}>
        {step === 0 ? t("Mivel szeretnél kezdeni?") : step === 1 ? t("Adj hozzáférést ahhoz, amit használnál.") : step === 2 ? (path === "dictation" ? t("Készítsd elő a helyi diktálást.") : t("Kapcsold össze a meetingjeidet.") ) : (path === "dictation" ? t("Mondd ki az első mondatot.") : t("Rögzítsd az első meetingedet."))}
      </h1>

      {step === 0 && <>
        <p className="setup-lead">{t("Válassz egy első feladatot. A többi funkciót később is beállíthatod.")}</p>
        <div className="setup-paths">
          <button type="button" className={`setup-path ${path === "dictation" ? "selected" : ""}`} aria-pressed={path === "dictation"} onClick={() => setPath("dictation")}>
            <Mic size={26} /><strong>{t("Szöveget diktálnék")}</strong>
            <span>{t("Beszélj, és a szöveg megjelenik az alkalmazásodban. Beszédfelismerés a Maceden, fiók nélkül.")}</span>
            <small>{t("Egyszeri letöltés: kb. 1,6 GB")}</small>
          </button>
          <button type="button" className={`setup-path ${path === "meeting" ? "selected" : ""}`} aria-pressed={path === "meeting"} onClick={() => setPath("meeting")}>
            <Users size={26} /><strong>{t("Meetinget rögzítenék")}</strong>
            <span>{t("Rögzítsd a saját hangodat és a hívás résztvevőit. Az átirat megmutatja, ki mit mondott.")}</span>
            <small>{t("Az átirathoz felhős párosítás vagy saját szerver kell")}</small>
          </button>
        </div>
      </>}

      {step === 1 && <>
        <p className="setup-lead">{t("A macOS engedélyeit te kapcsolod be. Válaszd a Lavox Hub alkalmazást az alábbi helyeken.")}</p>
        <div className="setup-permissions">
          <div className="setup-permission"><div><strong>{t("Mikrofon")}</strong><p>{t("A saját hangod rögzítéséhez. A próba 5 másodpercet vesz fel a gépeden.")}</p></div>
            <div className="setup-actions"><button type="button" className="btn-sm btn-teal" disabled={busy} onClick={checkMicrophone}>{micState === "recording" ? t("Beszélj most… (5 mp)") : micState === "ready" ? t("Új mikrofonpróba") : t("Mikrofon kipróbálása")}</button><button type="button" className="setup-text-button" onClick={() => openSettings("microphone")}>{t("Beállítás megnyitása")}</button></div>
          </div>
          {micState === "ready" && <p className="setup-inline-success" role="status"><Check size={16} />{t("A mikrofonfelvétel elkészült. A hang felismerését az első diktálásnál próbálhatod ki.")}</p>}
          {path === "dictation" ? <>
            <div className="setup-permission"><div><strong>{t("Kisegítő lehetőségek")}</strong><p>{t("Hogy a Lavox beilleszthesse a szöveget az aktív alkalmazásba.")}</p></div><button type="button" className="btn-sm btn-outline" onClick={() => openSettings("accessibility")}>{t("Beállítás megnyitása")}</button></div>
            <div className="setup-permission"><div><strong>{t("Bemenetfigyelés")}</strong><p>{t("Hogy a diktálás gyorsbillentyűje más alkalmazásokban is működjön.")}</p></div><button type="button" className="btn-sm btn-outline" onClick={() => openSettings("input-monitoring")}>{t("Beállítás megnyitása")}</button></div>
          </> : <div className="setup-permission"><div><strong>{t("Képernyő- és rendszerhang-felvétel")}</strong><p>{t("A hívás többi résztvevőjének hangjához. Meeting módban a Lavox hangot rögzít, képernyővideót nem.")}</p></div><button type="button" className="btn-sm btn-outline" onClick={() => openSettings("screen-recording")}>{t("Beállítás megnyitása")}</button></div>}
        </div>
        <p className="setup-note"><ShieldCheck size={18} />{t("Az engedélyeket itt nem tudjuk automatikusan ellenőrizni. Ha a macOS kéri, lépj ki teljesen a Lavoxból, majd nyisd meg újra. Az Első lépések mindig visszanyitható a Beállításokból.")}</p>
      </>}

      {step === 2 && (path === "dictation" ? <ModelSetup model={model} /> : <>
        <CloudPairing config={serverConfig} onPaired={onPaired} />
        {meetingConfigured && <p className="setting-hint">{t("A meglévő feldolgozási kapcsolatoddal is továbbléphetsz.")}</p>}
        <button type="button" className="setup-text-button" onClick={() => onFinish("settings", false)}>{t("Saját szervert használok: beállítások")}</button>
      </>)}

      {step === 3 && (path === "dictation" ? <>
        <p className="setup-lead">{t("Kattints az alábbi gombra, és mondj egy rövid mondatot. A felvétel 5 másodpercig tart, utána elkészül az átirat.")}</p>
        <blockquote className="setup-example">{t("Például: Sziasztok, elkészült az új főoldal, nézzétek meg.")}</blockquote>
        <div className="setup-test">
          <button type="button" className="btn-primary" disabled={busy} onClick={tryDictation}><Mic size={15} />{testPhase === "recording" ? t("Beszélj most… (5 mp)") : testPhase === "transcribing" ? t("Beszéd felismerése…") : t("5 másodperces próba gombbal")}</button>
          {testText && <div className="setup-success" role="status"><Check size={18} /><div><strong>{t("Elkészült az első átiratod")}</strong><p>{testText}</p></div></div>}
        </div>
        <h2 className="section-label">{t("Próbáld ki a saját alkalmazásodban")}</h2>
        <p className="setting-hint">{t("Nyiss egy emailt vagy jegyzetet egy másik alkalmazásban, és kattints a szövegmezőbe. Tartsd nyomva a {key} billentyűt, beszélj, majd engedd el.").replace("{key}", hotkey || "Fn")}</p>
        <p className="setting-hint">{t("Ha nem reagál a gyorsbillentyű, az engedélyezés után indítsd újra a Lavoxot. Fn használatakor a Billentyűzet beállításaiban a földgömb gomb művelete legyen Semmi.")} <button type="button" className="setup-text-button" onClick={() => openSettings("keyboard")}>{t("Billentyűzet beállításai")}</button></p>
      </> : <>
        <p className="setup-lead">{t("Indíts egy rövid próbahívást, majd használd a képernyő tetején lévő Lavox sávot.")}</p>
        <ol className="setup-first-meeting">
          <li><strong>{t("Indítsd a felvételt")}</strong><span>{t("Vidd az egeret a Lavox sávra, és kattints a Meeting felvétel gombra. Nem kell böngészőbővítmény.")}</span></li>
          <li><strong>{t("Állítsd le a sávból")}</strong><span>{t("A felvétel alatt a piros jelzés és az időzítő látszik. A leállítás után a meeting a listádba kerül.")}</span></li>
          <li><strong>{t("Nyisd meg az átiratot")}</strong><span>{t("A Meeting nézetben frissítsd a listát, és válaszd ki a felvételt. A feldolgozás a beállított szolgáltatásban történik.")}</span></li>
        </ol>
        <p className="setup-note">{t("A felvétel előtt jelezd a résztvevőknek, hogy rögzíted a hívást.")}</p>
      </>)}
      {error && <p className="setup-error" role="alert">{error}</p>}
    </div>

    <footer className="setup-footer">
      {step > 0 ? <button type="button" className="btn-sm btn-outline" onClick={() => setStep(step - 1)} disabled={busy}><ArrowLeft size={15} />{t("Vissza")}</button> : <span />}
      <div className="setup-actions">
        <button type="button" className="setup-text-button" disabled={busy} onClick={() => onFinish(path, false)}>{t("Később folytatom")}</button>
        {step < 3 ? <button type="button" className="btn-primary" disabled={!canAdvanceSetup(step, path, Boolean(model.modelPath), meetingConfigured, busy)} onClick={() => setStep(step + 1)}>{t("Tovább")}<ArrowRight size={17} /></button>
          : <button type="button" className="btn-primary" disabled={busy} onClick={() => onFinish(path, true)}>{path === "dictation" ? t("Diktálás megnyitása") : t("Meetingek megnyitása")}<ArrowRight size={17} /></button>}
      </div>
    </footer>
  </section>;
}
