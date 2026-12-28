const { createServer } = require('node:http')
const { createHash, randomBytes } = require('node:crypto')
const { execFile } = require('node:child_process')
const fs = require('node:fs/promises')
const { homedir } = require('node:os')
const { join } = require('node:path')

const resource = 'https://seko.sensetime.com/seko-api/seko-agent-canvas/v1/mcp/seko'
const issuer = 'https://seko.sensetime.com/seko-api/auth'
// Public PKCE client ID published in Seko's .mcp.json. No client secret.
const client_id = 'seko-codex-plugin'
const directory = join(homedir(), '.flow-spaces-seko')
const file = join(directory, 'oauth.json')
const random = () => randomBytes(32).toString('base64url')
const loginHint = '请在 Seko 插件界面中登录授权'

async function load() {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function exchange(params) {
  const response = await fetch(issuer + '/oauth2/token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
    body: new URLSearchParams({ client_id, resource, ...params }),
  })
  if (!response.ok) throw new Error('Seko 授权失败（HTTP ' + response.status + '），' + loginHint)
  const result = await response.json()
  if (!result.access_token) throw new Error('未收到 Seko 访问令牌')
  const tokens = {
    access_token: result.access_token,
    refresh_token: result.refresh_token || params.refresh_token,
    expires_at: result.expires_in ? Date.now() + Number(result.expires_in) * 1000 : null,
  }
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  const temp = file + '.' + random()
  await fs.writeFile(temp, JSON.stringify(tokens), { mode: 0o600, flag: 'wx' })
  await fs.rename(temp, file)
  return tokens.access_token
}

function authorize(switchAccount) {
  const verifier = random()
  const state = random()
  const path = '/callback/' + random().slice(0, 12)
  return new Promise((resolve, reject) => {
    const server = createServer()
    const timer = setTimeout(() => finish(new Error('Seko 授权超时')), 300000)
    function finish(error) {
      clearTimeout(timer)
      server.close()
      if (error) reject(error)
      else resolve()
    }
    server.once('error', finish)
    server.listen(0, '127.0.0.1', () => {
      const redirect_uri = 'http://127.0.0.1:' + server.address().port + path
      let claimed = false
      server.on('request', async (req, res) => {
        const url = new URL(req.url, redirect_uri)
        const query = url.searchParams
        if (claimed || req.method !== 'GET' || url.pathname !== path || query.get('state') !== state ||
            (query.has('iss') && query.get('iss') !== issuer)) {
          res.writeHead(400).end()
          return
        }
        claimed = true
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.setHeader('Cache-Control', 'no-store')
        try {
          const code = query.get('code')
          if (!code) throw new Error('Seko 授权已取消或被拒绝')
          if (refresh) await refresh.catch(() => {})
          await exchange({ grant_type: 'authorization_code', redirect_uri, code, code_verifier: verifier })
          res.end('Seko 授权成功，请返回 Flow Spaces。')
          finish()
        } catch (error) {
          res.statusCode = 400
          res.end('授权失败，请返回 Flow Spaces 重新授权。')
          finish(error)
        }
      })
      const params = new URLSearchParams({
        response_type: 'code', client_id, state, redirect_uri, resource,
        ...(switchAccount ? { prompt: 'select_account' } : {}),
        code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      })
      const url = issuer + '/oauth2/authorize?' + params
      const [program, ...args] = process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler']
        : [process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open']
      execFile(program, [...args, url], error => {
        if (error && !claimed) finish(new Error('无法打开默认浏览器，请在本机桌面运行授权节点'))
      })
    })
  })
}

let login
let refresh
let signingOut = false
async function signIn(switchAccount = false) {
  if (signingOut) throw new Error('正在退出登录')
  if (!login) login = authorize(switchAccount).finally(() => { login = null })
  return login
}

async function accessToken(rejected) {
  const tokens = await load()
  if (!tokens || signingOut) throw new Error(loginHint)
  if (tokens.access_token !== rejected && (!tokens.expires_at || tokens.expires_at > Date.now() + 60000)) {
    return tokens.access_token
  }
  if (login) throw new Error('正在授权，请稍后重试')
  if (!tokens.refresh_token) throw new Error(loginHint)
  if (!refresh) {
    refresh = exchange({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token })
      .finally(() => { refresh = null })
  }
  return refresh
}

async function signOut() {
  if (login || signingOut) throw new Error('正在处理账户操作，请稍后重试')
  signingOut = true
  try {
    if (refresh) await refresh.catch(() => {})
    const tokens = await load()
    await fs.rm(file, { force: true })
    const results = await Promise.allSettled(['refresh_token', 'access_token'].filter(key => tokens?.[key]).map(key =>
      fetch(issuer + '/oauth2/revoke', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        body: new URLSearchParams({ client_id, token: tokens[key], token_type_hint: key }),
      })))
    return { loggedIn: false, revokeFailed: results.some(r => r.status === 'rejected' || !r.value.ok) }
  } finally {
    signingOut = false
  }
}

module.exports = { signIn, signOut, accessToken, resource, hasCredentials: async () => Boolean((await load())?.access_token) }
