// Meeting prompter: the hint panel that drops down under the bar.
//
// The local lavox-prompter service (127.0.0.1:8042) listens to the meeting's
// system audio, detects the other party's questions and sends a "card" event
// with 1-3 points: a bold keyword + a small gray 1-3 word hint. This window
// only shows them:
//   - drops down when a card arrives, fades after HOLD_MS (hover keeps it open)
//   - click or ⌃⇧K while visible = dismiss; ⌃⇧K while hidden = ask now
//   - a tiny source tag marks points that come from the meeting's documents
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { FileText } from "lucide-react";
import "./Prompter.css";

const SERVICE = "http://127.0.0.1:8042";
const HOLD_MS = 30_000;
const WIDTH = 340;

type Point = { k: string; h: string; src: string | null };
type Card = { id: string; question: string; points: Point[]; trigger: string };

function Prompter() {
  const reduceMotion = useReducedMotion();
  const [card, setCard] = useState<Card | null>(null);
  const [thinking, setThinking] = useState(false);
  const hideTimer = useRef<number | null>(null);
  const hoveredRef = useRef(false);
  const cardRef = useRef<Card | null>(null);
  cardRef.current = card;

  // transparent window body, same as the pill
  useEffect(() => {
    const b = document.body.style;
    const h = document.documentElement.style;
    b.margin = "0";
    b.overflow = "hidden";
    b.background = "transparent";
    h.background = "transparent";
  }, []);

  const clearTimer = () => {
    if (hideTimer.current !== null) {
      window.clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  };

  const dismiss = useCallback(() => {
    clearTimer();
    setCard(null);
    setThinking(false);
  }, []);

  const armTimer = useCallback(() => {
    clearTimer();
    hideTimer.current = window.setTimeout(() => {
      if (hoveredRef.current) armTimer();
      else dismiss();
    }, HOLD_MS);
  }, [dismiss]);

  // Window size follows the content; the panel is hidden when there is nothing to show.
  useEffect(() => {
    if (card) {
      const h = 34 + card.points.length * 46;
      invoke("prompter_show", { width: WIDTH, height: h }).catch(() => {});
    } else if (thinking) {
      invoke("prompter_show", { width: WIDTH, height: 48 }).catch(() => {});
    } else {
      // let the exit animation finish before the window disappears
      const t = window.setTimeout(() => invoke("prompter_hide").catch(() => {}), 260);
      return () => window.clearTimeout(t);
    }
  }, [card, thinking]);

  // Event stream from the prompter service (reconnects on its own if the service restarts).
  useEffect(() => {
    let es: EventSource | null = null;
    let retry: number | null = null;
    const connect = () => {
      es = new EventSource(`${SERVICE}/events`);
      es.addEventListener("question", () => setThinking(true));
      es.addEventListener("card", (e) => {
        try {
          const c = JSON.parse((e as MessageEvent).data) as Card;
          setThinking(false);
          setCard(c);
          armTimer();
        } catch {
          /* malformed event, ignore */
        }
      });
      es.addEventListener("empty", () => setThinking(false));
      es.onerror = () => {
        es?.close();
        setThinking(false);
        retry = window.setTimeout(connect, 5000);
      };
    };
    connect();
    return () => {
      es?.close();
      if (retry !== null) window.clearTimeout(retry);
      clearTimer();
    };
  }, [armTimer]);

  // ⌃⇧K: dismiss when something is shown, otherwise ask about the partner's last words.
  useEffect(() => {
    const un = listen("prompter-hotkey", () => {
      if (cardRef.current) {
        dismiss();
        return;
      }
      setThinking(true);
      fetch(`${SERVICE}/ask`, { method: "POST" })
        .then((r) => r.json())
        .then((r: { ok: boolean }) => {
          if (!r.ok) setThinking(false);
        })
        .catch(() => setThinking(false));
    });
    return () => {
      un.then((f) => f());
    };
  }, [dismiss]);

  return (
    <div
      className="prompter-wrap"
      onMouseEnter={() => (hoveredRef.current = true)}
      onMouseLeave={() => (hoveredRef.current = false)}
    >
      <AnimatePresence>
        {(card || thinking) && (
          <motion.div
            key={card ? card.id : "thinking"}
            className="prompter-glass"
            onClick={dismiss}
            initial={{ opacity: 0, y: -14, scaleY: 0.9 }}
            animate={{ opacity: 1, y: 0, scaleY: 1 }}
            exit={{ opacity: 0, y: -10 }}
            transition={
              reduceMotion ? { duration: 0 } : { type: "spring", stiffness: 260, damping: 26, mass: 0.8 }
            }
            title="Kattintás vagy ⌃⇧K: bezárás"
          >
            {card ? (
              <ul className="prompter-points">
                {card.points.map((p, i) => (
                  <motion.li
                    key={i}
                    className="prompter-point"
                    initial={{ opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={reduceMotion ? { duration: 0 } : { delay: 0.05 + i * 0.06, duration: 0.2 }}
                  >
                    <span className="prompter-dot" />
                    <div className="prompter-text">
                      <span className="prompter-key">
                        {p.k}
                        {p.src && (
                          <span className="prompter-src" title={p.src}>
                            <FileText size={10} strokeWidth={2.2} />
                          </span>
                        )}
                      </span>
                      {p.h && <span className="prompter-hint">{p.h}</span>}
                    </div>
                  </motion.li>
                ))}
              </ul>
            ) : (
              <div className="prompter-thinking">
                <span />
                <span />
                <span />
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export default Prompter;
