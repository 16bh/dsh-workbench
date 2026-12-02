GitLab 连接器内置于 dsh-workbench，需要安装 [GitLab CLI](https://docs.gitlab.com/cli/)。使用 glab auth login --hostname gitlab.example.com 完成对应主机的认证，然后在「工作台 → 设置 → GitLab」填写同一主机。

- 「我建的MR」只显示当前 GitLab 登录账号创建的 MR。
- 「待审查的MR」显示其他人创建、分配给当前账号或请当前账号评审的开放 MR，已获当前账号批准的条目会隐藏。已评论或要求修改的 MR 仍会出现。
- 默认筛选开放状态。「待审查的MR」可从三点菜单选择 Approve。GitLab 确认当前提交已获本人批准后，条目会从待评审列表移除。
- 三点菜单也可标记草稿、标记就绪或关闭 MR。关闭前需要确认。写操作取决于当前 GitLab 用户和凭据的权限。

列表按状态分别缓存 90 秒。切换到历史状态时才查询历史。GitLab 限流时，有近期缓存就继续显示。批准后立即更新待评审缓存，草稿、就绪和关闭操作会清除旧缓存。

在 DSH 启用与宿主版本匹配的 `@deepseek-ai/dsh-experimental-forge-bundle`，并打开一个会话。返回工作台，点击 MR 右上角的「在 Forge 审查」图标，即可在该会话打开 MR 的 diff。选中行号后可以发布 GitLab 行内讨论。Forge 回读到对应讨论后，会隐藏同一条评论的本地发布回执。

「提交评审」会发布评审总结和已有的行内评论草稿。选择「批准」时，还会按当前提交 SHA 向 GitLab 执行批准。「请求更改（评论）」会以评审总结的形式发布修改意见。
