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

async function generate(modeType, count, modes, duration = 6, extra = {}, schema = {}) {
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
    runLibtv: async (_, args) => { calls.push(args); return { code: 0 } },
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
