# DouyinLens · Douyin video evidence reader

Given a Douyin share link, the plugin temporarily downloads the public video, runs local OCR and speech transcription, optionally analyzes keyframes with a configured multimodal model, summarizes the content with a configured text model, and attaches timestamped sources to every claim. All temporary video, audio, frame and attachment files are deleted in `finally`.

## Pipeline

1. Resolve the media URL through a third-party parser (the share link is sent to the parser; configurable via `DOUYIN_PARSERS`), then download the video into the system temp directory. Large files use up to 8 parallel HTTP Range requests and fall back to a single stream on failure.
2. Read duration, resolution and codecs with ffprobe.
3. Extract a 16 kHz mono WAV and sample frames evenly across the video with ffmpeg (1024 px wide by default).
4. Run local RapidOCR over a subset of frames.
5. Run local faster-whisper over the audio and keep segment start/end times.
6. Optionally send keyframes to the configured multimodal model and delete those temporary attachments afterwards.
7. Build the `evidenceLedger` locally (OCR lines, ASR segments, vision frames, metadata); the model is never involved in building it.
8. Ask the configured text model for a structured summary where every claim carries `evidence: [{src, t, quote}]`.
9. Verify each claim locally (`verifySummary`): ✅ verbatim substring hit, ⚠️ approximate match (bigram overlap ≥ 0.55), ❌ no match or missing source; render `report.note` as Markdown.
10. In `finally`, delete the temp directory recursively and verify it no longer exists (`cleanupVerified`).

## Evidence checking

- Ledger entries: `src` (`ocr` / `asr` / `vision` / `meta`), `t` (seconds), `frame`, `quote` (≤ 240 chars).
- Citations: `src`, `t`, `quote` (≤ 40 chars). Matching looks within a tolerance of `max(3, frameInterval × 1.5 + 2)` seconds, prefers the same source, and picks by highest text overlap then nearest time.
- Conclusion fields (`oneSentence` / `keyPoints` / `tools` / `modelsAndParams` / `commandsAndEndpoints` / `steps` / `conclusions` / `timelineHighlights`) each get a `verdict` and `evidence`; `report.evidenceStats` reports `claims`, `verified`, `suspect`, `unsourced`, `coverage`, `ledgerSize`.
- `report.note` is a Markdown note with `✅ [mm:ss · frame-xxx.jpg · source]` after each claim and a full ledger table at the end.

## Fast mode (default)

- At most 24 frames (60 in full mode), sampled evenly across the whole video.
- OCR on at most 16 frames (60 in full mode).
- Vision on at most 4 keyframes (6 in full mode).
- Videos longer than 5 minutes skip full transcription unless `transcribeLong: true` or `fast: false` (or an explicit `whisperModel`).
- OCR timeout is 3 minutes in fast mode; a failed stage degrades gracefully.

## Full mode

Pass `fast: false` or `full: true` to restore full frames/OCR/vision/long-audio transcription. Audio longer than 10 minutes defaults to the faster-whisper `base` model, otherwise `small`.

The local engine lives in `engine/` under the plugin directory (or `DOUYIN_ENGINE_DIR`); Whisper models are cached in `engine/models` (a persistent dependency, not video data).

Agent tool: `douyin_analyze`; parameters: `url`, `fast`, `transcribeLong`, `whisperModel`, `maxFrames`, `keyFrames`, `vision`, `summarize`, `note`, `noteTimeline` (internal options `ocrDevice`, `device`).

## GPU acceleration (auto-detected)

- Transcription: uses `--device cuda --compute-type float16` when CUDA (ctranslate2) is detected, otherwise CPU int8.
- OCR: uses `--device dml` when onnxruntime exposes `DmlExecutionProvider` (DirectML), otherwise CPU.
- Dependencies: `nvidia-cublas-cu12`, `nvidia-cudnn-cu12`, `nvidia-cuda-runtime-cu12`, `nvidia-cuda-nvrtc-cu12` for ctranslate2 CUDA; `onnxruntime-directml` for OCR DML. `transcribe.py` adds the NVIDIA DLL directories to the DLL search path.
- Use `ocrDevice: 'cpu'` or `device: 'cpu'` to force CPU.
