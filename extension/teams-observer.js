// Lavox Teams Observer: Microsoft Teams on the web (teams.microsoft.com,
// teams.cloud.microsoft, teams.live.com). Same protocol as meet-observer.js:
//  - joined / left → the Lavox bar (via the service worker, /lavox/meeting)
//  - live captions with the speaker's name → the Hub (/lavox/captions), the
//    server uses them to name the speakers of the recording
//  - participants (roster panel + caption authors)
//  - live status for the popup + badge
//
// Captions must be ON in Teams (More → Captions); they are local to this
// browser, the other participants are not notified.
//
// Selectors: Teams v2 / the 2026 captions redesign (data-tid anchors, the
// same ones the open-source Live-Captions-Saver extension relies on).

(() => {
  const SEL = {
    CAPTION_WINDOWS: [
      "[data-tid='closed-caption-renderer-wrapper']", // 2026 redesign
      "[data-tid='closed-caption-v2-window-wrapper']",
      "[data-tid='closed-captions-renderer']",
    ],
    CAPTION_LOOSE: "[data-tid*='closed-caption']",
    CAPTION_ITEM: ".fui-ChatMessageCompact",
    AUTHOR: '[data-tid="author"]',
    CAPTION_TEXT: '[data-tid="closed-caption-text"]',
    LEAVE: [
      "button[data-tid='hangup-main-btn']",
      "button[data-tid='hangup-leave-button']",
      "button[data-tid='hangup-end-meeting-button']",
      "button[data-tid='hangup-button']",
      "button[data-tid='anon-hangup-button']",
      "div#hangup-button button",
      "#hangup-button",
    ].join(","),
    ROSTER_ITEM: "[data-tid^='participantsInCall-']",
    ROSTER_NAME: "[id^='roster-avatar-img-']",
  };

  /** "Meeting | easySales Megbeszélés | Microsoft Teams" → "easySales Megbeszélés" */
  function meetingTitle() {
    const parts = (document.title || "").split("|").map((s) => s.trim()).filter(Boolean);
    const named = parts.filter((p) => !/^microsoft teams$/i.test(p) && !/^(meeting|értekezlet|megbeszélés|call|hívás)$/i.test(p));
    return (named[0] || "Teams meeting").replace(/^\(\d+\)\s*/, "");
  }

  // Teams v2 URLs carry no meeting id; the title identifies the meeting.
  let meetCode = "teams";
  let startedAt = Date.now();

  /** @type {Array<{t:number,type:string,name?:string,text?:string,action?:string}>} */
  let buffer = [];
  let flushTimer = null;

  function emit(ev) {
    buffer.push({ t: Date.now(), ...ev });
    if (!flushTimer) flushTimer = setTimeout(flush, 1500);
  }

  async function flush() {
    flushTimer = null;
    if (buffer.length === 0) return;
    const batch = buffer;
    buffer = [];
    try {
      const key = `lavox-meet-${meetCode}`;
      const stored = await chrome.storage.local.get(key);
      const existing = stored[key] || { meetCode, startedAt, events: [] };
      existing.events.push(...batch);
      if (existing.events.length > 20000) existing.events = existing.events.slice(-20000);
      await chrome.storage.local.set({ [key]: existing });
    } catch { /* extension context invalidated */ }
    const live = batch.filter((e) => e.type === "caption" || e.type === "active-speaker");
    if (live.length > 0) {
      try {
        chrome.runtime.sendMessage({ type: "caption-batch", payload: { meetCode, events: live } });
      } catch { /* extension context invalidated */ }
    }
  }

  function isValidName(n) {
    if (!n) return false;
    const s = n.trim();
    if (s.length < 2 || s.length > 80) return false;
    if (/[_@#{}<>[\]|/\\]/.test(s)) return false;
    if (!/^\p{L}/u.test(s)) return false;
    return s.split(/\s+/).length <= 7;
  }

  // Teams appends role/state to names in some places: "Anna Kiss (Guest)",
  // "Anna Kiss (Vendég)", "Anna Kiss (External)".
  function cleanName(n) {
    return (n || "").replace(/\s*\((guest|vendég|external|külső|unverified|nem ellenőrzött)\)\s*$/i, "").replace(/\s+/g, " ").trim();
  }

  // ── 1. CAPTIONS ────────────────────────────────────────────────
  let captionStrategy = "-";

  function captionWindow() {
    for (const s of SEL.CAPTION_WINDOWS) {
      const el = document.querySelector(s);
      if (el) { captionStrategy = s.match(/'(.+)'/)[1]; return el; }
    }
    const text = document.querySelector(SEL.CAPTION_TEXT);
    let container = null;
    for (let el = text?.parentElement; el; el = el.parentElement) {
      if (el.matches(SEL.CAPTION_LOOSE)) container = el;
    }
    captionStrategy = container ? "loose" : "-";
    return container;
  }

  const lastCaption = new Map(); // caption element → last emitted text
  let captionCount = 0;
  let lastCaptionLine = "";

  function scanCaptions() {
    const win = captionWindow();
    if (!win) return;
    let items = [...win.querySelectorAll(SEL.CAPTION_ITEM)];
    if (items.length === 0) {
      // Layout without the chat-message wrapper: pair each text with the
      // nearest preceding author.
      items = [...win.querySelectorAll(SEL.CAPTION_TEXT)].map((t) => t.parentElement?.parentElement || t);
    }
    for (const item of items) {
      const textEl = item.querySelector(SEL.CAPTION_TEXT) || (item.matches?.(SEL.CAPTION_TEXT) ? item : null);
      const authorEl = item.querySelector(SEL.AUTHOR);
      if (!textEl || !authorEl) continue;
      const name = cleanName(authorEl.innerText || authorEl.textContent);
      const text = (textEl.innerText || textEl.textContent || "").replace(/\s+/g, " ").trim();
      if (!isValidName(name) || text.length < 2) continue;
      // Teams rewrites the last line in place while the speaker talks; emit
      // each new state (the server merges growing versions, as for Meet).
      if (lastCaption.get(item) === text) continue;
      lastCaption.set(item, text);
      captionCount++;
      lastCaptionLine = `${name}: ${text}`;
      emit({ type: "caption", name, text });
      addParticipant(name);
    }
  }

  // ── 2. PARTICIPANTS ────────────────────────────────────────────
  const knownParticipants = new Set();
  function addParticipant(name) {
    if (!isValidName(name) || knownParticipants.has(name)) return;
    knownParticipants.add(name);
    emit({ type: "participant", name, action: "join" });
  }
  function scanParticipants() {
    // Only visible while the People panel is open; caption authors fill in.
    for (const item of document.querySelectorAll(SEL.ROSTER_ITEM)) {
      const n = item.querySelector(SEL.ROSTER_NAME);
      addParticipant(cleanName(n?.textContent || n?.getAttribute("aria-label") || ""));
    }
  }

  // ── Main loop ──────────────────────────────────────────────────
  let scanPending = false;
  function scheduleScan() {
    if (scanPending || !inMeeting) return;
    scanPending = true;
    setTimeout(() => {
      scanPending = false;
      try { scanCaptions(); } catch { /* DOM racing */ }
    }, 250);
  }
  const mo = new MutationObserver(scheduleScan);
  mo.observe(document.body, { childList: true, subtree: true, characterData: true });
  setInterval(scheduleScan, 900);
  setInterval(() => { if (inMeeting) { try { scanParticipants(); } catch { /* */ } } }, 5000);

  // ── 3. JOIN / LEAVE → Lavox bar ────────────────────────────────
  let inMeeting = false;
  // Captions only render inside a call, so a caption window also proves we
  // are in a meeting if Teams renames the Leave button again.
  const isJoined = () => document.querySelector(SEL.LEAVE) !== null || captionWindow() !== null;

  let lastBarResult = "(not attempted yet)";
  async function notifyBar(event) {
    try {
      const res = await chrome.runtime.sendMessage({
        type: "bar-notify",
        payload: { event, meetCode, title: meetingTitle(), participants: [...knownParticipants], t: Date.now() },
      });
      lastBarResult = res?.ok ? `ok(${res.status})` : `FAIL(${res?.status || res?.err || "?"})`;
    } catch (e) {
      lastBarResult = `SENDMSG_FAIL(${String(e).slice(0, 60)})`;
    }
  }

  let joinedAt = 0;
  let leftSince = 0;
  setInterval(() => {
    try {
      const joined = isJoined();
      if (joined && !inMeeting) {
        inMeeting = true;
        leftSince = 0;
        joinedAt = Date.now();
        startedAt = joinedAt;
        meetCode = "teams-" + meetingTitle().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 60);
        knownParticipants.clear();
        lastCaption.clear();
        emit({ type: "session", action: "joined" });
        notifyBar("joined");
      } else if (!joined && inMeeting) {
        // Teams re-renders the call toolbar (e.g. when sharing starts), so
        // the Leave button can vanish for a moment: require 6 s of absence.
        if (!leftSince) leftSince = Date.now();
        if (Date.now() - leftSince > 6000) {
          inMeeting = false;
          emit({ type: "session", action: "left" });
          notifyBar("left");
        }
      } else if (joined) {
        leftSince = 0;
      }
    } catch { /* */ }
  }, 2000);

  // ── LIVE STATUS: popup + badge ─────────────────────────────────
  setInterval(() => {
    const status = {
      meetCode,
      platform: "teams",
      joined: inMeeting,
      captionStrategy,
      captionCount,
      lastCaption: lastCaptionLine.slice(0, 140),
      participants: [...knownParticipants].slice(0, 12),
      captionsOff: inMeeting && captionStrategy === "-" && Date.now() - joinedAt > 20000,
      bar: lastBarResult,
      t: Date.now(),
    };
    try { chrome.runtime.sendMessage({ type: "live-status", status }); } catch { /* */ }
    try { chrome.storage.local.set({ "lavox-live-status": status }); } catch { /* */ }
  }, 2500);

  window.addEventListener("beforeunload", () => {
    if (inMeeting) {
      emit({ type: "session", action: "left" });
      notifyBar("left");
    }
    flush();
  });

  console.log("[Lavox] Teams observer active");
})();
