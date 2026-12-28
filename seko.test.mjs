import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const client = require.resolve('./seko/client')
require(client)
let calls = 0
require.cache[client].exports = async (_, run) => run([
  { name: 'generate_image', _meta: { ui: { resourceUri: 'ui://seko/generation/v2.html' } } },
  { name: 'confirm_generation', _meta: { ui: { visibility: ['app'] } } },
], async (tool, args) => {
  calls++
  const status = tool === 'confirm_generation' ? 'submitted' : 'pending'
  return { structuredContent: { operation: { id: 'id1', status }, tool, args } }
}, async uri => ({ contents: [{ uri, text: '<html></html>' }] }))
const nodes = {}
require('./seko/main').activate({ registerActions(actions) {
  for (const a of actions) nodes[a.name] = (args, ctx = {}) => a.run(ctx, args)
} })

test('保留幂等键和字符串 ID，转换数字及引用数组', async () => {
  const result = await nodes.seko_generate_image({
    canvas_id: '1234567890123456789', prompt: '山', image_model: 'test', vision_ratio_id: '1',
    resolution_type: '2', node_label: '山', idempotency_key: 'test-key',
    ref_node_ids: '["123"]', extra: '{"count":2,"prompt":"旧"}',
  })
  assert.equal(result.data.args.prompt, '山')
  assert.equal(result.data.args.count, 2)
  assert.equal(result.data.args.vision_ratio_id, 1)
  assert.deepEqual(result.data.args.ref_node_ids, ['123'])
  assert.match(result.resume, /test-key/)
  assert.match(result.resume, /1234567890123456789/)
})

test('拒绝卡片专用工具和错误参数', async () => {
  const before = calls
  assert.equal((await nodes.seko_list_tools()).data.tools.length, 1)
  assert.equal((await nodes.seko_call_tool({ toolName: 'confirm_generation' })).success, false)
  assert.equal((await nodes.seko_call_tool({ toolName: 'generate_image', extra: '[]' })).success, false)
  assert.equal(calls, before)
})

test('官方卡片仅能操作本节点，修改后继续等待，确认后返回服务端结果', async () => {
  const result = await nodes.seko_call_tool({ toolName: 'generate_image' }, {
    async showMcpCard(schema, call) {
      assert.equal(schema.html, '<html></html>')
      await assert.rejects(call('confirm_generation', { operation_id: 'other' }))
      await assert.rejects(call('create_canvas', {}))
      const update = await call('update_generation', { operation_id: 'id1', revision: 1 })
      assert.equal(update.done, false)
      const confirm = await call('confirm_generation', { operation_id: 'id1', revision: 2 })
      assert.equal(confirm.done, true)
      return confirm.result
    },
  })
  assert.equal(result.success, true)
  assert.equal(result.data.operation.status, 'submitted')
})

test('短剧和素材卡片按各自 ID 隔离，失败响应不关闭卡片', async () => {
  const { cardHandler } = require('./seko/card')
  for (const [key, tool, id] of [['story_import', 'confirm_story_import', 'import_id'], ['batch', 'confirm_asset_batch', 'batch_id']]) {
    const call = cardHandler({ [key]: { id: 'current' } }, async (_, args) => ({
      isError: args.revision === 1, structuredContent: { [key]: { status: 'submitted' } },
    }))
    await assert.rejects(call(tool, { [id]: 'other' }))
    assert.equal((await call(tool, { [id]: 'current', revision: 1 })).done, false)
    assert.equal((await call(tool, { [id]: 'current', revision: 2 })).done, true)
  }
})
