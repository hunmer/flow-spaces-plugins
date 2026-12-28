const { cardHandler } = require('./card')
const { signIn } = require('./oauth')
const withSeko = require('./client')

const video = 'canvas_id prompt video_model vision_ratio_id resolution_type duration node_label'
const definitions = [
  ['authorize', 'Seko 账户授权'],
  ['list_tools', '查看工具与参数'],
  ['list_canvases', '列出画布'],
  ['create_canvas', '新建画布', 'name idempotency_key'],
  ['get_canvas_overview', '读取画布', 'canvas_id'],
  ['list_models', '列出模型', '', 'tool'],
  ['get_model', '查询模型参数', 'tool model'],
  ['generate_image', '准备生成图片', 'canvas_id prompt image_model vision_ratio_id resolution_type node_label idempotency_key', 'ref_node_ids'],
  ['generate_omni_video', '准备生成全能视频', video + ' idempotency_key', 'ref_node_ids'],
  ['generate_image_to_video', '准备首尾帧视频', video + ' idempotency_key', 'first_frame_node_id last_frame_node_id'],
  ['get_generation', '查询生成记录', 'operation_id'],
  ['get_task', '查询画布任务', 'task_id'],
  ['storyboard_list_models', '列出短剧模型'],
  ['import_storyboard', '准备导入短剧分镜', 'story_title video_model vision_ratio_id resolution_type storyboard idempotency_key'],
  ['storyboard_get_task', '查询短剧任务', 'task_id'],
  ['call_tool', '调用其他工具', 'toolName'],
]

const labels = {
  name: '画布名称', canvas_id: '画布 ID', prompt: '提示词', image_model: '图片模型',
  video_model: '视频模型', vision_ratio_id: '画幅编号', resolution_type: '分辨率编号',
  duration: '时长（秒）', node_label: '节点标题', ref_node_ids: '参考节点 ID 数组（JSON）',
  first_frame_node_id: '首帧节点 ID', last_frame_node_id: '尾帧节点 ID',
  idempotency_key: '幂等键（新操作用新值，重试沿用原值）', operation_id: '操作 ID',
  task_id: '任务 ID', story_title: '短剧标题', storyboard: '分镜数组（JSON）',
  tool: '生成工具名', model: '模型名', toolName: 'MCP 工具名',
}

function field(key, required) {
  const numeric = ['vision_ratio_id', 'resolution_type', 'duration'].includes(key)
  const multiline = ['prompt', 'storyboard', 'ref_node_ids'].includes(key)
  return { key, label: labels[key], required, type: numeric ? 'number' : multiline ? 'textarea' : 'text',
    dataType: numeric ? 'number' : 'string' }
}

function parameters(properties, args) {
  const input = typeof args.extra === 'string' ? JSON.parse(args.extra.trim() || '{}') : (args.extra ?? {})
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('工具参数应为 JSON 对象')
  const params = { ...input }
  for (const { key, required, type, label } of properties) {
    if (key === 'extra' || key === 'toolName') continue
    let value = args[key]
    if (value == null || value === '') {
      if (required) throw new Error('请填写' + label)
      continue
    }
    if (type === 'number') {
      value = Number(value)
      if (!Number.isInteger(value) || value < 1) throw new Error(label + '应为正整数')
    }
    if (key === 'storyboard' || key === 'ref_node_ids') {
      if (typeof value === 'string') value = JSON.parse(value)
      if (!Array.isArray(value)) throw new Error(label + '格式错误')
    }
    params[key] = value
  }
  return params
}

function action([name, label, required = '', optional = '']) {
  const properties = [required, optional].flatMap((keys, i) =>
    keys ? keys.split(' ').map(key => field(key, i === 0)) : [])
  if (name !== 'list_tools' && name !== 'authorize') properties.push({
    key: 'extra', label: '工具参数（JSON 对象，独立字段优先）', type: 'textarea', dataType: 'object',
  })
  return {
    name: 'seko_' + name, label, category: 'Seko', icon: 'Film',
    description: label + ' · ' + name, properties,
    outputs: ['success', 'message', 'data', 'resume'].map(key => {
      const type = key === 'success' ? 'boolean' : key === 'data' ? 'object' : 'string'
      return { key, type, dataType: type }
    }),
    async run(ctx, args = {}) {
      try {
        if (name === 'authorize') {
          await signIn()
          return { success: true, message: 'Seko 授权成功', data: {} }
        }
        const tool = name === 'call_tool' ? args.toolName : name
        const params = parameters(properties, args)
        return await withSeko(async (catalog, call, read) => {
          const tools = catalog.filter(t => !t._meta?.ui?.visibility || t._meta.ui.visibility.includes('model'))
          if (name === 'list_tools') return { success: true, message: '已连接 Seko', data: { tools } }
          const spec = tools.find(t => t.name === tool)
          if (!spec) throw new Error('工具不可用或仅允许在 Seko 卡片中操作')
          const result = await call(tool, params)
          const text = result.content?.find(item => item.type === 'text')?.text
          if (result.isError) throw new Error(text || 'Seko 调用失败')
          const data = result.structuredContent ?? { content: result.content }
          const uri = spec._meta?.ui?.resourceUri
          const state = data.operation ?? data.story_import ?? data.batch
          const pending = state?.status === 'pending' || data.batch?.operation_ids?.length > 0 || data.status === 'pending' || data.state === 'pending' ||
            (spec._meta?.ui?.resourceUri && data.can_confirm != null)
          if (pending && uri?.startsWith('ui://seko/') && ctx.showMcpCard) {
            const resource = await read(uri)
            const html = resource.contents.find(item => item.uri === uri)?.text
            if (!html) throw new Error('Seko 未返回卡片 HTML')
            const response = await ctx.showMcpCard({ title: 'Seko · ' + label, html, result }, cardHandler(data, call))
            const output = response.structuredContent
            const final = output.operation ?? output.story_import ?? output.batch
            const cancelled = ['cancelled', 'canceled'].includes(final.status)
            return { success: !cancelled, message: cancelled ? '已取消' : 'Seko 已确认', data: output, resume: '' }
          }
          return {
            success: true, data,
            message: pending ? '待确认，请在支持卡片的工作流中使用原参数恢复' : 'Seko 调用完成',
            resume: pending ? JSON.stringify({ tool, arguments: params }) : '',
          }
        })
      } catch (error) {
        return { success: false, message: error.message }
      }
    },
  }
}

exports.activate = context => {
  context.registerActions(definitions.map(action))
  context.registerView?.(require('./view'))
}
