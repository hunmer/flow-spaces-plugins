# LibTV 素材生成插件

通过本地 `libtv` CLI 操作 [LibTV](https://www.liblib.tv) 画布，生成 AI 素材（文本 / 图片 / 视频 / 音频）。

## 前置条件

1. 已安装 libtv CLI（默认路径 `~/.libtv/libtv`，可用 `cliPath` 配置覆盖）
2. 已登录：终端执行 `libtv login web`
3. 已把工作目录绑定到某张画布（`libtv_project_use`），或每次调用时通过 `projectUuid` 显式指定画布

## 积分说明

LibTV 生成按积分计费。本插件的默认参数始终选择**最低积分消耗**档：

| 动作 | 默认模型 | 默认参数 | 备注 |
| --- | --- | --- | --- |
| `libtv_generate_image` | `z-image`（Z-image Turbo，Turbo 快速档） | 分辨率 `1K`、比例 `1:1`、数量 `1` | 调高分辨率 / 数量会成倍增加积分消耗 |
| `libtv_generate_text` | `aurora-3-lite`（GVLM 3.1 Flash） | — | 文本生成为低消耗档 |
| `libtv_generate_video` | `star-video2.5-draft`（Seedance 2.5 样片模式） | `480p`、`4` 秒、无声、数量 `1` | 按秒计价；样片模式即低成本试片档，换其它模型时省钱默认值不再注入，仅透传显式参数 |
| `libtv_generate_audio` | `speech-2.8-turbo`（Minimax Speech 2.8 Turbo） | 数量 `1` | TTS 快速档；音乐/BGM 传 `mureka-8`（纯乐器可设 `instrumental=1`） |
| `libtv_generate_script` | `aurora-3-lite`（GVLM 3.1 Flash） | 数量 `1` | 分镜表生成为低消耗档；镜头数由 prompt 控制（越少越省） |
| `libtv_script_storyboard` | `seedream-5`（Seedream 5.0 Lite） | 分辨率 `1K`、比例 `1:1` | 逐镜张数计费；`z-image` 目前被 CLI 分镜校验拒绝（未知字段 `promptMagic`），故默认取 Lite 档 |

其余动作（状态检查、画布列表/绑定、模型检索、节点列表、文件上传）**不消耗积分**。

`model` 参数同时接受 `modelKey`（如 `z-image`）或 `modelName`（如 `Z-image Turbo`）；插件会在生成前用免费的 `model search` 把它解析为当前环境的 `modelName` 再传给 CLI（音频模型还会自动带上免费查询到的 catalog `scene`）。

## 动作一览

| 动作 | 作用 | 积分 |
| --- | --- | --- |
| `libtv_status` | CLI 版本、登录态、画布绑定 | 免费 |
| `libtv_project_list` | 列出账号下画布 | 免费 |
| `libtv_project_use` | 绑定工作目录到画布 UUID | 免费 |
| `libtv_project_unuse` | 解除插件工作目录的本地画布、工作区和分组绑定，保留云端内容 | 免费 |
| `libtv_model_search` | 按节点类型检索模型 | 免费 |
| `libtv_node_list` | 列出画布节点 | 免费 |
| `libtv_upload` | 上传本地文件为资源节点 | 免费 |
| `libtv_generate_image` | 建图片节点并生成（支持图生图 `refNodes`） | 消耗 |
| `libtv_generate_text` | 建文本节点并生成（支持视觉参考 `refNodes`） | 消耗 |
| `libtv_generate_video` | 建视频节点并生成（文生/图生/首尾帧等 `modeType` + `refNodes`） | 消耗 |
| `libtv_generate_audio` | 建音频节点并生成（TTS / 音乐，支持 `voiceCard`、`speed`、`instrumental`） | 消耗 |
| `libtv_generate_script` | 建脚本节点并生成分镜表（结构化镜头行，供后续分镜图/视频） | 消耗 |
| `libtv_script_storyboard` | 为已生成分镜行的脚本节点建分镜图组并逐张生成配图 | 消耗 |

## 回查视频任务

视频生成遇到写回失败、超时、断线或缺少结果时，插件只读回查原画布，确认完成后直接返回视频。运行中每 10 秒查询一次，最多额外等待 20 分钟。连续 3 次无法确认或到达时限时保留任务标识，可继续手动回查。工作流执行 ID 对应的同名视频节点不会被删除或重新触发。普通自定义节点名缺少任务 ID 和节点 ID 时无法安全恢复，请手动核对。重新执行生成工作流会分配新的执行 ID，可能重复扣费。

视频工作流填写 `queryTask` 即进入只读分支，可传原工作流执行 ID（执行记录的文件名去掉 .json）或 `v-` 开头的节点 ID。可用 `projectUuid` 指定原画布，省略时使用工作目录当前绑定。也可直接调用插件的 `libtv_query_video`。CLI 1.2.0 不能单独按数字 taskId 检索。

1.7.0 起，视频工作流可填写 `videoNodePrefix`，插件把默认节点名「工作流生成视频-执行 ID」改为「前缀-执行 ID 前 8 位」。前缀请控制在 11 个字符以内。按执行 ID 回查时须填写原前缀。前缀留空时沿用原命名。自定义节点名不受影响。1.7.1 起，自动创建的画布和参考素材名称限制在 20 字符以内。

查询成功仅表示已读到节点。检查 `task.status`，completed 可取 urls，running 表示仍在生成，missing_result 表示节点已结束但没有视频地址，unknown 表示无法确认。not_found 表示当前画布没有匹配节点。参考素材上传失败时生成节点返回 not_submitted。回查不会上传、生成或重试。

## 参考节点复用

参考素材上传遇到 `fetch failed` 或 `request fail` 时，先按本批次节点名查原画布。已上传成功则复用，否则只补传该素材，总共最多上传 3 次。视频任务返回 `not_submitted` 时可在分镜队列重试。生成命令本身不会因断线自动重发。

`libtv_generate_video` 的 `audioUrls` 接受音色参考 URL 或本地路径。使用全能参考模式并开启原声，`{{Mixed N}}` 从 1 开始依次对应图片、视频、音频和已有节点。插件根据模型声明校验音频条数和纯音频支持，有 ffprobe 时还会检查时长。

音频参考的模型参数查询失败或字段缺失时，先重查一次。仍无法获取时，Wan 3.0 和 Prime 按最多 5 条、单条 1–15 秒、合计不超过 15 秒校验。模型明确禁用时仍拦截。图片、音频均先复用或上传到 LibTV 画布，再通过 `--left` 连接节点。

生成视频或编辑图片时，优先按文件内容或 LibTV 生成地址查找同画布的参考节点。每次复用前会查询节点并核对类型与素材，匹配后直接连接，跳过压缩和上传。节点被删除、换图、跨画布或多结果无法定位单张时，仍按原流程上传。手动上传动作保留新建节点的行为。

工作目录下的 `.libtv/references/` 仅记录节点标识与摘要，可清理。并发任务中相同文件共用一次上传，同一任务重复使用的首尾帧各占一个节点。

## 配置

| 配置项 | 说明 | 默认 |
| --- | --- | --- |
| `cliPath` | libtv 可执行文件路径 | `~/.libtv/libtv` |
| `workDir` | 保存 `.libtv/project.json` 绑定的工作目录 | `~/.flow-spaces-libtv` |
| `compressImages` | 上传前压缩图片，需要支持 WebP 编码的 FFmpeg | 关闭 |
| `imageCompressionThresholdKB` | 原图超过此大小时触发压缩，1 KB = 1024 字节 | 500 |

开启后，手动上传的图片、图生图和视频生成的参考图超过阈值时，插件会生成临时 WebP（质量 85），保留原始尺寸和透明通道。上传后清理临时文件，原图不变。阈值只决定是否压缩，压缩后的文件仍可能超过阈值。

每个动作还支持临时入参 `workDir` / `projectUuid` 覆盖（`projectUuid` 通过 `-p` 直接生效，无需目录绑定）。

## 典型工作流

```
libtv_status
  → libtv_project_list            # 找目标画布 UUID
  → libtv_project_use(projectUuid)
  → libtv_upload(nodeName="参考图", filePath="/path/ref.png")   # 可选：图生图参考
  → libtv_generate_image(nodeName="主视觉", prompt="...", refNodes=["参考图"])
  → libtv_generate_text(nodeName="旁白", prompt="根据主视觉写一段旁白")
  → libtv_generate_audio(nodeName="配音", prompt="<旁白文案>")
  → libtv_generate_video(nodeName="分镜", prompt="...", refNodes=["主视觉"])   # 图生视频
```

分镜流水线（脚本 → 分镜表 → 逐张配图）：

```
libtv_generate_script(nodeName="脚本", prompt="...请只分 2 个镜头...")   # 镜头越少越省
  → libtv_script_storyboard(nodeName="脚本", quality="1K")              # 逐张生成配图
```

生成完成后可在浏览器打开画布查看：`https://www.liblib.tv/canvas?projectId=<画布UUID>`

## 本地测试

```bash
# 免费动作（不消耗积分）
pnpm --filter @flow-spaces/server dev:plugin -- \
  --plugin ../templates/plugins/libtv \
  --test packages/server/src/dev/plugin-tests/libtv-basic.test.ts

# 图片/文本生成（消耗积分，使用最低消耗默认配置）
pnpm --filter @flow-spaces/server dev:plugin -- \
  --plugin ../templates/plugins/libtv \
  --test packages/server/src/dev/plugin-tests/libtv-generate.test.ts

# 视频/音频生成（消耗积分，使用最低消耗默认配置）
pnpm --filter @flow-spaces/server dev:plugin -- \
  --plugin ../templates/plugins/libtv \
  --test packages/server/src/dev/plugin-tests/libtv-av-generate.test.ts

# 分镜脚本/分镜图（消耗积分，限定 2 镜头 + 最低消耗默认配置）
pnpm --filter @flow-spaces/server dev:plugin -- \
  --plugin ../templates/plugins/libtv \
  --test packages/server/src/dev/plugin-tests/libtv-script.test.ts
```
