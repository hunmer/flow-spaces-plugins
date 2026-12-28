import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import os from 'node:os'
import child from 'node:child_process'

const require = createRequire(import.meta.url)

test('独立授权校验 state，MCP 遇到 401 刷新令牌后只重试一次', async t => {
  const dir = await mkdtemp(join(os.tmpdir(), 'seko-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  t.mock.method(os, 'homedir', () => dir)
  let opened
  const browser = new Promise(resolve => { opened = resolve })
  t.mock.method(child, 'execFile', (program, args) => opened(new URL(args.at(-1))))
  const { signIn, resource } = require('./seko/oauth')
  const withSeko = require('./seko/client')
  const network = globalThis.fetch
  const grants = []
  const revoked = []
  const view = require('./seko/view')
  assert.deepEqual(await view.actions.status(), { loggedIn: false })
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url).endsWith('/oauth2/revoke')) {
      revoked.push(init.body.get('token_type_hint'))
      return new Response(null, { status: 200 })
    }
    if (String(url).endsWith('/oauth2/token')) {
      grants.push(init.body.get('grant_type'))
      assert.equal(init.body.get('resource'), resource)
      if (grants.length === 2) assert.equal(init.body.get('refresh_token'), 'refresh')
      return Response.json({ access_token: 'access' + grants.length, refresh_token: 'refresh', expires_in: 3600 })
    }
    assert.equal(String(url), resource)
    const bearer = init.headers.get('authorization')
    if (bearer === 'Bearer access1') return new Response(null, { status: 401 })
    assert.equal(bearer, 'Bearer access' + grants.length)
    if (init.method === 'GET') return new Response(null, { status: 405 })
    const { method, id, params } = JSON.parse(init.body)
    if (params?.name === 'doctor') return Response.json({
      jsonrpc: '2.0', id,
      result: { content: [], structuredContent: { connected: true, user_id: 'user' + grants.length, private: 'hidden' } },
    })
    if (method === 'notifications/initialized') return new Response(null, { status: 202 })
    const results = {
      initialize: { protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'seko', version: '1' } },
      'tools/list': { tools: [{ name: 'list_canvases', inputSchema: { type: 'object' } }] },
      'tools/call': { content: [], structuredContent: { canvases: [] } },
      'resources/read': { contents: [{ uri: 'ui://seko/test', text: 'html' }] },
    }
    return Response.json({ jsonrpc: '2.0', id, result: results[method] })
  })
  const pending = signIn()
  const { searchParams } = await browser
  assert.equal(searchParams.get('code_challenge_method'), 'S256')
  const callback = new URL(searchParams.get('redirect_uri'))
  callback.searchParams.set('code', 'test')
  assert.equal((await network(callback)).status, 400)
  callback.searchParams.set('state', searchParams.get('state'))
  assert.equal((await network(callback)).status, 200)
  await pending
  if (process.platform !== 'win32') assert.equal((await stat(join(dir, '.flow-spaces-seko/oauth.json'))).mode & 0o777, 0o600)
  await withSeko(async (tools, call, read) => {
    assert.equal(tools[0].name, 'list_canvases')
    assert.deepEqual((await call('list_canvases', {})).structuredContent.canvases, [])
    assert.equal((await read('ui://seko/test')).contents[0].text, 'html')
  })
  assert.deepEqual(grants, ['authorization_code', 'refresh_token'])
  assert.deepEqual(await view.actions.status(), { loggedIn: true, userId: 'user2' })
  const secondBrowser = new Promise(resolve => { opened = resolve })
  const switching = view.actions.switchAccount()
  const next = (await secondBrowser).searchParams
  assert.equal(next.get('prompt'), 'select_account')
  const redirect = new URL(next.get('redirect_uri'))
  redirect.searchParams.set('code', 'second')
  redirect.searchParams.set('state', next.get('state'))
  assert.equal((await network(redirect)).status, 200)
  assert.deepEqual(await switching, { loggedIn: true, userId: 'user3' })
  assert.deepEqual(await view.actions.logout(), { loggedIn: false, revokeFailed: false })
  assert.deepEqual(revoked.sort(), ['access_token', 'refresh_token'])
  assert.deepEqual(await view.actions.status(), { loggedIn: false })
})
