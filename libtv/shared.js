// libtv CLI 调用封装：路径解析、进程执行、stdout JSON 解析、错误归一。
// 注意：本文件会被插件入口通过 require('./shared') 加载，走 Node 原生模块加载。
const { execFile } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DEFAULT_FREE_TIMEOUT = 60 * 1000 // 免费命令（查询类）
const DEFAULT_RUN_TIMEOUT = 600 * 1000 // --run 生成类命令（阻塞等待终态；服务端排队慢时需更长）
const DEFAULT_WORK_DIR = path.join(os.homedir(), '.flow-spaces-libtv')
const DEFAULT_CLI_PATH = path.join(os.homedir(), '.libtv', 'libtv' + (process.platform === 'win32' ? '.exe' : ''))

/** 展开 ~ 前缀为用户主目录 */
function expandHome(p) {
  if (typeof p !== 'string' || !p) return p
  if (p === '~') return os.homedir()
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
  return p
}

/** 解析 libtv CLI 路径（args > config > 默认 ~/.libtv/libtv）；Windows 下自动回退 .exe */
function resolveCliPath(cliPath) {
  const raw = expandHome(String(cliPath || '').trim() || DEFAULT_CLI_PATH)
  if (
    process.platform === 'win32'
    && !raw.toLowerCase().endsWith('.exe')
    && !fs.existsSync(raw)
    && fs.existsSync(raw + '.exe')
  ) {
    return raw + '.exe'
  }
  return raw
}

/** 解析并确保工作目录存在（保存 .libtv/project.json 绑定） */
function resolveWorkDir(workDir) {
  const dir = expandHome(String(workDir || '').trim() || DEFAULT_WORK_DIR)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** 校验 CLI 可执行文件存在 */
function cliExists(cliPath) {
  try {
    fs.accessSync(cliPath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * 执行 libtv 子命令。
 * - execFile 数组参数，不经 shell，天然规避引号注入
 * - 返回 { code, stdout, stderr, error }，不抛异常
 */
function runLibtv(cliPath, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      cliPath,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeout || DEFAULT_FREE_TIMEOUT,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const code = error
          ? typeof error.code === 'number'
            ? error.code
            : error.code === 'ETIMEDOUT'
              ? 124
              : 1
          : 0
        resolve({
          code,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error,
        })
      },
    )
  })
}

/** stdout -> JSON：先整体 parse，失败则按 NDJSON 取最后一行可解析 JSON */
function parseCliJson(stdout) {
  const text = String(stdout || '').trim()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    /* fallthrough to NDJSON */
  }
  const lines = text.split('\n').filter((line) => line.trim())
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(lines[i])
    } catch {
      /* keep scanning upward */
    }
  }
  return null
}

/** 从失败结果提取用户可读错误信息（stderr 最后一行 > error.message > 退出码） */
function extractErrorMessage(result) {
  const errLines = String(result.stderr || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  if (errLines.length) return errLines[errLines.length - 1]
  if (result.error && result.error.code === 'ETIMEDOUT') return 'libtv command timed out'
  if (result.error && result.error.message) return result.error.message
  return `libtv exited with code ${result.code}`
}

/** 防御式解析 string[] 入参（数组或 JSON 字符串或空） */
function toStringArray(value) {
  if (value == null || value === '') return []
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean)
  const text = String(value).trim()
  if (!text) return []
  try {
    const parsed = JSON.parse(text)
    if (Array.isArray(parsed)) return parsed.map((v) => String(v).trim()).filter(Boolean)
    if (parsed != null) return [String(parsed)]
  } catch {
    return text
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean)
  }
  return []
}

/**
 * 把用户传入的 model（modelKey 或 modelName）解析为当前环境的 modelName。
 * `node -s model=` 只接受 modelName（含空格），传 key 会报错，所以生成前必须解析。
 * 免费（只调 model search 接口）。
 */
async function resolveModelName(cliPath, workDir, nodeType, modelInput) {
  const result = await runLibtv(cliPath, ['model', 'search', '--type', nodeType], { cwd: workDir })
  if (result.code !== 0) {
    throw new Error(extractErrorMessage(result))
  }
  const parsed = parseCliJson(result.stdout)
  const matches = (parsed && Array.isArray(parsed.matches) ? parsed.matches : []).filter(Boolean)
  const input = String(modelInput || '').trim()
  const hit =
    matches.find((m) => m.modelKey === input) ||
    matches.find((m) => String(m.modelName || '').trim() === input)
  if (!hit) {
    throw new Error(
      `Model "${input}" not found for node type "${nodeType}". Use libtv_model_search to list available models.`,
    )
  }
  return { modelKey: hit.modelKey, modelName: String(hit.modelName || '').trim() }
}

/**
 * 免费查询模型详情（`libtv model <key>`）。
 * 返回 { scene, modality }：scene 为 catalog 场景（audio 换模型需显式 -s scene=…）；
 * modality（text/image/video/audio）用于区分 script 类型下 scriptText / scriptImage 两个维度。
 * 查询失败返回 { scene: null, modality: null }。
 */
async function fetchModelInfo(cliPath, workDir, modelKey) {
  const result = await runLibtv(cliPath, ['model', modelKey], { cwd: workDir })
  if (result.code !== 0) return { scene: null, modality: null }
  const parsed = parseCliJson(result.stdout)
  const schema = parsed && typeof parsed === 'object' ? parsed.schema : null
  const scene =
    schema && typeof schema === 'object' && typeof schema.scene === 'string'
      ? schema.scene.trim() || null
      : null
  const modality =
    parsed && typeof parsed.modality === 'string' ? parsed.modality.trim() || null : null
  return { scene, modality }
}

/**
 * 查询视频模型的参数白名单（免费 `libtv model <key>`）。
 * 返回可用字段、生成模式、分辨率枚举和参考媒体限制。无可用声明及本地约束时返回 null。
 * 服务端会拒绝 schema 未声明的顶层字段（如 H3 系列没有 enableSound）。
 */
async function fetchVideoParamSchema(cliPath, workDir, modelKey, { needsAudio, logger } = {}) {
  const key = String(modelKey || '').trim()
  let props
  for (let attempt = 1; attempt <= 2; attempt++) {
    const result = await runLibtv(cliPath, ['model', key], { cwd: workDir })
    props = result.code === 0 ? parseCliJson(result.stdout)?.schema?.properties : null
    const modes = props?.modeType?.items
    const mixed = props?.modeType?.mixed2videoConfig
    // 有明确的模式列表且不含 mixed2video，或已声明条数（包括 0），均以线上声明为准。
    if (!needsAudio || mixed?.audioMax === 0 || (modes && Object.keys(modes).length &&
      (!Object.hasOwn(modes, 'mixed2video') || mixed?.audioMax != null))) break
    logger?.info(`LibTV model ${key} (${attempt}/2): ${result.code ? 'exit ' + result.code : 'missing audio schema'}`)
    if (attempt === 1) {
      await new Promise(resolve => setTimeout(resolve, 500))
      continue
    }
    // CLI 1.2.0 查询核实的 Wan 3.0/Prime 约束。参数查询异常时仍校验条数和时长。
    if (key !== 'wanx3.0' && key !== 'wanx3.0-prime') return null
    logger?.info(`LibTV model ${key}: using Wan audio reference limits`)
    return {
      modes: { mixed2video: [1, 20] },
      mixed: { audioMax: mixed?.audioMax ?? 5, allowAudioOnly: mixed?.allowAudioOnly ?? true },
      audio: {
        duration: { min: 1, max: 15, action: 'block' },
        totalDuration: { max: 15, action: 'block' },
        ...props?.mediaConstraints?.audio,
      },
    }
  }
  if (!props || typeof props !== 'object') return null
  const fields = new Set()
  for (const v of Object.values(props)) {
    if (v && typeof v === 'object' && typeof v.originalField === 'string') fields.add(v.originalField)
  }
  const items = props.modeType && props.modeType.items
  const modes = items && typeof items === 'object' ? items : null
  const resolutionEnum = props.resolution?.enum
  const resolutions = Array.isArray(resolutionEnum)
    ? resolutionEnum.map(item => typeof item === 'string' ? item : item?.value).filter(value => typeof value === 'string' && value)
    : []
  const videoDuration = props.mediaConstraints?.video?.duration
  const { min, max } = props.duration || {}
  const duration = Number.isFinite(min) && Number.isFinite(max) ? [min, max] : null
  return { fields, modes, resolutions, videoDuration, duration,
    mixed: props.modeType?.mixed2videoConfig, audio: props.mediaConstraints?.audio }
}

/**
 * 查询模型的参数白名单（免费 `libtv model <key>`），图片/通用版。
 * fields 同时收集 properties 的 key 与 originalField：无 originalField 的参数
 * （如 Lib Image 2.6 的 output_format）写入 settings 的键名即 key 本身。
 * 返回 { fields: Set<string>, schema }；查询失败返回 null（调用方保持透传）。
 */
async function fetchParamSchema(cliPath, workDir, modelKey) {
  const result = await runLibtv(cliPath, ['model', String(modelKey || '').trim()], { cwd: workDir })
  if (result.code !== 0) return null
  const parsed = parseCliJson(result.stdout)
  const schema = parsed && typeof parsed === 'object' ? parsed.schema : null
  const props = schema && schema.properties
  if (!props || typeof props !== 'object') return null
  const fields = new Set()
  for (const [key, v] of Object.entries(props)) {
    fields.add(key)
    if (v && typeof v === 'object' && typeof v.originalField === 'string') fields.add(v.originalField)
  }
  return { fields, schema }
}

/** 构造画布范围参数：显式 projectUuid 存在时返回 ['-p', uuid]，否则依赖 workDir 绑定 */
function buildProjectArgs(projectUuid) {
  const uuid = String(projectUuid || '').trim()
  return uuid ? ['-p', uuid] : []
}

/**
 * 把 1K/2K/4K 档位或画质枚举（low/medium/high/xhigh/max…）归一到目标模型 quality
 * 枚举的合法值；无法匹配返回 ''（交给模型默认）。免费 model 查询。
 * cachedSchema：可选，已查询的模型 schema（fetchParamSchema 返回值），避免重复 CLI 调用。
 */
async function resolveQualitySetting(cliPath, workDir, modelKey, quality, cachedSchema) {
  const wanted = String(quality || '').trim()
  if (!wanted) return ''
  let schema = cachedSchema || null
  if (!schema) {
    const result = await runLibtv(cliPath, ['model', modelKey], { cwd: workDir })
    if (result.code !== 0) return wanted // 查询失败时保守透传原值（保持旧行为）
    const parsed = parseCliJson(result.stdout)
    schema = parsed && typeof parsed === 'object' ? parsed.schema : null
  }
  const enumRaw =
    schema && schema.properties && schema.properties.quality && Array.isArray(schema.properties.quality.enum)
      ? schema.properties.quality.enum
      : []
  // 枚举元素可能是字符串或 { value, displayName }
  const values = enumRaw
    .map((item) => (typeof item === 'string' ? item : item && typeof item.value === 'string' ? item.value : ''))
    .filter(Boolean)
  if (values.length === 0) return '' // 模型无 quality 档位（如仅自适应），交给服务端默认
  if (values.includes(wanted)) return wanted // 精确匹配：z-image 1K/2K/4K、seedream 2K
  // 档位映射（enum 原序视为从低到高）：1K→最低档，2K→中间档，4K→最高档
  if (wanted === '1K') return values[0]
  if (wanted === '4K') return values[values.length - 1]
  if (wanted === '2K') return values.length >= 2 ? values[1] : values[0]
  return ''
}

/** 读取 workDir/.libtv/project.json 中已绑定的画布 UUID（无绑定/读失败返回 ''） */
function readBoundProjectUuid(workDir) {
  try {
    const file = path.join(workDir, '.libtv', 'project.json')
    if (!fs.existsSync(file)) return ''
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    const uuid = parsed && typeof parsed.projectUuid === 'string' ? parsed.projectUuid.trim() : ''
    return uuid
  } catch {
    return ''
  }
}

/**
 * 确保生成类节点有可用画布 UUID，三级回退：
 * 1. 显式传入的 projectUuid 优先；
 * 2. 其次用 workDir 已绑定（.libtv/project.json）的画布；
 * 3. 都没有时自动创建画布（免费）并执行 project use 写入绑定，后续执行复用。
 * 返回 { uuid } 或 { error }。
 */
async function ensureProjectUuid({ cliPath, workDir, projectUuid, name, logger }) {
  const explicit = String(projectUuid || '').trim()
  if (explicit) return { uuid: explicit }

  const bound = readBoundProjectUuid(workDir)
  if (bound) return { uuid: bound }

  const canvasName = limitName(String(name || '').trim() || 'LibTV Canvas')
  const created = await runLibtv(cliPath, ['project', 'create', canvasName], { cwd: workDir })
  if (created.code !== 0) return { error: extractErrorMessage(created) }
  const parsed = parseCliJson(created.stdout)
  const uuid =
    parsed &&
    (parsed.uuid ||
      parsed.projectUuid ||
      (parsed.projectMeta && (parsed.projectMeta.uuid || parsed.projectMeta.projectUuid)) ||
      (parsed.data && (parsed.data.uuid || parsed.data.projectUuid)))
  if (!uuid) {
    return { error: `Canvas created but no UUID returned: ${created.stdout.slice(0, 200)}` }
  }
  const used = await runLibtv(cliPath, ['project', 'use', uuid], { cwd: workDir })
  if (used.code !== 0) return { error: extractErrorMessage(used) }
  if (logger) logger.info(`auto-created canvas "${canvasName}" -> ${uuid}`)
  return { uuid }
}

// 为自动命名的素材保留完整序号和批次号，避免截断 UTF-16 代理对。
function limitName(name, suffix = '') {
  return name.slice(0, 20 - suffix.length).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + suffix
}

/**
 * 把 `node create` 参数序列转换为默认子命令的「更新 + 触发」序列：
 * ['node', (--x/--y 可选), 'create', name, '-t', type, ...rest] → ['node', name, ...rest]
 * 默认子命令不接受 -t；--x/--y 坐标仅新建时有意义，更新时丢弃。
 */
function buildUpdateArgsFromCreate(args) {
  const i = args.indexOf('create')
  if (i < 0 || i + 1 >= args.length) return null
  const name = args[i + 1]
  const head = []
  for (let j = 0; j < i; j++) {
    if (args[j] === '--x' || args[j] === '--y') {
      j += 1 // 连同值一起跳过
      continue
    }
    head.push(args[j])
  }
  let k = i + 2
  if (args[k] === '-t') k += 2 // 类型对仅 create 需要
  return [...head, name, ...args.slice(k)]
}

/**
 * 生成类节点的 `node create ... --run` 带同名复用。
 * 画布上已存在同名节点时（create 报「已存在」）：
 * 1. 先删除旧节点再重试 create（推荐路径）：旧节点的 modeType / 参考图连线等参数不会被带入本次生成；
 * 2. 删除失败时尝试更新现有节点；删除成功后直接返回重建结果。
 */
async function runNodeWithReuse(cliPath, cliArgs, opts, logger) {
  const res = await runLibtv(cliPath, cliArgs, opts)
  // 工作流视频按执行 ID 回查。已提交任务的错误也不能触发删除重建。
  if (res.code === 0 || opts?.keepExisting || /\[run\]\s+task=/.test(res.stderr || '')) return res
  const message = String(extractErrorMessage(res) || '')
  if (!message.includes('已存在') && !/already\s+exist/i.test(message)) return res
  const updateArgs = buildUpdateArgsFromCreate(cliArgs)
  if (!updateArgs) return res
  const name = updateArgs[1]
  const pi = cliArgs.indexOf('-p')
  const projectArgs = pi >= 0 && cliArgs[pi + 1] ? ['-p', cliArgs[pi + 1]] : []
  const del = await runLibtv(cliPath, ['node', 'delete', name, ...projectArgs], opts)
  if (del.code === 0) {
    const recreated = await runLibtv(cliPath, cliArgs, opts)
    if (recreated.code === 0 && logger) logger.info(`deleted stale canvas node "${name}" and recreated`)
    return recreated
  }
  if (logger) logger.info(`stale node "${name}" cleanup failed, fallback to update+run: ${extractErrorMessage(del)}`)
  const retry = await runLibtv(cliPath, updateArgs, opts)
  if (retry.code === 0 && logger) {
    logger.info(`reused existing canvas node via update+run fallback`)
  }
  return retry
}

module.exports = {
  DEFAULT_FREE_TIMEOUT,
  DEFAULT_RUN_TIMEOUT,
  DEFAULT_WORK_DIR,
  DEFAULT_CLI_PATH,
  expandHome,
  resolveCliPath,
  resolveWorkDir,
  cliExists,
  runLibtv,
  parseCliJson,
  extractErrorMessage,
  toStringArray,
  resolveModelName,
  fetchModelInfo,
  buildProjectArgs,
  resolveQualitySetting,
  fetchVideoParamSchema,
  fetchParamSchema,
  readBoundProjectUuid,
  limitName,
  ensureProjectUuid,
  buildUpdateArgsFromCreate,
  runNodeWithReuse,
}
