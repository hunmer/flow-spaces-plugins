const { createHash } = require('node:crypto')
const { createReadStream } = require('node:fs')
const { mkdir, readFile, writeFile } = require('node:fs/promises')
const { resolve } = require('node:path')

const pending = new Map()
const digest = value => createHash('sha256').update(value).digest('hex')

// 生成结果的 CDN 文件名是内容摘要。其他来源的同名文件必须按实际字节匹配。
function generatedHash(url) {
  return /^https:\/\/libtv-res\.liblib\.art\/[^?#]*\/([a-f0-9]{64})\.[a-z0-9]+(?:[?#]|$)/i.exec(url)?.[1]?.toLowerCase()
}

async function fileHashes(path) {
  const sha256 = createHash('sha256')
  const sha1 = createHash('sha1')
  let size = 0
  for await (const chunk of createReadStream(path)) {
    size += chunk.length
    sha256.update(chunk)
    sha1.update(chunk)
  }
  return { size, hash: sha256.digest('hex'), sha1: sha1.digest('hex') }
}

// 每个文件单独记录，避免同时生成多个片段时读改写同一份索引。只保存节点标识和摘要。
function entry(env, project, type, key) {
  return resolve(env.workDir, '.libtv', 'references', digest(JSON.stringify([project, type, key])) + '.json')
}

async function remember(env, project, type, key, record) {
  try {
    await mkdir(resolve(env.workDir, '.libtv', 'references'), { recursive: true })
    await writeFile(entry(env, project, type, key), JSON.stringify(record))
  } catch {
    // 只读工作目录也应正常生成。
  }
}

async function rememberGenerated(env, project, type, name, parsed, urls) {
  const unique = [...new Set(urls)]
  // --left 只能指向整个节点，不能把多图节点当作其中某一张。
  if (unique.length !== 1 || typeof unique[0] !== 'string' || !/^https?:\/\//i.test(unique[0])) return
  const url = unique[0]
  const record = { node: parsed?.nodeKey || name, urlHash: digest(url) }
  await remember(env, project, type, 'url:' + record.urlHash, record)
  const hash = generatedHash(url)
  if (hash) await remember(env, project, type, hash, record)
}

async function lookup(env, project, type, key, target, query) {
  try {
    const { node, urlHash, sha1 } = JSON.parse(await readFile(entry(env, project, type, key), 'utf8'))
    if (!node || node === target) return
    const result = await query(node)
    const data = result?.data
    if (!data || (result.nodeType || data.type) !== type || data.name === target || result.name === target) return
    const urls = Array.isArray(data.url) ? data.url : [data.url]
    if (urls.length !== 1 || !urls[0]) return
    const match = urlHash ? digest(urls[0]) === urlHash : sha1 && data.resourceMeta?.items?.[0]?.hashSha1 === sha1
    if (match) return result.nodeKey || node
  } catch {
    // 索引缺失、节点删除、账号或分组改变时走上传。
  }
}

async function reference({ env, project, type, target, path, refs, seen, query, upload }) {
  let file
  try { file = await fileHashes(resolve(env.workDir, path)) } catch { return (await upload()).node }
  const compress = type === 'image' && env.imageThresholdBytes > 0 && file.size > env.imageThresholdBytes
  const content = compress ? 'webp:' + file.hash : file.hash
  const key = entry(env, project, type, content)
  // 一次生成重复使用同一张图时，仍需多个节点维持首尾帧和 Mixed 编号。
  if (seen.has(key)) return (await upload()).node
  seen.add(key)
  const resolveNode = async () => {
    const original = await lookup(env, project, type, file.hash, target, query)
    if (original) return original
    if (compress) {
      const compressed = await lookup(env, project, type, content, target, query)
      if (compressed) return compressed
    }
    const result = await upload()
    const record = { node: result.node, sha1: result.compressedSha1 || file.sha1 }
    await remember(env, project, type, content, record)
    return result.node
  }
  let task = pending.get(key)
  if (!task) {
    task = resolveNode().finally(() => pending.delete(key))
    pending.set(key, task)
  }
  const node = await task
  return refs.includes(node) ? (await upload()).node : node
}

module.exports = { fileHashes, rememberGenerated, reference, lookup, digest }
