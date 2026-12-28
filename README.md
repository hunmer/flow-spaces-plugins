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

## 工作流插件自定义界面

服务端插件在 `info.json` 设置 `hasWorkflow: true` 和 `hasView: true`，启用后可从工作流插件卡片的「插件界面」打开。示例见 `seko/view.js` 和 `seko/view.html`。

```js
exports.activate = context => {
  context.registerView({
    html: '<button onclick="flowPlugin.call(\'status\').then(value => this.textContent = value)">查看状态</button>',
    actions: {
      async status() { return '已连接' },
    },
  })
}
```

- `html` 是运行在沙箱 iframe 中的 HTML 片段，使用内联脚本和样式。页面没有宿主登录凭据或直接网络访问权限。
- 页面调用 `await window.flowPlugin.call(action, params)`，宿主只转发给当前插件注册的同名方法。操作名用字母开头，可包含数字、下划线和短横线。
- 参数和返回值均须可用 JSON 表达。服务端方法应校验输入，只返回可展示的数据。抛出的错误会返回页面，请勿在错误中包含凭据。
