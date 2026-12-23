# 抖镜 DouyinLens · 抖音视频证据读取器

输入抖音分享链接后，插件在系统临时目录临时下载视频，完成本地 OCR、语音转写、多模态画面解析和自动重点总结，并给每条结论标注出处（时间戳 · 帧号 · 来源）与回查结论；结束后永久删除临时视频、音频和帧文件。

## 处理流程

1. 临时下载视频；大文件优先使用 8 路 HTTP Range 并发分段下载，失败自动回退单连接。
2. 用 ffprobe 读取时长、分辨率和音视频编码。
3. 用 ffmpeg 提取 16kHz 单声道 WAV 音频并按全片均匀抽帧（默认 1024 像素宽）。
4. 用本机 RapidOCR 识别抽帧文字，OCR 帧在全片中均匀选取。
5. 用本机 faster-whisper 转写口播并保留分段起止时间。
6. 通过 DSH 的多模态模型服务分析关键帧画面语义，分析完成后删除本次临时附件。
7. 在本地构建出处账本 `evidenceLedger`（OCR 行 / ASR 段 / 视觉帧 / 元数据），不经过模型。
8. 通过 DSH 已配置的文本模型生成结构化总结，每条结论必须附带 `evidence: [{src, t, quote}]` 引用。
9. 本地回查 `verifySummary` 逐条判定：✅ 原文逐字命中 / ⚠️ 近似命中（二元组重合 ≥ 0.55）/ ❌ 对不上或无出处；渲染可贴进笔记的 Markdown（`report.note`）。
10. 在 finally 中递归删除临时视频、音频和帧，并回查确认目录已不存在（`cleanupVerified`）。

## 出处回查

- 账本条目字段：`src`（`ocr` / `asr` / `vision` / `meta`）、`t`（秒）、`frame`（抽帧文件名）、`quote`（原文片段，≤240 字）。
- 引用字段：`src`、`t`、`quote`（≤40 字）。定位时在容差（`max(3, 抽帧间隔×1.5+2)` 秒）内取同来源候选，按「原文重合度优先、时间距离次之」选最佳匹配。
- 结论字段（`oneSentence` / `keyPoints` / `tools` / `modelsAndParams` / `commandsAndEndpoints` / `steps` / `conclusions` / `timelineHighlights`）都会写回逐条 `verdict` 与 `evidence`；`report.evidenceStats` 汇总 `claims`、`verified`、`suspect`、`unsourced`、`coverage`、`ledgerSize`。
- `report.note` 为 Markdown 笔记，每条结论后挂 `✅ [mm:ss · frame-xxx.jpg · 来源]`，末尾附出处账本表格。

## 快速模式（默认开启）

- 总抽帧最多 24 帧（完整模式 60 帧），按视频时长自适应间隔，覆盖全片。
- OCR 最多 16 帧（完整模式 60 帧），在抽帧中均匀选取。
- 多模态视觉最多 4 张关键帧（完整模式 6 张）。
- 超过 5 分钟的视频默认跳过完整语音转写，避免长音频转写耗时；传入 `transcribeLong: true` 或 `fast: false` 可启用完整转写。
- 快速模式 OCR 超时 3 分钟；失败则自动跳过该环节。

## 完整模式

传入 `fast: false` 或 `full: true` 可恢复完整抽帧/OCR/视觉/长音频转写。长音频超过 10 分钟默认使用 faster-whisper base 模型，其他情况使用 small 模型。

本机识别引擎位于插件目录下的 `engine/`（或环境变量 `DOUYIN_ENGINE_DIR` 指定的目录），Whisper 模型缓存位于 `engine/models`（模型是常驻依赖，不属于视频数据）。

Agent 工具名：`douyin_analyze`；参数：`url`、`fast`、`transcribeLong`、`whisperModel`、`maxFrames`、`keyFrames`、`vision`、`summarize`、`note`、`noteTimeline`、`ocrDevice`、`device`。

## GPU 加速（默认自动检测）

- 语音转写：检测到 CUDA（ctranslate2）时用 `--device cuda --compute-type float16`，否则 CPU int8。
- OCR：检测到 onnxruntime 的 `DmlExecutionProvider` 时用 `--device dml`（DirectML，对 RTX 消费卡兼容性好），否则 CPU。
- 依赖：`nvidia-cublas-cu12`、`nvidia-cudnn-cu12`、`nvidia-cuda-runtime-cu12`、`nvidia-cuda-nvrtc-cu12`（供 ctranslate2 CUDA）；`onnxruntime-directml`（供 OCR DML）。`transcribe.py` 启动时把这些 nvidia bin 目录加入 DLL 搜索路径。
- 实测：25 分钟视频快速模式，OCR 从 CPU 约 122 秒降到 DML 约 30 秒；运行期 CPU 总占用从跑满 64 逻辑核降到约 1 核。
- 可用 `ocrDevice: 'cpu'` 或 `device: 'cpu'` 强制回退 CPU。
