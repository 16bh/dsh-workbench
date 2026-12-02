import { randomUUID } from 'node:crypto'
import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'

const groups = {
  story: { label: '我的需求', tool: 'tapd_get_stories', wrapper: 'Story', title: 'name', owner: 'owner' },
  bug: { label: '我的缺陷', tool: 'tapd_get_bugs', wrapper: 'Bug', title: 'title', owner: 'current_owner' },
}
const workflowTools = { story: 'tapd_get_workflow_last_steps', bug: 'tapd_get_workflow_status_map' }
const workflowPaths = { story: '/workflows/last_steps', bug: '/workflows/status_map' }
const endedStories = new Set(['status_5', 'status_6'])
const bugLabels = {
  new: '新建', in_progress: '处理中', resolved: '已解决', verified: '已验证', reopened: '重新打开',
  rejected: '已拒绝', closed: '已关闭', postponed: '延期',
}

const issue = code => Object.assign(new Error(code), { code })
const workspaceIds = value => [...new Set(value.split(/[,，\s]+/).filter(Boolean))]
const validServer = /^[a-zA-Z0-9_]{1,24}$/

function npxCommand() {
  if (process.platform === 'win32') return 'npx'
  const paths = [...(process.env.PATH ?? '').split(delimiter), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']
  for (const path of paths) {
    if (!path.startsWith('/')) continue
    const file = join(path, 'npx')
    try {
      accessSync(file, constants.X_OK)
      return file
    } catch {
      // Continue through the executable search path.
    }
  }
  return 'npx'
}

export function resolveServer(manager, tools) {
  if (!manager) return { name: 'tapd' }
  const existing = manager.list().filter(entry => entry.configured && validServer.test(entry.name))
  const compatible = existing.find(entry => Object.values(groups).every(group =>
    tools.executable('mcp__' + entry.name + '__' + group.tool),
  ))
  if (compatible) return { name: compatible.name }
  if (existing.some(entry => entry.name === 'tapd')) return { name: 'tapd' }

  const command = npxCommand()
  const env = {
    TAPD_ACCESS_TOKEN: '${credential:TAPD_ACCESS_TOKEN}',
    TAPD_PERMISSION_MODE: 'readonly',
    TAPD_TOOLS: Object.values(workflowTools).join(','),
  }
  // npx uses a node shebang. Finder launches can omit the Node installation directory.
  if (process.platform !== 'win32') {
    const nodePath = command === 'npx' ? [] : [command.slice(0, command.lastIndexOf('/'))]
    env.PATH = [...nodePath, process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']
      .filter(Boolean).join(delimiter)
  }
  return {
    name: 'tapd',
    dispose: manager.register('tapd', {
      transport: 'stdio', command, args: ['-y', '@xihe-lab/tapd-mcp-server@2.1.1'], env,
    }),
  }
}

function payloadFrom(value) {
  let payload = value?.structuredContent
  if (!payload) {
    const text = value?.content?.filter(part => part.type === 'text').map(part => part.text).join('\n')
    try {
      payload = JSON.parse(text)
    } catch {
      throw issue('mcp-response')
    }
  }
  return payload?.data ?? payload
}

function failureCode(status, message, fallback) {
  const invalidToken = /(?:invalid|expired)[ _-]+(?:access[ _-]+)?token|token(?:[ _-]+provided)?(?:[ _-]+is)?[ _-]+(?:invalid|expired|not[ _-]+valid)|令牌(?:已)?(?:无效|过期)/i.test(message)
  if (status === '401' || (status === '422' && invalidToken)) return 'tapd-auth'
  if (status === '403') return 'tapd-permission'
  if (status === '400' || status === '422') return 'tapd-parameters'
  if (status === '429' || /\bTAPD_RATE_LIMIT\b/.test(message)) return 'rate-limited'
  if (/\bTAPD_(?:AUTH_MISSING|NO_CREDENTIALS)\b/.test(message)) return 'mcp-credential'
  return fallback
}

function pageArguments(kind, workspace, page, limit, values) {
  const group = groups[kind]
  return {
    workspace_id: Number(workspace), [group.owner]: values.owner,
    fields: ['id', group.title, group.owner, 'status', 'modified', ...(kind === 'story' ? ['v_status'] : [])].join(','),
    ...(kind === 'story' ? { with_v_status: '1' } : {}),
    order: 'modified desc', page, limit,
  }
}

async function mcpData(tools, server, name, args, signal) {
  const tool = 'mcp__' + server + '__' + name
  if (!tools.executable(tool)) throw issue('mcp-unavailable')
  const attempt = AbortSignal.any([signal, AbortSignal.timeout(6500)])
  let results
  try {
    ({ results } = await tools.execute({
      signal: attempt,
      calls: [{ type: 'tool-call', id: randomUUID(), name: tool, arguments: JSON.stringify(args) }],
    }))
  } catch {
    throw issue(signal.aborted ? 'timeout' : 'mcp-response')
  }
  const outcome = results[0]?.result
  if (signal.aborted) throw issue('timeout')
  if (attempt.aborted) throw issue('mcp-response')
  if (!outcome || outcome.isError) {
    const error = outcome?.error
    const message = [error?.info?.code, error?.message, error?.info?.reason].filter(Boolean).join('\n')
    const http = message.match(/\bTAPD_HTTP_(\d{3})\b|\bTAPD API error:\s*(\d{3})\b/i)
    throw issue(failureCode(http?.[1] ?? http?.[2], message, 'mcp-response'))
  }
  return payloadFrom(outcome.value)
}

async function officialPages(credentials, request) {
  const [token, user, password] = await Promise.all(
    ['TAPD_ACCESS_TOKEN', 'TAPD_API_USER', 'TAPD_API_PASSWORD'].map(ref => credentials.resolve(ref)),
  )
  const bearer = token?.value ? 'Bearer ' + token.value : undefined
  const basic = user?.value && password?.value
    ? 'Basic ' + Buffer.from(user.value + ':' + password.value).toString('base64') : undefined
  let authorization = bearer ?? basic
  if (!authorization) return undefined

  async function send(url, auth, signal) {
    let response
    try {
      response = await request(url, { headers: { Authorization: auth }, signal, redirect: 'error' })
    } catch {
      throw issue(signal.aborted ? 'timeout' : 'tapd-api')
    }
    const body = await response.json().catch(() => null)
    if (!response.ok || Number(body?.status) !== 1) {
      const status = response.ok ? String(body?.status ?? '') : String(response.status)
      const message = typeof body?.info === 'string' ? body.info : ''
      throw issue(failureCode(status, message, 'tapd-api'))
    }
    return body.data
  }

  async function read(path, params, signal) {
    const url = new URL(path, 'https://api.tapd.cn')
    url.search = new URLSearchParams(params).toString()
    const auth = authorization
    try {
      return await send(url, auth, signal)
    } catch (error) {
      if (error.code !== 'tapd-auth' || auth !== bearer || !basic) throw error
      authorization = basic
      return send(url, basic, signal)
    }
  }
  return {
    page: (kind, workspace, page, limit, values, signal) => read(kind === 'story' ? '/stories' : '/bugs',
      pageArguments(kind, workspace, page, limit, values), signal),
    workflow: (kind, workspace, signal) => read(workflowPaths[kind], { workspace_id: workspace, system: kind }, signal),
  }
}

async function collect(reader, kind, options) {
  const { values, signal } = options
  const group = groups[kind]
  const items = []
  let limited = false
  const failed = []
  for (const workspace of workspaceIds(values.workspaces)) {
    try {
      const [firstPage, metadata] = await Promise.all([
        reader.page(kind, workspace, 1, 30, values, signal),
        reader.workflow(kind, workspace, signal).catch(() => null),
      ])
      const workflow = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {}
      for (let page = 1; page <= 3; page++) {
        const rows = page === 1 ? firstPage : await reader.page(kind, workspace, page, 30, values, signal)
        if (!Array.isArray(rows)) throw issue('mcp-response')
        for (const row of rows) {
          const record = row[group.wrapper] ?? row
          const owners = String(record[group.owner] ?? '').split(/[;；,，|]/).map(owner => owner.trim())
          if (!owners.includes(values.owner)) continue
          if (!/^\d+$/.test(String(record.id)) || typeof record[group.title] !== 'string') continue
          const status = typeof record.status === 'string' ? record.status : ''
          if (kind === 'story' && (endedStories.has(status) || Object.hasOwn(workflow, status))) continue
          const label = kind === 'story' ? record.v_status : workflow[status] ?? bugLabels[status]
          const closedBug = kind === 'bug' && (status === 'closed' || label === '已关闭' || label === '关闭')
          items.push({
            id: workspace + ':' + kind + ':' + record.id, title: record[group.title], groups: [kind],
            status: closedBug ? 'closed' : status,
            statusLabel: closedBug ? '已关闭' : typeof label === 'string' && label && label !== status ? label : '未知状态',
            updatedAt: record.modified?.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/, '$1T$2+08:00'),
            project: '工作区 ' + workspace,
            url: values.web + '/tapd_fe/' + workspace + '/' + kind + '/detail/' + record.id,
          })
        }
        if (rows.length < 30) break
        if (page === 3) limited = true
      }
    } catch (error) {
      if (['tapd-auth', 'rate-limited'].includes(error.code)) throw error
      failed.push(error)
    }
  }
  if (failed.length === workspaceIds(values.workspaces).length) throw failed[0]
  return { items, limited, incomplete: failed.length > 0 }
}

export function createProvider(tools, manager, defaultServer = 'tapd', credentials, request = globalThis.fetch) {
  const statusOf = server => {
    if (Object.values(groups).every(group => tools.executable('mcp__' + server + '__' + group.tool))) return 'ready'
    const status = manager?.list().find(entry => entry.name === server)?.status?.state
    if (status === 'waiting-credentials') return 'mcp-credential'
    if (status === 'connecting') return 'mcp-connecting'
    return 'mcp-unavailable'
  }
  const checkTools = server => {
    const status = statusOf(server)
    if (status !== 'ready') throw issue(status)
  }
  async function withFallback(values, query) {
    try {
      checkTools(values.server)
      return await query({
        page: (kind, workspace, page, limit, values, signal) => mcpData(tools, values.server, groups[kind].tool,
          pageArguments(kind, workspace, page, limit, values), signal),
        workflow: async (kind, workspace, signal) => {
          try {
            return await mcpData(tools, values.server, workflowTools[kind], { workspace_id: Number(workspace), system: kind }, signal)
          } catch {
            if (signal.aborted || !credentials) return null
            const direct = await officialPages(credentials, request)
            return direct ? direct.workflow(kind, workspace, signal) : null
          }
        },
      })
    } catch (error) {
      if (!credentials || !['mcp-unavailable', 'mcp-credential', 'mcp-connecting', 'mcp-response', 'tapd-auth'].includes(error.code)) throw error
      const direct = await officialPages(credentials, request)
      if (!direct) throw error
      return query(direct)
    }
  }
  return {
    id: 'tapd', label: 'TAPD',
    groups: Object.fromEntries(Object.entries(groups).map(([kind, group]) => [kind, group.label])),
    groupTabs: ['story', 'bug'], defaultStatusByGroup: { bug: '!closed' },
    fields: [
      { id: 'server', label: 'DSH MCP 服务名', default: defaultServer, required: true },
      { id: 'workspaces', label: '工作区 ID（可用逗号分隔）', placeholder: '10000001, 10000002', required: true },
      { id: 'owner', label: 'TAPD 昵称（与平台一致）', required: true },
      { id: 'web', label: 'TAPD 网页地址', type: 'url', default: 'https://www.tapd.cn', required: true },
    ],
    validate(values) {
      const ids = workspaceIds(values.workspaces)
      if (!validServer.test(values.server) ||
          !ids.length || ids.length > 8 || ids.some(id => !/^[1-9]\d{0,11}$/.test(id)) ||
          /[;；,，|\r\n]/.test(values.owner)) throw issue('invalid-settings')
    },
    settingsHint(values) {
      const server = values?.server ?? defaultServer
      const status = statusOf(server)
      return status === 'ready' ? undefined : status
    },
    async check({ values, signal }) {
      await withFallback(values, reader => Promise.all(Object.keys(groups).map(async kind => {
        const rows = await reader.page(kind, workspaceIds(values.workspaces)[0], 1, 1, values, signal)
        if (!Array.isArray(rows)) throw issue('mcp-response')
        return rows
      })))
    },
    async list(options) {
      return withFallback(options.values, async reader => {
        const results = await Promise.allSettled(Object.keys(groups).map(kind => collect(reader, kind, options)))
        if (results.every(result => result.status === 'rejected')) throw results[0].reason
        const items = new Map()
        const incomplete = []
        let limited = false
        for (const [index, kind] of Object.keys(groups).entries()) {
          const result = results[index]
          if (result.status === 'rejected' || result.value.incomplete) incomplete.push(kind)
          if (result.status === 'rejected') continue
          limited ||= result.value.limited
          for (const item of result.value.items) items.set(item.id, item)
        }
        return { items: [...items.values()], incomplete, limited }
      })
    },
  }
}

