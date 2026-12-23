# 抖镜 DouyinLens · 抖音视频证据读取器

> 给一条抖音分享链接，还你一份**每条结论都能点回原片**的结构化报告；临时视频、音频、帧文件用完即删。

一个 DeepSeek Harness 宿主插件（Agent 工具 `douyin_analyze`）。
它面向「视频里在讲一个软件 / 工具 / 流程」的场景：自动下载 → 抽帧 → OCR 画面文字 → 本地语音转写 → 多模态画面语义 → 结构化总结（主题 / 重点 / 工具 / 参数 / 复现步骤），并给每条结论挂上 **时间戳 · 帧号 · 来源** 与本地回查结论 ✅ / ⚠️ / ❌。

## English

DouyinLens (抖镜) is a DeepSeek Harness host plugin (agent tool `douyin_analyze`). Give it a public Douyin share link: it downloads the video temporarily, extracts frames, runs local OCR (RapidOCR) and transcription (faster-whisper), optionally analyzes keyframes with your configured multimodal model, summarizes with your configured text model, and verifies every claim against a locally built, timestamped evidence ledger (✅ verbatim / ⚠️ approximate / ❌ unsourced). All temporary video, audio, frames and attachments are deleted in `finally`. Requires ffmpeg/ffprobe, Node 18+, Python 3.10+; see Installation below.

> Data flow: the share link is sent to a third-party parser to resolve the media URL (override with `DOUYIN_PARSERS`); OCR and transcription run locally; vision/summary send keyframes or OCR/transcript text to the model provider configured in DSH (disable with `vision: false` / `summarize: false`).

## 亮点

- **出处回查（核心差异）**：账本（ledger）由本地确定性数据构建，不经过模型；模型只负责「引用」，判定权完全在本地——模型编造一条原文，会直接被标 ❌。
- **调用即销毁**：视频、音频、抽帧、视觉附件全部在 `finally` 中删除，并回查目录确认不存在（`cleanupVerified`）。
- **预算旋钮**：`fast` / `maxFrames` / `keyFrames` / `whisperModel` / `transcribeLong` / `vision` / `summarize` / `note` / `noteTimeline`。
- **三个识别引擎**：RapidOCR（本地 OCR，可选 DirectML 加速）、faster-whisper（本地语音转写，可选 CUDA）、DSH 多模态模型（关键帧画面语义）。
- **断点容错**：任一识别环节失败自动降级为抽取式报告，不会整个任务崩掉。
- **大文件下载**：8 路 HTTP Range 并发分段，失败回退单连接。

## 处理流程

```
抖音分享链接
   │ 1. 解析接口取媒体地址
   ▼
临时下载 video.mp4 ──► ffprobe 时长/分辨率/编码
   │
   ├─► ffmpeg 抽帧（全片均匀，默认 1024 宽）──► RapidOCR 逐帧文字
   │                                         └─► 视觉模型（关键帧画面语义）
   ├─► ffmpeg 抽 16kHz 单声道 WAV ──► faster-whisper 分段转写
   │
   ▼
本地构建出处账本 evidenceLedger（OCR 行 / ASR 段 / 视觉帧 / 元数据）
   │
   ▼
文本模型生成结构化总结（每条结论必须带 evidence: [{src,t,quote}]）
   │
   ▼
本地回查 verifySummary：逐条判 ✅ 原文逐字命中 / ⚠️ 近似命中 / ❌ 无出处或对不上
   │
   ▼
report.summary + report.evidenceStats + report.note（可贴进笔记的 Markdown）
   │
   ▼ finally：删除临时目录，cleanupVerified = true
```

## 安装

前置依赖：

- DeepSeek Harness（`engines.dsh` 要求 `>=0.3.0-rc.3 <0.4.0`）
- Node.js 18+（用到内置 `fetch` 与 `AbortSignal.timeout`）
- `ffmpeg` 与 `ffprobe` 在 `PATH` 中
- Python 3.10+（仅用于本地 OCR / 语音转写）

步骤：

```powershell
git clone https://github.com/mm-lm180/douyin-lens.git
cd douyin-lens

# 1. 建本地识别引擎虚拟环境（Windows；GPU 用户加 -Cuda -Dml）
powershell -ExecutionPolicy Bypass -File engine\setup.ps1
# powershell -ExecutionPolicy Bypass -File engine\setup.ps1 -Cuda -Dml

# 2. 接入 DSH：打开 DSH 的「插件 / Plugins」→「添加插件 / Add plugin」→ 选择本目录
```

Linux / macOS 建虚拟环境（GPU 依赖可选，按需追加 `nvidia-cublas-cu12 nvidia-cudnn-cu12 nvidia-cuda-runtime-cu12 nvidia-cuda-nvrtc-cu12` 或 `onnxruntime-directml`）：

```bash
python3 -m venv engine/.venv
engine/.venv/bin/python -m pip install -r engine/requirements.txt
```

> 也可以把本目录作为 bundle 交给 `plugin_manager` 的 `install_bundle` 安装。
> 识别引擎路径解析顺序：`options.engineDir` → 环境变量 `DOUYIN_ENGINE_DIR` → 插件内置 `engine/` → 同级 `../douyin-engine/`。
> Python 解释器解析顺序：`options.pythonPath` → 环境变量 `DOUYIN_PYTHON` → `<engineDir>/.venv/Scripts/python.exe`（Windows）或 `<engineDir>/.venv/bin/python`（Linux/macOS）。

## 使用

在 DSH 会话里直接给一条抖音分享链接即可触发，或者显式调用工具：

```
douyin_analyze(url="https://v.douyin.com/xxxxx/", fast=true)
```

### 工具参数

| 参数 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `url` | string | 必填 | 抖音分享链接，可包含整段分享文案 |
| `fast` | boolean | `true` | 快速模式：最多 24 帧、OCR 16 帧、视觉 4 帧；超过 5 分钟的视频默认跳过完整转写 |
| `maxFrames` | integer 1–120 | 24 / 60 | 最多抽帧数（快速模式 24、完整模式 60） |
| `keyFrames` | integer 1–24 | 12 | 重点帧数量 |
| `whisperModel` | enum | `small` | `tiny` / `base` / `small`；不指定时 10 分钟内默认 `small`、更长默认 `base`；快速模式下的长视频需指定模型或 `transcribeLong: true` 才会转写 |
| `transcribeLong` | boolean | `false` | 快速模式下仍对长视频执行完整语音转写 |
| `vision` | boolean | `true` | 是否调用已配置的多模态模型分析关键帧画面（会把关键帧发给对应模型提供方） |
| `summarize` | boolean | `true` | 是否调用已配置的文本模型生成结构化总结（会把 OCR/转写文本发给对应模型提供方）；模型不可用时回退抽取式报告 |
| `note` | boolean | `true` | 是否额外输出可直接贴进笔记的 Markdown；依赖 `summarize`，关闭总结时不会生成 |
| `noteTimeline` | boolean | `true` | 笔记末尾是否附完整出处账本表格 |

（内部选项 `ocrDevice` / `device` 可强制 CPU 回退；环境变量 `DOUYIN_SUMMARY_PROVIDER` / `DOUYIN_SUMMARY_MODEL` / `DOUYIN_VISION_PROVIDER` / `DOUYIN_VISION_MODEL` 可指定模型路由；`HF_ENDPOINT` 指定 Whisper 模型下载镜像，默认 `https://hf-mirror.com`；`DOUYIN_PARSERS` 覆盖解析接口，逗号分隔、每项是末尾带 `url=` 的 HTTPS 前缀。）

### 数据与隐私

- **分享链接**：默认发给第三方解析接口 `https://videoapi.funjs.top/api/parseUrl/query?url=` 换取媒体地址，可用 `DOUYIN_PARSERS` 换成你自己的接口（只接受 HTTPS）。
- **媒体文件**：从解析结果返回的地址临时下载到系统临时目录；下载地址必须为 `http/https`，内网/回环地址会被拒绝；默认上限 512 MB（`maxDownloadBytes` 可调）。
- **本地处理**：抽帧、RapidOCR、faster-whisper 都在本机运行。
- **模型调用**：`vision` 默认开启，会把关键帧发给 DSH 里配置的多模态模型提供方；`summarize` 默认开启，会把 OCR 与转写文本发给配置的文本模型提供方。传 `vision: false` / `summarize: false` 可避免外发。
- **清理**：临时视频、音频、帧和视觉附件都在 `finally` 中删除，并回查临时目录不存在（`cleanupVerified`）。

### 出处回查怎么判

总结的每条结论（`oneSentence` / `keyPoints` / `tools` / `modelsAndParams` / `commandsAndEndpoints` / `steps` / `conclusions` / `timelineHighlights`）都要带 `evidence: [{src, t, quote}]`：

- `src`：`ocr`（画面文字）、`asr`（口播）、`vision`（画面语义）
- `t`：秒数，取自提示词里的 `[t=Ns frame=...]` 时间标记
- `quote`：该时间点的原文片段（≤40 字，逐字抄）

本地回查规则（`evidence.js`）：

| 判定 | 含义 |
| --- | --- |
| ✅ | 原文在该时间点账本中逐字命中（子串） |
| ⚠️ | 近似命中（二元组重合 ≥ 0.55，常见于 OCR 错字） |
| ❌ | 该时间点不存在该原文 / 引用缺字段 / 没有给出出处 |

`report.evidenceStats` 汇总：`claims`（结论条数）、`verified`、`suspect`、`unsourced`、`coverage`、`ledgerSize`。

### 输出示例（节选）

```json
{
  "report": {
    "durationSeconds": 30,
    "resolution": "1080×1920",
    "evidenceLedger": [
      { "src": "ocr", "t": 12, "frame": "frame-006.jpg", "quote": "显存 24G 就够了" },
      { "src": "asr", "t": 12, "tEnd": 18, "frame": "frame-006.jpg", "quote": "显存不够就换小模型" }
    ],
    "summary": {
      "topic": "本地大模型部署",
      "oneSentence": "24G 显存能跑 4090 级模型",
      "oneSentenceEvidence": [
        { "verdict": "✅", "reason": "原文逐字命中", "src": "ocr", "t": 12, "frame": "frame-006.jpg", "quote": "显存 24G 就够了" }
      ],
      "keyPoints": [
        { "text": "显存门槛 24G", "verdict": "✅", "evidence": [{ "verdict": "✅", "src": "ocr", "t": 12, "frame": "frame-006.jpg" }] },
        { "text": "编造的结论", "verdict": "❌", "evidence": [{ "verdict": "❌", "reason": "引用原文在该时间点不存在（重合 0）" }] }
      ],
      "evidenceStats": { "claims": 8, "verified": 6, "suspect": 0, "unsourced": 2, "coverage": 0.75, "ledgerSize": 7 }
    },
    "note": "# 本地大模型部署\n\n## 重点\n\n1. 显存门槛 24G  ✅ [00:12 · frame-006.jpg · 画面文字]\n2. 编造的结论  ❌ 无出处\n\n## 出处账本\n\n| 时间 | 帧 | 来源 | 原文 |\n| --- | --- | --- | --- |\n| 00:12 | frame-006.jpg | 画面文字 | 显存 24G 就够了 |"
  },
  "cleanupVerified": true
}
```

## 目录结构

```
douyin-lens/
├─ index.js              # 插件入口：解析、下载、抽帧、OCR/ASR/视觉调用、总结
├─ evidence.js           # 出处回查层：账本构建、引用校验、Markdown 笔记渲染
├─ cordis.patch.yml      # DSH bundle patch
├─ package.json
├─ locale/               # 插件显示名与描述（zh / en）
├─ docs/
│  ├─ DETAIL.md          # 中文详情文档
│  └─ DETAIL.en.md       # 英文详情文档
├─ icon.svg
├─ assets/icon-180.png   # 列表图标位图
├─ engine/               # 本地识别引擎（Python）
│  ├─ ocr_frames.py      # RapidOCR 逐帧识别（可选 DirectML）
│  ├─ transcribe.py      # faster-whisper 分段转写（可选 CUDA）
│  ├─ rapidocr_dml.yaml  # DirectML 配置
│  ├─ requirements.txt
│  └─ setup.ps1          # 一键建虚拟环境
├─ test/
│  ├─ evidence.test.mjs  # 出处回查单元测试
│  └─ plugin.test.mjs    # 辅助函数单元测试
├─ .github/workflows/test.yml
└─ LICENSE (MIT)
```

## 开发与测试

```bash
npm test                        # 出处回查 + 辅助函数单元测试（纯本地，无外部依赖）
```

## 已知限制

- 媒体地址解析依赖第三方公开接口（`index.js` 顶部 `DEFAULT_PARSERS`），接口失效或限流时需要替换，或用 `DOUYIN_PARSERS` 指定自己的解析接口。
- 图文帖（photo-only）目前只返回摘要占位，不做 OCR / 总结。
- 快速模式下长视频默认跳过完整语音转写；要完整口播请传 `transcribeLong: true`、`fast: false` 或显式指定 `whisperModel`。
- Whisper 模型首次使用需联网下载（默认走 `hf-mirror.com`）。
- 高亮与实体提取的关键词规则（`FACT_RE`）偏向 AI / 技术教程类视频；其他题材主要依赖模型总结。
- Windows 安装脚本 `engine/setup.ps1` 为 PowerShell；Linux/macOS 请用上面的 venv 命令手动安装。

## 许可

MIT
