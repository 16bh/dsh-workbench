TAPD 连接器内置于 dsh-workbench。它优先通过 DSH MCP 查询需求、缺陷和工作流状态。MCP 无法查询时，改用 TAPD 官方只读 API。

| 工具 | 处理人参数 | 返回记录 |
| --- | --- | --- |
| tapd_get_stories | owner | Story |
| tapd_get_bugs | current_owner | Bug |

两者均接收 workspace_id、fields、order、page、limit。连接器支持 MCP structuredContent 或 JSON 文本，预期列表为数组或 data 数组。查询结果按 TAPD 昵称精确匹配。支持最多八个工作区。

「我的需求」与「我的缺陷」分别显示在 TAPD 的两个子标签。状态使用 TAPD 的中文名称。需求列表隐藏工作流终态，其中包括 status_5 和 status_6。缺陷列表默认隐藏已关闭条目，选择「全部状态」可查看。

连接器会复用已配置的 TAPD MCP。缺少服务时，工作台会在 DSH 注册名为 tapd 的只读服务，使用公开的 @xihe-lab/tapd-mcp-server@2.1.1，需要本机可运行 Node.js 和 npx。首次启动可能需要下载 npm 包。

自动注册的 MCP 服务使用 DSH 凭据 TAPD_ACCESS_TOKEN。官方 API 支持同一访问令牌，也支持有读取权限的 TAPD_API_USER 和 TAPD_API_PASSWORD。打开「工作台 → 设置 → TAPD」，填写工作区 ID 和 TAPD 昵称，再点「测试并保存」。使用其他 MCP 服务名时可在同一表单修改。

TAPD 报令牌无效时，到 TAPD 的个人访问令牌页面生成新令牌。打开本机 DSH 凭据文件 ~/.dsh/.credentials.yaml，在现有 refs 下更新 TAPD_ACCESS_TOKEN，或添加 API 账号与密码这两个凭据。DSH 会自动加载变更。回到「工作台 → 设置 → TAPD」重新测试连接。
