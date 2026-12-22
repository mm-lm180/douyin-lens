import { mkdtemp, rm, readdir, access, readFile, unlink, open, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { constants as fsConstants, createWriteStream } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { buildLedger, verifySummary, renderNote, fmtTime } from './evidence.js'

const DEFAULT_PARSERS = [
  'https://videoapi.funjs.top/api/parseUrl/query?url='
]

function resolveParsers(options = {}) {
  const raw = options.parsers ?? process.env.DOUYIN_PARSERS
  if (!raw) return DEFAULT_PARSERS
  const list = (Array.isArray(raw) ? raw : String(raw).split(','))
    .map(item => String(item).trim())
    .filter(Boolean)
    .filter(item => /^https:\/\//i.test(item))
  return list.length ? list : DEFAULT_PARSERS
}

const URL_RE = /https?:\/\/[A-Za-z0-9._~:\/?#\[\]@!$&'()*+,;=%-]+/g
const CLI_START_RE = /^(?:sudo\s+)?(?:grep|sed|curl|wget|python3?|cd|ls|cat|stat|head|tail|for|find|git|npm|pnpm|node|pip|ffmpeg|ollama|winget|uv|vllm|docker|npx|conda|powershell|bash)\b/i
const COMMAND_RE = /^(?:Bash|Read)\s+\S/i
const FACT_RE = /(?:token\/s|tokens?\/s|GB|GiB|VRAM|显存|内存|模型|部署|本地|接口|端口|安装|配置|参数|提示词|Agent|DeepSeek|Qwen|Whisper|Ollama|vLLM|LM Studio|OpenAI|API|元配置|整机|\d+\s*元)/i

function getUrl(input) {
  const text = String(input ?? '')
  const match = text.match(URL_RE)
  if (!match || !match.length) throw new Error('没有找到抖音分享链接')
  return match[0].replace(/[，。；：、)）】\]>.,;:'"'"']+$/g, '')
}

const PRIVATE_HOST_RE = /^(?:localhost|0\.0\.0\.0|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/i

function assertSafeUrl(raw) {
  let parsed
  try { parsed = new URL(String(raw)) } catch { throw new Error('媒体地址无效') }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('媒体地址协议不支持')
  const host = parsed.hostname.toLowerCase()
  if (PRIVATE_HOST_RE.test(host) || host === '[::1]' || host === '::1' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error('拒绝下载内网或本地地址')
  }
  return parsed.toString()
}

async function parseDouyin(input, options = {}) {
  const shareUrl = getUrl(input)
  let lastError = ''
  for (const base of resolveParsers(options)) {
    try {
      const response = await fetch(base + encodeURIComponent(shareUrl), {
        redirect: 'follow',
        signal: AbortSignal.timeout(options.parseTimeoutMs ?? 15000)
      })
      if (!response.ok) throw new Error(`解析接口 HTTP ${response.status}`)
      const json = await response.json()
      const data = json?.data ?? {}
      if (data.downurl || data.photo) return { shareUrl, parser: base, code: json.code ?? response.status, photo: data.photo ?? '', downurl: data.downurl ?? '' }
      lastError = `解析接口未返回媒体地址（${base}）`
    } catch (error) { lastError = String(error?.message ?? error) }
  }
  throw new Error(lastError || '解析失败')
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', ...(options.env ?? {}) } })
    let stdout = ''; let stderr = ''
    let settled = false
    const timer = options.timeoutMs ? setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch {}
      reject(new Error(`${command} 超时（${options.timeoutMs} ms）`))
    }, options.timeoutMs) : null
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', error => { if (settled) return; settled = true; if (timer) clearTimeout(timer); reject(error) })
    child.on('close', code => { if (settled) return; settled = true; if (timer) clearTimeout(timer); code === 0 ? resolve({ stdout, stderr }) : reject(new Error(`${command} 退出码 ${code}: ${stderr.slice(-500)}`)) })
  })
}

async function singleDownload(url, file, timeoutMs = 300000, maxBytes = Infinity) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`视频下载失败：HTTP ${response.status}`)
  if (!response.body) throw new Error('视频下载失败：响应为空')
  await pipeline(Readable.fromWeb(response.body), createWriteStream(file))
  const { size } = await stat(file)
  if (size > maxBytes) {
    await rm(file, { force: true })
    throw new Error(`视频体积超过上限（${maxBytes} 字节）`)
  }
  return size
}

async function download(url, file, options = {}) {
  const safeUrl = assertSafeUrl(url)
  const maxBytes = options.maxDownloadBytes ?? 512 * 1024 * 1024
  let total = 0
  try {
    const head = await fetch(safeUrl, { method: 'HEAD', signal: AbortSignal.timeout(options.downloadProbeTimeoutMs ?? 30000) })
    total = Number(head.headers.get('content-length') ?? 0)
  } catch {}
  if (Number.isFinite(total) && total > maxBytes) throw new Error(`视频体积超过上限（${maxBytes} 字节）`)
  const threshold = options.parallelDownloadThreshold ?? 2 * 1024 * 1024
  if (!Number.isFinite(total) || total < threshold) return singleDownload(safeUrl, file, options.downloadTimeoutMs, maxBytes)
  const concurrency = Math.max(1, Math.min(options.downloadConcurrency ?? 8, 16))
  const chunkSize = options.downloadChunkBytes ?? 2 * 1024 * 1024
  const count = Math.ceil(total / chunkSize)
  let next = 0
  let handle = null
  try {
    handle = await open(file, 'w')
    await handle.truncate(total)
    const worker = async () => {
      while (true) {
        const index = next
        next += 1
        if (index >= count) return
        const start = index * chunkSize
        const end = Math.min(total - 1, start + chunkSize - 1)
        let lastError
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            const response = await fetch(safeUrl, { headers: { Range: `bytes=${start}-${end}` }, signal: AbortSignal.timeout(options.downloadChunkTimeoutMs ?? 180000) })
            if (response.status !== 206) throw new Error(`分段下载状态异常：HTTP ${response.status}`)
            const buffer = new Uint8Array(await response.arrayBuffer())
            if (buffer.byteLength !== end - start + 1) throw new Error(`分段长度不符：期望 ${end - start + 1}，实际 ${buffer.byteLength}`)
            await handle.write(buffer, 0, buffer.byteLength, start)
            lastError = null
            break
          } catch (error) { lastError = error }
        }
        if (lastError) throw lastError
      }
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker()))
    await handle.close()
    handle = null
    return total
  } catch {
    if (handle) { try { await handle.close() } catch {} }
    return singleDownload(safeUrl, file, options.downloadTimeoutMs ?? 900000, maxBytes)
  }
}

async function resolveEngine(options = {}) {
  const here = fileURLToPath(new URL('./', import.meta.url))
  const bundled = join(here, 'engine')
  const engineDir = options.engineDir
    ?? process.env.DOUYIN_ENGINE_DIR
    ?? (await existsSafe(bundled) ? bundled : fileURLToPath(new URL('../douyin-engine/', import.meta.url)))
  const venvPython = process.platform === 'win32'
    ? join(engineDir, '.venv', 'Scripts', 'python.exe')
    : join(engineDir, '.venv', 'bin', 'python')
  const python = options.pythonPath ?? process.env.DOUYIN_PYTHON ?? venvPython
  return { engineDir, python }
}

async function existsSafe(path) {
  try { await access(path, fsConstants.F_OK); return true } catch { return false }
}

function frameInfo(name, index, duration, interval) {
  const timeSeconds = duration ? Math.min(duration, Number((index * interval).toFixed(2))) : Number((index * interval).toFixed(2))
  return { name, index, timeSeconds, score: 1 }
}

function cleanUrl(raw) {
  return raw.replace(/[.,;:!?)\]}>]+$/g, '').replace(/\.{2,}$/g, '')
}

function extractFacts(text, lines) {
  const rawUrls = [...new Set((text.match(URL_RE) ?? []).map(cleanUrl).filter(url => url.length > 12))]
  const urls = rawUrls.filter(url => !rawUrls.some(other => other !== url && other.startsWith(url)))
  const endpoints = urls.filter(url => /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?/i.test(url))
  const commands = []
  const facts = []
  for (const raw of lines) {
    const line = raw.trim().replace(/^(Bash|Read)(?=[A-Za-z\/])/i, '$1 ').replace(/\s+/g, ' ')
    if (!line) continue
    if (/^claude code$/i.test(line)) continue
    if (/^(?:bash|read)$/i.test(line)) continue
    if (COMMAND_RE.test(line)) {
      const cmd = line.replace(/^(?:Bash|Read)\s+/i, '').trim()
      if ((CLI_START_RE.test(cmd) || /^Read\s+\//.test(line)) && cmd.length <= 240) commands.push(line)
      continue
    }
    if (CLI_START_RE.test(line) && line.length <= 240) { commands.push(line); continue }
    if (/^(?:Bash|Read)\b/i.test(line) || /https?:\/\//i.test(line)) continue
    if (FACT_RE.test(line) && line.length >= 3 && line.length <= 140) facts.push(line)
  }
  return { urls, endpoints, commands: [...new Set(commands)], facts: [...new Set(facts)] }
}

function buildReport({ probe, frames, allOcr, ocr, transcript, extracted, frameInterval, vision }) {
  const duration = Number(probe?.format?.duration ?? 0)
  const videoStream = probe?.streams?.find(item => item.codec_type === 'video') ?? {}
  const audioStream = probe?.streams?.find(item => item.codec_type === 'audio') ?? {}
  const transcriptSegments = Array.isArray(transcript.segments) ? transcript.segments : []
  const ocrEntries = allOcr?.frames ?? []
  const ocrLines = ocrEntries.flatMap(entry => entry.lines?.map(line => line.text) ?? (entry.text ? entry.text.split('\n') : []))
  const transcriptText = transcript.text ?? ''
  const ocrText = ocr.text ?? ''
  const visionText = vision ? JSON.stringify(vision.analysis ?? vision) : ''
  const combined = [transcriptText, ocrText, extracted, visionText].filter(Boolean).join('\n')
  const { urls, endpoints, commands, facts } = extractFacts(combined, [...ocrLines, ...transcriptText.split(/[。！？\n]/).map(item => item.trim()).filter(Boolean)])
  const keywords = [...new Set((combined.match(/[A-Za-z][A-Za-z0-9._:/-]{2,}|[\u4e00-\u9fff]{2,}/g) ?? [])).values()].slice(0, 80)

  const highlightMap = new Map()
  for (const segment of transcriptSegments) {
    const start = Number(segment.start ?? 0); const end = Number(segment.end ?? start)
    const nearOcr = ocrEntries.filter(entry => entry.timeSeconds >= start - 1 && entry.timeSeconds <= end + 1 && entry.text).map(entry => `[${entry.timeSeconds}s] ${entry.text}`).join('\n')
    if (nearOcr || segment.text) highlightMap.set(`${start}-${end}`, { start, end, transcript: segment.text ?? '', ocr: nearOcr, reason: '语音片段与同时间段画面文字对齐' })
  }
  for (const entry of ocrEntries) {
    if (!entry.text) continue
    const lines = entry.text.split('\n')
    const hits = lines.filter(line => FACT_RE.test(line) || COMMAND_RE.test(line) || /https?:\/\/|localhost|127\.0\.0\.1/i.test(line))
    if (hits.length && !highlightMap.has(`ocr-${entry.timeSeconds}`)) highlightMap.set(`ocr-${entry.timeSeconds}`, { start: entry.timeSeconds, end: entry.timeSeconds + frameInterval, transcript: '', ocr: hits.join('\n').slice(0, 800), reason: '画面出现配置、命令、接口或关键事实文字' })
  }
  const highlights = [...highlightMap.values()].slice(0, 24)
  const topic = (transcriptText.trim().slice(0, 60) || ocrEntries.find(entry => entry.text)?.text?.slice(0, 60) || facts[0] || keywords.slice(0, 8).join('、') || '待进一步总结')
  return {
    topic,
    analysisMode: 'extractive-ocr-asr',
    durationSeconds: duration,
    resolution: videoStream.width && videoStream.height ? `${videoStream.width}×${videoStream.height}` : null,
    codecs: { video: videoStream.codec_name ?? null, audio: audioStream.codec_name ?? null },
    timeline: frames.map(item => ({ timeSeconds: item.timeSeconds, frame: item.name, score: item.score })),
    ocrTimeline: ocrEntries.filter(entry => entry.text).map(entry => ({ timeSeconds: entry.timeSeconds, frame: entry.frame ?? null, text: entry.text.length > 1500 ? `${entry.text.slice(0, 1500)}…` : entry.text })),
    transcript: transcriptText,
    transcriptEngine: transcript.engine,
    transcriptModel: transcript.model ?? transcript.engine,
    transcriptSegments,
    ocr: ocrText,
    ocrEngine: ocr.engine,
    ocrDevice: ocr.device ?? null,
    asrDevice: transcript.device ?? null,
    keywords,
    entities: { urls, endpoints, commands, facts },
    highlights,
    vision: vision ?? null,
    extracted: extracted ?? null,
    cleanup: '临时视频、音频、帧和 OCR 中间文件已在 finally 中删除'
  }
}

async function rapidOcr(payload, options, engine) {
  if (options.onOcr) return { text: await options.onOcr(payload), engine: 'callback', frames: [] }
  const script = join(engine.engineDir, 'ocr_frames.py')
  const targets = payload.allFrames ?? payload.frames
  const fast = options.full === true ? false : options.fast !== false
  const cap = options.ocrMaxFrames ?? (fast ? 16 : 60)
  const chosen = selectEvenly(targets, Math.min(targets.length, cap))
  if (!chosen.length) return { text: '', engine: 'none', frames: [] }
  const ocrDevice = options.ocrDevice ?? (await hasDml(engine) ? 'dml' : 'cpu')
  const started = Date.now()
  try {
    const out = await run(engine.python, [script, ...chosen.map(frame => join(payload.directory, frame.name)), '--device', ocrDevice], { timeoutMs: options.ocrTimeoutMs ?? (fast ? 180000 : 600000) })
    const parsed = JSON.parse(out.stdout)
    const frames = chosen.map((frame, index) => ({ timeSeconds: frame.timeSeconds, frame: frame.name, text: parsed.frames?.[index]?.text ?? '', lines: parsed.frames?.[index]?.lines ?? [] }))
    return { text: frames.filter(frame => frame.text).map(frame => `[${frame.timeSeconds}s]\n${frame.text}`).join('\n'), engine: parsed.engine ?? 'rapidocr-onnxruntime', device: ocrDevice, frames, elapsedMs: Date.now() - started }
  } catch (error) {
    return { text: '', engine: 'unavailable', frames: [], note: `OCR 未执行：${String(error?.message ?? error)}` }
  }
}

let cudaCache = null
async function hasCuda(engine) {
  if (cudaCache !== null) return cudaCache
  try {
    const out = await run(engine.python, ['-c', 'import ctranslate2; print(1 if ctranslate2.get_cuda_device_count() else 0)'], { timeoutMs: 20000 })
    cudaCache = out.stdout.trim() === '1'
  } catch { cudaCache = false }
  return cudaCache
}

let dmlCache = null
async function hasDml(engine) {
  if (dmlCache !== null) return dmlCache
  try {
    const out = await run(engine.python, ['-c', 'import onnxruntime as o; print(1 if "DmlExecutionProvider" in o.get_available_providers() else 0)'], { timeoutMs: 20000 })
    dmlCache = out.stdout.trim() === '1'
  } catch { dmlCache = false }
  return dmlCache
}

async function fasterWhisper(payload, options, engine) {
  if (options.onTranscript) return { text: await options.onTranscript(payload), engine: 'callback', segments: [] }
  const script = join(engine.engineDir, 'transcribe.py')
  const downloadRoot = options.modelRoot ?? join(engine.engineDir, 'models')
  const duration = Number(payload.probe?.format?.duration ?? 0)
  const defaultModel = duration > (options.longVideoThresholdSeconds ?? 600) ? (options.longVideoWhisperModel ?? 'base') : 'small'
  const model = options.whisperModel ?? defaultModel
  const language = options.language ?? 'zh'
  const gpu = options.device ? options.device === 'cuda' : await hasCuda(engine)
  const device = options.device ?? (gpu ? 'cuda' : 'cpu')
  const computeType = options.computeType ?? (gpu ? 'float16' : 'int8')
  const started = Date.now()
  try {
    const out = await run(engine.python, [script, payload.audio, '--model', model, '--download-root', downloadRoot, '--language', language, '--device', device, '--compute-type', computeType], {
      timeoutMs: options.asrTimeoutMs ?? 20 * 60 * 1000,
      env: { HF_ENDPOINT: options.hfEndpoint ?? process.env.HF_ENDPOINT ?? 'https://hf-mirror.com' }
    })
    const parsed = JSON.parse(out.stdout)
    return { text: parsed.text ?? '', segments: parsed.segments ?? [], engine: parsed.engine ?? 'faster-whisper', model: parsed.model ?? model, device: parsed.device ?? device, language: parsed.language, elapsedMs: Date.now() - started }
  } catch (error) {
    return { text: '', segments: [], engine: 'unavailable', model, note: `语音转写未执行：${String(error?.message ?? error)}` }
  }
}

async function exists(path) {
  try { await access(path, fsConstants.F_OK); return true } catch { return false }
}

const SUMMARY_SYSTEM_PROMPT = [
  '你是严谨的视频内容分析器。你只能依据提供的 OCR 画面文字、时间轴、语音转写和实体信息，提取用户真正需要的信息。',
  'OCR 可能把空格、标点、命令和网址识别错，请结合上下文修正明显错误，但不确定的内容必须放进 uncertainties，禁止编造视频里没有出现的型号、参数、价格、命令或步骤。',
  '只输出一个合法 JSON 对象，不要输出 Markdown 代码块、解释或前后缀。',
  '每条结论必须挂出处：evidence 数组，每个元素 {"src":"ocr|asr|vision","t":秒数,"quote":"该时间点原文片段，不超过40字"}。',
  't 必须取自你看到的 [Ns] 时间标记；quote 必须逐字抄自该标记下的文字，不要改写、不要翻译、不要拼接多帧。',
  '拿不准出处的条目宁可不写，也不要编一个时间点。',
  'JSON 字段：',
  '{',
  '  "topic": "一句话主题",',
  '  "oneSentence": "一句话核心结论",',
  '  "oneSentenceEvidence": [{"src":"asr","t":0,"quote":"..."}],',
  '  "keyPoints": [{"text": "重点", "evidence": [{"src":"ocr","t":12,"quote":"..."}]}],',
  '  "tools": [{"name": "工具或产品名", "role": "在视频中的作用", "evidence": [...]}],',
  '  "modelsAndParams": [{"name": "型号/参数名", "value": "值", "evidence": [{"src":"ocr","t":0,"quote":"..."}]}],',
  '  "commandsAndEndpoints": [{"text": "命令或接口地址", "evidence": [...]}],',
  '  "steps": [{"text": "步骤", "evidence": [...]}],',
  '  "conclusions": [{"text": "结论或适用场景", "evidence": [...]}],',
  '  "timelineHighlights": [{"time": "00:00", "summary": "该时间点重点", "evidence": [...]}],',
  '  "uncertainties": ["画面缺失或无法确认的信息"]',
  '}',
  '要求：keyPoints 3-8 条；steps 仅在视频确实展示了流程时给出；所有字段用简体中文（专有名词和命令保留原文）。'
].join('\n')

function parseJsonLoose(text) {
  const cleaned = String(text ?? '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim()
  try { return JSON.parse(cleaned) } catch {}
  const start = cleaned.indexOf('{'); const end = cleaned.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try { return JSON.parse(cleaned.slice(start, end + 1)) } catch {}
  }
  return null
}

function buildSummaryInput(report) {
  const maxChars = 30000
  const visionText = report.vision ? JSON.stringify(report.vision) : '未启用或不可用'
  const sections = [
    `视频时长：${report.durationSeconds ?? '未知'} 秒；分辨率：${report.resolution ?? '未知'}`,
    `OCR 画面文字时间轴（可能含识别噪声）：\n${(report.ocrTimeline ?? []).map(item => `[t=${item.timeSeconds}s frame=${item.frame ?? '—'}] ${item.text}`).join('\n') || '无'}`,
    `语音转写分段（引用时 t 取 start）：\n${(report.transcriptSegments ?? []).map(item => `[t=${item.start}s] ${item.text}`).join('\n') || '无'}`,
    `语音转写：\n${report.transcript || '无（视频没有可识别的口播，或只有环境音）'}`,
    `多模态视觉模型对关键帧的解析（包含界面、动作、图表和画面流程，可能有误）：\n${visionText}`,
    `初步提取的实体：\n${JSON.stringify(report.entities ?? {}, null, 2)}`
  ]
  let text = sections.join('\n\n')
  if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n…（输入过长已截断）`
  return text
}

async function summarizeReport(llm, report, options = {}) {
  const providerList = typeof llm.listProviders === 'function' ? await llm.listProviders() : []
  const providers = (providerList ?? []).map(item => typeof item === 'string' ? item : (item.id ?? item.provider)).filter(Boolean)
  if (!providers.length) throw new Error('没有可用的模型提供商')
  const preferred = options.summaryProvider ?? process.env.DOUYIN_SUMMARY_PROVIDER
  const provider = providers.includes(preferred) ? preferred : (providers.includes('dd') ? 'dd' : providers[0])
  const models = typeof llm.listModels === 'function' ? await llm.listModels(provider) : []
  const textModels = (models ?? []).filter(model => !model.inputModalities || model.inputModalities.includes('text'))
  const wanted = options.summaryModel ?? process.env.DOUYIN_SUMMARY_MODEL
  const chosen = wanted ? (textModels.find(model => model.id === wanted) ?? { id: wanted }) : (textModels[0] ?? models?.[0])
  if (!chosen) throw new Error(`模型提供商 ${provider} 没有可用模型`)
  const model = chosen.id ?? chosen.model
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.summaryTimeoutMs ?? 120000)
  let raw = ''
  try {
    for await (const chunk of llm.stream({
      provider,
      model,
      system: SUMMARY_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: [{ type: 'text', text: buildSummaryInput(report) }] }],
      temperature: 0.2,
      maxTokens: options.summaryMaxTokens ?? 4096,
      signal: controller.signal
    })) {
      if (chunk.type === 'text-delta') raw += chunk.text
      else if (chunk.type === 'error') throw new Error(chunk.error?.message ?? '模型总结失败')
    }
  } finally { clearTimeout(timer) }
  const parsed = parseJsonLoose(raw)
  if (!parsed || typeof parsed !== 'object') {
    const error = new Error('总结模型没有返回合法 JSON')
    error.raw = raw
    throw error
  }
  return { summary: parsed, provider, model, raw }
}

const VISION_SYSTEM_PROMPT = [
  '你是视频画面分析器。输入是一段视频按时间抽取的若干关键帧及其时间点。',
  '请逐帧描述画面中实际可见的内容：应用/软件界面、窗口与面板、操作动作、鼠标键盘动作痕迹、代码或终端状态、图表/流程图/示意图、人物、物体、场景，以及没有文字标注但重要的视觉信息。',
  '不要重复抄写大段 OCR 文字，重点补充纯文字提取无法得到的画面语义。不要猜测视频没有展示的内容。',
  '只输出一个合法 JSON 对象，不要输出 Markdown 代码块或前后缀：',
  '{',
  '  "frames": [{"timeSeconds": 0, "scene": "画面主体", "uiElements": "界面元素或图表", "actions": "正在进行的动作", "notes": "其他重要视觉信息"}],',
  '  "overallSummary": "这些画面整体在展示什么",',
  '  "processFlow": ["按顺序的画面流程或操作步骤"],',
  '  "limitations": ["仅凭这些帧无法确认的内容"]',
  '}',
  '全部使用简体中文（专有名词保留原文），描述要具体、简洁。'
].join('\n')

function selectEvenly(items, count) {
  if (count >= items.length) return items.slice()
  if (count <= 1) return [items[Math.floor((items.length - 1) / 2)]]
  const picked = []
  for (let i = 0; i < count; i += 1) {
    const index = Math.round(i * (items.length - 1) / (count - 1))
    if (!picked.includes(items[index])) picked.push(items[index])
  }
  return picked
}

async function resolveVisionRoute(llm, options = {}) {
  const providerList = typeof llm.listProviders === 'function' ? await llm.listProviders() : []
  const providers = (providerList ?? []).map(item => typeof item === 'string' ? item : (item.id ?? item.provider)).filter(Boolean)
  const preferred = options.visionProvider ?? process.env.DOUYIN_VISION_PROVIDER
  const order = [preferred, 'gpt', 'deepseek-account', 'dd', ...providers].filter(Boolean)
  const tried = new Set()
  for (const id of order) {
    if (tried.has(id) || !providers.includes(id)) continue
    tried.add(id)
    try {
      const models = typeof llm.listModels === 'function' ? await llm.listModels(id) : []
      const visionModels = (models ?? []).filter(model => Array.isArray(model.inputModalities) && model.inputModalities.includes('image'))
      if (!visionModels.length) continue
      const wanted = options.visionModel ?? process.env.DOUYIN_VISION_MODEL
      const chosen = (wanted && visionModels.find(model => model.id === wanted))
        ?? visionModels.find(model => model.id === 'gpt-5.6-sol')
        ?? visionModels.find(model => /^gpt-5\.6/.test(model.id))
        ?? visionModels.find(model => /^gpt-6/.test(model.id))
        ?? visionModels[0]
      return { provider: id, model: chosen.id ?? chosen.model }
    } catch {}
  }
  throw new Error('没有可用的多模态视觉模型')
}

async function analyzeFramesWithVision(payload, options, llm, attachments) {
  const route = await resolveVisionRoute(llm, options)
  const maxImages = attachments.imageLimits?.maxImagesPerMessage ?? 6
  const maxBytes = attachments.imageLimits?.maxMessageImageBytes ?? Infinity
  const fast = options.full === true ? false : options.fast !== false
  const count = Math.min(options.visionMaxFrames ?? (fast ? 4 : 6), payload.frames.length, maxImages)
  if (count < 1) throw new Error('没有可用于视觉分析的关键帧')
  const started = Date.now()
  const selected = selectEvenly(payload.frames, count)
  const saved = []
  const cleanup = []
  const content = []
  let totalBytes = 0
  try {
    for (const frame of selected) {
      const data = new Uint8Array(await readFile(join(payload.directory, frame.name)))
      if (saved.length && totalBytes + data.byteLength > maxBytes) continue
      const ref = await attachments.saveImage({ data, mediaType: 'image/jpeg', name: `douyin-${frame.timeSeconds}s.jpg` })
      let hostPath
      try { hostPath = attachments.imageHostPath(ref) } catch {}
      saved.push({ frame, ref, hostPath })
      totalBytes += data.byteLength
      content.push({ type: 'text', text: `第 ${saved.length} 帧，时间点约 ${frame.timeSeconds} 秒：` })
      content.push({ type: 'image', attachment: ref })
    }
    content.push({ type: 'text', text: '请分析以上所有关键帧，并按系统要求输出 JSON。' })
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), options.visionTimeoutMs ?? 120000)
    let raw = ''
    try {
      for await (const chunk of llm.stream({
        provider: route.provider,
        model: route.model,
        system: VISION_SYSTEM_PROMPT,
        messages: [{ role: 'user', content }],
        temperature: 0.2,
        maxTokens: options.visionMaxTokens ?? 1800,
        signal: controller.signal
      })) {
        if (chunk.type === 'text-delta') raw += chunk.text
        else if (chunk.type === 'error') throw new Error(chunk.error?.message ?? '视觉分析失败')
      }
    } finally { clearTimeout(timer) }
    const parsed = parseJsonLoose(raw)
    return {
      provider: route.provider,
      model: route.model,
      frameCount: saved.length,
      frames: saved.map(item => ({ timeSeconds: item.frame.timeSeconds, frame: item.frame.name })),
      analysis: parsed ?? { overallSummary: raw },
      raw: parsed ? undefined : raw,
      elapsedMs: Date.now() - started,
      attachmentCleanup: cleanup
    }
  } finally {
    for (const item of saved) {
      let deleted = false
      if (item.hostPath) {
        try { await unlink(item.hostPath); deleted = true } catch {}
      }
      cleanup.push(deleted)
    }
  }
}

export async function analyzeVideo(input, options = {}) {
  const result = await parseDouyin(input, options)
  if (!result.downurl) return { ...result, media: 'photo-only', deleted: true, report: { topic: '图文或封面', cleanup: '没有创建临时视频文件' } }
  const root = await mkdtemp(join(options.tempRoot ?? tmpdir(), 'douyin-reader-'))
  const video = join(root, 'video.mp4'); const audio = join(root, 'audio.wav'); const pattern = join(root, 'frame-%03d.jpg')
    const engine = await resolveEngine(options)
  let output
  try {
    const bytes = await download(result.downurl, video, options)
    let probe = {}
    try {
      probe = JSON.parse((await run(options.ffprobePath ?? 'ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', video])).stdout)
    } catch (error) { probe = { error: String(error.message ?? error) } }
    const fast = options.full === true ? false : options.fast !== false
    const duration = Number(probe?.format?.duration ?? 0)
    const maxFrames = options.maxFrames ?? (fast ? 24 : 60)
    const frameInterval = options.frameInterval ?? Math.max(2, Math.ceil((duration || 2) / maxFrames))
    let audioOk = true
    try { await run(options.ffmpegPath ?? 'ffmpeg', ['-y', '-i', video, '-vn', '-ac', '1', '-ar', '16000', audio]) } catch (error) { audioOk = false }
    try {
      await run(options.ffmpegPath ?? 'ffmpeg', ['-y', '-i', video, '-vf', `fps=1/${frameInterval},scale=${options.frameWidth ?? 1024}:-2`, '-frames:v', String(maxFrames), pattern])
    } catch {}
    const names = (await readdir(root)).filter(name => /^frame-\d+\.jpg$/.test(name)).sort()
    const allFrames = names.map((name, index) => frameInfo(name, index, duration, frameInterval))
    const selected = allFrames.filter((item, index) => index === 0 || index === allFrames.length - 1 || index % Math.max(1, Math.ceil(allFrames.length / (options.keyFrames ?? 12))) === 0)
    const payload = { directory: root, video, audio, frames: selected, allFrames, frameCount: allFrames.length, result, probe }
    const ocr = await rapidOcr(payload, options, engine)
    const longAudio = duration > (options.longVideoThresholdSeconds ?? 300)
    const transcript = !audioOk
      ? { text: '', segments: [], engine: 'unavailable', note: '视频没有可用音轨' }
      : (fast && longAudio && options.transcribeLong !== true && !options.whisperModel)
        ? { text: '', segments: [], engine: 'skipped', note: '长视频快速模式已跳过完整语音转写；可传 transcribeLong: true 或 full: true 获取完整转写' }
        : await fasterWhisper(payload, options, engine)
    const extracted = options.onFrames ? await options.onFrames(payload) : null
    let vision = null
    let visionNote = null
    if (options.vision !== false) {
      if (options.visionAnalyzer) {
        try { vision = await options.visionAnalyzer(payload, options) } catch (error) { visionNote = `视觉分析未完成：${String(error?.message ?? error)}` }
      } else if (options.llm && options.attachments) {
        try { vision = await analyzeFramesWithVision(payload, options, options.llm, options.attachments) } catch (error) { visionNote = `视觉分析未完成：${String(error?.message ?? error)}` }
      } else { visionNote = '未配置多模态模型服务，已跳过画面语义分析' }
    }
    const report = buildReport({ probe, frames: selected, allOcr: ocr.frames ? { frames: ocr.frames } : null, ocr, transcript, extracted, frameInterval, vision })
    report.ocrNote = ocr.note; report.transcriptNote = transcript.note; report.visionNote = visionNote
    report.timings = { ocrMs: ocr.elapsedMs ?? null, asrMs: transcript.elapsedMs ?? null, visionMs: vision?.elapsedMs ?? null }
    report.engineAvailability = { ffmpeg: true, rapidocr: ocr.engine !== 'unavailable', fasterWhisper: transcript.engine !== 'unavailable', vision: Boolean(vision) }
    const ledger = buildLedger({
      ocrEntries: ocr.frames ?? [],
      transcriptSegments: transcript.segments ?? [],
      vision,
      frames: allFrames,
      duration,
      frameInterval
    })
    report.evidenceLedger = ledger
    report.evidenceLedgerSize = ledger.length
    if (options.summarize !== false) {
      const summarizer = options.summarizer ?? (options.llm ? (rep) => summarizeReport(options.llm, rep, options) : null)
      if (summarizer) {
        try {
          const summarized = await summarizer(report)
          report.summary = summarized?.summary ?? summarized
          report.summaryProvider = summarized?.provider ?? 'custom'
          report.summaryModel = summarized?.model ?? null
          report.summaryNote = null
          const checked = verifySummary(report.summary, ledger, frameInterval)
          report.summary = checked.summary
          report.evidenceStats = checked.stats
          if (options.note !== false) report.note = renderNote(report, { withTimeline: options.noteTimeline !== false })
        } catch (error) {
          report.summaryNote = `自动总结未完成：${String(error?.message ?? error)}`
          report.summaryRaw = String(error?.raw ?? '').slice(0, 4000)
        }
      } else { report.summaryNote = '未配置总结模型，已返回抽取式报告' }
    }
    output = { ...result, media: 'video', bytes, frameCount: allFrames.length, selectedFrames: selected.length, report, deleted: true }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
  output.cleanupVerified = !(await exists(root))
  return output
}

export const inject = ['tools', 'llm', 'attachments']

export function apply(ctx) {
  const llm = ctx.llm
  const attachments = ctx.attachments
  const service = {
    parse: parseDouyin,
    analyze: (input, options = {}) => analyzeVideo(input, { llm, attachments, ...options })
  }
  if (typeof ctx.provide === 'function') ctx.provide('douyinReader', service)
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    const tool = {
      name: 'douyin_analyze',
      description: '解析公开抖音分享链接：临时下载视频，本地抽帧、OCR 字幕与界面文字、语音转写，多模态模型分析无文字画面语义，再调用已配置模型自动归纳主题、重点、工具、参数和复现步骤，输出结构化报告；结束后永久删除临时视频、音频和帧文件。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '抖音分享链接，可包含整段分享文案' },
          whisperModel: { type: 'string', enum: ['tiny', 'base', 'small'], description: '本地语音识别模型；不指定时 10 分钟内默认 small、更长默认 base；快速模式下的长视频需指定模型或 transcribeLong 才会转写' },
          maxFrames: { type: 'integer', minimum: 1, maximum: 120, description: '最多抽帧数，快速模式默认 24、完整模式默认 60' },
          keyFrames: { type: 'integer', minimum: 1, maximum: 24, description: '重点展示帧数，默认 12' },
          fast: { type: 'boolean', description: '快速模式，默认 true：最多 24 帧、OCR 最多 16 帧、视觉最多 4 帧；超过 5 分钟的视频默认跳过完整语音转写' },
          transcribeLong: { type: 'boolean', description: '快速模式下仍对长视频执行完整语音转写，默认 false；耗时较长' },
          vision: { type: 'boolean', description: '是否调用已配置的多模态模型分析关键帧画面，默认 true；会把关键帧发给对应模型提供方，不可用时自动跳过' },
          summarize: { type: 'boolean', description: '是否调用已配置的文本模型生成结构化总结，默认 true；会把 OCR/转写文本发给对应模型提供方，不可用时回退到抽取式报告' },
          note: { type: 'boolean', description: '是否额外输出可直接贴进笔记的 Markdown（每条结论挂 [时间 · 帧号 · 来源] 与 ✅/⚠️/❌），默认 true；依赖 summarize，关闭总结时不会生成' },
          noteTimeline: { type: 'boolean', description: '笔记末尾是否附完整出处账本表格，默认 true' }
        },
        required: ['url'],
        additionalProperties: false
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute(args) {
        return service.analyze(args.url, { whisperModel: args.whisperModel, maxFrames: args.maxFrames, keyFrames: args.keyFrames, fast: args.fast, transcribeLong: args.transcribeLong, vision: args.vision, summarize: args.summarize, note: args.note, noteTimeline: args.noteTimeline })
      }
    }
    if (typeof ctx.effect === 'function') ctx.effect(() => ctx.tools.register(tool))
    else ctx.tools.register(tool)
  }
  return () => {}
}

export { parseDouyin, renderNote, fmtTime, buildLedger, verifySummary, getUrl, assertSafeUrl, selectEvenly, resolveParsers }
