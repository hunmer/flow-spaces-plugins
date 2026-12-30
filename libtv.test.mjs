import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
function load(name, imports = {}) {
  const module = { exports: {} }
  const code = readFileSync(new URL('./libtv/' + name + '.js', import.meta.url), 'utf8')
  new Function('module', 'require', code)(module, id => imports[id] ?? (id === './references' ? load('references') : require(id)))
  return module.exports
}

test('换号后仅解绑插件目录，下一次视频生成自动创建并复用新画布', async () => {
  const config = { cliPath: 'mock-cli', workDir: 'configured' }
  let uuid = 'old'
  const calls = []
  const shared = load('shared', {
    fs: {
      mkdirSync() {}, existsSync: () => !!uuid,
      readFileSync: () => JSON.stringify({ projectUuid: uuid }),
    },
    child_process: { execFile(cli, args, options, done) {
      calls.push([cli, options.cwd, ...args])
      if (args[1] === 'unuse') uuid = ''
      if (args[1] === 'use') uuid = args[2]
      done(null, JSON.stringify(args[1] === 'create' ? { uuid: 'new' } : { unbound: true }), '')
    } },
  })
  const actions = load('actions', { './shared': {
    ...shared, cliExists: () => true,
    resolveModelName: async () => ({ modelName: 'mock', modelKey: 'mock' }),
    fetchVideoParamSchema: async () => null,
    runNodeWithReuse: async (_, args) => {
      calls.push(['generate', args[args.indexOf('-p') + 1]])
      return { code: 0, stdout: '{"url":"mock.mp4"}' }
    },
  } })((_, fallback) => fallback)
  const ctx = { config, logger: { info() {} } }
  const video = actions.find(a => a.name === 'libtv_generate_video')
  const unbind = actions.find(a => a.name === 'libtv_project_unuse')
  const input = { nodeName: 'clip', prompt: 'test', model: 'mock' }
  await video.run(ctx, input)
  assert.equal((await unbind.run(ctx, { workDir: 'other', cliPath: 'other' })).success, true)
  assert.equal(uuid, '')
  await video.run(ctx, input)
  await video.run(ctx, input)
  assert.deepEqual(calls, [
    ['generate', 'old'],
    ['mock-cli', 'configured', 'project', 'unuse'],
    ['mock-cli', 'configured', 'project', 'create', 'clip'],
    ['mock-cli', 'configured', 'project', 'use', 'new'],
    ['generate', 'new'], ['generate', 'new'],
  ])
})

test('解绑命令失败时返回 CLI 错误，不发起生成', async () => {
  const actions = load('actions', { './shared': {
    ...load('shared'), cliExists: () => true, resolveWorkDir: () => '.',
    runLibtv: async () => ({ code: 1, stderr: 'cannot unbind' }),
  } })((_, fallback) => fallback)
  const result = await actions.find(a => a.name === 'libtv_project_unuse').run({ config: {} }, {})
  assert.equal(result.success, false)
  assert.equal(result.message, 'cannot unbind')
})

async function generate(modeType, count, modes, duration = 6, extra = {}, schema = {}, respond = () => ({ code: 0 })) {
  const shared = load('shared', { child_process: {
    execFile(_, args, options, done) {
      assert.deepEqual(args, ['model', 'kling-v4-5'])
      const properties = { duration: { min: 3, max: 45, originalField: 'duration' }, modeType: { items: modes }, resolution: { enum: ['480p', '1080p'] } }
      Object.assign(properties, schema)
      done(null, JSON.stringify({ schema: { properties } }), '')
    },
  } })
  const calls = []
  const actions = load('actions', { 'node:child_process': { execFile(command, args, options, done) {
    assert.equal(command, 'ffprobe')
    done(null, { stdout: args.at(-1).endsWith('long.mp3') ? '14' : '2' })
  } }, './shared': {
    ...shared, cliExists: () => true, resolveWorkDir: () => '.',
    resolveModelName: async () => ({ modelName: 'Kling 4.5 Preview', modelKey: 'kling-v4-5' }),
    ensureProjectUuid: async () => ({ uuid: 'mock' }),
    runLibtv: async (_, args) => { calls.push(args); return respond(args) },
    runNodeWithReuse: async (_, args) => {
      calls.push(args)
      return { code: 0, stdout: '{"url":"mock.mp4"}' }
    },
  } })( (_, fallback) => fallback)
  const action = actions.find(a => a.name === 'libtv_generate_video')
  const result = await action.run({ logger: { info() {} } }, {
    nodeName: 'test', model: 'kling-v4-5', prompt: 'test', resolution: '480', duration,
    modeType, imageUrls: Array.from({ length: count }, (_, i) => i + '.png'), ...extra,
  })
  return { result, calls }
}

async function generateAudio(modelKey, audioPurpose, api, url = 'mock.wav') {
  let cli
  const actions = load('actions', { './shared': {
    ...load('shared'), cliExists: () => true, resolveWorkDir: () => '.',
    resolveModelName: async () => ({ modelName: modelKey, modelKey }),
    fetchModelInfo: async () => ({ scene: modelKey === 'seed-audio-1.5' ? 'Text-to-Speech' : null }),
    ensureProjectUuid: async () => ({ uuid: 'mock' }),
    runNodeWithReuse: async (_, args) => { cli = args; return { code: 0, stdout: JSON.stringify({ url }) } },
  } })((_, fallback) => fallback)
  const action = actions.find(a => a.name === 'libtv_generate_audio')
  const result = await action.run({ api, logger: { info() {} } }, {
    nodeName: 'test', model: modelKey, prompt: '试音', audioPurpose, instrumental: 1,
  })
  return { result, cli }
}

test('Seed Audio 语音场景不继承 Music，非语音任务保留原设置', async () => {
  for (const model of ['seed-audio-1.0', 'seed-audio-1.5']) {
    const { cli, result } = await generateAudio(model, 'speech')
    assert.equal(result.success, true)
    assert.ok(cli.includes('scene=Text-to-Speech'))
    assert.ok(!cli.includes('instrumental=1'))
    assert.deepEqual(result.urls, ['mock.wav'])
  }
  const { cli } = await generateAudio('seed-audio-1.0')
  assert.ok(!cli.includes('scene=Text-to-Speech') && cli.includes('instrumental=1'))
  assert.equal((await generateAudio('seed-audio-1.5', 'voiceSample')).cli, undefined)
})

test('角色音色只返回两秒单声道 WAV，原始短音补静音、长音截取，不调用真实生成', async t => {
  const { spawnSync } = await import('node:child_process')
  const { createServer } = await import('node:http')
  if (spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status !== 0) return t.skip('需要 FFmpeg')
  const server = createServer((req, res) => {
    const length = req.url === '/short' ? 24000 : 156000
    const wav = Buffer.alloc(44 + length * 2)
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8)
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
    wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34)
    wav.write('data', 36); wav.writeUInt32LE(length * 2, 40)
    for (let i = 0; i < length; i++) wav.writeInt16LE(6000 * Math.sin(i / 10), 44 + 2 * i)
    res.end(wav)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  for (const take of ['short', 'long']) {
    let sample
    const api = { savePublicFile(wav, ext) { assert.equal(ext, 'wav'); sample = wav; return { httpPath: '/static/uploads/sample.wav' } } }
    const { cli, result } = await generateAudio('seed-audio-1.5', 'voiceSample', api, 'http://127.0.0.1:' + server.address().port + '/' + take)
    assert.equal(result.success, true, result.message)
    assert.ok(cli.includes('scene=Text-to-Speech'))
    assert.deepEqual(result.urls, ['/static/uploads/sample.wav'])
    assert.equal(sample.readUInt16LE(22), 1)
    assert.equal(sample.readUInt32LE(sample.indexOf('data') + 4) / sample.readUInt32LE(28), 2)
    assert.equal(sample.subarray(-4800).every(byte => byte === 0), take === 'short')
  }
})

const voiceSchema = {
  enableSound: { originalField: 'enableSound' },
  modeType: { items: { mixed2video: [1, 20] }, mixed2videoConfig: { audioMax: 5, allowAudioOnly: true } },
  mediaConstraints: { audio: { duration: { min: 1, max: 15, action: 'block' }, totalDuration: { max: 15, action: 'block' } } },
}

test('Wan 本地四图一音频在模型查询失败或缺字段时仍按顺序连接画布节点', async t => {
  const { mkdtempSync, rmSync, writeFileSync } = require('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'libtv-wan-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  t.mock.method(globalThis, 'setTimeout', callback => queueMicrotask(callback))
  const files = ['1.png', '2.png', '3.png', '4.png', 'voice.wav'].map(name => join(dir, name))
  files.forEach(file => writeFileSync(file, file))
  const partial = { modeType: { items: { mixed2video: [1, 20] } } }
  const disabled = { modeType: { ...partial.modeType, mixed2videoConfig: { audioMax: 0 } } }
  const complete = { ...voiceSchema, duration: { originalField: 'duration', min: 2, max: 30 } }
  for (const [index, [modelKey, replies, expected, count = 1]] of [
    ['wanx3.0', [null, complete], true],
    ['wanx3.0', [null, null], true],
    ['wanx3.0-prime', [partial, partial], true],
    ['wanx3.0', [disabled], /未声明/],
    ['wanx3.0', [null, null], /5 条/, 6],
    ['other', [null, null], /查询.*失败/],
  ].entries()) {
    const calls = []
    const shared = load('shared', { child_process: { execFile(_, args, options, done) {
      assert.deepEqual(args, ['model', modelKey])
      assert.ok(replies.length)
      const properties = replies.shift()
      if (!properties) return done({ code: 1 }, '', 'fetch failed')
      done(null, JSON.stringify({ schema: { properties } }), '')
    } } })
    const action = load('actions', {
      'node:child_process': { execFile(_, args, options, done) { done(null, { stdout: '2.056' }) } },
      './shared': {
        ...shared, cliExists: () => true, resolveWorkDir: () => dir,
        resolveModelName: async () => ({ modelKey, modelName: modelKey === 'other' ? 'Other' : 'Wan 3.0' }),
        ensureProjectUuid: async () => ({ uuid: 'board-' + index }),
        runLibtv: async (_, args) => {
          calls.push(args)
          return { code: 0, stdout: JSON.stringify({ nodeKey: 'ref-' + calls.length }) }
        },
        runNodeWithReuse: async (_, args) => { calls.push(args); return { code: 0, stdout: '{"url":"mock.mp4"}' } },
      },
    })((_, fallback) => fallback).find(a => a.name === 'libtv_generate_video')
    const result = await action.run({ logger: { info() {} } }, {
      nodeName: 'clip', model: modelKey, prompt: '{{Mixed 1}} {{Mixed 5}}', modeType: 'mixed2video',
      duration: 10, resolution: '480', imageUrls: files.slice(0, 4), audioUrls: Array(count).fill(files[4]),
    })
    assert.equal(replies.length, 0)
    if (expected !== true) {
      assert.match(result.message, expected)
      assert.equal(result.task.status, 'not_submitted')
      assert.deepEqual(calls, [])
      continue
    }
    assert.ok(result.success, result.message)
    const cli = calls.pop()
    assert.deepEqual(calls.map(args => [args[0], args[3], args[5]]),
      files.map((file, i) => ['upload', file, i === 4 ? 'audio' : 'image']))
    assert.deepEqual(cli.flatMap((v, i) => v === '--left' ? [cli[i + 1]] : []), ['ref-1', 'ref-2', 'ref-3', 'ref-4', 'ref-5'])
    assert.ok(cli.includes('enableSound=on') && cli.includes('duration=10') && cli.includes('modeType=mixed2video'))
  }
})

test('自动新建画布和上传多种参考素材的名称均不超过 20 字符', async () => {
  const calls = []
  const shared = load('shared', {
    fs: { existsSync: () => false },
    child_process: { execFile(_, args, options, done) {
      calls.push(args)
      done(null, '{"uuid":"new"}', '')
    } },
  })
  const title = '一二三四五六七八九十一二三四五六七八九🌊集'
  await shared.ensureProjectUuid({ cliPath: 'mock', workDir: '.', name: title })
  assert.deepEqual(calls[0], ['project', 'create', title.slice(0, 19)])
  const result = await generate('mixed2video', 10, {}, 6,
    { nodeName: originalName, videoNodePrefix: '海上日出第-alice', videoUrls: ['clip.mp4'], audioUrls: ['voice.wav'] }, voiceSchema)
  assert.equal(result.result.success, true, result.result.message)
  assert.equal(result.result.task.nodeName, '海上日出第-alice-9248d762')
  const names = result.calls.filter(args => args[0] === 'upload').map(args => args[1])
  assert.equal(new Set(names).size, 12)
  for (const name of names) {
    assert.ok(name.length <= 20, name)
    assert.match(name, /(?:ref|aref|vref)-\d+-[a-f0-9]{8}$/)
  }
})

test('第 4 张图上传断线时只补传该图，保留五图三音色顺序且只生成一次', async t => {
  t.mock.method(globalThis, 'setTimeout', callback => queueMicrotask(callback))
  let attempts = 0
  const { result, calls } = await generate('mixed2video', 5, {}, 22,
    { audioUrls: ['a.wav', 'b.wav', 'c.wav'] }, voiceSchema, args => {
      if (args[0] === 'node') return { code: 1 }
      if (args[3] === '3.png' && ++attempts === 1) return { code: 1, stderr: 'fetch failed' }
      return { code: 0, stdout: JSON.stringify({ nodeKey: args[3] }) }
    })
  assert.equal(result.success, true, result.message)
  const uploads = calls.filter(args => args[0] === 'upload')
  const fourth = uploads.filter(args => args[3] === '3.png')
  assert.equal(uploads.length, 9)
  assert.equal(attempts, 2)
  assert.deepEqual(fourth[1], fourth[0])
  assert.deepEqual(calls[calls.indexOf(fourth[0]) + 1], ['node', fourth[0][1], '-p', 'mock'])
  assert.equal(calls.filter(args => args.includes('--run')).length, 1)
  const cli = calls.at(-1)
  assert.deepEqual(cli.flatMap((v, i) => v === '--left' ? [cli[i + 1]] : []),
    ['0.png', '1.png', '2.png', '3.png', '4.png', 'a.wav', 'b.wav', 'c.wav'])
})

test('参考上传丢失回包时复用已落盘节点，持续断线有上限，业务错误不重试', async t => {
  t.mock.method(globalThis, 'setTimeout', callback => queueMicrotask(callback))
  for (const [stderr, found, attempts] of [['fetch failed', true, 1], ['request fail', false, 3], ['格式错误', false, 1]]) {
    const { result, calls } = await generate('mixed2video', 1, {}, 6, {}, voiceSchema, args =>
      args[0] === 'upload' ? { code: 1, stderr } : found
        ? { code: 0, stdout: '{"nodeKey":"i-recovered","data":{"url":["ref.png"]}}' } : { code: 1 })
    assert.equal(calls.filter(args => args[0] === 'upload').length, attempts)
    assert.equal(result.success, found)
    if (found) assert.ok(calls.at(-1).includes('i-recovered'))
    else {
      assert.equal(result.task.status, 'not_submitted')
      assert.ok(result.message.includes(stderr))
      assert.ok(!calls.some(args => args.includes('--run')))
      if (attempts === 1) assert.equal(calls.length, 1)
    }
  }
})

test('全能参考按图片、视频、角色音色的顺序连接，保留提示词和开启原声', async () => {
  const prompt = '{{Mixed 3}} 是甲的音色，{{Mixed 4}} 是乙的音色'
  const { result, calls } = await generate(undefined, 1, {}, 6,
    { prompt, videoUrls: ['clip.mp4'], audioUrls: ['a.wav', 'b.mp3'] }, voiceSchema)
  assert.equal(result.success, true, result.message)
  const cli = calls.at(-1)
  const left = cli.flatMap((arg, i) => arg === '--left' ? [cli[i + 1]] : [])
  const uploads = left.map(name => calls.find(call => call[0] === 'upload' && call[1] === name))
  assert.deepEqual(uploads.map(call => call[3]), ['0.png', 'clip.mp4', 'a.wav', 'b.mp3'])
  assert.deepEqual(uploads.map(call => call[5]), ['image', 'video', 'audio', 'audio'])
  assert.equal(cli[cli.indexOf('--prompt') + 1], prompt)
  assert.ok(cli.includes('modeType=mixed2video') && cli.includes('enableSound=on'))
  const solo = await generate('mixed2video', 0, {}, 6, { audioUrls: ['a.wav'] }, voiceSchema)
  assert.equal(solo.result.success, true, solo.result.message)
})

test('不支持音频、关闭原声、错误模式、音频条数或时长超限时不运行生成命令', async () => {
  for (const [extra, schema, reason] of [
    [{}, {}, /未声明/],
    [{ enableSound: 'off' }, voiceSchema, /开启生成原声/],
    [{ modeType: 'frames2video' }, voiceSchema, /全能参考模式/],
    [{ audioUrls: Array(6).fill('a.wav') }, voiceSchema, /5 条/],
    [{ audioUrls: ['a.wav', 'long.mp3'] }, voiceSchema, /总时长/],
  ]) {
    const { result, calls } = await generate('mixed2video', 1, { frames2video: [1, 2] }, 6,
      { audioUrls: ['a.wav'], ...extra }, schema)
    assert.equal(result.success, false)
    assert.match(result.message, reason)
    assert.ok(calls.every(call => call[0] === 'upload'))
  }
})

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

function imageActions(workDir, upload) {
  return load('actions', { './shared': {
    ...load('shared'), cliExists: () => true, resolveWorkDir: () => workDir,
    resolveModelName: async () => ({ modelName: 'mock', modelKey: 'mock' }),
    fetchVideoParamSchema: async () => null,
    fetchParamSchema: async () => null, resolveQualitySetting: async () => null,
    ensureProjectUuid: async () => ({ uuid: 'mock' }),
    runLibtv: async (_, args) => args[0] === 'node' ? { code: 1 } : upload(args[3], args[5]),
    runNodeWithReuse: async () => ({ code: 0, stdout: '{"url":"mock.mp4"}' }),
  } })((_, fallback) => fallback)
}

test('图片压缩默认关闭，等于阈值、非图片和关闭时原样上传', async t => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'libtv-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const uploads = []
  const action = imageActions(dir, path => { uploads.push(path); return { code: 0 } }).find(a => a.name === 'libtv_upload')
  const upload = (config, filePath) => action.run({ config, logger: { info() {} } }, { nodeName: 'test', filePath })
  const defaults = JSON.parse(readFileSync(new URL('./libtv/info.json', import.meta.url))).config
  assert.equal(defaults.find(f => f.key === 'compressImages').value, false)
  assert.equal(Number(defaults.find(f => f.key === 'imageCompressionThresholdKB').value), 500)
  writeFileSync(join(dir, 'ref.PNG'), Buffer.alloc(500 * 1024))
  const enabled = { compressImages: 'true' }
  await upload(enabled, 'ref.PNG')
  await upload({ ...enabled, imageCompressionThresholdKB: '1' }, 'clip.mp4')
  await upload({ compressImages: 'false', imageCompressionThresholdKB: '1' }, 'ref.PNG')
  await upload({ imageCompressionThresholdKB: '1' }, 'ref.PNG')
  assert.deepEqual(uploads, ['ref.PNG', 'clip.mp4', 'ref.PNG', 'ref.PNG'])
})

test('手动上传、图生图和视频参考图超限转 WebP，保留每个像素的透明度，上传失败也清理副本', async t => {
  const { execFileSync, spawnSync } = await import('node:child_process')
  const { createServer } = await import('node:http')
  const { mkdtempSync, rmSync, writeFileSync, existsSync } = await import('node:fs')
  if (spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status !== 0) return t.skip('需要 FFmpeg')
  const dir = mkdtempSync(join(tmpdir(), 'libtv-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pixels = Buffer.from(Array.from({ length: 256 }, (_, a) => [150, 40, 20, a]).flat())
  const png = execFileSync('ffmpeg', ['-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', '16x16',
    '-i', 'pipe:0', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'], { input: pixels, windowsHide: true })
  const source = Buffer.concat([png, Buffer.alloc(1025 - png.length)])
  writeFileSync(join(dir, 'ref.png'), source)
  const server = createServer((_, res) => { res.setHeader('Content-Type', 'image/png'); res.end(source) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const uploads = []
  const actions = imageActions(dir, (path, type) => {
    uploads.push({ path, type, bytes: readFileSync(path) })
    return type ? { code: 0 } : { code: 1, stderr: 'mock upload error' }
  })
  const config = { compressImages: 'true', imageCompressionThresholdKB: '1' }
  const ctx = { config, logger: { info() {} } }
  const manual = await actions.find(a => a.name === 'libtv_upload').run(ctx, { nodeName: 'test', filePath: 'ref.png' })
  assert.equal(manual.message, 'mock upload error')
  const video = await actions.find(a => a.name === 'libtv_generate_video').run(ctx, {
    nodeName: 'test', prompt: 'test', model: 'mock', imageUrls: ['http://127.0.0.1:' + server.address().port + '/ref'],
  })
  assert.equal(video.success, true, video.message)
  const edit = await actions.find(a => a.name === 'libtv_edit_image').run(ctx, {
    nodeName: 'test', prompt: 'test', model: 'mock', imageUrls: ['ref.png'],
  })
  assert.equal(edit.success, true, edit.message)
  writeFileSync(join(dir, 'bad.png'), Buffer.alloc(500 * 1024 + 1))
  const invalid = await actions.find(a => a.name === 'libtv_upload').run(
    { ...ctx, config: { compressImages: true } }, { nodeName: 'test', filePath: 'bad.png' })
  assert.match(invalid.message, /图片压缩失败/)
  assert.deepEqual(uploads.map(u => u.type), [undefined, 'image', 'image'])
  for (const { path, bytes } of uploads) {
    assert.match(path, /\.webp$/)
    assert.equal(bytes.toString('ascii', 8, 12), 'WEBP')
    assert.ok(bytes.length < source.length)
    assert.equal(existsSync(path), false)
    const decoded = execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'],
      { input: bytes, windowsHide: true })
    assert.deepEqual(decoded.filter((_, i) => i % 4 === 3), pixels.filter((_, i) => i % 4 === 3))
  }
  assert.deepEqual(readFileSync(join(dir, 'ref.png')), source)
})

function canvasFixture(t) {
  const { mkdtempSync, rmSync, writeFileSync } = require('node:fs')
  const { createHash } = require('node:crypto')
  const dir = mkdtempSync(join(tmpdir(), 'libtv-canvas-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const images = new Map(), uploads = [], inputs = []
  const hash = (bytes, algo) => createHash(algo).update(bytes).digest('hex')
  const write = (content, name = 'picture.png') => {
    const path = join(dir, name)
    writeFileSync(path, content)
    return path
  }
  const generatedUrl = 'https://libtv-res.liblib.art/generated/' + hash('original', 'sha256') + '.png'
  const shared = {
    ...load('shared'), cliExists: () => true, resolveWorkDir: () => dir,
    resolveModelName: async () => ({ modelName: 'mock', modelKey: 'mock' }),
    fetchVideoParamSchema: async () => null, fetchParamSchema: async () => null, resolveQualitySetting: async () => null,
    ensureProjectUuid: async args => ({ uuid: args.projectUuid }),
    runLibtv: async (_, args) => {
      const board = args[args.indexOf('-p') + 1]
      if (args[0] === 'node') {
        const data = images.get(board + args[1])
        return data ? { code: 0, stdout: JSON.stringify(data) } : { code: 1 }
      }
      assert.equal(args[0], 'upload')
      const key = 'i-' + uploads.length
      uploads.push(key)
      const hashSha1 = hash(readFileSync(args[3]), 'sha1')
      await new Promise(resolve => setTimeout(resolve, 20))
      images.set(board + key, { nodeKey: key, nodeType: 'image', data: {
        name: args[1], url: ['https://example.org/' + key], resourceMeta: { items: [{ hashSha1 }] },
      } })
      return { code: 0, stdout: JSON.stringify({ nodeKey: key }) }
    },
    runNodeWithReuse: async (_, args) => {
      inputs.push(args.flatMap((a, i) => a === '--left' ? [args[i + 1]] : []))
      if (args[args.indexOf('-t') + 1] !== 'image') return { code: 0, stdout: '{"url":"mock.mp4"}' }
      const data = { nodeKey: 'i-generated', nodeType: 'image', data: { name: 'poster', url: [generatedUrl] } }
      images.set('Ai-generated', data)
      return { code: 0, stdout: JSON.stringify(data) }
    },
  }
  const actions = () => load('actions', { './shared': shared })((_, fallback) => fallback)
  const ctx = { config: {}, logger: { info() {} } }
  const run = async (command, args, list = actions()) => {
    const result = await list.find(a => a.name === command).run(ctx, { prompt: 'test', model: 'mock', ...args })
    assert.equal(result.success, true, result.message)
  }
  const list = actions()
  const video = (paths, board = 'A', instance = list) => run('libtv_generate_video',
    { projectUuid: board, nodeName: 'clip', imageUrls: paths }, instance)
  return { write, video, uploads, inputs, images, generatedUrl, actions, run }
}

test('单图生成结果通过 URL 或落盘副本复用同一节点，换图或多结果时回退上传', async t => {
  const q = canvasFixture(t)
  await q.run('libtv_generate_image', { projectUuid: 'A', nodeName: 'poster' })
  await q.video([q.generatedUrl])
  const path = q.write('original')
  await q.video([path])
  assert.deepEqual(q.inputs.slice(1), [['i-generated'], ['i-generated']])
  assert.equal(q.uploads.length, 0)
  q.images.get('Ai-generated').data.url.push('https://example.org/second.png')
  await q.video([path])
  assert.deepEqual(q.inputs.at(-1), ['i-0'])
})

test('并发复用一次上传，重载后校验画布、内容、过期节点及重复首尾帧', async t => {
  const q = canvasFixture(t)
  const file = q.write('one')
  await Promise.all([q.video([file]), q.video([q.write('one', 'copy.png')])])
  assert.deepEqual(q.uploads, ['i-0'])
  assert.deepEqual(q.inputs, [['i-0'], ['i-0']])
  await q.video([file], 'A', q.actions())
  assert.equal(q.uploads.length, 1)
  await q.video([file], 'B')
  assert.deepEqual(q.inputs.at(-1), ['i-1'])
  q.images.get('Ai-0').data.resourceMeta.items[0].hashSha1 = 'changed'
  await q.video([file])
  assert.deepEqual(q.inputs.at(-1), ['i-2'])
  q.images.delete('Ai-2')
  await q.video([file])
  assert.deepEqual(q.inputs.at(-1), ['i-3'])
  q.write('two')
  await q.video([file])
  assert.deepEqual(q.inputs.at(-1), ['i-4'])
  await q.video([file, file])
  assert.deepEqual(q.inputs.at(-1), ['i-4', 'i-5'])
})

test('视频回查只读取指定画布，区分运行中、无结果、完成和未找到', async () => {
  const id = '10000000-0000-4000-8000-000000000001'
  let name = '工作流生成视频-' + id
  const taskId = '20261229165403806955225'
  const calls = []
  const url = 'https://example.org/video.mp4'
  let data
  const action = load('actions', { './shared': {
    ...load('shared'), cliExists: () => true, resolveWorkDir: () => '.', readBoundProjectUuid: () => 'bound',
    runLibtv: async (_, args) => {
      calls.push(args)
      return { code: 0, stdout: JSON.stringify(data ? { name, nodeKey: 'v-abc', nodeType: 'video', data } : { count: 0 }) }
    },
  } })((_, fallback) => fallback).find(a => a.name === 'libtv_query_video')
  const query = (queryTask, projectUuid, videoNodePrefix) => action.run({ config: {} }, { queryTask, projectUuid, videoNodePrefix })
  assert.equal((await query(taskId)).success, false)
  assert.equal((await query('--run')).success, false)
  assert.equal((await query(id, '--run')).success, false)
  assert.equal((await query(id)).task.status, 'not_found')
  data = { taskInfo: { taskId, loading: true, progressPercent: 80 }, url: [url] }
  const running = await query(id, 'original')
  assert.equal(running.task.status, 'running')
  assert.deepEqual(running.urls, [])
  data = { taskInfo: { taskId, status: 2, loading: false, progressPercent: 100 }, url: [] }
  assert.equal((await query(id)).task.status, 'missing_result')
  data.url.push(url)
  const done = await query('v-abc')
  assert.equal(done.task.status, 'completed')
  assert.equal(done.task.taskId, taskId)
  assert.deepEqual(done.urls, [url])
  assert.deepEqual(calls, [['node', name, '-p', 'bound'], ['node', name, '-p', 'original'],
    ['node', name, '-p', 'bound'], ['node', 'v-abc', '-p', 'bound']])
  name = '海边 日出-alice-10000000'
  assert.equal((await query(id, 'original', '海边 日出-alice')).task.status, 'completed')
  assert.deepEqual(calls.at(-1), ['node', name, '-p', 'original'])
  assert.equal((await query(id, 'original', '海边 日出-bob')).success, false)
})

const originalName = '工作流生成视频-9248d762-42a8-4dca-a288-a6318ae5ba2a'
const taskId = '20261229174203532205225'
const resultUrl = 'https://example.org/video.mp4'
const videoNode = (info, urls = [resultUrl]) => ({
  nodeType: 'video', nodeKey: 'v-abc', name: originalName,
  data: { taskInfo: { taskId, ...info }, url: urls, poster: 'poster.jpg' },
})

// 只模拟 CLI 进程边界，覆盖真实同名处理、错误解析、回查参数和返回值。
async function interruptedVideo(t, first, replies, { timeout = 600_000, name = originalName, videoNodePrefix } = {}) {
  const calls = [], remembered = []
  const shared = load('shared', { child_process: { execFile(_, args, options, done) {
    calls.push(args)
    const reply = calls.length === 1 ? first : replies.shift()
    assert.ok(reply, '不应重复调用 CLI')
    done(reply.error || (reply.stderr ? { code: 1 } : null), JSON.stringify(reply.data ?? {}), reply.stderr || '')
  } } })
  const action = load('actions', { './shared': {
    ...shared, DEFAULT_RUN_TIMEOUT: timeout, cliExists: () => true, resolveWorkDir: () => '.',
    resolveModelName: async () => ({ modelName: 'mock', modelKey: 'mock' }), fetchVideoParamSchema: async () => null,
    ensureProjectUuid: async () => ({ uuid: 'board' }),
  }, './references': { rememberGenerated: async (...args) => remembered.push(args) } })((_, fallback) => fallback)
    .find(a => a.name === 'libtv_generate_video')
  const timer = t.mock.method(globalThis, 'setTimeout', callback => queueMicrotask(callback))
  try {
    const result = await action.run({ logger: { info() {} } }, { nodeName: name, videoNodePrefix, prompt: 'test' })
    const createdName = calls[0][calls[0].indexOf('create') + 1]
    assert.equal(calls.filter(args => args.includes('--run')).length, 1)
    assert.equal(calls.length, 1 + calls.slice(1).filter(args => args.length === 4 && args[0] === 'node'
      && [createdName, 'v-abc'].includes(args[1]) && args[2] === '-p' && args[3] === 'board').length)
    assert.equal(replies.length, 0)
    return { result, calls, remembered }
  } finally {
    timer.mock.restore()
  }
}

test('项目与账号前缀区分执行，断线按实际名称查回，短编号重名时不复用旧视频', async t => {
  const videoNodePrefix = '海边 日出-alice'
  for (const id of ['9248d762', '10000000']) {
    const name = videoNodePrefix + '-' + id
    const { calls, result } = await interruptedVideo(t, { stderr: 'socket hang up' },
      [{ data: { ...videoNode({ status: 2 }), name } }], { name: originalName.replace('9248d762', id), videoNodePrefix })
    assert.deepEqual(calls[0].slice(0, 3), ['node', 'create', name])
    assert.equal(result.task.nodeName, name)
    assert.equal(result.success, true)
  }
  const { result } = await interruptedVideo(t, { stderr: '节点已存在' }, [], { videoNodePrefix })
  assert.equal(result.task.status, 'not_submitted')
  assert.equal(result.success, false)
})

test('视频异常回查只读原节点，断线和写回延迟后取回视频并缓存引用', async t => {
  const { result, calls, remembered } = await interruptedVideo(t,
    { stderr: '[run] task=' + taskId + '\nnodesBatch 写回失败 [-1]: request fail' },
    [{ data: videoNode({ loading: true, progressPercent: 80 }) }, { stderr: 'socket hang up' },
      { data: videoNode({ status: 2 }, []) }, { data: videoNode({ loading: false, status: 2 }) }])
  assert.deepEqual(calls.slice(1).map(args => args[1]), [originalName, 'v-abc', 'v-abc', 'v-abc'])
  assert.equal(result.success, true)
  assert.equal(result.task.taskId, taskId)
  assert.equal(result.task.status, 'completed')
  assert.deepEqual(result.urls, [resultUrl])
  assert.equal(result.poster, 'poster.jpg')
  assert.equal(remembered.length, 1)
  assert.equal(remembered[0][4].nodeKey, 'v-abc')
})

test('视频异常回查支持 CLI 超时、无回包、无任务号及工作流节点同名，不删除重建', async t => {
  for (const first of [{ error: { killed: true } }, { data: {} }, { stderr: 'socket hang up' },
    { stderr: 'nodesBatch 写回失败 [-1]: request fail' }, { stderr: 'fetch failed' }, { stderr: '节点已存在' }]) {
    const { result } = await interruptedVideo(t, first, [{ data: videoNode({ status: 2 }) }])
    assert.equal(result.success, true)
    assert.equal(result.task.projectUuid, 'board')
    assert.equal(result.task.taskId, taskId)
    assert.deepEqual(result.urls, [resultUrl])
  }
})

test('视频异常回查拒绝串任务，保留原标识并提示手动回查', async t => {
  const { result, remembered } = await interruptedVideo(t, { stderr: '[run] task=' + taskId + '\nnodesBatch 写回失败' },
    [{ data: { count: 0 } }, { data: videoNode({ taskId: 'wrong' }) }, { data: videoNode({ taskId: 'wrong' }) }])
  assert.equal(result.success, false)
  assert.match(result.message, /nodesBatch 写回失败.*任务 ID.*回查/)
  assert.equal(result.task.taskId, taskId)
  assert.equal(result.task.projectUuid, 'board')
  assert.equal(result.task.nodeName, originalName)
  assert.equal(remembered.length, 0)
})

test('视频异常回查区分远端失败与等待超时，保留进度，明确参数错误不查询', async t => {
  const first = { stderr: 'request fail' }
  const failed = await interruptedVideo(t, first, [{ data: videoNode({ error: 'blocked' }) }])
  assert.equal(failed.result.success, false)
  assert.equal(failed.result.task.status, 'failed')
  const pending = await interruptedVideo(t, first, [{ data: videoNode({ loading: true, progressPercent: 60 }) }], { timeout: 100 })
  assert.equal(pending.result.success, false)
  assert.equal(pending.result.task.status, 'running')
  assert.equal(pending.result.task.progressPercent, 60)
  assert.match(pending.result.message, /回查/)
  assert.equal((await interruptedVideo(t, { stderr: 'invalid model' }, [])).result.message, 'invalid model')
  assert.equal((await interruptedVideo(t, first, [], { name: 'clip' })).result.success, false)
})
