import test from 'node:test'
import assert from 'node:assert/strict'
import actions from './imgapi/actions.js'

const [generate, resume] = actions
const ctx = { logger: { info() {} } }
const prompt = 'test'
const image = 'https://example.org/result.gif'

test('ImgAPI workflow', async t => {
  const original = process.env.IMGAPI_CARD_KEY
  process.env.IMGAPI_CARD_KEY = '0'.repeat(16)
  t.after(() => {
    if (original === undefined) delete process.env.IMGAPI_CARD_KEY
    else process.env.IMGAPI_CARD_KEY = original
  })
  const calls = []
  let reply = { status: 'succeeded', image }
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    calls.push({ url, body: JSON.parse(request.body) })
    if (reply instanceof Error) throw reply
    return Response.json({ code: 200, data: reply })
  })

  const models = generate.properties.find(p => p.key === 'model').options
  assert.equal(new Set(models.map(m => m.value)).size, 13)
  for (const { value: model } of models) {
    const result = await generate.run(ctx, { prompt, model })
    assert.equal(result.image, image)
    assert.deepEqual(result.images, [image])
    assert.equal(calls.at(-1).body.model, model)
  }
  assert.equal(calls.length, 13)
  assert.equal(calls[0].body.quality, 'high')
  await generate.run(ctx, { prompt, model: 'seedream-5.5', resolution: '1.5K',
    background: 'transparent', urls: image + '\n' + image })
  const { background, output_format, n, urls } = calls.at(-1).body
  assert.deepEqual([background, output_format, n, urls], ['transparent', 'png', 1, [image, image]])
  await assert.rejects(generate.run(ctx, { prompt, resolution: '4K' }), /1K/)
  await assert.rejects(generate.run(ctx, { prompt, urls: 'http://example.org/a' }), /HTTPS/)
  await assert.rejects(generate.run(ctx, { prompt, requireReference: true, urls: [] }), /参考图/)
  await assert.rejects(resume.run(ctx, {}), /ID/)
  assert.equal(calls.length, 14)

  const configKey = 'a'.repeat(16)
  const configured = { ...ctx, config: { IMGAPI_CARD_KEY: '  ' + configKey + '  ' } }
  assert.equal(calls[0].body.key, process.env.IMGAPI_CARD_KEY)
  reply = { status: 'submitted', id: 'task1' }
  const task = await generate.run(configured, { prompt, mode: 'submit' })
  assert.equal(calls.at(-1).body.key, configKey)
  assert.equal(task.taskId, 'task1')
  assert.match(calls.at(-1).url, /draw\/Async$/)
  reply = { status: 'succeeded', image }
  assert.equal((await resume.run(configured, task)).image, image)
  assert.equal(calls.at(-1).body.key, configKey)
  assert.match(calls.at(-1).url, /gptimage2\/query$/)
  assert.equal(calls.at(-1).body.id, 'task1')
  reply = new Error('disconnect')
  await assert.rejects(generate.run(ctx, { prompt }), /禁止自动重新提交/)
  assert.equal(calls.length, 17)

  reply = { status: 'succeeded', image }
  await generate.run({ ...ctx, config: { IMGAPI_CARD_KEY: '   ' } }, { prompt })
  assert.equal(calls.at(-1).body.key, process.env.IMGAPI_CARD_KEY)
  await assert.rejects(generate.run({ ...ctx, config: { IMGAPI_CARD_KEY: 'bad' } }, { prompt }), /IMGAPI_CARD_KEY/)
  assert.equal(calls.length, 18)

  delete process.env.IMGAPI_CARD_KEY
  await assert.rejects(generate.run(ctx, { prompt }), /IMGAPI_CARD_KEY/)
  reply = new Error('failed with ' + configKey)
  await assert.rejects(generate.run(configured, { prompt }), error =>
    error.message.includes('[redacted]') && !error.message.includes(configKey))
  assert.equal(calls.at(-1).body.key, configKey)
})

test('imgapi_query only queries once, including missing tasks with transient codes', async t => {
  const query = actions.find(action => action.name === 'imgapi_query')
  const config = { IMGAPI_CARD_KEY: 'a'.repeat(16) }
  const run = () => query.run({ config }, { taskId: 'remote-1' })
  const calls = []
  let response = { code: 500, msg: '任务不存在' }
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.match(url, /gptimage2\/query$/)
    assert.equal(request.method, 'POST')
    assert.deepEqual(JSON.parse(request.body), { key: config.IMGAPI_CARD_KEY, id: 'remote-1' })
    calls.push(url)
    return Response.json(response)
  })
  await assert.rejects(run, /任务不存在/)
  response = { code: 200, data: { status: 'processing' } }
  assert.equal((await run()).status, 'processing')
  response.data = { status: 'succeeded', image }
  assert.equal((await run()).image, image)
  assert.equal(calls.length, 3)
})
