<p align="center">
  <img src="docs/assets/lavox-mark.svg" width="88" alt="Lavox" />
</p>

<h1 align="center">Lavox</h1>

<p align="center">
  Spoken memory for AI. Lavox records meetings and dictation on your Mac,
  preserves why decisions were made, and lets your AI recall the exact words.
</p>

<p align="center">
  <a href="https://lavox.app">lavox.app</a> ·
  <a href="https://github.com/lavox-app/lavox/releases/latest/download/Lavox-Hub.dmg"><strong>Download for macOS</strong></a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-the-memory-works">Architecture</a> ·
  <a href="LICENSE">MIT license</a>
</p>

<p align="center">
  <a href="https://github.com/lavox-app/lavox/actions/workflows/ci.yml"><img src="https://github.com/lavox-app/lavox/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
</p>

---

Ask your AI assistant:

> *"What did we decide about the pricing last month, and why not the other option?"*

It answers from your own recorded meetings and voice notes, and backs the
answer with the verbatim quote. That is what Lavox does.

<p align="center">
  <img src="docs/assets/memory-loop.png" alt="The memory loop: dictation is distilled into a decision card with the chosen option, the rejected alternative and the reasoning, then recalled by an AI over MCP with the verbatim quote" width="820" />
</p>

## The problem

Two problems, one root cause.

**Everything you say evaporates.** Meetings, decisions, promises: spoken, then
gone. Three months later nobody remembers *why* option A beat option B.

**Your AI tools have amnesia.** Every session starts from zero. You re-explain
your projects, your clients, your constraints. Every day, to every tool.

Lavox records on your Mac, turns speech into a structured memory, and serves
that memory to your AI tools through the
[Model Context Protocol](https://modelcontextprotocol.io).
Dictation is recognised on-device by default. Meeting transcription and memory
use a separate Lavox server, which can run on the same Mac or on a remote host.

## What it does

| Capability | How |
|---|---|
| Meeting recording | Microphone and system audio, captured on-device. No bot joins your calls. Works with Zoom, Meet, Teams, or a conversation at your desk. |
| Speaker identification | Layered diarization: voice profiles, two-track separation, and transcript evidence decide who said what. |
| Dictation anywhere | Hold a hotkey, speak, release: the text lands at your cursor. Whisper runs locally on Metal, with filtering for the phrases it hallucinates on silence. A faster cloud engine (ElevenLabs Scribe, your own key) can be switched on. |
| Decision extraction | An LLM turns speech into typed records: decisions with the **chosen option, the rejected alternatives, and the stated reasoning**, plus facts, commitments, and tasks. |
| A memory with history | Corrections supersede; they never delete. "What did we believe in July?" is still answerable after you change your mind in August. |
| An interface for AI, not for you | No search UI to learn. An MCP server exposes `search`, `fetch`, `timeline`, `stats`, `remember`, `correct`, and `profile` to Claude Code, Claude Desktop, or any MCP client. |

<p align="center">
  <img src="docs/assets/dashboard.png" alt="The Lavox web dashboard showing a recorded meeting with transcript and speakers" width="820" />
</p>

## How the memory works

```
   meetings · dictation
          │
          ▼  whisper + diarization (on-device)
 ┌─────────────────────────────────────────────┐
 │  VERBATIM LAYER: the canonical record       │
 │  ~400-token chunks with context headers:    │
 │  [date | kind | title | speaker] + text     │
 ├─────────────────────────────────────────────┤
 │  ASSERTION LAYER: the extracted index       │
 │  decision {chosen, alternatives, reasoning} │
 │  fact · commitment · preference · task      │
 │  bitemporal: occurred_at · invalidated_at · │
 │  superseded_by: corrections never delete    │
 └─────────────────────────────────────────────┘
          │
          ▼  four parallel searches: vector + full-text,
             on both layers → Reciprocal Rank Fusion (k=60)
             → per-recording cap → cross-linking
          │
          ▼  MCP server (stdio)
   Claude Code · Claude Desktop · local models
```

The design follows measured results, not fashion:

- **The raw transcript is canonical; extraction is an index.** Controlled
  comparisons show that verbatim chunks beat lossy fact extraction on recall,
  so Lavox keeps both layers and fuses them. Every assertion links back to the
  transcript chunk it came from.
- **Context headers beat clever chunking.** The choice of chunking algorithm
  moves recall by roughly two points; prepending context to each chunk cuts
  retrieval failures by 35 to 49% in
  [Anthropic's measurements](https://www.anthropic.com/engineering/contextual-retrieval).
  Recording metadata provides that context for free.
- **Recency is an additive, conditional bonus, never a multiplier.**
  Multiplicative age decay collapsed recall from 19/20 to 4/20 in our tests, so
  the recency term is bounded, additive, and applied only to time-sensitive
  queries.
- **Bitemporality is a schema, not a framework.** Three columns,
  `occurred_at`, `invalidated_at`, and `superseded_by`, answer "what did we
  believe then" without a graph database or an LLM call on every write.
- **Writes are disciplined.** Every memory carries a mandatory `source`
  (`extracted` with a transcript anchor, `user_stated`, or `agent`), and
  corrections are soft. That is the defense against memory poisoning: nothing
  enters anonymously, and nothing disappears silently.

## Quick start

### Download

**[Download Lavox-Hub.dmg](https://github.com/lavox-app/lavox/releases/latest/download/Lavox-Hub.dmg)**
(Apple Silicon, macOS 13 or later)

1. Open the DMG and drag Lavox Hub into Applications.
2. Start it. The app is not notarized by Apple yet, so macOS blocks the first
   launch. Open **System Settings → Privacy & Security**, scroll down and choose
   **Open Anyway**. This is needed once. The release page has a SHA-256 checksum
   if you want to verify the file first.
3. Follow the first steps in the app: they cover the microphone, Input Monitoring and
   Accessibility permissions and the speech model download (1.6 GB, once).

Dictation then works on its own, offline and without an account: hold Fn, speak,
release. Press Fn twice for hands-free dictation.

| What you want | What it needs |
|---|---|
| Dictation in any app | The downloaded app |
| Recording meetings | The downloaded app and the screen and system audio permission |
| Transcripts, speaker names, AI memory | The Lavox server from this repository, see below |
| Screen video | macOS 15 or later |
| Google Calendar | A source build with your own Google OAuth client |

### Build from source

Requirements: macOS 13 or later on Apple Silicon, Rust and pnpm for the app,
Python 3.12 for the server. Building the app needs Xcode with the
macOS 15 SDK (the system-audio helper uses the newer ScreenCaptureKit
recording API). If you use the downloaded app, only steps 1, 2 and 4 are needed.

```bash
git clone https://github.com/lavox-app/lavox.git && cd lavox

# 1 · In the first terminal: local transcription and memory server
cd server
python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt
bash download_models.sh         # required speaker-identification models
.venv/bin/uvicorn app:app --host 127.0.0.1 --port 8040   # keep running
```

In a second terminal, from the cloned `lavox` repository:

```bash
# 2 · Verify server readiness after its first model download
curl --fail http://127.0.0.1:8040/health
# Expected: "status":"ok" and "diarization":true.
# Optional hosted storage/accounts may be false for a local setup.

# 3 · The app: recorder and dictation bar
cd app
pnpm install --frozen-lockfile
./build-and-install.command      # builds, signs (ad-hoc by default), installs

# 4 · Wire the memory into Claude Code
claude mcp add lavox-memory -- "$PWD/../bin/lavox-mcp.sh"
```

In the app, download the dictation model and enable the microphone and
Accessibility permissions. Enable Screen Recording permission to capture
other meeting participants through system audio. Keep the server address at
`http://127.0.0.1:8040` for this local setup. Record a short test meeting, confirm
that its transcript appears, then ask Claude to search `lavox-memory` for it.

For a remote or cloud setup, configure the server URL and credentials in
Settings, or use pairing with an available Lavox workspace. The configured
server receives the meeting audio and handles transcription. Connecting a
cloud workspace does not automatically configure your local AI memory or MCP client.

## Plug it into your AI tools

The memory speaks MCP, so any MCP client can read it. `bin/lavox-mcp.sh`
creates its own small Python environment on first run. Python 3.12 and an
internet connection for the initial dependency/model downloads are required.
The launcher reads the local memory database; it does not start the
transcription server or import a remote workspace automatically.

**Claude Code, as a plugin**: registers the server and adds the
`/lavox-memory:memory-search`, `:decisions` and `:remember` commands:

```
/plugin marketplace add lavox-app/lavox
/plugin install lavox-memory@lavox
```

**Codex CLI**, in `~/.codex/config.toml`:

```toml
[mcp_servers.lavox-memory]
command = "/path/to/lavox/bin/lavox-mcp.sh"
```

**Cursor**, in `.cursor/mcp.json` (or the global one):

```json
{ "mcpServers": { "lavox-memory": { "command": "/path/to/lavox/bin/lavox-mcp.sh" } } }
```

Decision extraction is optional. It uses OpenRouter by default;
`LAVOX_LLM_URL` points it at any OpenAI-compatible endpoint instead:

```bash
# run from the repo root
LAVOX_LLM_KEY=sk-or-... server/.venv/bin/python3 server/extract.py

# or bring your own endpoint (Ollama, vLLM, OpenAI, ...)
LAVOX_LLM_URL=http://localhost:11434/v1/chat/completions \
LAVOX_LLM_KEY=... server/.venv/bin/python3 server/extract.py
```

Without a key, the verbatim layer still does everything else: search,
timeline, full MCP access. The LLM layer is an addition, never a requirement.

## Google Meet names

The optional Chrome extension in [`extension/`](extension/) captures Meet
captions, participants and the active speaker, and hands them to Lavox Hub,
which fuses them with its own on-device recording. Load it unpacked from
`chrome://extensions`.

## Privacy, plainly

- Dictation audio is transcribed on your Mac with whisper.cpp. This is the
  default. If you switch the engine to ElevenLabs Scribe in Settings and add
  your own key, the audio goes to ElevenLabs while you speak.
- Completed dictation text is also sent to the configured Lavox server for
  memory, and your text corrections for dictionary learning. With the default
  address this stays on your Mac.
- Meeting audio, captions, and speaker metadata are sent to the configured
  transcription server. The default address is `127.0.0.1:8040`, on your Mac.
  If you configure a remote server or pair a cloud workspace, those data
  leave your Mac and may be stored by that server.
- In a local server setup, transcription and embeddings run locally and
  memory is stored in a SQLite file in `~/Lavox/memory/`. Initial dependency
  and model downloads still require network access.
- Optional LLM extraction and summaries send text to the provider you
  configure. Optional Google Calendar connects to Google. Review the chosen
  server and provider before recording sensitive conversations.
- No telemetry.
- Recording other people is regulated in most jurisdictions. Lavox records
  only when you explicitly start it; getting consent is your responsibility.

## Status

Working today: meeting recording with diarization, on-device dictation with
hallucination filtering, the full memory loop (ingest → extraction →
fusion search → MCP), and share links through an optional self-hosted server.

In preparation: Apple notarization, so the first launch needs no extra step.

## License

[MIT](LICENSE). Downloaded models (Whisper, embeddings) carry their own
licenses.
