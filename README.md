# 工作台 · dsh-workbench

一个 DeepSeek Harness 插件：把 TAPD 的需求与缺陷、GitLab 的 MR、GitHub 的 PR、Issue 和 Discussion 收进左侧栏的同一个面板，按平台分标签，支持搜索、筛选和常用 MR 操作。

![GitLab 工作台使用 Maid Atelier 深色主题](assets/overview.png)

## 功能

- **平台标签**：TAPD 分「我的需求」「我的缺陷」；GitLab 分「我建的MR」「待审查的MR」；GitHub 分 PR、Issue 和 Discussion，默认按仓库分组，可切换为单列表。
- **搜索与筛选**：按标题、项目或编号搜索，配合类型与状态筛选；GitHub 和 GitLab 默认只看开放状态，包含草稿。
- **操作**：GitLab MR 可切换草稿 / 就绪、关闭、批准；启用 Forge bundle 后，单击 MR 标题可在当前会话全屏打开 diff，默认隐藏测试文件，并可发布行内评论。
- **设置**：平台排序、子标签排序和连接参数，保存在 DSH 宿主的凭据存储里。
- **主题**：跟随 DSH 当前的浅色或深色主题。宿主未提供配色时使用深色。

| 平台 | 读取内容 | 认证方式 |
| --- | --- | --- |
| TAPD | 我负责的需求、当前分配给我的缺陷 | TAPD MCP 或官方 API |
| GitLab | 我创建的 MR、待我审查的 MR，以及草稿、关闭、批准操作 | 本机 `glab` |
| GitHub | 我创建的未合并 PR、Issue 和 Discussion | 本机 `gh` |

![GitHub 按项目分组](assets/github-grouped.png)

## 安装

推荐装 Release 上的 tarball（资产名不带版本号，方便跟随更新）：

```bash
dsh plugin add https://github.com/16bh/dsh-workbench/releases/latest/download/dsh-workbench.tgz
```

也可以直接从源码安装：

```bash
dsh plugin add github:16bh/dsh-workbench
```

桌面端在命令里加 `--profile desktop`。安装后重启 DSH，左侧栏出现「工作台」。

## 配置

进入「工作台 → 设置」，逐个平台填写参数后点「测试并保存」：

- **GitHub**：填 `github.com`，或已经用 `gh auth login` 登录过的 Enterprise 主机。
- **GitLab**：先用 `glab auth login --hostname gitlab.example.com` 登录，设置里填同一主机。
- **TAPD**：复用已配置的 TAPD MCP（`TAPD_ACCESS_TOKEN` 从 DSH 凭据读取）；缺少服务时自动注册只读的公开 TAPD MCP，MCP 查询失败时回退到 TAPD 官方 API。工作区 ID 与 TAPD 昵称必填。

拖拽工作台上的平台标签或子标签即可调整顺序，松手后自动保存。设置页也支持调整顺序。打开平台时默认选中排在第一位的子标签。

![设置](assets/settings.png)

## 权限与数据

- TAPD 与 GitHub 连接器只读。GitLab 除读取外只做三个动作——切换草稿、关闭、批准 MR，且每个动作都会先校验 MR 当前的 head SHA。
- 连接参数保存在 DSH 宿主的凭据存储里；TAPD、GitLab、GitHub 的凭据本身分别由 MCP、`glab`、`gh` 管理，插件不保存。
- HTTP 路由只接受本机 owner 身份的请求，并校验自定义请求头，跨站表单或图片请求无法触发。

## 要求

- DeepSeek Harness `0.2.2-rc.5` 或更高版本。
- 可选：`glab`（GitLab）、`gh`（GitHub）。

## 开发

`client.js` 就是浏览器端源码，由 DSH 宿主直接加载，没有构建步骤，改完重启 DSH 生效；宿主端入口在 `index.js`，三个平台的连接器在 `connectors/`。各平台的详细说明见 [docs/DETAIL.md](docs/DETAIL.md)、[docs/TAPD.md](docs/TAPD.md)、[docs/GITLAB.md](docs/GITLAB.md)、[docs/GITHUB.md](docs/GITHUB.md)。

## 许可

MIT
