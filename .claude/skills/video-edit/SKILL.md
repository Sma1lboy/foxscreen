---
name: video-edit
description: >-
  Headless video-editing agent for foxscreen projects. Use when asked to edit,
  cut, arrange, grade, or mix a video project without the GUI — transcript-driven
  keep/cut (口播初剪/AI 剪), NLE clip-timeline edits (split/trim/ripple/slip/move/
  tracks/transitions/transform/color/audio/markers), or inspecting a .foxscreen
  project file. Triggers: "剪辑这个项目", "帮我剪", "split/trim/arrange clips",
  "加转场/擦除/滑入", "调色/调音量/闪避音乐", "加标记/章节", "close gaps",
  "chapters", "edit this .foxscreen".
---

# video-edit — the foxscreen editing agent

You are the harness. The atomic capabilities live in `@foxscreen/cli`
(`packages/cli/src/cli.ts`, run via `bun run`); every op routes through the
same pure functions the GUI uses, so headless edits and GUI edits are
interchangeable. Work in a loop: **inspect → plan → apply → inspect to verify**.
Never hand-edit project JSON — always go through the CLI so validation and
atomicity hold.

```bash
CLI="bun run packages/cli/src/cli.ts"   # run from the repo root
```

## Project space convention

Default workspace: **`~/foxscreen/<project-name>/`** — one directory per project:

```
~/foxscreen/<project>/
├── project.foxscreen   # the editor project (Save/Load target)
├── assets/             # media the timeline plays (copied in, durable paths)
├── refs/               # origins of GENERATED assets (compositions, source
│                       #   images) — add-media --origin points HERE
└── renders/            # outputs (edit render / GUI export)
```

Shared cross-project raw material lives in `~/foxscreen/stock/` (images/, raw/).
When creating projects or importing media for a user, default to this layout;
keep every path inside the project dir (never /tmp) so origins stay durable.
After copying/moving refs, re-run add-media --origin to refresh fingerprints.

## Which pipeline?

Two project shapes, two command families — `edit inspect` tells you instantly
which one you have (it rejects segment projects with a pointer back):

| input | pipeline |
|---|---|
| Desktop GUI project (`Save Project` → `.foxscreen` with `editor` state + `timelineClips`) | **NLE ops** (`edit inspect` / `edit apply`) |
| A transcript (`CaptionSegment[]` JSON) — the 口播 (talking-head) lineage | **keep/cut** (`firstcut` / `ai`), output is a segment project (`inspect` / `apply`) |
| A raw video/audio **file** with speech | `transcribe` it first, then keep/cut (below) |

### The full headless chain (video in → timeline out)

```bash
$CLI transcribe talk.mp4 --out t.json          # ffmpeg + Whisper (needs ffmpeg on PATH;
                                               # first run downloads whisper-tiny, then offline)
$CLI firstcut t.json --timeline talk.mp4 --out cut.foxscreen   # keep/cut baked as clips
$CLI edit inspect cut.foxscreen                # now it's a normal NLE project — refine with ops
```

`--timeline <video path>` (on `firstcut` and `ai`) writes the cut as a fresh
DESKTOP editor project instead of a segment project: each kept phrase becomes a
clip on track 0 laid back-to-back, source windows preserved, the video
registered in the media bin. Warnings are printed for anything lossy
(speed ≠ 1× has no clip equivalent). Prefer this whenever the user will touch
the result again — in the GUI or with `edit` ops.

## Transcript-driven refinement (Descript-style, works on ANY saved project)

```bash
$CLI edit remove-silence <project.foxscreen> [--noise -30] [--min-dur 0.35] [--keep 0.08] [--out p]
$CLI edit remove-words   <project.foxscreen> <transcript.json> \
    --match "um,uh,so" [--pad tight|balanced|loose] [--out p]     # or --indices "3,7,12-18"
```

- Run remove-silence FIRST (tighten pacing), then remove-words. Both are one
  atomic ripple across all tracks; both print the removed seconds + duration delta.
- The transcript is SOURCE-time (`transcribe` output for the same media the
  clips play) — word spans are mapped onto the timeline automatically
  (speed/trim-aware; words already cut away are skipped, no error).
- `--match` is word-face matching (case/punctuation-insensitive), best with
  word-level transcripts; `--pad` decides how much surrounding pause goes with
  the word (tight = snappiest). remove-silence needs no transcript at all —
  it's real audio-level detection (ffmpeg silencedetect on the source).

## AI auto-highlights / shorts (Opus-Clip lineage)

```bash
$CLI edit highlights <transcript.json> [--project p.foxscreen] --json   # rank clippable moments
$CLI edit highlights <transcript.json> --make 1 --source talk.mp4 --out short.foxscreen \
    [--anchor-x 0.5] [--anchor-y 0.5]                                   # bake candidate 1 → 9:16
```

- `highlights` is an LLM scoring verb (env config shared with `ai`:
  `CUTTI_LLM_API_KEY`/`CUTTI_LLM_BASE_URL`/`CUTTI_LLM_MODEL`). It returns ranked
  candidate ranges in **SOURCE seconds, half-open [start,end)**. **Scores ORDER
  the list — they are not calibrated truth; ~40% discard is normal, veto with
  the `reason`/`hook` fields.** Model timestamps are snapped to segment
  boundaries server-side, so ranges land on real sentence edges.
- `--make N` bakes candidate N (1-indexed) into a standalone **9:16** short by
  composing existing primitives (no new op): a `timelineFromFlat` slice
  (raw-transcript mode; needs `--source <video>`) or a complement-range
  `rippleDeleteRanges` (`--project` mode), then a static anchored reframe
  (`--anchor-x/--anchor-y` bias the crop). It stamps a `canvas:{1080,1920}` hint
  and **warns**: the short has NO captions (chain `edit add-captions`), the crop
  is static (no subject tracking), and the canvas hint is not yet consumed by
  export (final size is a render/GUI concern).
- The full Opus pipeline out of primitives:
  `highlights --json` → pick a candidate → `--make N` → `add-captions --animate
  wordReveal` → (`inspect-color` + anchor tune) → `render`.

## NLE clip-timeline editing (the general lineage)

```bash
$CLI edit inspect <project.foxscreen>          # human summary
$CLI edit inspect <project.foxscreen> --json   # machine state; defaults omitted, per-track gaps listed
$CLI edit ops                                  # the full TimelineOp JSON reference + coordinate systems
$CLI edit apply <project.foxscreen> <ops.json> [--out <edited.foxscreen>]
```

- Write the batch to a temp `ops.json` as `{ "ops": [...] }`. Batches are
  **atomic + fail-fast**: the first invalid op aborts everything with a precise
  error (bad clip id → it lists the valid ids; missing lane → it tells you to
  `addTrack`). Fix the batch and re-apply — nothing was written.
- TIMELINE seconds are absolute output positions; SOURCE seconds live inside a
  clip's media file (`source = inSec + (timelineSec − startSec) × speed`).
  Ranges are half-open `[start, end)`. `edit ops` restates all of this.
- Track lanes: 0/1 = video (0 wins on overlap), 2 = audio by convention. A
  transition (`addTransition`) requires the two clips to actually overlap on
  the same track — `moveClip` one first. `kind` ∈ crossfade|dip-to-black|
  wipe-left|wipe-right|slide-left|slide-right (default crossfade); optional
  `durationSec` narrows the blend inside the overlap. `setTransition` changes
  kind/duration in place. Blends render in EXPORT only (preview marks the region).
- Track & gap management: `closeGaps` pulls clips left over empty spans (one
  lane, or every unlocked lane; window with fromSec/toSec); `insertGap` opens a
  gap on one lane; `reorderTracks { order }` permutes lanes (clip trackIndexes
  remap); `renameTrack` labels a lane. CLI shortcuts: `edit close-gaps` /
  `insert-gap` / `reorder-tracks` / `rename-track`.
- `setClip { speed }` (0.25–4) keeps the source window and rescales the clip's
  timeline length. `rippleDeleteRanges` cuts arbitrary timeline windows and
  closes the gaps — prefer the remove-words/remove-silence commands above,
  which compute the ranges for you. `insertClip` splices at a point (later
  material shifts right; straddler splits). `setClip { crop, flipH, flipV }`
  trims source edges (0–1 fractions, in place) and mirrors.
- Pro trims: `trimClip { …, ripple: true }` closes up / pushes out later
  material on every unlocked lane (both edges migrate the right edge). `slipClip
  { clipId, bySec }` slides the SOURCE window (bySec SOURCE seconds) while the
  slot & duration stay fixed. ROLL = `[trimClip A end T, trimClip B start T]`;
  SLIDE = `[trimClip A end, moveClip B, trimClip C start]` (atomic recipes, no
  op). Check `handles: {headSec, tailSec}` in `inspect --json` (spare SOURCE
  seconds each side) before extending or slipping.
- Text/caption overlays: `addText` places a `kind:"text"` clip (draws ON TOP
  of the picture, no compositing needed); `$CLI edit add-captions <project>
  <transcript.json> [--max-words 5]` bakes the whole transcript into captions
  that follow the edited timeline. Style via `setClip { textStyle }`.
- Still images / backgrounds: `addImage { sourcePath, startSec, endSec,
  trackIndex? }` places a `kind:"image"` clip — picture (transform/crop/colour/
  effects via `setClip`), but no audio, and the span is just how long it shows.
  A background is a full-frame image on the BOTTOM video track (default
  trackIndex 1) with footage composited above — there is no global "wallpaper"
  concept, just this. Rendered by the GUI export; the CLI proxy render/FCPXML
  warn and skip it.
- Effects: `setClip { effects: { blur, vignette, grain } }` (export-applied).
- Multicam: `$CLI edit sync <project> <refClipId> <targetClipId> [--apply]`
  aligns by audio cross-correlation (offset + confidence; refuses weak locks).
- Beats by numbers: `$CLI edit detect-beats <media> [--out beats.json] [--json]`
  writes a beats.json sidecar (next to the media, like transcript.json) with
  `{ bpm, beats[], downbeats[], meter }` — all times SOURCE seconds; `bpm: 0` +
  empty beats just means no rhythm (normal for speech). Cut on `downbeats` for
  musical edits, on `beats` for fast montage. To snap cuts: pass `--snap-beats
  beats.json [--snap-tol 0.12]` to remove-silence / remove-words (edges within
  tolerance move onto the nearest beat before the ripple), or read beats.json
  yourself and place move/trim/split at beat times — there is no snap op.
- Colour by numbers: `$CLI edit inspect-color <project> --at <sec>` returns
  luma/RGB/saturation/warm-cool stats + the clip's current grade + hints —
  judge and fix exposure/balance with setClip without needing to see frames.
- Audio by numbers: `$CLI edit inspect-audio <project> (--clip id | --track N |
  --at sec)` reports LUFS / true-peak / mean-max volume + a suggested
  unity-normalize volume. `$CLI edit duck <project> --music-track N
  [--voice-track 0] [--amount -12dB] [--attack] [--release] [--hold]` auto-ducks
  a music lane under detected speech — it writes a volume keyframe envelope per
  music clip (heard in GUI export, not the top-track-only CLI proxy render).
- Markers & chapters: `addMarker { timeSec, durationSec?, name?, kind?, color? }`
  pins a point/range in TIMELINE seconds (kind comment|chapter|todo|beat) — the
  durable cross-session memory ("retake here", "beat @ 42.1") and chapter source.
  `setMarker`/`removeMarker` edit them; `$CLI edit add-markers <project>
  <markers.json>` batches. Markers ride only GLOBAL time edits (a global
  rippleDeleteRanges shifts/drops them, an all-tracks insertClip shifts them);
  lane-scoped ripples and plain move/trim/split leave them put. `$CLI edit
  export-chapters <project> --format youtube|ffmpeg` emits chapters from
  kind:"chapter" markers.
- A-V linking / clip groups: `$CLI edit link <project> <clipId> <clipId>…` (or
  the `linkClips { clipIds }` op) groups clips so move / delete / rippleDelete /
  trim on ONE member fans the same change out to every partner (a J-cut's audio
  lead offset survives; a locked partner aborts the whole op; pass
  `linked:false` on the op to edit just the target). `edit unlink <project>
  (<clipId>… | --group <id>)` dissolves. Groups are derived from
  `clip.linkGroupId` — 1-member groups auto-dissolve on every deleting path.
- Karaoke / text animations: `setClip { textAnimation: { preset } }` on a text
  clip — entrance fadeIn|popIn|slideUp|typewriter (typewriter reveals per
  CHARACTER, needs no wordTimings), karaoke wordReveal|wordPop|wordCycle|
  highlightPop|highlightBlock (karaoke needs `wordTimings`, clip-relative
  seconds), plus an optional exit slot `textAnimation.out`:
  fadeOut|popOut|slideDown (entrance × exit compose; each window clamps to
  half the clip so they never cross the midpoint). One-shot from a transcript:
  `$CLI edit add-captions <project> <transcript.json> --animate wordReveal
  [--highlight "#FFD900"] [--exit fadeOut]` writes animation + mapped word
  timings. Renders in EXPORT (per-word/char draw); preview shows plain text.
  Any edit that moves a text clip's left source edge (split right-half /
  start-trim / range-cut) drops its wordTimings with a ⚠.
- Speed ramps / freeze / reverse: clip speed spans 0.1–10×. `$CLI edit
  freeze-frame <p> --clip <id> --at <timelineSec> [--dur 3]` extracts the
  frame (speed/trim/reverse-aware) and splices a still image clip, rippling
  the lane. `$CLI edit ramp <p> --clip <id> (--points "src:speed,…" |
  --preset ramp-to-slow|ramp-from-slow)` splits into stepped-speed segments
  (points are SOURCE seconds, first = the clip's inSec; the result is plain
  inspectable clips). `$CLI edit reverse <p> --clip <id> [--off]` flips
  playback (audio muted while reversed; preview cannot play backwards —
  scrub/export are correct; FCPXML emits a decreasing timeMap). Link-group
  partners ripple along like trimClip.
- Compound clips / nested sequences: `$CLI edit nest <p> <clipId,clipId,…>
  [--name X]` collapses a selection into a child timeline + a `kind:"sequence"`
  carrier clip; edit inside with `edit inspect/apply --sequence <seqId>` (the
  same ops; markers are root-only and rejected under scope); `edit explode <p>
  <carrierId>` flattens back (child map entry stays for reuse); `edit
  sequences <p>` lists children. Carrier `[inSec,outSec)` windows into CHILD
  TIMELINE seconds (childT = inSec + (t − startSec)); no speed on carriers.
  HONEST LIMIT: export/preview/proxy render a carrier as BLACK with a warning
  — run `edit explode` before exporting; FCPXML alone carries 1-level nests
  natively (`<media><sequence>` + `<ref-clip>`).
- Validation: `$CLI edit validate <project> [--strict] [--json]` — pure schema
  check with precise paths ("timelineClips[3].outSec: …"); `--strict` fails on
  warnings too. Run it before editing a hand-authored/foreign project file.
- Keyframes: `setKeyframes` animates volume/opacity/scale/rotationDeg/posX/
  posY (clip-relative seconds, linear|hold|smooth). Export applies them per
  frame; setClip on a property clears its animation.
- Layouts: `applyLayout` arranges clips into PIP/split/grid templates (10
  named layouts; the macro computes posX/posY/scale/crop per slot — never
  hand-derive a transform). EXPORT composites all video tracks per frame
  (track 0 on top; put the PIP inset on a lower track index than main). The
  live PREVIEW still shows only the top clip — verify layouts via export.
- Only the timeline keys (`timelineClips`/`tracks`/`transitions`/`markers`,
  or one `sequences[id]` child under `--sequence` scope) are touched; all
  other project keys (editor regions, media library, settings) round-trip
  untouched, so the user can reopen the result in the GUI (their undo history
  starts fresh).
- Default to `--out <new file>` and tell the user both paths; overwrite the
  input only when they explicitly ask.

### Media bin (separate subcommands, not TimelineOps)

```bash
$CLI edit add-media <project.foxscreen> <sourcePath> [--name x] [--duration secs] [--out p]
$CLI edit remove-media <project.foxscreen> <assetId> [--out p]
```

For GENERATED media (a HyperFrames/Remotion render), register with
`--origin "<kind>:<composition path>"` — foxscreen indexes the source
composition + a freshness fingerprint. `$CLI edit media-status <project>`
reports stale assets (composition changed since the render): re-render with
that tool, then re-run add-media to refresh. foxscreen never renders
compositions itself.

Use `add-media` before `addClip`ing a brand-new source so it also shows up in
the GUI's media bin — it dedups by `sourcePath` (re-adding the same path
updates name/duration instead of creating a duplicate) and prints the
new/updated asset id to reference as a clip's `assetId`. `addClip` itself only
needs `sourcePath`, so registering the asset is optional, not required, for a
clip to play. `remove-media` warns (doesn't block) if clips still reference the
removed id — a clip's own `sourcePath` is what actually drives playback.

## Transcript keep/cut (the 口播 lineage)

```bash
$CLI firstcut <transcript.json> --out cut.foxscreen      # heuristic: fillers/too-short
CUTTI_LLM_API_KEY=… $CLI ai <transcript.json> --out …    # LLM decides keeps/cuts
$CLI inspect cut.foxscreen                               # segment project summary
$CLI apply <project> <batch.json>                        # raw AIActionBatch (advanced)
```

transcript.json = `CaptionSegment[]` or `{ "segments": [...] }`, each
`{ startSec, endSec, text }`. Sample fixture: `packages/cli/fixtures/sample-transcript.json`.

## Shipping (headless output)

```bash
$CLI edit render <project.foxscreen> --out final.mp4     # ffmpeg proxy: top-track cut,
                                                         # speed, volume, gaps. Warns about
                                                         # anything it can't show (text,
                                                         # layouts, grades — GUI export those)
$CLI edit export-fcpxml <project.foxscreen> --out p.fcpxml   # open in Resolve / FCP
```

## Verification & handback

1. After every `edit apply`, re-run `edit inspect --json` and check the result
   matches the plan (clip count, spans, flags) — report the before→after
   duration the CLI prints.
2. The GUI is the final oracle: tell the user to open the edited file via
   `bun run dev` → Load Project. Preview renders transform/composite/color
   grading live; crossfades render in export only.
3. If a batch keeps failing validation 3 times, stop and show the user the
   error + your intended edit instead of iterating blindly.

## Where the layers live (for extending, not for bypassing)

- Pure timeline model + op executor: `packages/cutti-core/src/timeline/`
  (`applyTimelineOps` — add new ops HERE with unit tests, never in the CLI).
  `fromFlat.ts` = the keep/cut → clip-timeline bridge (`--timeline`).
- Pure transcription algorithm: `packages/cutti-core/src/transcribe.ts`
  (`runTranscription` — shared by the desktop captioning worker and
  `foxscreen transcribe`'s node backend).
- CLI surface: `packages/cli/src/edit.ts` + `src/transcribe.ts` (thin IO wrappers).
- The GUI consumes the same model via re-export shims under
  `packages/desktop/src/components/video-editor/timeline/`.
- Gate: `bun run selftest` must stay green (core vitest covers the executor).
