// LibTV 插件动作定义：通过本地 libtv CLI 操作画布与生成 AI 素材。
// 积分策略：查询/上传/绑定类动作不消耗积分；生成类动作默认使用最低积分消耗配置
// （图片：Z-image Turbo + 1K 分辨率 + 单张；文本：GVLM 3.1 Flash；
//  视频：Seedance 2.5 样片模式 480P + 4 秒 + 无声 + 单条；音频：Minimax Speech 2.8 Turbo）。
const references = require('./references')
const { execFile } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { createWriteStream } = require('node:fs')
const { mkdtemp, rm, stat } = require('node:fs/promises')
const http = require('node:http')
const https = require('node:https')
const { tmpdir } = require('node:os')
const { extname, join, resolve } = require('node:path')
const { pipeline } = require('node:stream/promises')
const { fileURLToPath } = require('node:url')
const { promisify } = require('node:util')
const {
  DEFAULT_FREE_TIMEOUT,
  DEFAULT_RUN_TIMEOUT,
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
  limitName,
  resolveQualitySetting,
  ensureProjectUuid,
  readBoundProjectUuid,
  runNodeWithReuse,
  fetchVideoParamSchema,
  fetchParamSchema,
} = require('./shared')

const commonOutputs = [
  { key: 'success', type: 'boolean', dataType: 'boolean' },
  { key: 'message', type: 'string', dataType: 'string' },
  { key: 'data', type: 'object', dataType: 'object' },
]

const videoOutputs = [
  ...commonOutputs,
  { key: 'urls', type: 'string[]', dataType: 'string[]' },
  { key: 'poster', type: 'string', dataType: 'string' },
  { key: 'task', type: 'object', dataType: 'object' },
]

/** 画布范围 + 工作目录的公共入参（toolProperties 追加在动作自身字段之后） */
// 视频模型输入参数自检表：按模型显示名（不区分大小写）匹配；未匹配的模型不校验
// resolutions: 允许的分辨率枚举；duration: [min,max] 秒；durationValues: 离散时长枚举（优先）
const VIDEO_MODEL_CONSTRAINTS = [
  { match: /seedance[\s-]*2\.5[\s-]*(flash|lite)/i, resolutions: ['480P', '720P'], duration: [4, 30] },
  { match: /seedance[\s-]*2\.5/i, resolutions: ['480P', '720P', '1080P', '4K'], duration: [4, 30] },
  { match: /seedance[\s-]*2\.0[\s-]*(fast|mini)/i, resolutions: ['480P', '720P'], duration: [4, 15] },
  { match: /seedance[\s-]*2\.0/i, resolutions: ['480P', '720P', '1080P', '4K'], duration: [4, 15] },
  { match: /(kling|kiling)[\s-]*v?4(\.0)?[\s-]*(flash|lite)/i, resolutions: ['720P'], duration: [3, 20] },
  { match: /(kling|kiling)[\s-]*v?4(\.0)?/i, resolutions: ['720P', '1080P', '4K'], duration: [3, 30] },
  { match: /(hailuo[\s-]*)?h3[\s-]*(hs|fast)/i, resolutions: ['768P'], duration: [4, 15] },
  { match: /(hailuo[\s-]*)?h3[\s-]*max/i, resolutions: ['480P', '768P'], duration: [5, 15] },
  { match: /(hailuo[\s-]*)?h3/i, resolutions: ['768P', '2K'], duration: [5, 15] },
  { match: /wan[\sx-]*3(\.0)?[\s-]*(prime)/i, resolutions: ['480P', '720P', '1080P'], duration: [2, 30] },
  { match: /wan[\sx-]*3(\.0)?/i, resolutions: ['480P', '720P', '1080P'], duration: [2, 30] },
  // MAGI-2（SandAI，schema 经 `libtv model magi-2` 核实）：仅 1080P，时长 4-30 秒 slider 默认 5，
  // modeType 仅 text2video / mixed2video（动态 schema 过滤已覆盖，无需静态表）
  { match: /magi[\s-]*2/i, resolutions: ['1080P'], duration: [4, 30] },
  { match: /vidu/i, resolutions: ['540P', '720P', '1080P', '2K', '4K'], duration: [3, 16] },
  { match: /pixverse/i, resolutions: ['540P', '720P', '1080P'], duration: null, durationValues: [5, 8, 10] },
]

function getVideoModelConstraint(modelName) {
  const name = String(modelName || '')
  for (const c of VIDEO_MODEL_CONSTRAINTS) {
    if (c.match.test(name)) return c
  }
  return null
}

function scopeProperties(t) {
  return [
    {
      key: 'projectUuid',
      label: t('field.projectUuid.label', 'Canvas UUID'),
      type: 'text',
      dataType: 'string',
      toolRequired: false,
      tooltip: t(
        'field.projectUuid.tooltip',
        'Optional canvas (project) UUID; overrides the workDir binding via -p.',
      ),
    },
    {
      key: 'workDir',
      label: t('field.workDir.label', 'Work Dir'),
      type: 'text',
      dataType: 'string',
      toolRequired: false,
      tooltip: t(
        'field.workDir.tooltip',
        'Directory holding .libtv/project.json binding; defaults to plugin config or ~/.flow-spaces-libtv.',
      ),
    },
  ]
}

/** 统一的执行环境：CLI 路径校验 + 工作目录 */
function prepareEnv(args, config = {}) {
  const cliPath = resolveCliPath(args.cliPath || config.cliPath)
  if (!cliExists(cliPath)) {
    return {
      error: `libtv CLI not found or not executable: ${cliPath}`,
    }
  }
  const threshold = Number(config.imageCompressionThresholdKB)
  const compress = config.compressImages === true || config.compressImages === 'true'
  const imageThresholdBytes = compress ? (Number.isFinite(threshold) && threshold > 0 ? threshold : 500) * 1024 : 0
  return { cliPath, workDir: resolveWorkDir(args.workDir || config.workDir), imageThresholdBytes }
}

/** 统一成功返回：CLI stdout JSON 透传到 data */
function ok(message, parsed, extra = {}) {
  return { success: true, message, data: parsed == null ? {} : parsed, ...extra }
}

/** 统一失败返回 */
function fail(message) {
  return { success: false, message, data: {} }
}

const imageExtension = /^\.(?:avif|bmp|gif|jpe?g|png|svg|tiff?|webp)$/i

async function uploadLocalAsset(env, projectUuid, nodeName, filePath, type) {
  const upload = path => runLibtv(
    env.cliPath,
    ['upload', nodeName, '-f', path, ...(type ? ['-t', type] : []), ...buildProjectArgs(projectUuid)],
    { cwd: env.workDir, timeout: DEFAULT_RUN_TIMEOUT },
  )
  const isImage = type ? type === 'image' : imageExtension.test(extname(filePath))
  if (!env.imageThresholdBytes || !isImage) return upload(filePath)

  const input = resolve(env.workDir, filePath)
  let directory
  try {
    if ((await stat(input)).size <= env.imageThresholdBytes) return upload(filePath)
    directory = await mkdtemp(join(tmpdir(), 'libtv-webp-'))
    const output = join(directory, 'image.webp')
    await execFileAsync('ffmpeg', [
      '-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-i', input,
      '-an', '-c:v', 'libwebp_anim', '-pix_fmt', 'bgra', '-quality', '85', output,
    ], { timeout: 60_000, windowsHide: true })
    // 等 CLI 读完文件再清理。
    const result = await upload(output)
    if (type && result.code === 0) result.compressedSha1 = (await references.fileHashes(output)).sha1
    return result
  } catch (err) {
    const detail = String(err.stderr || err.message).trim().split(/\r?\n/).pop()
    return { code: 1, stderr: '图片压缩失败，请检查原图和 FFmpeg 的 WebP 支持。' + detail }
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true })
  }
}

function referenceExtension(url, contentType, type) {
  const mime = (contentType || '').split(';')[0].trim().toLowerCase()
  const mimeExtensions = {
    'image/gif': '.gif', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/svg+xml': '.svg',
    'image/webp': '.webp', 'image/avif': '.avif', 'video/mp4': '.mp4', 'video/quicktime': '.mov',
    'video/webm': '.webm', 'video/x-matroska': '.mkv', 'video/x-msvideo': '.avi',
    'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/mp4': '.m4a',
    'audio/ogg': '.ogg', 'audio/aac': '.aac', 'audio/flac': '.flac', 'audio/webm': '.webm',
  }
  const extension = extname(new URL(url).pathname).toLowerCase()
  if (mimeExtensions[mime]) return mimeExtensions[mime]
  if (type === 'audio') return /^\.(?:mp3|wav|m4a|ogg|aac|flac|opus|webm)$/.test(extension) ? extension : '.mp3'
  const supported = type === 'image' ? imageExtension : /^\.(?:avi|m4v|mkv|mov|mp4|mpeg|mpg|webm)$/
  return supported.test(extension) ? extension : type === 'image' ? '.png' : '.mp4'
}

async function openReference(source, signal) {
  let url = new URL(source)
  for (let redirects = 0; redirects <= 20; redirects += 1) {
    const transport = url.protocol === 'https:' ? https : http
    const response = await new Promise((resolve, reject) => {
      transport.get(url, { signal, headers: { 'Accept-Encoding': 'identity' } }, resolve).once('error', reject)
    })
    const { statusCode, headers } = response
    if (statusCode >= 200 && statusCode < 300) return { response, url }
    response.destroy()
    if (![301, 302, 303, 307, 308].includes(statusCode) || !headers.location) {
      throw new Error(`HTTP ${statusCode}`)
    }
    url = new URL(headers.location, url)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Unsupported redirect protocol: ${url.protocol}`)
  }
  throw new Error('Too many redirects')
}

const execFileAsync = promisify(execFile)

async function probeMediaDuration(filePath, workDir) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0',
      '-i', resolve(workDir, filePath),
    ], { timeout: 10_000, windowsHide: true })
    const duration = Number.parseFloat(stdout)
    return Number.isFinite(duration) && duration > 0 ? duration : null
  } catch {
    // ffprobe 可选，无法读取时由 LibTV 校验素材。
    return null
  }
}

async function uploadReferenceAssets(env, projectUuid, nodeName, sources, type, logger, validateFile) {
  const refs = []
  const seen = new Set()
  const query = node => queryNode(env.cliPath, env.workDir, node, projectUuid)
  const batchId = sources.length ? randomUUID().slice(0, 8) : ''
  for (const [index, source] of sources.entries()) {
    const prefix = type === 'audio' ? 'aref' : type === 'image' ? 'ref' : 'vref'
    const refName = limitName(nodeName, `-${prefix}-${index + 1}-${batchId}`)
    let directory
    let stage = 'LibTV upload'
    try {
      let filePath = /^file:\/\//i.test(source) ? fileURLToPath(source) : source
      if (/^https?:\/\//i.test(source)) {
        if (!validateFile) {
          const key = 'url:' + references.digest(source)
          const original = await references.lookup(env, projectUuid, type, key, nodeName, query)
          if (original && !refs.includes(original)) {
            refs.push(original)
            continue
          }
        }
        stage = 'download'
        directory = await mkdtemp(join(tmpdir(), 'flow-spaces-libtv-'))
        const signal = AbortSignal.timeout(120_000)
        const { response, url } = await openReference(source, signal)
        filePath = join(directory, 'reference' + referenceExtension(url, response.headers['content-type'], type))
        await pipeline(response, createWriteStream(filePath), { signal })
      }
      if (validateFile) {
        stage = 'validation'
        await validateFile(filePath)
      }
      stage = 'LibTV upload'
      const upload = async () => {
        // 上传可能已写入画布但丢失回包。始终查同一批次的节点，只补传当前素材。
        const maxAttempts = 3
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          const result = await uploadLocalAsset(env, projectUuid, refName, filePath, type)
          if (result.code === 0) {
            return { node: parseCliJson(result.stdout)?.nodeKey || refName, compressedSha1: result.compressedSha1 }
          }
          const message = extractErrorMessage(result)
          if (!/^(?:request fail(?:ed)?|fetch failed)[.!]?$/i.test(message)) throw new Error(message)
          logger.info(`LibTV upload ${refName} (${attempt}/${maxAttempts}): ${message}, checking node`)
          await new Promise(resolve => setTimeout(resolve, 500 * 2 ** (attempt - 1)))
          const existing = await query(refName)
          if (extractUrls(existing).length) {
            return { node: existing.nodeKey || refName, compressedSha1: existing.data?.resourceMeta?.items?.[0]?.hashSha1 }
          }
          if (attempt === maxAttempts) throw new Error(`${message}（上传已尝试 ${attempt} 次，尚未提交生成任务）`)
        }
      }
      refs.push(await references.reference({
        env, project: projectUuid, type, target: nodeName, path: filePath, refs, seen, query, upload,
      }))
    } catch (err) {
      throw new Error(`${type} reference ${index + 1} (${stage}): ${err.message || err}`)
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true })
    }
  }
  return refs
}

/** 从 node --run 终态 JSON 中尽力提取素材 URL（兼容不同节点 data 结构） */
function extractUrls(parsed) {
  const urls = []
  const visit = (node) => {
    if (!node || typeof node !== 'object') return
    if (typeof node.url === 'string') urls.push(node.url)
    if (Array.isArray(node.url)) urls.push(...node.url)
    if (typeof node.originalUrl === 'string') urls.push(node.originalUrl)
  }
  if (parsed && typeof parsed === 'object') {
    visit(parsed.data)
    visit(parsed)
    if (Array.isArray(parsed.images)) parsed.images.forEach(visit)
  }
  return urls.filter(Boolean)
}

/**
 * 免费回退：`node --run` 的终态 JSON 形态与节点查询不同时，
 * 用免费的 `node <名>` 查询取节点 data（url 数组 / content 数组都在这里）。
 * 失败时返回 null，不影响主流程。
 */
async function queryNode(cliPath, workDir, nodeName, projectUuid) {
  const cliArgs = ['node', nodeName, ...buildProjectArgs(projectUuid)]
  const res = await runLibtv(cliPath, cliArgs, { cwd: workDir })
  if (res.code !== 0) return null
  return parseCliJson(res.stdout)
}

async function fetchNodeData(cliPath, workDir, nodeName, projectUuid) {
  const parsed = await queryNode(cliPath, workDir, nodeName, projectUuid)
  const data = parsed && typeof parsed === 'object' ? parsed.data : null
  return data && typeof data === 'object' ? data : null
}

/** 从节点 data 中提取生成文本（content 数组 → 拼接） */
function extractText(data) {
  if (!data || typeof data !== 'object') return ''
  if (Array.isArray(data.content)) return data.content.join('\n')
  if (typeof data.content === 'string') return data.content
  return ''
}

/** 从脚本/分镜节点 data 中提取分镜行摘要（rows 数组） */
function extractRows(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.rows)) return []
  return data.rows
}

const workflowVideoName = /^工作流生成视频-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i
const videoPrefixField = t => ({
  key: 'videoNodePrefix', label: t('field.videoNodePrefix.label', 'Workflow video name prefix'), type: 'text', dataType: 'string',
})

function workflowVideoNode(executionId, prefix) {
  const label = String(prefix || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().replace(/^-+/, '').trim()
  return label ? label + '-' + executionId.slice(0, 8) : '工作流生成视频-' + executionId
}

// 手动回查和异常恢复只读取原画布。获取节点 ID 后固定使用它，不能跟随同名新任务。
async function readVideoNode(env, task, timeout) {
  const { projectUuid, nodeName, nodeKey, taskId } = task
  const node = nodeKey || nodeName
  const unavailable = (message, status = 'unknown') => ({
    ...fail(message), task: { ...task, status }, urls: [], poster: '',
  })
  if (typeof node !== 'string' || !node || node.startsWith('-') || !projectUuid || !/^[a-z0-9][a-z0-9_-]*$/i.test(projectUuid)) {
    return unavailable('画布或节点标识无效')
  }
  const res = await runLibtv(env.cliPath, ['node', node, '-p', projectUuid], { cwd: env.workDir, timeout })
  if (res.code !== 0) return unavailable(extractErrorMessage(res))
  const parsed = parseCliJson(res.stdout)
  if (parsed?.count === 0) return unavailable('画布中未找到该视频节点，请核对原画布和执行 ID', 'not_found')
  const data = parsed?.data
  if (!data || parsed.nodeType !== 'video' || (nodeName && parsed.name !== nodeName) ||
    (nodeKey && parsed.nodeKey !== nodeKey)) return unavailable('无法唯一确认视频节点')
  const info = data.taskInfo || {}
  if (taskId && String(info.taskId) !== String(taskId)) return unavailable('画布任务 ID 与原任务不符')
  const urls = extractUrls({ data }).filter(url => typeof url === 'string' && /^https?:\/\//i.test(url))
  const status = info.loading ? 'running' : info.error ? 'failed' : urls.length ? 'completed'
    : info.progressPercent === 100 || info.status === 2 ? 'missing_result' : 'unknown'
  const message = { running: '仍在生成', failed: '远端任务失败', completed: '视频已生成',
    missing_result: '任务已结束，但画布没有视频地址，请先核对 LibTV 记录', unknown: '暂时无法确认生成状态' }[status]
  return ok(message, {}, {
    task: { projectUuid, nodeKey: parsed.nodeKey, nodeName: parsed.name, taskId: info.taskId,
      status, rawStatus: info.status, progressPercent: info.progressPercent, loading: info.loading },
    urls: status === 'completed' ? urls : [], poster: data.poster || '',
  })
}

async function recoverVideo(env, task, reason, logger) {
  const deadline = Date.now() + DEFAULT_RUN_TIMEOUT * 2
  let misses = 0
  logger.info('视频生成返回异常，仅回查原节点 ' + task.nodeName)
  while (true) {
    const result = await readVideoNode(env, task, Math.max(1, Math.min(DEFAULT_FREE_TIMEOUT, deadline - Date.now())))
    if (result.success || (result.task.status === 'not_found' && task.status === 'unknown')) task = result.task
    if (task.status === 'completed') {
      logger.info('已回查取回原视频 ' + task.nodeName)
      await references.rememberGenerated(env, task.projectUuid, 'video', task.nodeName, task, result.urls)
      return result
    }
    if (task.status === 'failed') return { ...fail(result.message + '（' + reason + '）'), task }
    // 地址写回可能比任务完成稍晚。连续三次无法确认时交给手动回查，保留最后一次可信状态。
    const running = result.success && task.status === 'running'
    misses = running ? 0 : misses + 1
    const delay = running ? 10_000 : 3_000
    if (misses >= 3 || Date.now() + delay >= deadline) {
      return { ...fail(reason + '。' + result.message + '，请回查原视频任务，避免重复生成'), task }
    }
    await new Promise(resolve => setTimeout(resolve, delay))
  }
}

module.exports = (t) => [
  // ---------------------------------------------------------------- status
  {
    name: 'libtv_status',
    label: t('action.status.label', 'LibTV Status'),
    category: t('category', 'LibTV'),
    icon: 'Activity',
    description: t(
      'action.status.description',
      'Check libtv CLI availability, login state and canvas binding. Free (no credits).',
    ),
    properties: [
      {
        key: 'cliPath',
        label: t('field.cliPath.label', 'CLI Path'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
        tooltip: t('field.cliPath.tooltip', 'libtv executable path; defaults to ~/.libtv/libtv.'),
      },
      ...scopeProperties(t),
    ],
    outputs: commonOutputs,
    run: async (ctx, args) => {
      const env = prepareEnv(args, ctx.config)
      if (env.error) return fail(env.error)

      const versionRes = await runLibtv(env.cliPath, ['--version'], { cwd: env.workDir })
      if (versionRes.code !== 0) {
        return fail(`libtv --version failed: ${extractErrorMessage(versionRes)}`)
      }

      const statusRes = await runLibtv(env.cliPath, ['status'], { cwd: env.workDir })
      if (statusRes.code !== 0) {
        return fail(`libtv status failed: ${extractErrorMessage(statusRes)}`)
      }

      const status = parseCliJson(statusRes.stdout) || {}
      const auth = status.auth || {}
      const binding = status.binding || {}
      ctx.logger.info(
        `libtv status: loggedIn=${!!auth.loggedIn} bound=${binding.projectUuid || 'none'}`,
      )
      return ok(
        auth.loggedIn
          ? t('message.statusLoggedIn', 'Logged in. Canvas: {canvas}').replace(
              '{canvas}',
              binding.projectUuid || 'not bound',
            )
          : t('message.statusLoggedOut', 'Not logged in. Run `libtv login web` first.'),
        {
          cliVersion: (versionRes.stdout || '').trim(),
          loggedIn: !!auth.loggedIn,
          activeAccount: auth.activeAccountId || null,
          binding,
        },
      )
    },
  },

  // ------------------------------------------------------------ project list
  {
    name: 'libtv_project_list',
    label: t('action.projectList.label', 'List Canvases'),
    category: t('category', 'LibTV'),
    icon: 'List',
    description: t(
      'action.projectList.description',
      'List canvases (projects) of the current account. Free (no credits).',
    ),
    properties: [
      {
        key: 'keyword',
        label: t('field.keyword.label', 'Name Filter'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
        tooltip: t('field.keyword.tooltip', 'Substring filter on canvas name; empty lists all.'),
      },
      {
        key: 'page',
        label: t('field.page.label', 'Page'),
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        tooltip: t('field.page.tooltip', 'Page number starting from 1.'),
      },
      {
        key: 'pageSize',
        label: t('field.pageSize.label', 'Page Size'),
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        tooltip: t('field.pageSize.tooltip', 'Items per page, default 20.'),
      },
      {
        key: 'cliPath',
        label: t('field.cliPath.label', 'CLI Path'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
      },
      ...scopeProperties(t),
    ],
    outputs: commonOutputs,
    run: async (ctx, args) => {
      const env = prepareEnv(args, ctx.config)
      if (env.error) return fail(env.error)

      const cliArgs = [
        'project',
        'list',
        '-p',
        String(Math.max(1, Number(args.page) || 1)),
        '-s',
        String(Math.min(100, Math.max(1, Number(args.pageSize) || 20))),
      ]
      const keyword = String(args.keyword || '').trim()
      if (keyword) cliArgs.push('--name', keyword)

      const res = await runLibtv(env.cliPath, cliArgs, { cwd: env.workDir })
      if (res.code !== 0) return fail(extractErrorMessage(res))
      const parsed = parseCliJson(res.stdout)
      const items = Array.isArray(parsed && parsed.list) ? parsed.list : []
      ctx.logger.info(`project list: ${items.length} canvases`)
      return ok(
        t('message.projectListed', 'Listed {count} canvases').replace(
          '{count}',
          String(items.length),
        ),
        parsed,
      )
    },
  },

  // ------------------------------------------------------------- project use
  {
    name: 'libtv_project_use',
    label: t('action.projectUse.label', 'Bind Canvas'),
    category: t('category', 'LibTV'),
    icon: 'Link',
    description: t(
      'action.projectUse.description',
      'Bind the work dir to a canvas UUID (writes .libtv/project.json). Free (no credits).',
    ),
    properties: [
      {
        key: 'projectUuid',
        label: t('field.projectUuid.label', 'Canvas UUID'),
        type: 'text',
        dataType: 'string',
        required: true,
        tooltip: t(
          'field.projectUuid.required.tooltip',
          'Canvas UUID only (not name). Get it from libtv_project_list.',
        ),
      },
      {
        key: 'cliPath',
        label: t('field.cliPath.label', 'CLI Path'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
      },
      ...scopeProperties(t).filter((p) => p.key !== 'projectUuid'),
    ],
    outputs: commonOutputs,
    run: async (ctx, args) => {
      const env = prepareEnv(args, ctx.config)
      if (env.error) return fail(env.error)

      const uuid = String(args.projectUuid || '').trim()
      if (!uuid) return fail(t('message.needProjectUuid', 'projectUuid is required.'))

      const res = await runLibtv(env.cliPath, ['project', 'use', uuid], { cwd: env.workDir })
      if (res.code !== 0) return fail(extractErrorMessage(res))
      const parsed = parseCliJson(res.stdout)
      ctx.logger.info(`project use ok: ${uuid} in ${env.workDir}`)
      return ok(
        t('message.projectBound', 'Canvas bound: {uuid} ({name})')
          .replace('{uuid}', uuid)
          .replace('{name}', (parsed && parsed.name) || ''),
        { ...parsed, workDir: env.workDir },
      )
    },
  },

  // 仅解除插件配置目录的本地绑定，不接受调用方指定其他路径。
  {
    name: 'libtv_project_unuse',
    label: t('action.projectUnuse.label', 'Unbind Canvas'),
    category: t('category', 'LibTV'),
    icon: 'Unlink',
    description: t(
      'action.projectUnuse.description',
      'Clear the configured work directory’s local canvas, workspace and group binding. Remote content is preserved. Free (no credits).',
    ),
    properties: [],
    outputs: commonOutputs,
    run: async (ctx) => {
      const env = prepareEnv(ctx.config || {})
      if (env.error) return fail(env.error)
      const res = await runLibtv(env.cliPath, ['project', 'unuse'], { cwd: env.workDir })
      if (res.code !== 0) return fail(extractErrorMessage(res))
      return ok(t('message.projectUnbound', 'Canvas binding cleared.'), parseCliJson(res.stdout))
    },
  },

  // ----------------------------------------------------------- project create
  {
    name: 'libtv_project_create',
    label: t('action.projectCreate.label', 'Create Canvas'),
    category: t('category', 'LibTV'),
    icon: 'Plus',
    description: t(
      'action.projectCreate.description',
      'Create a new empty canvas and return its UUID. Free (no credits).',
    ),
    properties: [
      {
        key: 'name',
        label: t('field.canvasName.label', 'Canvas Name'),
        type: 'text',
        dataType: 'string',
        required: true,
        tooltip: t('field.canvasName.tooltip', 'Display name of the new canvas.'),
      },
      {
        key: 'description',
        label: t('field.canvasDesc.label', 'Description'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
        tooltip: t('field.canvasDesc.tooltip', 'Optional canvas description.'),
      },
      {
        key: 'cliPath',
        label: t('field.cliPath.label', 'CLI Path'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
      },
      ...scopeProperties(t),
    ],
    outputs: commonOutputs,
    run: async (ctx, args) => {
      const env = prepareEnv(args, ctx.config)
      if (env.error) return fail(env.error)

      const name = String(args.name || '').trim()
      if (!name) return fail(t('message.needCanvasName', 'Canvas name is required.'))

      const cliArgs = ['project', 'create', name]
      const description = String(args.description || '').trim()
      if (description) cliArgs.push('-d', description)

      const res = await runLibtv(env.cliPath, cliArgs, { cwd: env.workDir })
      if (res.code !== 0) return fail(extractErrorMessage(res))
      const parsed = parseCliJson(res.stdout)
      const uuid =
        parsed &&
        (parsed.uuid ||
          parsed.projectUuid ||
          (parsed.projectMeta && (parsed.projectMeta.uuid || parsed.projectMeta.projectUuid)) ||
          (parsed.data && (parsed.data.uuid || parsed.data.projectUuid)))
      if (!uuid) return fail(`Canvas created but no UUID returned: ${res.stdout.slice(0, 200)}`)
      ctx.logger.info(`project created: ${name} -> ${uuid}`)
      return ok(
        t('message.projectCreated', 'Canvas created: {name}').replace('{name}', name),
        { ...parsed, uuid, canvasUrl: `https://www.liblib.tv/canvas?projectId=${uuid}` },
      )
    },
  },

  // ------------------------------------------------------------ model search
  {
    name: 'libtv_model_search',
    label: t('action.modelSearch.label', 'Search Models'),
    category: t('category', 'LibTV'),
    icon: 'Search',
    description: t(
      'action.modelSearch.description',
      'Search supported generation models by node type. Free (no credits).',
    ),
    properties: [
      {
        key: 'nodeType',
        label: t('field.nodeType.label', 'Node Type'),
        type: 'select',
        dataType: 'string',
        required: true,
        options: [
          { value: 'image', label: 'image' },
          { value: 'text', label: 'text' },
          { value: 'video', label: 'video' },
          { value: 'audio', label: 'audio' },
          { value: 'script', label: 'script' },
          { value: 'storyboard', label: 'storyboard' },
        ],
        tooltip: t('field.nodeType.tooltip', 'Canvas node type to list models for.'),
      },
      {
        key: 'keyword',
        label: t('field.keyword.label', 'Name Filter'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
        tooltip: t('field.keyword.model.tooltip', 'Keyword matched against model names.'),
      },
      {
        key: 'cliPath',
        label: t('field.cliPath.label', 'CLI Path'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
      },
      ...scopeProperties(t),
    ],
    outputs: commonOutputs,
    run: async (ctx, args) => {
      const env = prepareEnv(args, ctx.config)
      if (env.error) return fail(env.error)

      const type = String(args.nodeType || '').trim()
      if (!type) return fail(t('message.needNodeType', 'nodeType is required.'))
      const cliArgs = ['model', 'search', '--type', type]
      const keyword = String(args.keyword || '').trim()
      if (keyword) cliArgs.push(keyword)

      const res = await runLibtv(env.cliPath, cliArgs, { cwd: env.workDir })
      if (res.code !== 0) return fail(extractErrorMessage(res))
      const parsed = parseCliJson(res.stdout)
      const matches = Array.isArray(parsed && parsed.matches) ? parsed.matches : []
      ctx.logger.info(`model search(${type}/${keyword || 'all'}): ${matches.length} hits`)
      return ok(
        t('message.modelsFound', 'Found {count} models').replace(
          '{count}',
          String(matches.length),
        ),
        parsed,
      )
    },
  },

  // --------------------------------------------------------------- node list
  {
    name: 'libtv_node_list',
    label: t('action.nodeList.label', 'List Nodes'),
    category: t('category', 'LibTV'),
    icon: 'Layers',
    description: t(
      'action.nodeList.description',
      'List nodes on the bound canvas. Free (no credits).',
    ),
    properties: [
      {
        key: 'cliPath',
        label: t('field.cliPath.label', 'CLI Path'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
      },
      ...scopeProperties(t),
    ],
    outputs: commonOutputs,
    run: async (ctx, args) => {
      const env = prepareEnv(args, ctx.config)
      if (env.error) return fail(env.error)

      const res = await runLibtv(env.cliPath, ['node', 'list', ...buildProjectArgs(args.projectUuid)], {
        cwd: env.workDir,
      })
      if (res.code !== 0) return fail(extractErrorMessage(res))
      const parsed = parseCliJson(res.stdout)
      const nodes = Array.isArray(parsed && parsed.nodes) ? parsed.nodes : []
      ctx.logger.info(`node list: ${nodes.length} nodes`)
      return ok(
        t('message.nodesListed', 'Listed {count} nodes').replace('{count}', String(nodes.length)),
        parsed,
      )
    },
  },

  // ------------------------------------------------------------------ upload
  {
    name: 'libtv_upload',
    label: t('action.upload.label', 'Upload Asset'),
    category: t('category', 'LibTV'),
    icon: 'Upload',
    description: t(
      'action.upload.description',
      'Upload a local file to the canvas as a resource node. Free (no credits).',
    ),
    properties: [
      {
        key: 'nodeName',
        label: t('field.nodeName.label', 'Node Name'),
        type: 'text',
        dataType: 'string',
        required: true,
        tooltip: t('field.nodeName.tooltip', 'Display name of the new resource node.'),
      },
      {
        key: 'filePath',
        label: t('field.filePath.label', 'Local File Path'),
        type: 'text',
        dataType: 'string',
        required: true,
        tooltip: t('field.filePath.upload.tooltip', 'Absolute or workDir-relative file path.'),
      },
      {
        key: 'cliPath',
        label: t('field.cliPath.label', 'CLI Path'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
      },
      ...scopeProperties(t),
    ],
    outputs: commonOutputs,
    run: async (ctx, args) => {
      const env = prepareEnv(args, ctx.config)
      if (env.error) return fail(env.error)

      const nodeName = String(args.nodeName || '').trim()
      const filePath = String(args.filePath || '').trim()
      if (!nodeName || !filePath) {
        return fail(t('message.needNodeAndFile', 'Both nodeName and filePath are required.'))
      }

      const res = await uploadLocalAsset(env, args.projectUuid, nodeName, filePath)
      if (res.code !== 0) return fail(extractErrorMessage(res))
      const parsed = parseCliJson(res.stdout)
      ctx.logger.info(`upload ok: ${filePath} -> ${nodeName}`)
      return ok(
        t('message.uploaded', 'Uploaded {name}').replace('{name}', nodeName),
        parsed,
      )
    },
  },

  // --------------------------------------------------------- generate image
  {
    name: 'libtv_generate_image',
    label: t('action.generateImage.label', 'Generate Image'),
    category: t('category', 'LibTV'),
    icon: 'Image',
    description: t(
      'action.generateImage.description',
      'Create an image node on the canvas and run generation (costs credits). Defaults to the cheapest setup: Z-image Turbo + 1K + 1 image.',
    ),
    properties: [
      {
        key: 'nodeName',
        label: t('field.nodeName.label', 'Node Name'),
        type: 'text',
        dataType: 'string',
        required: true,
        tooltip: t('field.nodeName.tooltip', 'Display name of the new image node.'),
      },
      {
        key: 'prompt',
        label: t('field.prompt.label', 'Prompt'),
        type: 'textarea',
        dataType: 'string',
        required: true,
        tooltip: t('field.prompt.tooltip', 'Text description of the image to generate.'),
      },
      {
        key: 'model',
        label: t('field.model.label', 'Model'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
        default: 'z-image',
        tooltip: t(
          'field.model.tooltip',
          'modelKey or modelName. Default z-image (Turbo, cheapest tier).',
        ),
      },
      {
        key: 'quality',
        label: t('field.quality.label', 'Resolution'),
        type: 'select',
        dataType: 'string',
        toolRequired: false,
        default: '1K',
        options: [
          { value: '1K', label: '1K (cheapest)' },
          { value: '2K', label: '2K' },
          { value: '4K', label: '4K' },
          { value: 'low', label: 'low (低画质)' },
          { value: 'medium', label: 'medium (标准画质)' },
          { value: 'high', label: 'high (高画质)' },
          { value: 'xhigh', label: 'xhigh (超高画质)' },
          { value: 'max', label: 'max (极致画质)' },
        ],
        tooltip: t(
          'field.quality.tooltip',
          'Resolution tier (1K/2K/4K) or quality enum (low/medium/high/xhigh/max), auto-mapped to the model enum. Default 1K.',
        ),
      },
      {
        key: 'outputFormat',
        label: t('field.outputFormat.label', 'Output Format'),
        type: 'select',
        dataType: 'string',
        toolRequired: false,
        default: '',
        options: [
          { value: '', label: 'default (png)' },
          { value: 'jpeg', label: 'jpeg' },
          { value: 'png', label: 'png' },
          { value: 'webp', label: 'webp' },
          { value: 'gif', label: 'gif (animated)' },
        ],
        tooltip: t(
          'field.outputFormat.tooltip',
          'Output file format. Only Lib Image 2.6 fast/pro support this; gif produces an animated image. Leave empty for model default.',
        ),
      },
      {
        key: 'background',
        label: t('field.background.label', 'Background'),
        type: 'select',
        dataType: 'string',
        toolRequired: false,
        default: '',
        options: [
          { value: '', label: 'default (auto)' },
          { value: 'auto', label: 'auto' },
          { value: 'transparent', label: 'transparent (透明背景)' },
          { value: 'opaque', label: 'opaque (保留背景)' },
        ],
        tooltip: t(
          'field.background.tooltip',
          'transparent = transparent background (Lib Image 2.5/2.6, Seedream 5.5); opaque keeps background. Leave empty for model default.',
        ),
      },
      {
        key: 'ratio',
        label: t('field.ratio.label', 'Aspect Ratio'),
        type: 'select',
        dataType: 'string',
        toolRequired: false,
        default: '1:1',
        options: [
          { value: '1:1', label: '1:1' },
          { value: '16:9', label: '16:9' },
          { value: '9:16', label: '9:16' },
          { value: '3:4', label: '3:4' },
          { value: '4:3', label: '4:3' },
        ],
        tooltip: t('field.ratio.tooltip', 'Image aspect ratio. Default 1:1.'),
      },
      {
        key: 'count',
        label: t('field.count.label', 'Count'),
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        default: 1,
        tooltip: t('field.count.tooltip', 'Number of images; more images cost more credits. Default 1.'),
      },
      {
        key: 'refNodes',
        label: t('field.refNodes.label', 'Reference Nodes'),
        type: 'textarea',
        dataType: 'string[]',
        toolRequired: false,
        tooltip: t(
          'field.refNodes.tooltip',
          'JSON array of existing upstream node names for image-to-image, e.g. ["参考图"].',
        ),
      },
      {
        key: 'x',
        label: 'X',
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        tooltip: t('field.x.tooltip', 'Canvas X position in pixels.'),
      },
      {
        key: 'y',
        label: 'Y',
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        tooltip: t('field.y.tooltip', 'Canvas Y position in pixels.'),
      },
      {
        key: 'cliPath',
        label: t('field.cliPath.label', 'CLI Path'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
      },
      ...scopeProperties(t),
    ],
    outputs: [
      ...commonOutputs,
      { key: 'urls', type: 'string[]', dataType: 'string[]' },
    ],
    run: async (ctx, args) => {
      const env = prepareEnv(args, ctx.config)
      if (env.error) return fail(env.error)

      const nodeName = String(args.nodeName || '').trim()
      const prompt = String(args.prompt || '').trim()
      if (!nodeName || !prompt) {
        return fail(t('message.needNodeAndPrompt', 'Both nodeName and prompt are required.'))
      }

      // 免费 model search 把 modelKey/modelName 归一为当前 modelName（-s model= 只接受名字）
      let modelName
      let modelKey
      try {
        const resolved = await resolveModelName(env.cliPath, env.workDir, 'image', args.model || 'z-image')
        modelName = resolved.modelName
        modelKey = resolved.modelKey
      } catch (err) {
        return fail(String(err.message || err))
      }

      const cliArgs = ['node']
      const x = args.x == null || args.x === '' ? null : Number(args.x)
      const y = args.y == null || args.y === '' ? null : Number(args.y)
      if (x != null || y != null) cliArgs.push('--x', String(x || 0), '--y', String(y || 0))
      cliArgs.push('create', nodeName, '-t', 'image', '-s', `model=${modelName}`)

      // 参数白名单（一次免费 model 查询）：quality 归一 + output_format/background 透传判断共用
      const paramSchema = await fetchParamSchema(env.cliPath, env.workDir, modelKey)
      // quality 档位/画质枚举按目标模型枚举归一（如 1K→low、high 精确命中），不合法时交给模型默认
      const quality = await resolveQualitySetting(
        env.cliPath, env.workDir, modelKey, args.quality, paramSchema && paramSchema.schema,
      )
      if (quality) cliArgs.push('-s', `quality=${quality}`)
      // 输出格式 / 背景透明：仅当模型 schema 声明该参数时透传（如 Lib Image 2.6 的 output_format）
      const schemaAllows = (field) => !paramSchema || !paramSchema.fields || paramSchema.fields.has(field)
      const outputFormat = String(args.outputFormat || '').trim()
      if (outputFormat && schemaAllows('output_format')) cliArgs.push('-s', `output_format=${outputFormat}`)
      const background = String(args.background || '').trim()
      if (background && schemaAllows('background')) cliArgs.push('-s', `background=${background}`)
      const ratio = String(args.ratio || '').trim()
      if (ratio) cliArgs.push('-s', `ratio=${ratio}`)
      const count = Number(args.count) > 0 ? Math.floor(Number(args.count)) : 1
      cliArgs.push('-s', `count=${count}`)

      cliArgs.push('--prompt', prompt)

      const refs = toStringArray(args.refNodes)
      for (const ref of refs) cliArgs.push('--left', ref)

      const project = await ensureProjectUuid({
        cliPath: env.cliPath,
        workDir: env.workDir,
        projectUuid: args.projectUuid,
        name: nodeName,
        logger: ctx.logger,
      })
      if (project.error) return fail(project.error)
      cliArgs.push(...buildProjectArgs(project.uuid))
      cliArgs.push('--run')

      ctx.logger.info(
        `generate image: model=${modelName} quality=${quality || 'default'} ratio=${ratio || 'default'} count=${count} refs=${refs.length}`
          + ` outputFormat=${outputFormat || 'default'} background=${background || 'default'}`,
      )
      const res = await runNodeWithReuse(env.cliPath, cliArgs, {
        cwd: env.workDir,
        timeout: DEFAULT_RUN_TIMEOUT,
      }, ctx.logger)
      if (res.code !== 0) return fail(extractErrorMessage(res))

      const parsed = parseCliJson(res.stdout)
      let urls = extractUrls(parsed)
      if (urls.length === 0) {
        // --run 终态 JSON 未带 URL 时，用免费的节点查询回退提取
        const data = await fetchNodeData(env.cliPath, env.workDir, nodeName, project.uuid)
        if (data) urls = extractUrls({ data })
      }
      await references.rememberGenerated(env, project.uuid, 'image', nodeName, parsed, urls)
      return ok(
        t('message.imageGenerated', 'Image generated: {name}').replace('{name}', nodeName),
        parsed,
        { urls },
      )
    },
  },

  // ------------------------------------------------------------- edit image
  {
    name: 'libtv_edit_image',
    label: t('action.editImage.label', 'Edit Image'),
    category: t('category', 'LibTV'),
    icon: 'Brush',
    description: t(
      'action.editImage.description',
      'Create reference image nodes from input URLs, then run image-to-image generation (costs credits). Defaults: Seedream 5.5 + auto-mapped quality + 1 image.',
    ),
    properties: [
      {
        key: 'nodeName',
        label: t('field.nodeName.label', 'Node Name'),
        type: 'text',
        dataType: 'string',
        required: true,
        tooltip: t('field.nodeName.tooltip', 'Display name of the new image node.'),
      },
      {
        key: 'prompt',
        label: t('field.prompt.label', 'Prompt'),
        type: 'textarea',
        dataType: 'string',
        required: true,
        tooltip: t('field.prompt.tooltip', 'How to edit the reference images.'),
      },
      {
        key: 'imageUrls',
        label: t('field.imageUrls.label', 'Image URLs'),
        type: 'textarea',
        dataType: 'string[]',
        required: true,
        tooltip: t(
          'field.imageUrls.tooltip',
          'JSON array or comma-separated image URLs to edit.',
        ),
      },
      {
        key: 'model',
        label: t('field.model.label', 'Model'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
        default: 'doubao-seedream-5-5',
        tooltip: t(
          'field.model.tooltip',
          'modelKey or modelName. Default doubao-seedream-5-5 (Seedream 5.5, image2image verified). Note: z-image image2image is currently rejected by the server.',
        ),
      },
      {
        key: 'quality',
        label: t('field.quality.label', 'Resolution'),
        type: 'select',
        dataType: 'string',
        toolRequired: false,
        default: '1K',
        options: [
          { value: '1K', label: '1K (cheapest)' },
          { value: '2K', label: '2K' },
          { value: '4K', label: '4K' },
          { value: 'low', label: 'low (低画质)' },
          { value: 'medium', label: 'medium (标准画质)' },
          { value: 'high', label: 'high (高画质)' },
          { value: 'xhigh', label: 'xhigh (超高画质)' },
          { value: 'max', label: 'max (极致画质)' },
        ],
        tooltip: t(
          'field.quality.tooltip',
          'Resolution tier (1K/2K/4K) or quality enum (low/medium/high/xhigh/max), auto-mapped to the model enum. Default 1K.',
        ),
      },
      {
        key: 'outputFormat',
        label: t('field.outputFormat.label', 'Output Format'),
        type: 'select',
        dataType: 'string',
        toolRequired: false,
        default: '',
        options: [
          { value: '', label: 'default (png)' },
          { value: 'jpeg', label: 'jpeg' },
          { value: 'png', label: 'png' },
          { value: 'webp', label: 'webp' },
          { value: 'gif', label: 'gif (animated)' },
        ],
        tooltip: t(
          'field.outputFormat.tooltip',
          'Output file format. Only Lib Image 2.6 fast/pro support this; gif produces an animated image. Leave empty for model default.',
        ),
      },
      {
        key: 'background',
        label: t('field.background.label', 'Background'),
        type: 'select',
        dataType: 'string',
        toolRequired: false,
        default: '',
        options: [
          { value: '', label: 'default (auto)' },
          { value: 'auto', label: 'auto' },
          { value: 'transparent', label: 'transparent (透明背景)' },
          { value: 'opaque', label: 'opaque (保留背景)' },
        ],
        tooltip: t(
          'field.background.tooltip',
          'transparent = transparent background for the edited result (Lib Image 2.5/2.6, Seedream 5.5); opaque keeps background. Leave empty for model default.',
        ),
      },
      {
        key: 'ratio',
        label: t('field.ratio.label', 'Aspect Ratio'),
        type: 'select',
        dataType: 'string',
        toolRequired: false,
        default: '1:1',
        options: [
          { value: '1:1', label: '1:1' },
          { value: '16:9', label: '16:9' },
          { value: '9:16', label: '9:16' },
          { value: '3:4', label: '3:4' },
          { value: '4:3', label: '4:3' },
        ],
        tooltip: t('field.ratio.tooltip', 'Image aspect ratio. Default 1:1.'),
      },
      {
        key: 'count',
        label: t('field.count.label', 'Count'),
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        default: 1,
        tooltip: t('field.count.tooltip', 'Number of images; more images cost more credits. Default 1.'),
      },
      {
        key: 'refNodes',
        label: t('field.refNodes.label', 'Reference Nodes'),
        type: 'textarea',
        dataType: 'string[]',
        toolRequired: false,
        tooltip: t(
          'field.refNodes.tooltip',
          'JSON array of additional existing upstream node names for image-to-image.',
        ),
      },
      {
        key: 'x',
        label: 'X',
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        tooltip: t('field.x.tooltip', 'Canvas X position in pixels.'),
      },
      {
        key: 'y',
        label: 'Y',
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        tooltip: t('field.y.tooltip', 'Canvas Y position in pixels.'),
      },
      {
        key: 'cliPath',
        label: t('field.cliPath.label', 'CLI Path'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
      },
      ...scopeProperties(t),
    ],
    outputs: [
      ...commonOutputs,
      { key: 'urls', type: 'string[]', dataType: 'string[]' },
    ],
    run: async (ctx, args) => {
      const env = prepareEnv(args, ctx.config)
      if (env.error) return fail(env.error)

      const nodeName = String(args.nodeName || '').trim()
      const prompt = String(args.prompt || '').trim()
      if (!nodeName || !prompt) {
        return fail(t('message.needNodeAndPrompt', 'Both nodeName and prompt are required.'))
      }
      const urls = toStringArray(args.imageUrls)
      if (urls.length === 0) {
        return fail(t('message.needImageUrls', 'At least one image URL is required.'))
      }

      // 免费 model search 把 modelKey/modelName 归一为当前 modelName（-s model= 只接受名字）
      let modelName
      let modelKey
      try {
        const resolved = await resolveModelName(
          env.cliPath,
          env.workDir,
          'image',
          args.model || 'doubao-seedream-5-5',
        )
        modelName = resolved.modelName
        modelKey = resolved.modelKey
      } catch (err) {
        return fail(String(err.message || err))
      }

      const project = await ensureProjectUuid({
        cliPath: env.cliPath,
        workDir: env.workDir,
        projectUuid: args.projectUuid,
        name: nodeName,
        logger: ctx.logger,
      })
      if (project.error) return fail(project.error)

      let refNames
      try {
        refNames = await uploadReferenceAssets(env, project.uuid, nodeName, urls, 'image', ctx.logger)
      } catch (err) {
        return fail(err.message)
      }

      const cliArgs = ['node']
      const x = args.x == null || args.x === '' ? null : Number(args.x)
      const y = args.y == null || args.y === '' ? null : Number(args.y)
      if (x != null || y != null) cliArgs.push('--x', String(x || 0), '--y', String(y || 0))
      cliArgs.push('create', nodeName, '-t', 'image', '-s', `model=${modelName}`)
      // 有图片参考入边时必须显式切换为图生图模式，否则 CLI 校验拒绝（text2image 不允许图片入边）
      cliArgs.push('-s', 'modeType=image2image')

      // 参数白名单（一次免费 model 查询）：quality 归一 + output_format/background 透传判断共用
      const paramSchema = await fetchParamSchema(env.cliPath, env.workDir, modelKey)
      // quality 档位/画质枚举按目标模型枚举归一（如 1K→Seedream 1.5K、high 精确命中），不合法时交给模型默认
      const quality = await resolveQualitySetting(
        env.cliPath, env.workDir, modelKey, args.quality, paramSchema && paramSchema.schema,
      )
      if (quality) cliArgs.push('-s', `quality=${quality}`)
      // 输出格式 / 背景透明：仅当模型 schema 声明该参数时透传（如 Lib Image 2.6 的 output_format）
      const schemaAllows = (field) => !paramSchema || !paramSchema.fields || paramSchema.fields.has(field)
      const outputFormat = String(args.outputFormat || '').trim()
      if (outputFormat && schemaAllows('output_format')) cliArgs.push('-s', `output_format=${outputFormat}`)
      const background = String(args.background || '').trim()
      if (background && schemaAllows('background')) cliArgs.push('-s', `background=${background}`)
      const ratio = String(args.ratio || '').trim()
      if (ratio) cliArgs.push('-s', `ratio=${ratio}`)
      const count = Number(args.count) > 0 ? Math.floor(Number(args.count)) : 1
      cliArgs.push('-s', `count=${count}`)

      cliArgs.push('--prompt', prompt)
      for (const ref of [...refNames, ...toStringArray(args.refNodes)]) {
        cliArgs.push('--left', ref)
      }
      cliArgs.push(...buildProjectArgs(project.uuid))
      cliArgs.push('--run')

      ctx.logger.info(
        `edit image: model=${modelName} quality=${quality || 'default'} ratio=${ratio || 'default'} count=${count} refs=${refNames.length}`
          + ` outputFormat=${outputFormat || 'default'} background=${background || 'default'}`,
      )
      const res = await runNodeWithReuse(env.cliPath, cliArgs, {
        cwd: env.workDir,
        timeout: DEFAULT_RUN_TIMEOUT,
      }, ctx.logger)
      if (res.code !== 0) return fail(extractErrorMessage(res))

      const parsed = parseCliJson(res.stdout)
      let outUrls = extractUrls(parsed)
      if (outUrls.length === 0) {
        // --run 终态 JSON 未带 URL 时，用免费的节点查询回退提取
        const data = await fetchNodeData(env.cliPath, env.workDir, nodeName, project.uuid)
        if (data) outUrls = extractUrls({ data })
      }
      await references.rememberGenerated(env, project.uuid, 'image', nodeName, parsed, outUrls)
      return ok(
        t('message.imageEdited', 'Image edited: {name}').replace('{name}', nodeName),
        parsed,
        { urls: outUrls },
      )
    },
  },
  // ---------------------------------------------------------- generate text
  {
    name: 'libtv_generate_text',
    label: t('action.generateText.label', 'Generate Text'),
    category: t('category', 'LibTV'),
    icon: 'Type',
    description: t(
      'action.generateText.description',
      'Create a text node on the canvas and run generation (costs credits). Default model GVLM 3.1 Flash (cheap tier).',
    ),
    properties: [
      {
        key: 'nodeName',
        label: t('field.nodeName.label', 'Node Name'),
        type: 'text',
        dataType: 'string',
        required: true,
        tooltip: t('field.nodeName.tooltip', 'Display name of the new text node.'),
      },
      {
        key: 'prompt',
        label: t('field.prompt.label', 'Prompt'),
        type: 'textarea',
        dataType: 'string',
        required: true,
        tooltip: t('field.prompt.text.tooltip', 'What the text model should write.'),
      },
      {
        key: 'model',
        label: t('field.model.label', 'Model'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
        default: 'aurora-3-lite',
        tooltip: t(
          'field.model.text.tooltip',
          'modelKey or modelName. Default aurora-3-lite (GVLM 3.1 Flash, cheap tier).',
        ),
      },
      {
        key: 'refNodes',
        label: t('field.refNodes.label', 'Reference Nodes'),
        type: 'textarea',
        dataType: 'string[]',
        toolRequired: false,
        tooltip: t(
          'field.refNodes.tooltip',
          'JSON array of existing upstream node names for vision input, e.g. ["参考图"].',
        ),
      },
      {
        key: 'cliPath',
        label: t('field.cliPath.label', 'CLI Path'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
      },
      ...scopeProperties(t),
    ],
    outputs: [
      ...commonOutputs,
      { key: 'text', type: 'string', dataType: 'string' },
    ],
    run: async (ctx, args) => {
      const env = prepareEnv(args, ctx.config)
      if (env.error) return fail(env.error)

      const nodeName = String(args.nodeName || '').trim()
      const prompt = String(args.prompt || '').trim()
      if (!nodeName || !prompt) {
        return fail(t('message.needNodeAndPrompt', 'Both nodeName and prompt are required.'))
      }

      let modelName
      try {
        const resolved = await resolveModelName(
          env.cliPath,
          env.workDir,
          'text',
          args.model || 'aurora-3-lite',
        )
        modelName = resolved.modelName
      } catch (err) {
        return fail(String(err.message || err))
      }

      const cliArgs = ['node', 'create', nodeName, '-t', 'text', '-s', `model=${modelName}`]
      cliArgs.push('--prompt', prompt)

      const refs = toStringArray(args.refNodes)
      for (const ref of refs) cliArgs.push('--left', ref)

      const project = await ensureProjectUuid({
        cliPath: env.cliPath,
        workDir: env.workDir,
        projectUuid: args.projectUuid,
        name: nodeName,
        logger: ctx.logger,
      })
      if (project.error) return fail(project.error)
      cliArgs.push(...buildProjectArgs(project.uuid))
      cliArgs.push('--run')

      ctx.logger.info(`generate text: model=${modelName} refs=${refs.length}`)
      const res = await runNodeWithReuse(env.cliPath, cliArgs, {
        cwd: env.workDir,
        timeout: DEFAULT_RUN_TIMEOUT,
      }, ctx.logger)
      if (res.code !== 0) return fail(extractErrorMessage(res))

      const parsed = parseCliJson(res.stdout)
      // 尽力提取生成文本（--run 终态 → 免费节点查询回退）
      let text = extractText(parsed && parsed.data)
      if (!text) {
        const data = await fetchNodeData(env.cliPath, env.workDir, nodeName, project.uuid)
        if (data) text = extractText(data)
      }
      return ok(
        t('message.textGenerated', 'Text generated: {name}').replace('{name}', nodeName),
        parsed,
        { text },
      )
    },
  },

  {
    name: 'libtv_query_video',
    label: t('action.queryVideo.label', 'Query Video Task'),
    category: t('category', 'LibTV'),
    icon: 'Search',
    description: t('action.queryVideo.description', 'Read a video node by workflow execution ID or node key. No generation or upload.'),
    properties: [
      { key: 'queryTask', label: t('field.queryTask.label', 'Original execution ID or video node key'), type: 'text', dataType: 'string', required: true },
      videoPrefixField(t),
      ...scopeProperties(t),
    ],
    outputs: videoOutputs,
    run: async (ctx, args) => {
      const unavailable = (message, task = { status: 'unknown' }) => ({ ...fail(message), task, urls: [], poster: '' })
      const id = String(args.queryTask || '').trim()
      const execution = /^(?:工作流生成视频-)?([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.exec(id)
      if (!execution && !/^v-[\w-]+$/.test(id)) return unavailable('请传入原工作流执行 ID 或 v- 开头的视频节点 ID')
      const env = prepareEnv(args, ctx.config)
      if (env.error) return unavailable(env.error)
      const projectUuid = String(args.projectUuid || '').trim() || readBoundProjectUuid(env.workDir)
      if (!projectUuid) return unavailable('请指定原画布 UUID，或绑定原画布后查询')
      if (!/^[a-z0-9][a-z0-9_-]*$/i.test(projectUuid)) return unavailable('画布 UUID 无效')
      const node = execution ? workflowVideoNode(execution[1].toLowerCase(), args.videoNodePrefix) : id
      const task = { projectUuid, ...(execution ? { nodeName: node } : { nodeKey: node }), status: 'unknown' }
      return readVideoNode(env, task)
    },
  },

  // --------------------------------------------------------- generate video
  {
    name: 'libtv_generate_video',
    label: t('action.generateVideo.label', 'Generate Video'),
    category: t('category', 'LibTV'),
    icon: 'Video',
    description: t(
      'action.generateVideo.description',
      'Create a video node on the canvas and run generation (costs credits). Defaults to the cheapest setup: Seedance 2.5 draft (480P) + 4s + no sound + 1 clip.',
    ),
    properties: [
      {
        key: 'nodeName',
        label: t('field.nodeName.label', 'Node Name'),
        type: 'text',
        dataType: 'string',
        required: true,
        tooltip: t('field.nodeName.tooltip', 'Display name of the new video node.'),
      },
      videoPrefixField(t),
      {
        key: 'prompt',
        label: t('field.prompt.label', 'Prompt'),
        type: 'textarea',
        dataType: 'string',
        required: true,
        tooltip: t('field.prompt.video.tooltip', 'Description or shot list of the video to generate.'),
      },
      {
        key: 'model',
        label: t('field.model.label', 'Model'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
        default: 'star-video2.5-draft',
        tooltip: t(
          'field.model.video.tooltip',
          'modelKey or modelName. Default star-video2.5-draft (Seedance 2.5 draft mode, 480P, cheapest tier).',
        ),
      },
      {
        key: 'resolution',
        label: t('field.resolution.label', 'Resolution'),
        type: 'select',
        dataType: 'string',
        toolRequired: false,
        default: '480P',
        options: [
          { value: '480P', label: '480P (cheapest)' },
          { value: '720P', label: '720P' },
        ],
        tooltip: t(
          'field.resolution.tooltip',
          'Applies to Seedance models; higher costs more credits. Default 480P.',
        ),
      },
      {
        key: 'duration',
        label: t('field.duration.label', 'Duration (s)'),
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        default: 4,
        tooltip: t(
          'field.duration.tooltip',
          'Seconds per clip (Seedance 4-30). Billed per second; default 4 (minimum).',
        ),
      },
      {
        key: 'enableSound',
        label: t('field.enableSound.label', 'Generate Audio'),
        type: 'select',
        dataType: 'string',
        toolRequired: false,
        default: 'off',
        options: [
          { value: 'off', label: 'off (cheapest)' },
          { value: 'on', label: 'on' },
        ],
        tooltip: t(
          'field.enableSound.tooltip',
          'Whether the generated video carries audio (Seedance). Default off.',
        ),
      },
      {
        key: 'ratio',
        label: t('field.ratio.label', 'Aspect Ratio'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
        tooltip: t(
          'field.ratio.video.tooltip',
          'Optional, e.g. 16:9 / 9:16 / 1:1 / adaptive; empty keeps the model default.',
        ),
      },
      {
        key: 'count',
        label: t('field.count.label', 'Count'),
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        default: 1,
        tooltip: t('field.count.tooltip', 'Number of clips; more clips cost more credits. Default 1.'),
      },
      {
        key: 'modeType',
        label: t('field.modeType.label', 'Mode'),
        type: 'select',
        dataType: 'string',
        toolRequired: false,
        options: [
          { value: '', label: 'default (text2video)' },
          { value: 'text2video', label: 'text2video' },
          { value: 'singleImage2video', label: 'singleImage2video' },
          { value: 'frames2video', label: 'frames2video' },
          { value: 'image2video', label: 'image2video' },
          { value: 'video2video', label: 'video2video' },
          { value: 'audio2video', label: 'audio2video' },
          { value: 'mixed2video', label: 'mixed2video' },
          { value: 'videoEdit2video', label: 'videoEdit2video' },
          { value: 'videoExtend2video', label: 'videoExtend2video' },
        ],
        tooltip: t(
          'field.modeType.tooltip',
          'Generation mode; pick image/video modes together with refNodes.',
        ),
      },
      {
        key: 'refNodes',
        label: t('field.refNodes.label', 'Reference Nodes'),
        type: 'textarea',
        dataType: 'string[]',
        toolRequired: false,
        tooltip: t(
          'field.refNodes.video.tooltip',
          'JSON array of upstream node names (image/video/audio) for image2video etc.',
        ),
      },
      {
        key: 'imageUrls',
        label: t('field.imageUrls.label', 'Image URLs'),
        type: 'textarea',
        dataType: 'string[]',
        toolRequired: false,
        tooltip: t(
          'field.imageUrls.video.tooltip',
          'Optional image URLs or local paths. Each file is uploaded to the canvas before generation. Auto-selects singleImage2video (1 image) / frames2video (2+) when modeType is empty.',
        ),
      },
      {
        key: 'videoUrls',
        label: t('field.videoUrls.label', 'Video URLs'),
        type: 'textarea',
        dataType: 'string[]',
        toolRequired: false,
        tooltip: t(
          'field.videoUrls.video.tooltip',
          'Optional video URLs or local paths. Each file is uploaded to the canvas before generation (videoEdit2video / videoExtend2video / mixed2video).',
        ),
      },
      {
        key: 'audioUrls',
        label: t('field.audioUrls.label', 'Reference audio URLs or paths'),
        type: 'textarea',
        dataType: 'string[]',
        toolRequired: false,
        tooltip: t('field.audioUrls.video.tooltip', 'Voice references for mixed2video, connected after images and videos.'),
      },
      {
        key: 'x',
        label: 'X',
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        tooltip: t('field.x.tooltip', 'Canvas X position in pixels.'),
      },
      {
        key: 'y',
        label: 'Y',
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        tooltip: t('field.y.tooltip', 'Canvas Y position in pixels.'),
      },
      {
        key: 'cliPath',
        label: t('field.cliPath.label', 'CLI Path'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
      },
      ...scopeProperties(t),
    ],
    outputs: videoOutputs,
    run: async (ctx, args) => {
      const env = prepareEnv(args, ctx.config)
      if (env.error) return fail(env.error)

      const requestedName = String(args.nodeName || '').trim()
      const execution = workflowVideoName.exec(requestedName)
      const nodeName = execution ? workflowVideoNode(execution[1], args.videoNodePrefix) : requestedName
      const prompt = String(args.prompt || '').trim()
      if (!nodeName || !prompt) {
        return fail(t('message.needNodeAndPrompt', 'Both nodeName and prompt are required.'))
      }

      const modelInput = String(args.model || '').trim()
      const useDefaultModel = !modelInput
      const audioSources = toStringArray(args.audioUrls)
      let paramSchema = null
      let modelName
      try {
        const resolved = await resolveModelName(
          env.cliPath,
          env.workDir,
          'video',
          modelInput || 'star-video2.5-draft',
        )
        modelName = resolved.modelName
        paramSchema = await fetchVideoParamSchema(env.cliPath, env.workDir, resolved.modelKey, {
          needsAudio: audioSources.length > 0, logger: ctx.logger,
        })
      } catch (err) {
        return fail(String(err.message || err))
      }

      const imageSources = toStringArray(args.imageUrls)
      const videoSources = toStringArray(args.videoUrls)
      if (audioSources.length) {
        const rejectAudio = message => ({ ...fail(message), task: { nodeName, status: 'not_submitted' } })
        if (!paramSchema) return rejectAudio(`查询模型 ${modelName} 的音频参考参数失败，请稍后重试`)
        const mixed = paramSchema.mixed
        if (!paramSchema.modes?.mixed2video || !(mixed?.audioMax > 0)) {
          return rejectAudio(`模型 ${modelName} 未声明全能参考音频支持，请切换模型或移除音色`)
        }
        if (args.modeType && args.modeType !== 'mixed2video') return rejectAudio('音色参考需要全能参考模式 mixed2video')
        if (args.enableSound === 'off') return rejectAudio('使用音色参考请开启生成原声')
        if (audioSources.length > mixed.audioMax) return rejectAudio(`模型 ${modelName} 最多支持 ${mixed.audioMax} 条参考音频`)
        if (!imageSources.length && !videoSources.length && !toStringArray(args.refNodes).length && !mixed.allowAudioOnly) {
          return rejectAudio('该模型需要同时提供图片或视频参考')
        }
      }
      // 确认模型支持后再创建画布和参考节点。
      const project = await ensureProjectUuid({
        cliPath: env.cliPath,
        workDir: env.workDir,
        projectUuid: args.projectUuid,
        name: nodeName,
        logger: ctx.logger,
      })
      if (project.error) return fail(project.error)

      const cliArgs = ['node']
      const x = args.x == null || args.x === '' ? null : Number(args.x)
      const y = args.y == null || args.y === '' ? null : Number(args.y)
      if (x != null || y != null) cliArgs.push('--x', String(x || 0), '--y', String(y || 0))
      cliArgs.push('create', nodeName, '-t', 'video', '-s', `model=${modelName}`)

      // 省钱默认值只在默认模型下注入；换模型时仅透传用户显式字段，避免 schema 不兼容
      const explicit = (v) => (v == null || v === '' ? null : String(v))
      const resolutionInput = explicit(args.resolution)?.trim() || (useDefaultModel ? '480p' : null)
      const resolutionKey = value => value.trim().toUpperCase().replace(/^(\d+)$/, '$1P')
      const constraint = getVideoModelConstraint(modelName)
      const schemaResolutions = paramSchema?.resolutions ?? []
      const allowedResolutions = schemaResolutions.length ? schemaResolutions : constraint?.resolutions
      const matchedResolution = resolutionInput && allowedResolutions?.find(value => resolutionKey(value) === resolutionKey(resolutionInput))
      if (resolutionInput && allowedResolutions?.length && !matchedResolution) {
        return fail(
          t('message.videoModelResolutionMismatch',
            `模型 {model} 仅支持分辨率 {allowed}，当前为 {res}。请调整分辨率后重试。`)
            .replace('{model}', modelName)
            .replace('{allowed}', allowedResolutions.join(' / '))
            .replace('{res}', resolutionInput),
        )
      }
      const resolution = matchedResolution ?? (/^\d+$/.test(resolutionInput ?? '') ? resolutionKey(resolutionInput) : resolutionInput)
      const duration = args.duration == null || args.duration === '' ? null : Number(args.duration)
      const effDuration = duration != null ? duration : useDefaultModel ? 4 : null
      const enableSound = audioSources.length ? 'on' : explicit(args.enableSound) ?? (useDefaultModel ? 'off' : null)
      // 按模型 schema 过滤：未声明的字段/模式不透传（服务端会拒绝未知顶层字段，如 H3 系列没有 enableSound）
      const schemaAllows = (field) => !paramSchema || !paramSchema.fields || paramSchema.fields.has(field)
      const pResolution = schemaAllows('resolution') ? resolution : null
      const pDuration = schemaAllows('duration') ? effDuration : null
      const pSound = schemaAllows('enableSound') ? enableSound : null
      // 未显式指定 modeType 时自动选择：有视频参考=视频编辑，≥2 张图=首尾帧，1 张图=单图参考
      let modeType = audioSources.length ? 'mixed2video' : explicit(args.modeType)
      if (!modeType && videoSources.length >= 1) modeType = 'videoEdit2video'
      else if (!modeType && imageSources.length >= 2) modeType = 'frames2video'
      else if (!modeType && imageSources.length === 1) modeType = 'singleImage2video'
      // 模型时长校验放在上传和生成之前。
      const durationRange = paramSchema?.duration ?? constraint?.duration
      if (durationRange || constraint?.durationValues) {
        if (effDuration != null) {
          const dur = Math.floor(effDuration)
          if (constraint?.durationValues) {
            if (!constraint.durationValues.includes(dur)) {
              return fail(
                t('message.videoModelDurationValues',
                  `模型 {model} 时长仅支持 {allowed} 秒，当前为 {dur} 秒。请调整时长后重试。`)
                  .replace('{model}', modelName)
                  .replace('{allowed}', constraint.durationValues.join(' / '))
                  .replace('{dur}', String(dur)),
              )
            }
          } else if (dur < durationRange[0] || dur > durationRange[1]) {
            return fail(
              t('message.videoModelDurationRange',
                `模型 {model} 时长范围为 {min}-{max} 秒，当前为 {dur} 秒。请调整时长后重试。`)
                .replace('{model}', modelName)
                .replace('{min}', String(durationRange[0]))
                .replace('{max}', String(durationRange[1]))
                .replace('{dur}', String(dur)),
            )
          }
        }
      }

      const ratio = explicit(args.ratio)
      const pRatio = schemaAllows('ratio') ? ratio : null

      // 可灵 4.5 的 frames2video 接受 1–2 张图，未单列 singleImage2video。
      // 有媒体输入时只能回退到模型支持的媒体模式，不能退回纯文生视频。
      const modes = paramSchema?.modes
      const images = imageSources.length
      const videos = videoSources.length
      if (modes && modeType && (modeType === 'text2video' ? images || videos : !Object.hasOwn(modes, modeType))) {
        const candidates = videos ? ['videoEdit2video', 'mixed2video']
          : images ? [
            ...(images === 1 ? ['singleImage2video'] : []),
            ...(modeType === 'mixed2video' ? ['image2video', 'frames2video'] : ['frames2video', 'image2video']),
            'mixed2video',
          ] : []
        const fallback = candidates.find(key => {
          if (!Object.hasOwn(modes, key)) return false
          const range = modes[key]
          return videos || !Array.isArray(range) || range.length !== 2 || (images >= range[0] && images <= range[1])
        })
        if (!fallback && (images || videos || toStringArray(args.refNodes).length)) {
          return fail(`模型 ${modelName} 不支持当前参考模式 ${modeType}（图片 ${images}，视频 ${videos}），请调整参考素材或模型`)
        }
        ctx.logger.info(`modeType ${modeType} -> ${fallback || 'text2video'} (images=${images}, videos=${videos})`)
        modeType = fallback || 'text2video'
      }
      if (modeType) cliArgs.push('-s', `modeType=${modeType}`)
      if (pResolution) cliArgs.push('-s', `resolution=${pResolution}`)
      if (pDuration != null) cliArgs.push('-s', `duration=${Math.floor(pDuration)}`)
      if (pSound) cliArgs.push('-s', `enableSound=${pSound}`)
      if (pRatio) cliArgs.push('-s', `ratio=${pRatio}`)
      const count = Number(args.count) > 0 ? Math.floor(Number(args.count)) : 1
      cliArgs.push('-s', `count=${count}`)

      cliArgs.push('--prompt', prompt)

      let refs
      try {
        const durationLimit = paramSchema?.videoDuration
        const validateVideo = durationLimit?.action === 'block' ? async (filePath) => {
          const seconds = await probeMediaDuration(filePath, env.workDir)
          if (seconds !== null && (seconds < durationLimit.min || seconds > durationLimit.max)) {
            const message = durationLimit.message || `Video reference duration must be between ${durationLimit.min} and ${durationLimit.max} seconds`
            throw new Error(`${message} (${seconds}s)`)
          }
        } : undefined
        const { duration: single, totalDuration: total } = paramSchema?.audio || {}
        let audioSeconds = 0
        const validateAudio = async filePath => {
          if (single?.action !== 'block' && total?.action !== 'block') return
          const seconds = await probeMediaDuration(filePath, env.workDir)
          if (seconds === null) return
          audioSeconds += seconds
          if (single?.action === 'block' && (seconds < single.min || seconds > single.max)) {
            throw new Error((single.message || '参考音频时长超出模型范围') + ' (' + seconds + 's)')
          }
          if (total?.action === 'block' && audioSeconds > total.max + 1e-6) {
            throw new Error(total.message || '参考音频总时长超过模型限制')
          }
        }
        const videoRefNames = await uploadReferenceAssets(env, project.uuid, nodeName, videoSources, 'video', ctx.logger, validateVideo)
        const refNames = await uploadReferenceAssets(env, project.uuid, nodeName, imageSources, 'image', ctx.logger)
        const audioRefNames = await uploadReferenceAssets(env, project.uuid, nodeName, audioSources, 'audio', ctx.logger, validateAudio)
        refs = [...refNames, ...videoRefNames, ...audioRefNames, ...toStringArray(args.refNodes)]
      } catch (err) {
        return { ...fail(err.message), task: { projectUuid: project.uuid, nodeName, status: 'not_submitted' } }
      }
      for (const ref of refs) cliArgs.push('--left', ref)

      cliArgs.push(...buildProjectArgs(project.uuid))
      cliArgs.push('--run')

      ctx.logger.info(
        `generate video: model=${modelName} mode=${modeType || 'default'} res=${resolution || 'default'} dur=${effDuration ?? 'default'} sound=${enableSound || 'default'} count=${count} refs=${refs.length}`,
      )
      // 视频生成耗时明显长于图片，放宽到 2× DEFAULT_RUN_TIMEOUT
      const res = await runNodeWithReuse(env.cliPath, cliArgs, {
        cwd: env.workDir,
        timeout: DEFAULT_RUN_TIMEOUT * 2,
        keepExisting: !!execution,
      }, ctx.logger)
      const parsed = parseCliJson(res.stdout)
      const info = parsed?.data?.taskInfo
      const taskId = info?.taskId || parsed?.taskId || /\[run\]\s+task=([\w-]+)/.exec(res.stderr || '')?.[1]
      const task = { projectUuid: project.uuid, nodeName, nodeKey: parsed?.nodeKey, taskId, status: 'unknown' }
      if (res.code !== 0) {
        const message = res.error?.killed ? 'LibTV 生成命令超时或中断' : extractErrorMessage(res)
        // 同名自定义节点可能属于更早的任务。CLI 失败后仅凭自定义名称无法确认身份。
        if (execution && nodeName !== requestedName && !taskId && /已存在|already\s+exist/i.test(message)) {
          return { ...fail(message), task: { ...task, status: 'not_submitted' } }
        }
        const identified = taskId || task.nodeKey || execution
        const uncertain = taskId || task.nodeKey || res.error?.killed || res.code === 124 ||
          /nodesBatch|写回失败|request fail|fetch failed|timeout|timed out|超时|socket hang up|ECONN|ETIMEDOUT|EPIPE|connection|EOF|已存在|already\s+exist/i.test(message)
        return identified && uncertain ? recoverVideo(env, task, message, ctx.logger) : { ...fail(message), task }
      }
      const urls = extractUrls(parsed).filter(url => typeof url === 'string' && url.trim())
      if (!urls.length || info?.loading || info?.error) {
        return recoverVideo(env, task, '生成命令未返回有效成片', ctx.logger)
      }
      const poster = typeof parsed?.data?.poster === 'string' ? parsed.data.poster : ''
      await references.rememberGenerated(env, project.uuid, 'video', nodeName, parsed, urls)
      return ok(
        t('message.videoGenerated', 'Video generated: {name}').replace('{name}', nodeName),
        parsed,
        { urls, poster, task: { ...task, status: 'completed' } },
      )
    },
  },

  // --------------------------------------------------------- generate audio
  {
    name: 'libtv_generate_audio',
    label: t('action.generateAudio.label', 'Generate Audio'),
    category: t('category', 'LibTV'),
    icon: 'AudioLines',
    description: t(
      'action.generateAudio.description',
      'Create an audio node on the canvas and run speech/music generation (costs credits). Default model Minimax Speech 2.8 Turbo (cheap tier); pass a music model (e.g. mureka-8) for BGM.',
    ),
    properties: [
      {
        key: 'nodeName',
        label: t('field.nodeName.label', 'Node Name'),
        type: 'text',
        dataType: 'string',
        required: true,
        tooltip: t('field.nodeName.tooltip', 'Display name of the new audio node.'),
      },
      {
        key: 'prompt',
        label: t('field.prompt.label', 'Prompt'),
        type: 'textarea',
        dataType: 'string',
        required: true,
        tooltip: t(
          'field.prompt.audio.tooltip',
          'Text to speak (TTS models) or description of the music/sound (music models).',
        ),
      },
      {
        key: 'model',
        label: t('field.model.label', 'Model'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
        default: 'speech-2.8-turbo',
        tooltip: t(
          'field.model.audio.tooltip',
          'modelKey or modelName. Default speech-2.8-turbo (TTS, cheap tier); mureka-8 for music.',
        ),
      },
      {
        key: 'voiceCard',
        label: t('field.voiceCard.label', 'Voice'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
        tooltip: t(
          'field.voiceCard.tooltip',
          'Optional voice for TTS models (voiceCard id); empty keeps the model default.',
        ),
      },
      {
        key: 'speed',
        label: t('field.speed.label', 'Speed'),
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        tooltip: t('field.speed.tooltip', 'TTS speaking speed 0.5-2; empty keeps default 1.'),
      },
      {
        key: 'vol',
        label: t('field.vol.label', 'Volume'),
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        tooltip: t('field.vol.tooltip', 'TTS volume; empty keeps the model default.'),
      },
      {
        key: 'instrumental',
        label: t('field.instrumental.label', 'Instrumental'),
        type: 'select',
        dataType: 'number',
        toolRequired: false,
        options: [
          { value: '', label: 'default' },
          { value: '1', label: 'on (music models)' },
          { value: '0', label: 'off' },
        ],
        tooltip: t(
          'field.instrumental.tooltip',
          'Music models only (e.g. mureka-8): instrumental track without vocals.',
        ),
      },
      {
        key: 'count',
        label: t('field.count.label', 'Count'),
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        default: 1,
        tooltip: t('field.count.tooltip', 'Number of takes; more takes cost more credits. Default 1.'),
      },
      {
        key: 'refNodes',
        label: t('field.refNodes.label', 'Reference Nodes'),
        type: 'textarea',
        dataType: 'string[]',
        toolRequired: false,
        tooltip: t(
          'field.refNodes.audio.tooltip',
          'JSON array of upstream node names (e.g. text node as the script).',
        ),
      },
      {
        key: 'x',
        label: 'X',
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        tooltip: t('field.x.tooltip', 'Canvas X position in pixels.'),
      },
      {
        key: 'y',
        label: 'Y',
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        tooltip: t('field.y.tooltip', 'Canvas Y position in pixels.'),
      },
      {
        key: 'cliPath',
        label: t('field.cliPath.label', 'CLI Path'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
      },
      ...scopeProperties(t),
    ],
    outputs: [
      ...commonOutputs,
      { key: 'urls', type: 'string[]', dataType: 'string[]' },
    ],
    run: async (ctx, args) => {
      const env = prepareEnv(args, ctx.config)
      if (env.error) return fail(env.error)

      const nodeName = String(args.nodeName || '').trim()
      const prompt = String(args.prompt || '').trim()
      if (!nodeName || !prompt) {
        return fail(t('message.needNodeAndPrompt', 'Both nodeName and prompt are required.'))
      }

      let modelName
      let modelKey
      try {
        const resolved = await resolveModelName(
          env.cliPath,
          env.workDir,
          'audio',
          args.model || 'speech-2.8-turbo',
        )
        modelName = resolved.modelName
        modelKey = resolved.modelKey
      } catch (err) {
        return fail(String(err.message || err))
      }

      const cliArgs = ['node']
      const x = args.x == null || args.x === '' ? null : Number(args.x)
      const y = args.y == null || args.y === '' ? null : Number(args.y)
      if (x != null || y != null) cliArgs.push('--x', String(x || 0), '--y', String(y || 0))
      cliArgs.push('create', nodeName, '-t', 'audio', '-s', `model=${modelName}`)

      // audio 节点换模型时 catalog 场景可能与节点默认(无)不一致，必须显式指定
      const info = await fetchModelInfo(env.cliPath, env.workDir, modelKey)
      if (info.scene) cliArgs.push('-s', `scene=${info.scene}`)

      // 字段均随模型 schema 而变，只在用户显式传入时透传
      const voiceCard = String(args.voiceCard || '').trim()
      if (voiceCard) cliArgs.push('-s', `voiceCard=${voiceCard}`)
      if (args.speed != null && args.speed !== '') cliArgs.push('-s', `speed=${Number(args.speed)}`)
      if (args.vol != null && args.vol !== '') cliArgs.push('-s', `vol=${Number(args.vol)}`)
      if (args.instrumental === 1 || args.instrumental === '1' || args.instrumental === 0 || args.instrumental === '0') {
        cliArgs.push('-s', `instrumental=${args.instrumental}`)
      }
      const count = Number(args.count) > 0 ? Math.floor(Number(args.count)) : 1
      cliArgs.push('-s', `count=${count}`)

      cliArgs.push('--prompt', prompt)

      const refs = toStringArray(args.refNodes)
      for (const ref of refs) cliArgs.push('--left', ref)

      const project = await ensureProjectUuid({
        cliPath: env.cliPath,
        workDir: env.workDir,
        projectUuid: args.projectUuid,
        name: nodeName,
        logger: ctx.logger,
      })
      if (project.error) return fail(project.error)
      cliArgs.push(...buildProjectArgs(project.uuid))
      cliArgs.push('--run')

      ctx.logger.info(`generate audio: model=${modelName} count=${count} refs=${refs.length}`)
      const res = await runNodeWithReuse(env.cliPath, cliArgs, {
        cwd: env.workDir,
        timeout: DEFAULT_RUN_TIMEOUT,
      }, ctx.logger)
      if (res.code !== 0) return fail(extractErrorMessage(res))

      const parsed = parseCliJson(res.stdout)
      let urls = extractUrls(parsed)
      if (urls.length === 0) {
        const data = await fetchNodeData(env.cliPath, env.workDir, nodeName, project.uuid)
        if (data) urls = extractUrls({ data })
      }
      await references.rememberGenerated(env, project.uuid, 'audio', nodeName, parsed, urls)
      return ok(
        t('message.audioGenerated', 'Audio generated: {name}').replace('{name}', nodeName),
        parsed,
        { urls },
      )
    },
  },

  // ------------------------------------------------------- generate script
  {
    name: 'libtv_generate_script',
    label: t('action.generateScript.label', 'Generate Script Storyboard'),
    category: t('category', 'LibTV'),
    icon: 'Table',
    description: t(
      'action.generateScript.description',
      'Create a script node on the canvas and generate a storyboard table (rows of shots, costs credits). Default model GVLM 3.1 Flash (scriptText cheap tier).',
    ),
    properties: [
      {
        key: 'nodeName',
        label: t('field.nodeName.label', 'Node Name'),
        type: 'text',
        dataType: 'string',
        required: true,
        tooltip: t('field.nodeName.tooltip', 'Display name of the new script node.'),
      },
      {
        key: 'prompt',
        label: t('field.prompt.label', 'Prompt'),
        type: 'textarea',
        dataType: 'string',
        required: true,
        tooltip: t(
          'field.prompt.script.tooltip',
          'Story brief; the model expands it into storyboard rows (shots). Fewer shots = cheaper follow-up image runs.',
        ),
      },
      {
        key: 'model',
        label: t('field.model.label', 'Model'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
        default: 'aurora-3-lite',
        tooltip: t(
          'field.model.script.tooltip',
          'scriptText model (modelKey or modelName). Default aurora-3-lite (GVLM 3.1 Flash, cheap tier).',
        ),
      },
      {
        key: 'count',
        label: t('field.count.label', 'Count'),
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        default: 1,
        tooltip: t('field.count.tooltip', 'Number of generations. Default 1.'),
      },
      {
        key: 'refNodes',
        label: t('field.refNodes.label', 'Reference Nodes'),
        type: 'textarea',
        dataType: 'string[]',
        toolRequired: false,
        tooltip: t(
          'field.refNodes.script.tooltip',
          'JSON array of upstream node names (e.g. text/image as story reference).',
        ),
      },
      {
        key: 'x',
        label: 'X',
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        tooltip: t('field.x.tooltip', 'Canvas X position in pixels.'),
      },
      {
        key: 'y',
        label: 'Y',
        type: 'number',
        dataType: 'number',
        toolRequired: false,
        tooltip: t('field.y.tooltip', 'Canvas Y position in pixels.'),
      },
      {
        key: 'cliPath',
        label: t('field.cliPath.label', 'CLI Path'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
      },
      ...scopeProperties(t),
    ],
    outputs: [
      ...commonOutputs,
      { key: 'rowsCount', type: 'number', dataType: 'number' },
    ],
    run: async (ctx, args) => {
      const env = prepareEnv(args, ctx.config)
      if (env.error) return fail(env.error)

      const nodeName = String(args.nodeName || '').trim()
      const prompt = String(args.prompt || '').trim()
      if (!nodeName || !prompt) {
        return fail(t('message.needNodeAndPrompt', 'Both nodeName and prompt are required.'))
      }

      let modelName
      let modelKey
      try {
        const resolved = await resolveModelName(
          env.cliPath,
          env.workDir,
          'script',
          args.model || 'aurora-3-lite',
        )
        modelName = resolved.modelName
        modelKey = resolved.modelKey
      } catch (err) {
        return fail(String(err.message || err))
      }

      // script 类型混合 scriptText / scriptImage 两个维度，脚本生成只接受文本模型
      const info = await fetchModelInfo(env.cliPath, env.workDir, modelKey)
      if (info.modality && info.modality !== 'text') {
        return fail(
          t(
            'message.scriptTextModelOnly',
            'Script generation needs a scriptText model (e.g. aurora-3-lite); "{model}" is a {modality} model.',
          )
            .replace('{model}', modelName)
            .replace('{modality}', info.modality),
        )
      }

      const cliArgs = ['node']
      const x = args.x == null || args.x === '' ? null : Number(args.x)
      const y = args.y == null || args.y === '' ? null : Number(args.y)
      if (x != null || y != null) cliArgs.push('--x', String(x || 0), '--y', String(y || 0))
      cliArgs.push('create', nodeName, '-t', 'script', '-s', `model=${modelName}`)
      const count = Number(args.count) > 0 ? Math.floor(Number(args.count)) : 1
      cliArgs.push('-s', `count=${count}`)

      cliArgs.push('--prompt', prompt)

      const refs = toStringArray(args.refNodes)
      for (const ref of refs) cliArgs.push('--left', ref)

      const project = await ensureProjectUuid({
        cliPath: env.cliPath,
        workDir: env.workDir,
        projectUuid: args.projectUuid,
        name: nodeName,
        logger: ctx.logger,
      })
      if (project.error) return fail(project.error)
      cliArgs.push(...buildProjectArgs(project.uuid))
      cliArgs.push('--run')

      ctx.logger.info(`generate script: model=${modelName} count=${count} refs=${refs.length}`)
      const res = await runNodeWithReuse(env.cliPath, cliArgs, {
        cwd: env.workDir,
        timeout: DEFAULT_RUN_TIMEOUT,
      }, ctx.logger)
      if (res.code !== 0) return fail(extractErrorMessage(res))

      const parsed = parseCliJson(res.stdout)
      let rows = extractRows(parsed && parsed.data)
      if (rows.length === 0) {
        const data = await fetchNodeData(env.cliPath, env.workDir, nodeName, project.uuid)
        if (data) rows = extractRows(data)
      }
      return ok(
        t('message.scriptGenerated', 'Script generated: {name} ({count} shots)')
          .replace('{name}', nodeName)
          .replace('{count}', String(rows.length)),
        parsed,
        { rowsCount: rows.length },
      )
    },
  },

  // ---------------------------------------------------- script storyboard
  {
    name: 'libtv_script_storyboard',
    label: t('action.scriptStoryboard.label', 'Render Storyboard Images'),
    category: t('category', 'LibTV'),
    icon: 'LayoutGrid',
    description: t(
      'action.scriptStoryboard.description',
      'Create the storyboard image group beside a script node and render one image per shot (costs credits per shot). Defaults to the cheapest working tier Seedream 5.0 Lite + 1K.',
    ),
    properties: [
      {
        key: 'nodeName',
        label: t('field.scriptNode.label', 'Script Node'),
        type: 'text',
        dataType: 'string',
        required: true,
        tooltip: t(
          'field.scriptNode.tooltip',
          'Existing script node name whose storyboard rows (already generated) will be rendered.',
        ),
      },
      {
        key: 'imageModel',
        label: t('field.model.label', 'Image Model'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
        default: 'seedream-5',
        tooltip: t(
          'field.model.storyboard.tooltip',
          'scriptImage model (modelKey or modelName). Default seedream-5 (Seedream 5.0 Lite, cheapest working tier). Note: z-image is currently rejected by CLI storyboard validation.',
        ),
      },
      {
        key: 'quality',
        label: t('field.quality.label', 'Resolution'),
        type: 'select',
        dataType: 'string',
        toolRequired: false,
        default: '1K',
        options: [
          { value: '1K', label: '1K (cheapest)' },
          { value: '2K', label: '2K' },
          { value: '4K', label: '4K' },
        ],
        tooltip: t('field.quality.tooltip', 'Higher resolution costs more credits. Default 1K.'),
      },
      {
        key: 'ratio',
        label: t('field.ratio.label', 'Aspect Ratio'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
        tooltip: t(
          'field.ratio.storyboard.tooltip',
          'Optional, e.g. 16:9 / 9:16 / 1:1; empty keeps the imageGenConfig default.',
        ),
      },
      {
        key: 'cliPath',
        label: t('field.cliPath.label', 'CLI Path'),
        type: 'text',
        dataType: 'string',
        toolRequired: false,
      },
      ...scopeProperties(t),
    ],
    outputs: [
      ...commonOutputs,
      { key: 'groupNodeKey', type: 'string', dataType: 'string' },
      { key: 'imagesOk', type: 'number', dataType: 'number' },
      { key: 'imagesTotal', type: 'number', dataType: 'number' },
    ],
    run: async (ctx, args) => {
      const env = prepareEnv(args, ctx.config)
      if (env.error) return fail(env.error)

      const nodeName = String(args.nodeName || '').trim()
      if (!nodeName) return fail(t('message.needScriptNode', 'Script node name is required.'))

      let modelName
      let modelKey
      try {
        const resolved = await resolveModelName(
          env.cliPath,
          env.workDir,
          'script',
          args.imageModel || 'seedream-5',
        )
        modelName = resolved.modelName
        modelKey = resolved.modelKey
      } catch (err) {
        return fail(String(err.message || err))
      }

      // 分镜配图只接受 scriptImage 维度的图片模型
      const info = await fetchModelInfo(env.cliPath, env.workDir, modelKey)
      if (info.modality && info.modality !== 'image') {
        return fail(
          t(
            'message.scriptImageModelOnly',
            'Storyboard images need a scriptImage model (e.g. z-image); "{model}" is a {modality} model.',
          )
            .replace('{model}', modelName)
            .replace('{modality}', info.modality),
        )
      }

      const cliArgs = ['script', 'storyboard', nodeName, '-s', `model=${modelName}`]
      // quality 档位按目标模型枚举归一（如 1K→low），不合法时交给模型默认
      const quality = await resolveQualitySetting(env.cliPath, env.workDir, modelKey, args.quality)
      if (quality) cliArgs.push('-s', `quality=${quality}`)
      const ratio = String(args.ratio || '').trim()
      if (ratio) cliArgs.push('-s', `ratio=${ratio}`)
      const project = await ensureProjectUuid({
        cliPath: env.cliPath,
        workDir: env.workDir,
        projectUuid: args.projectUuid,
        name: nodeName,
        logger: ctx.logger,
      })
      if (project.error) return fail(project.error)
      cliArgs.push(...buildProjectArgs(project.uuid))

      ctx.logger.info(
        `script storyboard: node=${nodeName} model=${modelName} quality=${quality || 'default'} ratio=${ratio || 'default'}`,
      )
      // 逐张串行生成，行数不定：放宽到 3× DEFAULT_RUN_TIMEOUT
      const res = await runNodeWithReuse(env.cliPath, cliArgs, {
        cwd: env.workDir,
        timeout: DEFAULT_RUN_TIMEOUT * 3,
      }, ctx.logger)
      if (res.code !== 0) return fail(extractErrorMessage(res))

      const parsed = parseCliJson(res.stdout) || {}
      const runs = Array.isArray(parsed.imageRuns) ? parsed.imageRuns : []
      const imagesOk = runs.filter((r) => r && (r.status === 2 || r.ok === true)).length
      ctx.logger.info(`script storyboard done: ${imagesOk}/${runs.length} images ok`)
      return ok(
        t('message.storyboardDone', 'Storyboard rendered: {ok}/{total} images')
          .replace('{ok}', String(imagesOk))
          .replace('{total}', String(runs.length)),
        parsed,
        {
          groupNodeKey: parsed.groupNodeKey || '',
          imagesOk,
          imagesTotal: runs.length,
        },
      )
    },
  },
]
