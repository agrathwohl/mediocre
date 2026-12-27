# Workflow: Job 10 — Deterministic Offline 4K WebGL2 Video Pipeline

## 1. Objective
Render any MEDIOCRE WebGL2 + Ghostty GLSL + ASCII choreography stage (`docs/*/index.html` + `docs/js/webgl-stage-player.js`) into a **bit-deterministic, sample-accurate 4K (3840×2160) 60 FPS master video**, plus chaptered YouTube uploads and 3 vertical/short cuts — with zero screen-recording drops or A/V drift.

---

## 2. Why This Is Clean on Your Existing Codebase
- [docs/js/webgl-stage-player.js](file:///home/gwohl/code/mediocre-unfucked-cc/docs/js/webgl-stage-player.js) already exposes `renderNow(t)` driven by pre-baked 20 FPS audio envelope + choreography timelines (`assets/mvt*.json`).
- Custom players (`docs/mahler-stott/player.js`, `docs/partch-bug/`, `docs/nebulae-dissolving/`) can expose the exact same `window.__renderFrameAt(tSec)` hook in ~15 lines each.

---

## 3. Implementation Stages

### Stage A — Deterministic Time-Only Render Hook (`renderNow(t)`)
1. Audit `webgl-stage-player.js` and the 3 custom players so **zero** visual state depends on `performance.now()`, `Date.now()`, `Math.random()`, or variable `dt`:
   - Pass explicit `tSec` into every Ghostty GLSL uniform (`iTime = tSec`, `iTimeDelta = 1/60`, `iFrame = frameIdx`).
   - Replace any unseeded `Math.random()` particle/jitter with deterministic hash `(frameIdx, seed)` so calling `renderFrameAt(t)` twice produces **byte-identical pixels**.
   - Hide interactive HUD/controls cleanly when `?headlessRender=1` query param is set (keeping clean optional title/movement lower-third cards if requested).
2. Expose `window.__stageReady` (resolves once fonts, shaders, and `mvt*.json` are loaded) and `window.__renderFrameAt(tSec)` (renders one exact frame to the 3840×2160 WebGL2 canvas and calls `gl.finish()`).

### Stage B — Headless Chromium → Raw Frame Pipe → `ffmpeg` Encoder (`scripts/render-4k-video.mjs`)
1. Serve `docs/` locally on an ephemeral `127.0.0.1` port.
2. Launch headless Chromium with hardware GPU WebGL2 (`--headless=new --use-gl=angle --use-angle=vulkan --enable-webgl --window-size=3840,2160 --device-scale-factor=1`).
3. For `frame = 0 .. Math.ceil(durationSec * fps) - 1`:
   - Call `await page.evaluate(t => window.__renderFrameAt(t), frame / fps)`.
   - Extract raw pixels fast (via `gl.readPixels` → shared-memory/pipe or WebCodecs/CDP `Page.captureScreenshot` PNG/raw buffer — benchmark both; `gl.readPixels` over local WebSocket binary stream or `ffmpeg` rawvideo stdin avoids PNG encode overhead!).
4. Pipe directly into `ffmpeg` alongside the **final 24-bit / 48 kHz WAV master** (or verified `audioUrl` MP3):
   - **Archival Master:** ProRes 422 HQ or H.265/HEVC 10-bit (`hevc_nvenc -cq 16` / `libx265 -crf 16`) + lossless PCM `pcm_s24le` audio in `.mov`/`.mkv`.
   - **YouTube 4K Upload:** H.264/HEVC High Profile (`45–60 Mbps`), `yuv420p`, `48 kHz` AAC `320 kbps` (or FLAC in MKV), with embedded **FFMETADATA chapters** generated automatically from `mvt*.json` `jumps[]`!
   - **Three 60s Short Cuts (`1080×1920` 9:16 vertical + `1920×1080` teasers):** Auto-selected from the 3 highest-energy onset/climax windows in `mvt*.json` (with 1s fade-in/out).

### Stage C — Automated Determinism & A/V Sync QA
1. **Exact frame count check:** `ffprobe` video frame count equals `Math.ceil(durationSec * 60)` and video/audio durations match within `<= 1 frame (16.7 ms)`.
2. **Idempotence check:** Render 5 random timestamps twice and assert SHA-256 pixel equality.
3. **Black/silent stretch check:** Run `ffmpeg blackdetect` & `silencedetect` and cross-check against `mvt*.json` envelope so zero accidental black screens or silent drops ship.
4. **Sync spot check:** Verify visual onset flash peak matches audio transient peak within `±1 frame` at start, middle, and end.

### Stage D — First Milestone
- Render a **60-second 4K60 test clip** of one flagship work (e.g. *Varèse × Quad City DJs Mvt 3* or *Mahler × Beyoncé v2 Vocals*) first to measure local GPU frames/sec, verify visual sharpness, and confirm exact A/V sync before batch-rendering the full 15-work catalog.
