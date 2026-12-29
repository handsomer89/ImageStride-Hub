# 可选的预设排名服务

GitHub 只分发文件，完全不参与统计。Cloudflare 和自定义来源未配置服务时可使用本机记录。要汇总多台设备的记录，可为**一个审核过的共享库**单独部署一套 Cloudflare Worker 和 D1 数据库。本服务同时可托管审核过的静态资源。Cloudflare 是默认来源。其他独立仓库请单独部署，避免同名条目混计。

## 先在本机检查

在仓库根目录使用 Node.js 24 运行以下命令。先按[收录流程](../README.md)准备好分页文件和预览资源。测试将请求直接交给本地处理函数，数据只写入内存 SQLite。

```sh
node scripts/catalog.mjs check
cd community
node build.mjs
node build.mjs --check
node static.mjs
node seed-rank.mjs
node --test worker.test.mjs rank-seed.test.mjs
```

`build.mjs` 只从 `presets/index.json` 提取标识与版本。`static.mjs` 将核验过的预设索引（v1 和 v2）、配方、预览和模型目录列入 `.public` 白名单。`previews/map.json`、SQL、源文件和配置均不在公开目录内。有过期文件时必须在干净副本重建。`seed-rank.mjs` 把预排表结构、触发器和审核通过的最新条目写入忽略目录 `.wrangler/seed.sql`。部署时只上传 `.public` 中的公开文件和服务代码，勿将仓库根目录设为公开目录。审核生成的 [允许列表](allowlist.json) 后再部署。每次更新索引，重复上述检查并重新发布 Worker。移出列表会停止展示和接收该版本的互动，已有数据库记录仍会保留。

## 更新已有服务

沿用原有的 `community/wrangler.toml` 和 D1 绑定。在干净副本完成以上检查后，如果预设目录摘要未变，在 `community` 下执行 `npx wrangler@4 deploy` 即可。预设目录变化时先运行 `npx wrangler@4 d1 execute imagestride-community --remote --file=./.wrangler/seed.sql`，再部署。无需重建数据库或清理历史记录。

## 首次部署

后续命令均在 `community` 目录执行。远程步骤会在你的 Cloudflare 账号创建或更新资源，请先核对 [Workers 限额](https://developers.cloudflare.com/workers/platform/limits/) 和 [D1 免费额度](https://developers.cloudflare.com/d1/platform/pricing/)。

1. 使用 Wrangler 4.36 或更新的 4.x 版本执行 `npx wrangler@4 login`，再运行 `npx wrangler@4 d1 create imagestride-community`。
2. 复制 [wrangler.example.toml](wrangler.example.toml) 为本机的 `wrangler.toml`。填入创建结果的 `database_id`，保留绑定名 `DB`。两个 `namespace_id` 需与本账号其他限速器区分。不要提交本机配置或凭据。
3. 按 [D1 部署说明](https://developers.cloudflare.com/d1/get-started/) 初始化数据库并发布。确保 `run_worker_first` 同时包含 `/v1/*` 和 `/v2/*`。

```sh
npx wrangler@4 d1 execute imagestride-community --local --file=./schema.sql
npx wrangler@4 d1 execute imagestride-community --remote --file=./schema.sql
npx wrangler@4 d1 execute imagestride-community --remote --file=./.wrangler/seed.sql
npx wrangler@4 deploy
```

4. 在 ImageStride 的「设置 → 共享库」为对应来源填写发布后的 HTTPS 根地址，例如 `https://imagestride-hub.<子域名>.workers.dev/`。客户端会自行追加接口路径。对照两个来源的 `presets/index.json`，确认版本和摘要一致。

## 排名读取

桌面版请求 `/v2/preset`。普通浏览使用 `?items=slug.1,other.2`，每次至多 24 项，空统计可省略。没有任何查询参数的 v2 请求将被拒绝。

社区排行使用 `?order=downloads&catalog=<检索表摘要>&brief=1`，排序可选 `downloads`、`likes`、`rating`。首个响应返回至多 24 条及对应的统计。首屏已有的记录只传编号。后续请求附上 `after`，值取上次返回的 `next`。有筛选时可附 `include`，每个小写十六进制字符按低位到高位代表连续四个目录位置，长度为最新条目总数除以四后向上取整。筛选位置可以反映匹配范围。请求不发送搜索词。目录版本变化时客户端需刷新目录。

[预排表](rank-schema.sql)在目录发布时从 `totals` 初始化。下载、点赞或评分变化时触发器更新对应条目并维护三种索引。平均分相同时保持目录顺序，未评分排在最后。分页从已返回的分值和目录位置继续，统计变化可能使某个条目跨越当前页边界。刷新后可查看最新顺序。旧版 v1 继续提供兼容接口。

## 数据与限制

- `GET /v1/preset` 返回按 `id.version` 组织的汇总和当前安装的互动状态。相同路径的 POST 只接收最多 512 字节的 JSON 对象，字段限 `id`、`version`、`action`、`value`。下载使用 `download` 和 `true`，点赞使用 `like` 和布尔值，评分使用 `rate` 和 0–5 的整数，0 表示撤销。
- 客户端按安装和来源生成 32 字节随机令牌，用小写十六进制放在 `Authorization: Bearer` 请求头。Worker 不输出请求日志。D1 保存公开目录、预排索引、令牌的 SHA-256 摘要、资源版本、互动状态和汇总，不接收照片、文件路径或用户资料。请勿在代理或调试日志中记录授权头。
- 同一令牌每个版本只计一次下载。修改操作与汇总读取放进同一个 [D1 事务批次](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)。示例配置对每个令牌每分钟约限 60 次，每个边缘节点还对 GET 和 POST 各限每 10 秒约 100 次。[限速按节点近似执行](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)。重装或更换令牌可能产生新记录，服务也无法独立验证实际下载，排名仅供参考。
