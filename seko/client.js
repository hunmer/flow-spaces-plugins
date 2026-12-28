const { spawn } = require('node:child_process')
const { existsSync } = require('node:fs')
const { createInterface } = require('node:readline')
const bundled = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'

module.exports = async function withSeko(cli, run) {
  const child = spawn(cli || (existsSync(bundled) ? bundled : 'codex'), ['app-server'], {
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const lines = createInterface({ input: child.stdout })
  let id = 0
  let pending
  const fail = error => pending?.reject(error)
  child.on('error', fail)
  child.stdin.on('error', fail)
  child.on('exit', code => fail(new Error('Codex 已退出，请检查 CLI 版本和路径，退出码 ' + code)))
  function send(message) {
    child.stdin.write(JSON.stringify(message) + '\n')
  }
  lines.on('line', line => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (msg.method) {
      if (msg.id != null) send({ id: msg.id, error: { code: -32601, message: 'Interactive request unsupported' } })
      return
    }
    if (msg.id !== id || !pending) return
    if (msg.error) fail(new Error(msg.error.message))
    else pending.resolve(msg.result)
  })
  async function request(method, params) {
    const timer = setTimeout(() => fail(new Error(method + ' 超时')), method === 'mcpServer/tool/call' ? 1200000 : 60000)
    try {
      return await new Promise((resolve, reject) => {
        pending = { resolve, reject }
        send({ id: ++id, method, params })
      })
    } finally {
      clearTimeout(timer)
      pending = null
    }
  }
  try {
    await request('initialize', { clientInfo: { name: 'flow_spaces', version: '1.0.0' }, capabilities: { experimentalApi: true } })
    send({ method: 'initialized' })
    const { thread } = await request('thread/start', { ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only' })
    const threadId = thread.id
    const { data } = await request('mcpServerStatus/list', { threadId, serverName: 'seko' })
    const server = data.find(s => s.name === 'seko')
    if (!server || !Object.keys(server.tools).length) throw new Error(server?.toolsError || '请安装 seko@seko 并运行 codex mcp login seko')
    if (server.httpUrl !== 'https://seko.sensetime.com/seko-api/seko-agent-canvas/v1/mcp/seko') {
      throw new Error('请使用官方 Seko MCP 服务')
    }
    return await run(Object.values(server.tools), (tool, args) =>
      request('mcpServer/tool/call', { threadId, server: 'seko', tool, arguments: args }),
      uri => request('mcpServer/resource/read', { threadId, server: 'seko', uri }))
  } finally {
    lines.close()
    child.stdin.end()
    child.kill()
  }
}
