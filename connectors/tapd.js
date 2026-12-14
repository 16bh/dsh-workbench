import { randomUUID } from 'node:crypto'
import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'

const groups = {
  story: { label: '我的需求', tool: 'tapd_get_stories', wrapper: 'Story', title: 'name', owner: 'owner', developer: 'developer' },
  bug: { label: '我的缺陷', tool: 'tapd_get_bugs', wrapper: 'Bug', title: 'title', owner: 'current_owner', developer: 'de' },
}
const roles = ['owner', 'developer']
const itemPaths = { story: '/stories', bug: '/bugs' }
const commentTypes = { story: 'stories', bug: 'bug' }
const workflowTools = { story: 'tapd_get_workflow_last_steps', bug: 'tapd_get_workflow_status_map' }
const workflowPaths = { story: '/workflows/last_steps', bug: '/workflows/status_map' }
const iterationTool = 'tapd_get_iterations'
const endedStories = new Set(['status_5', 'status_6'])
const bugLabels = {
  new: '新建', in_progress: '处理中', resolved: '已解决', verified: '已验证', reopened: '重新打开',
  rejected: '已拒绝', closed: '已关闭', postponed: '延期',
}
const bugStatusAliases = new Map([
  ...['closed', 'rejected', 'resolved', 'verified'].map(status => [status, status]),
  ['关闭', 'closed'], ['已关闭', 'closed'],
  ['reject', 'rejected'], ['拒绝', 'rejected'], ['已拒绝', 'rejected'],
  ['解决', 'resolved'], ['已解决', 'resolved'],
  ['验证', 'verified'], ['已验证', 'verified'],
])

const issue = code => Object.assign(new Error(code), { code })
// DSH 0.3 dropped ToolsService.executable(); a tool is available when the scope's root resolves it.
const toolAvailable = (tools, name) => {
  try {
    if (typeof tools.get === 'function') return tools.get(name) !== undefined
    return Boolean(tools.executable?.(name))
  } catch {
    return false
  }
}
const workspaceIds = value => [...new Set(value.split(/[,，\s]+/).filter(Boolean))]
const iterationId = value => /^[1-9]\d{0,23}$/.test(String(value ?? '')) ? String(value) : ''
const peopleNames = value => [...new Set(String(value ?? '').split(/[;；,，|]/).map(name => name.trim()).filter(Boolean))]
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
    toolAvailable(tools, 'mcp__' + entry.name + '__' + group.tool),
  ))
  if (compatible) return { name: compatible.name }
  if (existing.some(entry => entry.name === 'tapd')) return { name: 'tapd' }

  const command = npxCommand()
  const env = {
    TAPD_ACCESS_TOKEN: '${credential:TAPD_ACCESS_TOKEN}',
    TAPD_PERMISSION_MODE: 'readonly',
    TAPD_TOOLS: [...Object.values(workflowTools), iterationTool].join(','),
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

function pageArguments(kind, workspace, page, limit, values, role) {
  const group = groups[kind]
  return {
    workspace_id: Number(workspace), [group[role]]: values.owner,
    fields: ['id', group.title, group.owner, group.developer, 'status', 'modified', 'iteration_id',
      ...(kind === 'story' ? ['v_status'] : [])].join(','),
    ...(kind === 'story' ? { with_v_status: '1' } : {}),
    order: 'modified desc', page, limit,
  }
}

async function mcpData(tools, server, name, args, signal) {
  const tool = 'mcp__' + server + '__' + name
  if (!toolAvailable(tools, tool)) throw issue('mcp-unavailable')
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

async function officialApi(credentials, request) {
  const [token, user, password] = await Promise.all(
    ['TAPD_ACCESS_TOKEN', 'TAPD_API_USER', 'TAPD_API_PASSWORD'].map(ref => credentials.resolve(ref)),
  )
  const bearer = token?.value ? 'Bearer ' + token.value : undefined
  const basic = user?.value && password?.value
    ? 'Basic ' + Buffer.from(user.value + ':' + password.value).toString('base64') : undefined
  let authorization = bearer ?? basic
  if (!authorization) return undefined

  async function send(url, auth, signal, params) {
    const headers = { Authorization: auth }
    const init = { headers, signal, redirect: 'error' }
    if (params) {
      init.method = 'POST'
      init.body = new URLSearchParams(params)
    }
    let response
    try {
      response = await request(url, init)
    } catch {
      throw issue(params ? 'tapd-write-unconfirmed' : signal.aborted ? 'timeout' : 'tapd-api')
    }
    const body = await response.json().catch(() => null)
    if (params && (response.status >= 500 || (response.ok && !body))) throw issue('tapd-write-unconfirmed')
    if (!response.ok || Number(body?.status) !== 1) {
      const status = response.ok ? String(body?.status ?? '') : String(response.status)
      const message = typeof body?.info === 'string' ? body.info : ''
      throw issue(failureCode(status, message, 'tapd-api'))
    }
    return body.data
  }

  async function read(path, params, signal, { fallback = true } = {}) {
    const url = new URL(path, 'https://api.tapd.cn')
    url.search = new URLSearchParams(params).toString()
    const auth = authorization
    try {
      return await send(url, auth, signal)
    } catch (error) {
      if (!fallback || error.code !== 'tapd-auth' || auth !== bearer || !basic) throw error
      authorization = basic
      return send(url, basic, signal)
    }
  }
  return {
    page: (kind, workspace, page, limit, values, role, signal) => read(itemPaths[kind],
      pageArguments(kind, workspace, page, limit, values, role), signal),
    workflow: (kind, workspace, signal) => read(workflowPaths[kind], { workspace_id: workspace, system: kind }, signal),
    iterations: (params, signal) => read('/iterations', params, signal),
    read,
    canWrite: () => Boolean(bearer && authorization === bearer),
    write: (path, params, signal) => {
      if (!bearer || authorization !== bearer) throw issue('tapd-write-token')
      return send(new URL(path, 'https://api.tapd.cn'), bearer, signal, params)
    },
  }
}

async function collect(reader, kind, options) {
  const { values, signal } = options
  const group = groups[kind]
  const workspaces = workspaceIds(values.workspaces)
  const items = new Map()
  let limited = false
  const failed = []
  for (const workspace of workspaces) {
    const metadata = reader.workflow(kind, workspace, signal).catch(() => null)
    const results = await Promise.allSettled(roles.map(async role => {
      const [firstPage, statusMap] = await Promise.all([
        reader.page(kind, workspace, 1, 30, values, role, signal), metadata,
      ])
      const workflow = statusMap && typeof statusMap === 'object' && !Array.isArray(statusMap) ? statusMap : {}
      for (let page = 1; page <= 3; page++) {
        const rows = page === 1 ? firstPage : await reader.page(kind, workspace, page, 30, values, role, signal)
        if (!Array.isArray(rows)) throw issue('mcp-response')
        for (const row of rows) {
          const record = row[group.wrapper] ?? row
          const matchingRoles = roles.filter(role => peopleNames(record[group[role]]).includes(values.owner))
          if (!matchingRoles.includes(role)) continue
          if (!/^\d+$/.test(String(record.id)) || typeof record[group.title] !== 'string') continue
          const id = workspace + ':' + kind + ':' + record.id
          const status = typeof record.status === 'string' ? record.status : ''
          const terminal = kind === 'story' && (endedStories.has(status) || Object.hasOwn(workflow, status))
          const label = kind === 'story' ? record.v_status || workflow[status] : workflow[status] ?? bugLabels[status]
          const normalizedBugStatus = kind === 'bug' && (bugStatusAliases.get(status) ?? bugStatusAliases.get(label))
          const item = {
            id, title: record[group.title], groups: [kind],
            status: normalizedBugStatus || status,
            statusLabel: normalizedBugStatus ? bugLabels[normalizedBugStatus]
              : typeof label === 'string' && label && label !== status ? label : '未知状态',
            terminal,
            iterationId: iterationId(record.iteration_id) || undefined,
            updatedAt: record.modified?.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/, '$1T$2+08:00'),
            project: '工作区 ' + workspace,
            url: values.web + '/tapd_fe/' + workspace + '/' + kind + '/detail/' + record.id,
          }
          const previous = items.get(id)
          const latest = previous && (previous.updatedAt ?? '') > (item.updatedAt ?? '') ? previous : item
          items.set(id, { ...latest, tapdRoles: [...new Set([...(previous?.tapdRoles ?? []), ...matchingRoles])] })
        }
        if (rows.length < 30) break
        if (page === 3) limited = true
      }
    }))
    for (const result of results) {
      if (result.status === 'rejected') failed.push(result.reason)
    }
  }
  if (!items.size && failed.length === workspaces.length * roles.length) {
    throw failed.find(error => ['tapd-auth', 'rate-limited'].includes(error.code)) ?? failed[0]
  }
  return { items: [...items.values()], limited, incomplete: failed.length > 0 }
}

function iterationEntries(rows) {
  return rows.flatMap(row => {
    const iteration = row?.Iteration ?? row
    const id = iterationId(iteration?.id)
    const name = typeof iteration?.name === 'string' ? iteration.name.trim() : ''
    return id && name ? [{ id, name }] : []
  })
}

async function addIterationNames(reader, items, signal) {
  const byWorkspace = new Map()
  for (const item of items) {
    if (!item.iterationId) continue
    const workspace = Number(item.id.split(':')[0])
    if (!byWorkspace.has(workspace)) byWorkspace.set(workspace, [])
    byWorkspace.get(workspace).push(item)
  }
  await Promise.all([...byWorkspace].map(async ([workspace, entries]) => {
    const ids = [...new Set(entries.map(item => item.iterationId))]
    const names = new Map()
    const batchSize = 60
    for (let offset = 0; offset < ids.length && !signal.aborted; offset += batchSize) {
      const batch = ids.slice(offset, offset + batchSize)
      const rows = await reader.iterations({
        workspace_id: workspace, id: batch.join(','), fields: 'id,name', limit: batch.length,
      }, signal).catch(() => null)
      if (!Array.isArray(rows)) continue
      for (const { id, name } of iterationEntries(rows)) names.set(id, name)
    }
    for (const item of entries) item.iterationName = names.get(item.iterationId)
  }))
}

function tapdItem(input, values) {
  const match = typeof input.item === 'string' && /^([1-9]\d{0,11}):(story|bug):(\d{1,24})$/.exec(input.item)
  if (!match || !workspaceIds(values.workspaces).includes(match[1])) throw issue('tapd-parameters')
  const [, workspace_id, kind, id] = match
  return { kind, params: { workspace_id, id } }
}

async function readItem(api, item, signal) {
  const rows = await api.read(itemPaths[item.kind], { ...item.params, with_v_status: '1', limit: 1 }, signal)
  if (!Array.isArray(rows)) throw issue('tapd-api')
  const record = rows[0]?.[groups[item.kind].wrapper]
  if (String(record?.id ?? '') !== item.params.id) throw issue('not-found')
  return record
}

const editableFields = /^(?:owner|current_owner|iteration_id|due|developer|de|te|effort|effort_completed|remain|source|resolution|priority|severity|cc|custom_field_[a-z0-9_]+)$/

const transitionInputTypes = new Map([
  ['user_chooser', 'people'],
  ['dateinput', 'date'],
  ['datetime', 'datetime-local'],
])

function dateFieldValue(type, value) {
  const match = /^(\d{4}-\d{2}-\d{2})(?:[ T]((?:[01]\d|2[0-3]):[0-5]\d)(?::([0-5]\d))?)?$/.exec(value)
  if (!match || match[1].startsWith('0000')) return ''
  const [, date, time, seconds = '00'] = match
  const parsed = new Date(date + 'T00:00:00Z')
  if (!Number.isFinite(parsed.getTime()) || !parsed.toISOString().startsWith(date)) return ''
  if (type === 'date') return date
  return time ? date + 'T' + time + ':' + seconds : ''
}

const statusChangeTimeFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})

async function nextSteps(api, item, record, signal) {
  const params = { workspace_id: item.params.workspace_id, system: item.kind }
  if (item.kind === 'story') {
    if (!record.workitem_type_id) throw issue('tapd-workflow')
    params.workitem_type_id = record.workitem_type_id
  }
  const [rules, labels, fieldInfo] = await Promise.all([
    api.read('/workflows/all_transitions', params, signal),
    api.read('/workflows/status_map', params, signal),
    api.read(itemPaths[item.kind] + '/get_fields_info', { workspace_id: params.workspace_id }, signal,
      { fallback: false }).catch(() => null),
  ])
  if (!Array.isArray(rules) || !labels || typeof labels !== 'object' || Array.isArray(labels)) throw issue('tapd-workflow')
  const owner = groups[item.kind].owner
  const steps = []
  for (const rule of rules) {
    if (rule?.StepPrevious !== record.status || rule.StepNext === record.status ||
        typeof rule.Name !== 'string' || typeof rule.StepNext !== 'string' || typeof labels[rule.StepNext] !== 'string') continue
    const fields = new Map()
    const automaticDates = new Map()
    let browserOnly = Boolean(rule.AuthorizedUser?.length) ||
      (rule.Appendfield != null && !Array.isArray(rule.Appendfield))
    for (const field of Array.isArray(rule.Appendfield) ? rule.Appendfield : []) {
      const key = field?.FieldName
      const required = field?.Notnull === 'yes' || field?.Notnull === '1' || field?.Notnull === true || field?.Notnull === 1
      const inputType = transitionInputTypes.get(fieldInfo?.[key]?.html_type) ?? (key === owner ? 'people' : undefined)
      const defaults = field?.DefaultValue
      const ruleDefault = Array.isArray(defaults) && defaults.length === 1 ? defaults[0] : undefined
      const reference = ruleDefault?.Type === 'record_value' && ruleDefault.DBModel === groups[item.kind].wrapper
        && typeof ruleDefault.Field === 'string' ? ruleDefault.Field : undefined
      const automaticTime = reference === 'DEFAULT_STATUS_CHANGE_TIME'
      if (!required && !inputType && !automaticTime) continue
      if (field?.DBModel !== groups[item.kind].wrapper || !editableFields.test(key ?? '') ||
          (field.Type && field.Type !== 'record_value')) {
        browserOnly ||= required || automaticTime
        continue
      }
      if (automaticTime) {
        if (inputType === 'date' || inputType === 'datetime-local') automaticDates.set(key, inputType)
        else browserOnly = true
        continue
      }
      const fallback = record[key] ?? defaults
      const current = reference && Object.hasOwn(record, reference) ? record[reference] : fallback
      const value = typeof current === 'string' || typeof current === 'number' ? String(current) : ''
      fields.set(key, {
        key, label: field.FieldLabel || fieldInfo?.[key]?.label || (key === owner ? '处理人' : key), required,
        inputType,
        value: inputType === 'date' || inputType === 'datetime-local' ? dateFieldValue(inputType, value) : value,
      })
    }
    steps.push({ name: rule.Name, status: rule.StepNext, label: labels[rule.StepNext],
      fields: [...fields.values()], automaticDates, browserOnly })
  }
  return steps
}

function transitionValues(step, submitted) {
  if (!submitted || typeof submitted !== 'object' || Array.isArray(submitted)) throw issue('tapd-parameters')
  const fields = new Map(step.fields.map(field => [field.key, field]))
  const values = {}
  for (const [key, value] of Object.entries(submitted)) {
    const field = fields.get(key)
    if (!field || typeof value !== 'string' || value.length > 2000) throw issue('tapd-parameters')
    let normalized = value.trim()
    if (normalized && (field.inputType === 'date' || field.inputType === 'datetime-local')) {
      normalized = dateFieldValue(field.inputType, normalized).replace('T', ' ')
      if (!normalized) throw issue('tapd-parameters')
    }
    if (normalized || field.value) values[key] = normalized
  }
  if (step.fields.some(field => field.required && !values[field.key])) throw issue('tapd-parameters')
  return values
}

async function workspaceMembers(api, workspaceId, signal) {
  const path = '/workspaces/users'
  const params = { workspace_id: workspaceId, fields: 'user,email' }
  const options = { fallback: false }
  const rows = await api.read(path, params, signal, options).catch(error => {
    if (error.code !== 'tapd-permission' && error.code !== 'tapd-parameters') return null
    return api.read(path, { ...params, fields: 'user' }, signal, options).catch(() => null)
  })
  if (!Array.isArray(rows)) return []
  const members = new Map()
  for (const row of rows) {
    const member = row?.UserWorkspace
    const name = typeof member?.user === 'string' ? member.user.trim() : ''
    if (!name || members.get(name)?.account) continue
    const email = typeof member.email === 'string' ? member.email.trim() : ''
    const at = email.indexOf('@')
    const account = at > 0 ? email.slice(0, at) : undefined
    members.set(name, { name, account })
  }
  return [...members.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
}

async function workspaceIterations(api, workspaceId, signal) {
  const iterations = new Map()
  const limit = 100
  for (let page = 1; ; page++) {
    const rows = await api.iterations({ workspace_id: workspaceId, fields: 'id,name', order: 'startdate desc,id desc',
      page, limit }, signal)
    if (!Array.isArray(rows)) throw issue('tapd-api')
    const before = iterations.size
    for (const { id, name } of iterationEntries(rows)) iterations.set(id, name)
    if (rows.length < limit || iterations.size === before) break
  }
  return [...iterations].map(([id, name]) => ({ id, name }))
}

function samePeople(current, expected) {
  return current.length === expected.length && current.every(name => expected.includes(name))
}

export function createProvider(tools, manager, defaultServer = 'tapd', credentials, request = globalThis.fetch) {
  async function detailApi() {
    const api = credentials && await officialApi(credentials, request)
    if (!api) throw issue('mcp-credential')
    return api
  }

  async function memberOptions(api, workspaceId, signal) {
    const members = await workspaceMembers(api, workspaceId, signal)
    if (!members.length) return members
    let configured
    try {
      const stored = await credentials.resolve('DSH_WORKBENCH_TAPD_MEMBER_ALIASES')
      configured = JSON.parse(stored?.value ?? 'null')?.[workspaceId]
    } catch {
      return members
    }
    if (!configured || typeof configured !== 'object' || Array.isArray(configured)) return members
    const byName = new Map(members.map(member => [member.name, member]))
    for (const [alias, name] of Object.entries(configured)) {
      const member = byName.get(name)
      if (!member || !/^[a-z\d][a-z\d._-]{0,99}$/i.test(alias)) continue
      member.aliases ??= []
      member.aliases.push(alias)
    }
    return members
  }

  const statusOf = server => {
    if (Object.values(groups).every(group => toolAvailable(tools, 'mcp__' + server + '__' + group.tool))) return 'ready'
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
    let direct
    const directApi = () => credentials && (direct ??= officialApi(credentials, request))
    async function fallback(error, run) {
      if (!['mcp-unavailable', 'mcp-credential', 'mcp-connecting', 'mcp-response', 'tapd-auth'].includes(error.code)) throw error
      const api = await directApi()
      if (!api) throw error
      return run(api)
    }
    try {
      checkTools(values.server)
    } catch (error) {
      return fallback(error, query)
    }
    return query({
      page: async (kind, workspace, page, limit, values, role, signal) => {
        try {
          const rows = await mcpData(tools, values.server, groups[kind].tool,
            pageArguments(kind, workspace, page, limit, values, role), signal)
          if (!Array.isArray(rows)) throw issue('mcp-response')
          return rows
        } catch (error) {
          return fallback(error, api => api.page(kind, workspace, page, limit, values, role, signal))
        }
      },
      workflow: async (kind, workspace, signal) => {
        try {
          return await mcpData(tools, values.server, workflowTools[kind], { workspace_id: Number(workspace), system: kind }, signal)
        } catch {
          if (signal.aborted) return null
          const api = await directApi()
          return api ? api.workflow(kind, workspace, signal) : null
        }
      },
      iterations: async (params, signal) => {
        try {
          const rows = await mcpData(tools, values.server, iterationTool, params, signal)
          if (Array.isArray(rows)) return rows
        } catch {
          if (signal.aborted) return null
        }
        const api = await directApi()
        return api?.iterations(params, signal)
      },
    })
  }
  return {
    id: 'tapd', label: 'TAPD',
    groups: Object.fromEntries(Object.entries(groups).map(([kind, group]) => [kind, group.label])),
    groupTabs: ['story', 'bug'], defaultStatusByGroup: { bug: '!closed' },
    statusOptionsByGroup: { bug: bugLabels },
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
      await withFallback(values, reader => Promise.all(Object.keys(groups).flatMap(kind => roles.map(async role => {
        const rows = await reader.page(kind, workspaceIds(values.workspaces)[0], 1, 1, values, role, signal)
        if (!Array.isArray(rows)) throw issue('mcp-response')
      }))))
    },
    async detail(input, { values, signal }) {
      const item = tapdItem(input, values)
      const api = await detailApi()
      const record = await readItem(api, item, signal)
      const group = groups[item.kind]
      const currentIterationId = iterationId(record.iteration_id)
      const iterationRows = currentIterationId ? api.iterations({
        workspace_id: item.params.workspace_id, id: currentIterationId, fields: 'id,name', limit: 1,
      }, signal).catch(() => null) : null
      const canWrite = api.canWrite() && Boolean(record.status && record.modified)
      let steps = []
      let workflowError
      if (canWrite) {
        try {
          steps = await nextSteps(api, item, record, signal)
        } catch (error) {
          workflowError = error.code ?? 'tapd-workflow'
        }
      }
      const needsMembers = steps.some(step => !step.browserOnly && step.fields.some(field => field.inputType === 'people'))
      const members = needsMembers ? await memberOptions(api, item.params.workspace_id, signal) : undefined
      const iterations = await iterationRows
      const writable = canWrite && api.canWrite()
      return {
        title: record[group.title], description: record.description,
        owner: record[group.owner], developer: record[group.developer], iterationId: currentIterationId,
        iterationName: Array.isArray(iterations) ? iterationEntries(iterations).find(iteration => iteration.id === currentIterationId)?.name : undefined,
        status: record.status,
        statusLabel: record.v_status || (item.kind === 'bug' && bugLabels[record.status]) || record.status,
        modified: record.modified, steps: steps.map(({ automaticDates, ...step }) => step),
        members, workflowError, canWrite: writable, canEditDetails: writable,
      }
    },
    async editOptions(input, { values, signal }) {
      const { params } = tapdItem(input, values)
      const api = await detailApi()
      if (!api.canWrite()) throw issue('tapd-write-token')
      const [members, iterations] = await Promise.all([
        memberOptions(api, params.workspace_id, signal),
        workspaceIterations(api, params.workspace_id, signal).catch(() => null),
      ])
      return { members, iterations }
    },
    async editDetails(input, { values, signal }) {
      const item = tapdItem(input, values)
      const api = await detailApi()
      if (!api.canWrite()) throw issue('tapd-write-token')
      const submitted = input.fields
      if (!submitted || typeof submitted !== 'object' || Array.isArray(submitted)) throw issue('tapd-edit-parameters')
      const entries = Object.entries(submitted)
      if (!entries.length || entries.some(([key, value]) => ![...roles, 'iterationId'].includes(key)
        || typeof value !== 'string' || value.length > 2000)) throw issue('tapd-edit-parameters')

      const record = await readItem(api, item, signal)
      if (!record.modified || record.modified !== input.modified || record.status !== input.from) throw issue('tapd-changed')
      const group = groups[item.kind]
      const updates = {}
      const expectedPeople = new Map()
      const addedPeople = new Set()
      for (const role of roles) {
        if (!Object.hasOwn(submitted, role)) continue
        const key = group[role]
        const previous = peopleNames(record[key])
        const next = peopleNames(submitted[role])
        if (samePeople(previous, next)) continue
        updates[key] = next.length ? next.join(';') + ';' : ''
        expectedPeople.set(key, next)
        for (const name of next) if (!previous.includes(name)) addedPeople.add(name)
      }
      if (addedPeople.size) {
        const members = new Set((await workspaceMembers(api, item.params.workspace_id, signal)).map(member => member.name))
        if ([...addedPeople].some(name => !members.has(name))) throw issue('tapd-edit-parameters')
      }
      if (Object.hasOwn(submitted, 'iterationId') && submitted.iterationId !== iterationId(record.iteration_id)) {
        const id = submitted.iterationId
        if (id) {
          if (!iterationId(id)) throw issue('tapd-edit-parameters')
          const rows = await api.iterations({ workspace_id: item.params.workspace_id, id, fields: 'id,name', limit: 1 }, signal)
          if (!Array.isArray(rows) || !iterationEntries(rows).some(iteration => iteration.id === id)) {
            throw issue('tapd-edit-parameters')
          }
        }
        updates.iteration_id = id || '0'
      }
      if (!Object.keys(updates).length) return { iterationId: iterationId(record.iteration_id) }
      try {
        await api.write(itemPaths[item.kind], { ...item.params, ...updates }, signal)
      } catch (error) {
        if (error.code === 'tapd-parameters') throw issue('tapd-edit-parameters')
        throw error
      }
      const updated = await readItem(api, item, signal).catch(() => null)
      if (!updated || [...expectedPeople].some(([key, names]) => !samePeople(peopleNames(updated[key]), names))
        || (Object.hasOwn(updates, 'iteration_id') && iterationId(updated.iteration_id) !== submitted.iterationId)) {
        throw issue('tapd-write-unconfirmed')
      }
      return { iterationId: iterationId(updated.iteration_id) }
    },
    async comments(input, { values, signal }) {
      const item = tapdItem(input, values)
      const { id, workspace_id } = item.params
      const page = input.page ?? 1
      if (!Number.isSafeInteger(page) || page < 1) throw issue('tapd-parameters')
      const api = await detailApi()
      const limit = 20
      const rows = await api.read('/comments', {
        workspace_id, entry_type: commentTypes[item.kind], entry_id: id,
        fields: 'id,description,author,created', page, limit, order: 'created desc',
      }, signal)
      if (!Array.isArray(rows)) throw issue('tapd-api')
      return {
        comments: rows.flatMap(({ Comment }) => Comment?.id ? [{
          id: String(Comment.id), description: Comment.description, author: Comment.author, created: Comment.created,
        }] : []),
        hasMore: rows.length === limit,
      }
    },
    async transition(input, { values, signal }) {
      const item = tapdItem(input, values)
      const api = await detailApi()
      if (!api.canWrite()) throw issue('tapd-write-token')
      const record = await readItem(api, item, signal)
      if (!record.modified || !record.status || record.status !== input.from || record.modified !== input.modified) {
        throw issue('tapd-changed')
      }
      const steps = await nextSteps(api, item, record, signal)
      const matching = steps.filter(step => step.status === input.to && step.name === input.name)
      if (matching.length !== 1 || matching[0].browserOnly) throw issue('tapd-workflow')
      const step = matching[0]
      const fields = transitionValues(step, input.fields)
      if (step.automaticDates.size) {
        const timestamp = statusChangeTimeFormat.format(Date.now())
        for (const [key, type] of step.automaticDates) {
          fields[key] = type === 'date' ? timestamp.slice(0, 10) : timestamp
        }
      }
      await api.write(itemPaths[item.kind], { ...fields, ...item.params, status: input.to }, signal)
      const updated = await readItem(api, item, signal).catch(() => null)
      if (updated?.status !== input.to) throw issue('tapd-write-unconfirmed')
      return { status: updated.status, statusLabel: updated.v_status || matching[0].label }
    },
    async list(options) {
      return withFallback(options.values, async reader => {
        const results = await Promise.allSettled(Object.keys(groups).map(kind => collect(reader, kind, options)))
        if (results.every(result => result.status === 'rejected')) throw results[0].reason
        const items = []
        const incomplete = []
        let limited = false
        for (const [index, kind] of Object.keys(groups).entries()) {
          const result = results[index]
          if (result.status === 'rejected' || result.value.incomplete) incomplete.push(kind)
          if (result.status === 'rejected') continue
          limited ||= result.value.limited
          items.push(...result.value.items)
        }
        await addIterationNames(reader, items, AbortSignal.any([options.signal, AbortSignal.timeout(8000)]))
        return { items, incomplete, limited }
      })
    },
  }
}
