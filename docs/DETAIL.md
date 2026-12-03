在 DSH 左侧栏点击「工作台」，会打开排在首位的平台列表。列表支持按标题、项目或编号搜索，并可配合类型和状态筛选。GitHub 默认按项目分组，可在列表上方切换为单列表。点击条目标题可打开原平台。三个内置连接器可在设置中分别启用和停用，读取失败的平台可单独重试。

| 平台 | 内容 | 认证 |
| --- | --- | --- |
| TAPD | 我负责的需求、当前分配给我的缺陷 | TAPD MCP 或官方 API |
| GitLab | 我创建的 MR、待我批准的 MR、批准、草稿和关闭操作，以及可选的 Forge 审查入口 | 本机 glab |
| GitHub | 我创建的未合并 PR、Issue 和 Discussion | 本机 gh |

需要 DeepSeek Harness 0.2.2-rc.5 或更高版本。桌面端加 `--profile desktop`：

```bash
dsh plugin add https://github.com/16bh/dsh-workbench/releases/latest/download/dsh-workbench.tgz
# 或从源码安装
dsh plugin add github:16bh/dsh-workbench
```

安装后重新打开 DSH，在左侧栏选择「工作台」。进入「工作台 → 设置」，填写平台参数，点「测试并保存」。连接配置由 DSH 宿主保存在本机。TAPD 凭据属于 MCP 服务，GitLab 和 GitHub 凭据由各自 CLI 管理。

- GitHub 使用 gh auth login 登录。在工作台填写 github.com，或填写已在 gh 登录的 Enterprise 主机。
- GitLab 使用 glab auth login --hostname gitlab.example.com 登录。在工作台填写同一主机。
- TAPD 连接器会复用已配置的 TAPD MCP。缺少服务时，它会自动注册公开的只读 TAPD MCP，并从 DSH 凭据读取 TAPD_ACCESS_TOKEN。MCP 无法查询时，可以直接使用 TAPD 官方 API。

平台默认按 TAPD、GitLab、GitHub 排列，可在「设置 → 平台排序」调整。同一页面可分别调整 TAPD、GitLab 和 GitHub 的子标签顺序。打开平台时，默认选中排在第一位的子标签。

GitHub 和 GitLab 默认筛选开放状态，包含草稿。GitLab 的「我建的MR」只显示当前账号创建的 MR，「待审查的MR」只展示分配给当前账号或请当前账号评审、且尚未获本人批准的其他人创建的开放 MR。三点菜单支持切换草稿状态或关闭 MR，也可在待评审列表批准 MR。启用 Forge bundle 后，点击 MR 右上角的「在 Forge 审查」图标，可在当前 DSH 会话打开 diff 并发布 GitLab 行内评论。

GitHub 的 PR、Issue 和 Discussion 按开放和关闭状态分别读取最多 120 条近期结果。GitLab 默认只查询开放 MR，查看历史状态时按所选状态查询历史。列表缓存 90 秒，遇到限流时可继续显示近期缓存。GitLab 每次列表查询最多读取 300 条，TAPD 每工作区每类最多读取 90 条。达到查询上限时面板会提示。

新增连接器时可通过 Cordis 注入 workbenchSources，并在插件生命周期中调用 register，返回的清理函数用于卸载。连接器声明 id、label、groups 和 fields，实现 check 与 list。列表项包含 id、title、url、groups，并可附带 status、project、updatedAt、checks 和 review。CLI 通过参数数组调用，无需 shell。
