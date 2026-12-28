const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { hasCredentials, signIn, signOut } = require('./oauth')
const withSeko = require('./client')

async function status() {
  if (!await hasCredentials()) return { loggedIn: false }
  return withSeko(async (_, call) => {
    const result = await call('doctor', {})
    if (result.isError || !result.structuredContent) throw new Error('无法验证 Seko 登录状态')
    const { connected, user_id } = result.structuredContent
    return { loggedIn: Boolean(connected), userId: connected ? String(user_id ?? '') : '' }
  })
}

module.exports = {
  html: readFileSync(join(__dirname, 'view.html'), 'utf8'),
  actions: {
    status,
    async login() { await signIn(); return status() },
    async switchAccount() { await signIn(true); return status() },
    logout: signOut,
  },
}
