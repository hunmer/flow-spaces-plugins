import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
function load(name, imports = {}) {
  const module = { exports: {} }
  const code = readFileSync(new URL('./libtv/' + name + '.js', import.meta.url), 'utf8')
  new Function('module', 'require', code)(module, id => imports[id] ?? require(id))
  return module.exports
}

async function generate(modeType, count, modes, duration = 6) {
  const shared = load('shared', { child_process: {
    execFile(_, args, options, done) {
      assert.deepEqual(args, ['model', 'kling-v4-5'])
      const properties = { duration: { min: 3, max: 45, originalField: 'duration' }, modeType: { items: modes }, resolution: { enum: ['480p', '1080p'] } }
      done(null, JSON.stringify({ schema: { properties } }), '')
    },
  } })
  const calls = []
  const actions = load('actions', { './shared': {
    ...shared, cliExists: () => true, resolveWorkDir: () => '.',
    resolveModelName: async () => ({ modelName: 'Kling 4.5 Preview', modelKey: 'kling-v4-5' }),
    ensureProjectUuid: async () => ({ uuid: 'mock' }),
    runLibtv: async (_, args) => { calls.push(args); return { code: 0 } },
    runNodeWithReuse: async (_, args) => {
      calls.push(args)
      return { code: 0, stdout: '{"url":"mock.mp4"}' }
    },
  } })( (_, fallback) => fallback)
  const action = actions.find(a => a.name === 'libtv_generate_video')
  const result = await action.run({ logger: { info() {} } }, {
    nodeName: 'test', model: 'kling-v4-5', prompt: 'test', resolution: '480', duration,
    modeType, imageUrls: Array.from({ length: count }, (_, i) => i + '.png'),
  })
  return { result, calls }
}

test('单图首帧使用可灵支持的首尾帧模式，保留参考连接', async () => {
  const modes = { frames2video: [1, 2], image2video: [1, 9] }
  for (const [mode, count, expected] of [
    ['singleImage2video', 1, 'frames2video'], [undefined, 1, 'frames2video'],
    ['frames2video', 2, 'frames2video'], ['mixed2video', 1, 'image2video'],
    ['text2video', 0, 'text2video'],
  ]) {
    const { result, calls } = await generate(mode, count, modes)
    assert.equal(result.success, true, result.message)
    assert.ok(calls.at(-1).includes('modeType=' + expected))
    assert.equal(calls.at(-1).filter(v => v === '--left').length, count)
  }
})

test('没有兼容单图模式时在上传和生成前报错', async () => {
  const { result, calls } = await generate('singleImage2video', 1, { frames2video: [2, 2] })
  assert.match(result.message, /不支持当前参考模式/)
  assert.equal(result.success, false)
  assert.deepEqual(calls, [])
})

test('可灵 4.5 优先采用模型声明的 3–45 秒范围，越界时不上传素材', async () => {
  for (const duration of [2, 3, 31, 45, 46]) {
    const { result, calls } = await generate('frames2video', 1, { frames2video: [1, 2] }, duration)
    if (duration < 3 || duration > 45) {
      assert.match(result.message, /3.*45/)
      assert.deepEqual(calls, [])
    } else {
      assert.equal(result.success, true, result.message)
      assert.ok(calls.at(-1).includes('duration=' + duration))
    }
  }
})
