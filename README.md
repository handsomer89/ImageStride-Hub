# ImageStride Hub

[ImageStride](https://github.com/handsomer89/ImageStride) 的公开资源目录。从桌面版 1.0.0 打开下列入口，搜索、查看示例并下载。下载后的预设和工作流归入本地列表，可离线选择、收藏、删除。运行特定效果仍需本机有对应模型。

| 资源 | 软件入口 | 试用口令 | 索引 |
| --- | --- | --- | --- |
| 修图预设 | 左侧预设 → 导入 | `IS2.P.group-portrait.1` | [预设目录](presets/index.json) |
| AI 工作流 | AI 生成 → 导入 | `IS2.W.studio.1` | [工作流目录](workflows/index.json) |
| 模型 | 设置 → 模型与算法 → 模型共享库 | `IS2.M.biref.1` | [模型目录](models/index.json) |

预设面板可直接按 Ctrl+V 预览口令。所有口令只定位到条目及其版本，浏览时默认显示最新版本。旧版本可用原口令打开。下载不会自动应用预设，也不会触发生成。模型目录仅指向桌面客户端已支持的模型名称，下载地址、文件校验值和依赖均由本机软件决定。

## 来源和排行榜

1.0.0 依次读取 `pages/presets/index.isidx` 或 `pages/workflows/index.isidx` 及所需的后续页。每页最多 24 项。按分类、关键词或口令检索时按需读取独立的压缩文字表。对照图从 `previews/<SHA-256>.webp` 分别读取，相同样片、相同处理结果只存一份传输文件。桌面端已附带或缓存了相同内容时，可直接复用。只有下载时才读取配方。

预设与工作流默认使用 Cloudflare，可在导入窗口切换为 GitHub。两个官方源共用同一版口令。选用 GitHub 只读取文件，不访问 Cloudflare，也不显示或上报统计。Cloudflare 提供[预设](https://imagestride-hub.2018204871.workers.dev/presets/index.json)与[工作流](https://imagestride-hub.2018204871.workers.dev/workflows/index.json)的静态镜像。在「设置 → 共享库」中还可添加 GitHub、Gitee 或自有 HTTPS 静态目录。保持目录结构和摘要一致。恢复默认源只切换浏览来源。自定义口令会带有来源标识，接收方需要先添加相同来源。

搜索支持空格、逗号、顿号和 # 分隔多个关键词，也可同时选中多个标签。使用 Cloudflare 时，只有成功导入才计下载。同一安装对同一版本计一次，点赞可取消，评分可修改或撤销。Cloudflare 为每个资源类别预先维护下载、点赞和评分索引。排行按目录版本和游标读取，每次最多 24 项。

启用社区统计后，客户端按来源与统计服务地址生成随机安装标识。浏览时查询当前一组条目的编号，筛选后查看排行会发送匹配条目的目录位置。服务可据此了解匹配范围。统计请求不含搜索词、照片、文件路径或提示词。你可以在设置中清空该源统计地址，仅保留本机记录。自定义来源默认不启用社区统计。详见[用户协议](https://github.com/handsomer89/ImageStride/blob/main/USER_AGREEMENT.txt)和 [Workers 与 D1 部署说明](community/README.md)。本仓库不提供内置访问令牌。

## 发布你的配方

1. 在桌面版中导出单款 `.islook` 或 `.isflow`。确认你有权公开文件中的所有内容，包括提示词与两张预览图。涉及私人照片请取消预览或换用获授权的示例。只想分享给好友时，直接发送本地文件即可。
2. Fork 仓库，克隆到电脑。把导出的文件放入忽略的 `incoming` 目录。请使用 Node.js 24。第一次生成 WebP 时运行 `npm ci` 安装锁定版本的编码器。
3. 用下方命令生成条目，在本机查看暂存差异，提交 Pull Request。合并至主分支后，刷新共享库即可按口令访问。不要提交原片、用户项目、账号信息、模型权重或可执行脚本。

```sh
node scripts/catalog.mjs add incoming/sample.islook --id warm-room --category 室内 --author yourname --description "暖光环境下减轻肤色偏黄" --tags "暖光,室内"
node scripts/catalog.mjs add incoming/sample.isflow --id soft-window --category 指令修图 --author yourname --description "保留主体，柔化窗边阴影"
node scripts/catalog.mjs check
npm run previews
node scripts/pages.mjs
node community/build.mjs
node scripts/pages.mjs --check
```

`--category` 填写界面中作者名前的分类，例如「婚纱」。`--author` 单独填写署名。分类与关键词独立。`--id` 以小写英文字母开头，仅含小写英文字母、数字和连字符，最长 48 个字符。初始版本为 1，更新时增加 `--version 2` 并保留旧文件和索引记录。工具会把预设里的关键词与 --tags 合并去重，保留最多 12 个词，每个最多 16 字符。它会拆分预设内的可选预览，计算 SHA-256 并更新对应索引。启用社区排名时，请同步重建统计服务的允许列表。工作流也可通过 `--preview incoming/pair.json` 单独提供一对示例。缺图时客户端显示「无预览图」。

## 文件与审核

- `presets/<id>/<版本>.islook` 使用 ImageStride v2 预设，`workflows/<id>/<版本>.isflow` 使用参数化工作流。禁止嵌入本地路径、外部下载地址和执行命令。工作流仅包含可查看的编辑参数。
- 同目录可附 `<版本>.preview.json`，内容为两个同尺寸的简单单帧 WebP 或 JPEG 数据 URL，字段为 `before` 和 `after`。长边最多 640 像素，二者解码后合计最多 192 KiB。请使用客户端导出的无附加元数据图片。
- 新建或修改公开目录后，提交新版分页文件、预览图与生成映射。已有版本的内容保持不变。用 `npm run previews -- --check` 验证映射和文件，用 `node scripts/pages.mjs --check` 比对摘要和展开后的内容。启用社区统计还要按[部署说明](community/README.md)更新预排索引。
- 维护者检查来源及授权，核对参数、指令、预览和新增文件。使用客户端做实际导入。目录脚本仅协助检查文件结构和摘要，不替代内容审核。
- 预设对照图用公开练习照片和 6 张专为本库生成的样片实际套用参数。深色西装、雪岭留白、飞羽留纹、餐桌自然光、商品本色、建筑晴空使用生成样片。每张仅展示该照片可应用的项目。工作流双图为工具示意。实际效果与素材、模型、设置有关。

## 许可与署名

[ImageStride Hub](https://github.com/handsomer89/ImageStride-Hub) © 2026 handsomer89。本仓库有权许可的自有代码、文档、配方和素材采用 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)（SPDX `CC-BY-NC-SA-4.0`）。见[许可全文](LICENSE)和[中文法律文本](https://creativecommons.org/licenses/by-nc-sa/4.0/legalcode.zh-hans)。

可以为非商业目的复制、分享和改编。分享时请合理署名、保留来源、许可及免责说明，提供许可原文或链接并标明改动。公开分享改编作品时，按相同方式共享你的贡献。不得对许可授予的权利附加限制。

第三方照片、投稿、模型、依赖和其他独立材料保留各自的权利与许可。请按条目核对作者、预览素材来源与可分享范围。模型目录只提供索引，不包含模型权重或额外授权。软件相关的许可说明见[分发核对清单](https://github.com/handsomer89/ImageStride/blob/main/docs/agreement.md#分发核对清单)。
