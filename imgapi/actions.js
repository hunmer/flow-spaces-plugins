const models = [
  ['G-image 2.6', 'gpt-image-2.6'],
  ['G-image 2.6 极速版', 'gpt-image-2.6-flare'],
  ['G-image 2.6 专业版', 'gpt-image-2.6-sunburst'],
  ['G-image 2.5', 'gpt-image-2.5'],
  ['G-image 2.5 极速版', 'gpt-image-2.5-flare'],
  ['G-image 2.5 专业版', 'gpt-image-2.5-sunburst'],
  ['G-image 2', 'gpt-image-2'],
  ['B-image 3', 'nano-banana-3'],
  ['B-image 2.1', 'nano-banana-2.1'],
  ['B-image 2', 'nano-banana-2'],
  ['B-image Pro', 'nano-banana-pro'],
  ['Seedream 5.5', 'seedream-5.5'],
  ['Seedream 5.0 Pro', 'seedream-5.0-pro'],
]

function select(key, label, values, tooltip) {
  const options = values.map(item => Array.isArray(item)
    ? { label: item[0], value: item[1] }
    : { label: item, value: item })
  return { key, label, type: 'select', dataType: 'string', options, default: options[0].value, tooltip }
}

const common = {
  category: 'ImgAPI',
  icon: 'Image',
  tool: false,
  outputs: [
    { key: 'image', type: 'image' },
    { key: 'images', type: 'string[]', dataType: 'string[]' },
    { key: 'taskId', type: 'string' },
    { key: 'status', type: 'string' },
  ],
}

function parameters(args) {
  const model = args.model ?? models[0][1]
  const urls = Array.isArray(args.urls) ? args.urls : (args.urls || '').split(/\s+/).filter(Boolean)
  if (args.requireReference && !urls.length) throw new Error('ImgAPI 编辑图片需要至少一张参考图')
  const options = { model, prompt: args.prompt, urls, aspectRatio: args.aspectRatio || 'auto' }
  for (const key of ['resolution', 'quality']) {
    if (args[key] && args[key] !== 'default') options[key] = args[key]
  }
  if (args.mask) options.mask = args.mask
  if (args.officialChannel) options.officialChannel = String(args.officialChannel)
  if (model === 'seedream-5.5') options.n = 1
  if (args.background === 'transparent') {
    if (model !== 'seedream-5.5') throw new Error('透明背景仅支持 Seedream 5.5')
    options.background = 'transparent'
    options.output_format = 'png'
  }
  return options
}

async function execute(ctx, args, resume, queryOnly = false) {
  const { createImgApiClient } = await import('./client.mjs')
  const cardKey = ctx.config?.IMGAPI_CARD_KEY?.trim() || process.env.IMGAPI_CARD_KEY
  const client = createImgApiClient({ cardKey })
  const redact = text => String(text).replaceAll(cardKey, '[redacted]')
  let taskId = resume ? String(args.taskId ?? '').trim() : ''
  if (resume && !taskId) throw new Error('请输入原任务 ID')
  try {
    let result
    if (queryOnly) {
      const data = await client.queryImageTask(taskId)
      const status = String(data.status || '').toLowerCase()
      if (status === 'succeeded' && data.image) return { taskId, status, image: data.image, images: [data.image] }
      if (status === 'processing' || status === 'submitted') return { taskId, status, image: '', images: [] }
      if (status === 'not_found') throw new Error('任务不存在')
      throw new Error(data.failure_reason || data.error || data.msg || data.message || '未获取到生成结果')
    }
    if (!resume) {
      result = await client.submitImageTask(parameters(args), {
        onTaskCreated(id) {
          taskId = id
          ctx.logger.info('ImgAPI taskId=' + redact(id))
        },
      })
    }
    if (!result?.image && (resume || args.mode !== 'submit')) {
      result = await client.waitForImageTask(taskId)
    }
    return { image: result.image || '', images: result.image ? [result.image] : [], taskId: result.taskId || '', status: result.status }
  } catch (error) {
    const id = error.taskId || taskId
    const message = id ? error.message + '（ImgAPI taskId=' + id + '）' : error.message
    throw new Error(redact(message))
  }
}

const automatic = ['模型默认', 'default']
module.exports = [
  {
    ...common,
    name: 'imgapi_generate',
    label: 'ImgAPI 生图',
    description: '每次执行提交一次付费任务。中断后使用任务 ID 续查，避免重复扣费。',
    properties: [
      select('model', '模型', models),
      { key: 'prompt', label: '提示词', type: 'textarea', dataType: 'string', required: true },
      { key: 'urls', label: '参考图 HTTPS 地址（每行一张）', type: 'textarea', dataType: 'string' },
      { key: 'requireReference', label: '必须提供参考图', type: 'checkbox', dataType: 'boolean', default: false },
      { key: 'mask', label: '蒙版 URL（需参考图）', type: 'text', dataType: 'string' },
      select('aspectRatio', '宽高比', ['auto', '1:1', '3:2', '2:3', '16:9', '9:16', '4:3', '3:4', '21:9', '9:21', '1:3', '3:1', '2:1', '1:2', '5:4', '4:5']),
      select('resolution', '分辨率', [automatic, '1K', '1.5K', '2K', '4K'], 'G-image 2.6 标准版仅 1K，1.5K 仅 Seedream 5.5'),
      select('quality', '质量', [automatic, 'auto', 'low', 'medium', 'high', 'xhigh', 'max'], 'G-image 2.6 系列仅 low/medium/high，xhigh/max 仅 G-image 2.5 专业版'),
      select('background', '背景', [automatic, ['透明 PNG（Seedream 5.5）', 'transparent']]),
      select('officialChannel', '官方渠道（G-image 2.5 极速版 / 专业版）', [['关闭', 'false'], ['自动', 'auto'], ['开启', 'true']]),
      select('mode', '执行方式', [['等待出图', 'wait'], ['仅提交', 'submit']]),
    ],
    run: (ctx, args) => execute(ctx, args, false),
  },
  {
    ...common,
    name: 'imgapi_resume',
    label: 'ImgAPI 续查任务',
    description: '仅轮询已有任务，等待出图，不重新提交。',
    properties: [{ key: 'taskId', label: '任务 ID', type: 'text', dataType: 'string', required: true }],
    run: (ctx, args) => execute(ctx, args, true),
  },
  {
    ...common,
    name: 'imgapi_query',
    tool: { name: 'imgapi_query' },
    label: 'ImgAPI 查询一次',
    description: '按原任务 ID 查询一次状态和图片，不轮询、不提交新任务。',
    properties: [{ key: 'taskId', label: '任务 ID', type: 'text', dataType: 'string', required: true }],
    run: (ctx, args) => execute(ctx, args, true, true),
  },
]
