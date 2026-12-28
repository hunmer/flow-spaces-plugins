const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js')
const { accessToken, resource } = require('./oauth')

async function authorizedFetch(url, init) {
  if (String(url) !== resource) throw new Error('Seko MCP 地址不匹配')
  const send = token => {
    const headers = new Headers(init.headers)
    headers.set('Authorization', 'Bearer ' + token)
    return fetch(url, { ...init, headers, redirect: 'error' })
  }
  const token = await accessToken()
  const response = await send(token)
  if (response.status !== 401) return response
  await response.body?.cancel()
  return send(await accessToken(token))
}

module.exports = async function withSeko(run) {
  const client = new Client({ name: 'flow-spaces-seko', version: '2.0.0' }, {
    capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
  })
  const transport = new StreamableHTTPClientTransport(new URL(resource), { fetch: authorizedFetch })
  try {
    await client.connect(transport)
    const tools = []
    let cursor
    do {
      const page = await client.listTools({ cursor })
      tools.push(...page.tools)
      cursor = page.nextCursor
    } while (cursor)
    return await run(tools,
      (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 1200000 }),
      uri => client.readResource({ uri }))
  } finally {
    await client.close()
  }
}
