# flow-spaces-plugins

[Flow Spaces](https://github.com/hunmer/flow_spaces) 工作流插件模板仓库（Agent Store 内容源）。

每个子目录是一个插件模板（`plugin.json` / `manifest.json` 描述），目录结构对齐运行时插件。

## 构建

```bash
node generate-index.mjs   # 或 pnpm build
```

生成 `index.json` / `index_zh.json` / `index_en.json`（含 md5 与 files 文件清单，前端按清单逐文件安装）。

## 新增插件模板

1. 在仓库根新建目录（含 manifest 与源码，结构对齐运行时插件 `flow-spaces-data/plugins/<id>`）
2. 本地如需依赖，装在 `node_modules/`（已被 .gitignore 忽略）
3. 跑 `node generate-index.mjs` 重新生成索引并提交
