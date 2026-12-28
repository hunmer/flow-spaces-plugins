import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const client = require.resolve('./seko/client')
require(client)
let calls = 0
require.cache[client].exports = async (_, run) => run([
  { name: 'generate_image' },
  { name: 'confirm_generation', _meta: { ui: { visibility: ['app'] } } },
], async (tool, args) => {
  calls++
  return { structuredContent: { status: 'pending', tool, args } }
})
const nodes = {}
require('./seko/main').activate({ registerActions(actions) {
  for (const a of actions) nodes[a.name] = args => a.run({}, args)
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
