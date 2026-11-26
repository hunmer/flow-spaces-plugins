#!/usr/bin/env node
// flow-spaces-plugins — 商店索引生成
// 遍历仓库根下每个插件目录（排除 .git / node_modules），读取 manifest 合并 plugins.json 远端条目，
// 生成 index.json / index_zh.json / index_en.json（含 md5 / files 清单，前端按清单逐文件安装）。
import { readdirSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const repoDir = fileURLToPath(new URL('.', import.meta.url));

function folderMD5(dir) {
  const hashes = [];
  function walk(d) {
    for (const file of readdirSync(d)) {
      if (file === 'node_modules' || file === '.git') continue;
      const fullPath = join(d, file);
      const stat = statSync(fullPath);
      if (stat.isDirectory()) walk(fullPath);
      else hashes.push(createHash('md5').update(readFileSync(fullPath)).digest('hex'));
    }
  }
  walk(dir);
  return createHash('md5').update(hashes.sort().join('')).digest('hex');
}

function fileMD5(filePath) {
  return createHash('md5').update(readFileSync(filePath)).digest('hex');
}

function fileMtime(filePath) {
  return statSync(filePath).mtime.toISOString();
}

function getLatestMtime(dir) {
  let latest = 0;
  function walk(d) {
    for (const file of readdirSync(d)) {
      if (file === 'node_modules' || file === '.git') continue;
      const fullPath = join(d, file);
      const stat = statSync(fullPath);
      if (stat.isDirectory()) walk(fullPath);
      else if (stat.mtimeMs > latest) latest = stat.mtimeMs;
    }
  }
  walk(dir);
  return latest > 0 ? new Date(latest).toISOString() : undefined;
}

// 枚举插件目录下实际存在的文件（相对路径，POSIX 分隔符，排除 node_modules/.git）。
function listDirFiles(dir) {
  const out = [];
  function walk(d, rel) {
    for (const file of readdirSync(d)) {
      if (file === 'node_modules' || file === '.git') continue;
      const fullPath = join(d, file);
      const relPath = rel ? `${rel}/${file}` : file;
      const stat = statSync(fullPath);
      if (stat.isDirectory()) walk(fullPath, relPath);
      else out.push(relPath);
    }
  }
  walk(dir, '');
  return out;
}

function loadExistingIndex(indexPath) {
  if (!existsSync(indexPath)) return new Map();
  try {
    const items = JSON.parse(readFileSync(indexPath, 'utf-8'));
    return new Map((Array.isArray(items) ? items : []).map(item => [item.id, item]));
  } catch {
    return new Map();
  }
}

// ---- main ----
const SKIP = new Set(['.git']);
const locales = ['zh', 'en'];
const remoteIndexPath = join(repoDir, 'plugins.json');
const remoteItems = existsSync(remoteIndexPath)
  ? JSON.parse(readFileSync(remoteIndexPath, 'utf-8'))
  : [];
const remoteByDir = new Map(
  (Array.isArray(remoteItems) ? remoteItems : [])
    .filter(item => item && typeof item === 'object')
    .map(item => {
      const manifestPath = typeof item.manifestUrl === 'string' ? item.manifestUrl.split('/')[0] : '';
      const downloadPath = typeof item.downloadUrl === 'string' ? item.downloadUrl.replace(/\.zip$/i, '') : '';
      return [manifestPath || downloadPath || item.id, item];
    }),
);
const existing = loadExistingIndex(join(repoDir, 'index.json'));
const indexes = new Map([['default', []], ...locales.map(locale => [locale, []])]);
const pickLocalized = (data, field, locale) => data[`${field}_${locale}`] ?? data[field];
const buildItem = (entryName, data, locale) => {
  const id = data.id || entryName;
  return {
    id,
    name: locale ? pickLocalized(data, 'name', locale) || id : data.name || id,
    version: data.version || '0.0.0',
    description: locale ? pickLocalized(data, 'description', locale) || '' : data.description || '',
    author: data.author || { name: 'Unknown' },
    tags: locale && Array.isArray(data[`tags_${locale}`])
      ? data[`tags_${locale}`]
      : Array.isArray(data.tags) ? data.tags : [],
    type: data.type,
    hasView: Boolean(data.hasView),
    hasWorkflow: Boolean(data.hasWorkflow || data.workflowNodes || data.entries?.workflow),
    path: entryName,
    iconUrl: data.iconUrl || data.iconPath || (data.icon ? `plugins/${entryName}/${data.icon}` : undefined),
  };
};

for (const entry of readdirSync(repoDir, { withFileTypes: true })) {
  if (!entry.isDirectory() || SKIP.has(entry.name)) continue;
  const pluginDir = join(repoDir, entry.name);
  const manifestFile = ['plugin.json', 'manifest.json', 'info.json', 'web-plugin.json', 'package.json']
    .find(filename => existsSync(join(pluginDir, filename)));
  const localManifest = manifestFile ? JSON.parse(readFileSync(join(pluginDir, manifestFile), 'utf-8')) : {};
  const remoteManifest = remoteByDir.get(entry.name) || {};
  const data = { ...remoteManifest, ...localManifest };
  const md5 = folderMD5(pluginDir);
  const files = listDirFiles(pluginDir);
  const defaultItem = buildItem(entry.name, data);
  const prev = existing.get(defaultItem.id);
  const updatedAt = (!prev || prev.md5 !== md5) ? getLatestMtime(pluginDir) : prev.updatedAt;
  indexes.get('default').push({ ...defaultItem, md5, updatedAt, files });
  for (const locale of locales) indexes.get(locale).push({ ...buildItem(entry.name, data, locale), md5, updatedAt, files });
}

writeFileSync(join(repoDir, 'index.json'), JSON.stringify(indexes.get('default'), null, 2), 'utf-8');
for (const locale of locales) {
  writeFileSync(join(repoDir, `index_${locale}.json`), JSON.stringify(indexes.get(locale), null, 2), 'utf-8');
}
console.log(`[plugins] ${indexes.get('default').length} plugins`);
