# ClipRead

English | [中文](README_ZH.md)

> Clipboard reader — copy to read, privacy first

![ClipRead UI (English)](docs/images/clipread-ui-en.png)

---

## What is this

ClipRead is a small Windows desktop tool: copy some text and it is read aloud immediately with system voices. The text lives only in page memory — **never written to disk, never uploaded, never written back to the clipboard**.

## Features

- **Clipboard input**: copied text loads automatically and can be read aloud; empty / image / non-text content is ignored; consecutive duplicates are de-duplicated. Auto-import can be switched off in Settings — copies then leave the text untouched, while the Import button, `Ctrl+Shift+V`, a direct paste or a drop still bring text in.
- **Unified settings (draft + one Save)**: all configuration switches live in one **Settings** dialog — *auto-import*, *Filter Markdown symbols*, *Filter URLs* (Text import & processing) and *Finish current passage first (autoLock)*, *autoAppend*, *clear-after-read* (Reading behavior), plus the **single-input limit** and the **UI language**. Edits are held in a draft; **Save** issues a single `config.set` of eight fields. Save failure keeps the draft and shows an error; **Cancel**, clicking the mask, or **Esc** discard the draft; a save in progress blocks cancel. `autoLock` and `autoAppend` are mutually exclusive (autoLock wins).
- **Text auto-processing**: **Filter Markdown symbols** and **Filter URLs** are independent, off-by-default, separately persisted switches that apply only to subsequent inputs and never rewrite the current textarea or the text being read; basic character cleanup (BOM, zero-width characters, control characters) is always on and shown as a non-interactive note, not a fake switch; all four entries (auto broadcast, manual import, paste, drop) share one normalization pipeline; URL boundary rules in `docs/STAGE-2-PLUS-URL-FILTER-DESIGN.md`.
- **Finish current passage first (autoLock, OFF by default)**: while reading or paused, new automatic clipboard broadcasts are discarded completely — not queued, not cached, and they never replace the current text. **Manual import, `Ctrl+Shift+V`, paste and drop are NOT blocked** and can still replace the text. Replacements go through one transaction: after a successful write, the old task is terminated or handed over, and Lease ownership plus Reader fault state follow the design; see `docs/STAGE-2-PLUS-AUTO-LOCK-DESIGN.md`.
- **Input-scale status bar + settings**: a **single line** under the textarea shows the character count `1,286 / 20,000 chars` and estimated reading time `about N min` (275 CJK chars/min, 165 English words/min, summed for mixed text; the disclaimer is a hover tooltip), switching to `12 / 48` plus a thin progress bar while reading; the Settings dialog adjusts the **single-input limit (1,000–50,000, default 20,000, persisted)** — slider + number controls, preset chips, and a live "estimated reading time at the limit" scaled by the current language and speed. Paste, auto-import and shortcut import all reject oversized input as a whole, showing `23,000 / 20,000 chars`, `3,000 over` and a keep-your-text notice — **never truncated, existing text preserved**.
- **Sentence-by-sentence reading**: punctuation-aware splitting for Chinese and English, pause / resume / stop, speed 0.5x–2.0x.
- **Voice picker**: language radio (Chinese / English) → two-level filter over `zh-*` / `en-*` prefixes, all regional variants kept.
- **Timely Voice (auto-read, OFF by default)**: opt-in only — once enabled, new clipboard text is read automatically; on a cold start, one click on the page activates it (rules in `docs/STAGE-2-AUTO-READ-DESIGN.md`). This switch keeps its immediate-save behaviour on the main window.
- **Bilingual UI**: the `EN / 中文` entry next to the title opens Settings focused on the language control; the choice is persisted on Save.
- **Single-file desktop build**: one `.exe` runs standalone — static assets are embedded at compile time, no `app/web` folder needed.
- **Preference memory**: voice, speed, UI language, the Timely Voice switch, the six configuration switches and the single-input limit (1,000–50,000) persist via a local config file; **the config never stores reading text**.

## Security model

- Listens on `127.0.0.1` only, random port, random 64-hex session token (passed via URL fragment and immediately cleared)
- Strict WebSocket `Origin` check; HTTP responses carry CSP (nonce), `Referrer-Policy`, `nosniff`, `no-store`
- RPC whitelist: `ping` / `app.info` / `sync` / `config.get` / `config.set` / `lease.acquire` / `lease.release` / `clip.read` — reading text enters only via `clipboard.changed` events; `clip.read` is a trigger whose response carries status only. No clipboard read/write RPC, no shell/file-execution methods, no test backdoors
- No remote scripts, no debug port, no privileged launch flags such as `--autoplay-policy`
- No `localStorage`, no database, no clipboard history, no recording export, no cloud
- Clipboard is read-only by iron law: zero Win32 clipboard-write identifiers inside `app/` (frozen acceptance #9; test helpers live in `tests/`)

## Requirements

- Windows 10/11 x64 with Microsoft Edge (speech uses Edge's built-in voices)
- Single-file build: double-click `ClipRead.exe` (it launches `bin\clipread_host.exe`); build output under `app/build/Release/` is not committed

## Building (for developers)

```powershell
cmake -S app -B app/build -G "Visual Studio 17 2022" -A x64
cmake --build app/build --config Release
```

- CMake builds `clipread_host.exe` (deployed to `bin/`) and the `ClipRead.exe` GUI launcher at the repo root
- CMake runs `scripts/embed-web.ps1` automatically to regenerate `app/host/web_embed.hpp` from `app/web/**` (verify byte-exactness with `node scripts/verify-embed.js`)
- Static CRT (`/MT`): the delivered exe does not depend on the VC runtime being installed

## Running & tests

```powershell
# single-file mode (embedded assets) — via the GUI launcher
ClipRead.exe
# or directly
app\build\Release\clipread_host.exe

# dev mode (on-disk webRoot, changes take effect immediately)
app\build\Release\clipread_host.exe app\web $env:TEMP\clipread-run

# unit tests: 203 assertions total
node app\tests\test-app-task.js        # 101/101
node app\tests\test-reader.js          # 31/31
node app\tests\test-import-fail.js     # 6/6
node app\tests\test-normalize.js       # 65/65

# integration gates (serial; unattended; each run cleans up Edge on the ClipRead test profile)
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\part4-test.ps1    # 70 checks
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\clip\run.ps1      # 18 checks
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\r2\run.ps1        # 25 checks
powershell -NoProfile -ExecutionPolicy Bypass -File app\tests\autoplay\run.ps1  # 14 checks
```

> The **203 unit assertions** and the integration-gate assertions (part4 70 + clip 18 + r2 25 + autoplay 14, 127 total) are separate counts and must not be added into one "integration" total. part4 70/70 is the latest run for the current build; the other gates reflect prior accepted runs.

## Layout

```
app/web/          page (index.html, app.js, reader.js, rpc.js, import.js, app.css)
app/host/         C++ host (HTTP/WS server, clipboard watcher, Edge launcher, Lease, config RPC)
app/launcher/     GUI launcher (ClipRead.exe → bin/clipread_host.exe)
app/tests/        test rigs (unit, clip, part4, r2, autoplay…)
docs/             stage plans, requirement & design docs, feasibility reports, images
scripts/          build helpers (embed generation/verification)
tests/            cross-process test helpers (e.g. clip-locker.ps1, outside app/)
stage0/ stage01/  frozen historical baselines
```

## Status

- **Stage 0 / 0.1 / 1** frozen: `v0.1-stage1-freeze` (security baseline + reading/voice layer + two test suites)
- **Stage 2** requirement 1 (voice two-level filter) shipped; **2.1** feasibility (sticky activation, H1) done; **2.2** design ready; **2.3** auto-read (Lease + import protocol) shipped
- **2026-12 input scale** (char count / reading-time estimate / 20,000-char over-limit rejection) shipped
- **2026-12 auto-import switch** (turn off in Settings; while off the host performs **zero clipboard reads** — Import button, `Ctrl+Shift+V`, paste and drop still work) shipped
- **2026-12 text auto-processing (Stage A)**: Filter Markdown / Filter URLs (independent, off by default, persisted) plus a non-interactive basic-cleanup note
- **2026-12-19 Finish current passage first (autoLock)** batch C formally accepted; design `docs/STAGE-2-PLUS-AUTO-LOCK-DESIGN.md`; change record `docs/CHANGELOG.md`
- **2026-12-23 configuration interaction simplification** (`e7ed9eb`): the five main-window switches (auto-import, Markdown/URL filters, autoLock, autoAppend) were moved into the Settings dialog; the dialog now uses a **draft + single eight-field Save** with Save-failure draft retention and Cancel / mask / Esc discard; the per-switch optimistic transaction state machine was removed; the header language entry opens Settings. Verified: unit 203/203, part4 70/70, Embed roundtrip OK, Release build OK, and an independent **process-restart persistence** check (save → exit → relaunch → read) PASS
- See `docs/STAGE-2-PLAN.md` for the full stage plan

## Screenshots

- Chinese UI: `docs/images/clipread-ui-zh.png`
- English UI: `docs/images/clipread-ui-en.png`
