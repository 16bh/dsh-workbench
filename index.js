import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { delimiter } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { provider as github } from './connectors/github.js'
import { attachGitLabForge, provider as gitlab } from './connectors/gitlab.js'
import { createProvider as createTapd, resolveServer } from './connectors/tapd.js'

export const name = 'dsh-workbench'
export const inject = ['webServer', 'connection', 'credentials']
export const route = '/dsh-workbench/api'

const errors = new Set(['invalid-settings', 'missing-cli', 'mcp-unavailable', 'mcp-response', 'mcp-credential', 'mcp-connecting', 'not-configured', 'unauthorized',
  'forbidden', 'rate-limited', 'upstream', 'timeout', 'not-found', 'busy', 'mr-changed', 'mr-update-failed', 'mr-approve-failed',
  'mr-approve-forbidden',
  'tapd-auth', 'tapd-permission', 'tapd-parameters', 'tapd-api', 'tapd-workflow',
  'tapd-write-token', 'tapd-changed', 'tapd-write-unconfirmed', 'tapd-edit-parameters'])
const fail = code => Object.assign(new Error(code), { code })
const errorCode = error => errors.has(error?.code) ? error.code : 'upstream'

function httpsUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw fail('invalid-settings')
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw fail('invalid-settings')
  }
  return url.href.replace(/\/+$/, '')
}

function settings(fields, input) {
  const values = Object.create(null)
  for (const field of fields) {
    const value = input?.[field.id] ?? field.default ?? ''
    if (typeof value !== 'string' || value.length > 1024 || (field.required && !value.trim())) {
      throw fail('invalid-settings')
    }
    values[field.id] = field.type === 'url' ? httpsUrl(value.trim()) : value.trim()
  }
  return values
}

async function readBody(req) {
  if (req.headers['content-type'] !== 'application/json') throw fail('invalid-settings')
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 16_384) throw fail('invalid-settings')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw fail('invalid-settings')
  }
}

function send(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(JSON.stringify(data))
}

const exec = promisify(execFile)

export async function runCli(command, args, signal, { text = false, input } = {}) {
  const paths = [process.env.PATH]
  if (process.platform !== 'win32') {
    paths.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', homedir() + '/.local/bin')
  }
  try {
    const execution = exec(command, args, {
      cwd: tmpdir(), signal, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
      env: {
        ...process.env, PATH: paths.filter(Boolean).join(delimiter),
        GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', GLAB_NO_PROMPT: '1',
      },
    })
    if (input !== undefined) {
      const stdin = execution.child.stdin
      stdin?.on('error', () => {})
      stdin?.end(JSON.stringify(input))
    }
    const { stdout } = await execution
    return text ? stdout : JSON.parse(stdout)
  } catch (error) {
    if (signal.aborted) throw fail('timeout')
    if (error.code === 'ENOENT') throw fail('missing-cli')
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw fail('too-large')
    const stderr = String(error.stderr ?? '')
    if (/rate limit|HTTP 429/i.test(stderr)) throw fail('rate-limited')
    if (/HTTP 401|not logged in|auth login|no token/i.test(stderr)) throw fail('unauthorized')
    if (/HTTP 403|forbidden/i.test(stderr)) throw fail('forbidden')
    if (/HTTP 409/i.test(stderr)) throw fail('mr-changed')
    if (/HTTP 404/i.test(stderr)) throw fail('not-found')
    if (/HTTP (400|422)/i.test(stderr)) throw fail('invalid-request')
    throw fail('upstream')
  }
}

function validItem(item, provider) {
  if (!item || typeof item.id !== 'string' || typeof item.title !== 'string') return null
  let url
  try {
    url = httpsUrl(item.url)
  } catch {
    return null
  }
  return {
    id: item.id, title: item.title, url,
    status: item.status, statusLabel: item.statusLabel, updatedAt: item.updatedAt, project: item.project,
    terminal: item.terminal === true || undefined,
    groups: item.groups.filter(group => Object.hasOwn(provider.groups, group)),
    tapdRoles: item.tapdRoles,
    iterationId: typeof item.iterationId === 'string' ? item.iterationId : undefined,
    iterationName: typeof item.iterationName === 'string' ? item.iterationName : undefined,
    checks: item.checks, review: item.review, headSha: item.headSha,
    number: Number.isSafeInteger(item.number) && item.number > 0 ? item.number : undefined,
    labels: Array.isArray(item.labels) ? item.labels.filter(label => typeof label === 'string' && label).slice(0, 2) : undefined,
    category: typeof item.category === 'string' ? item.category : undefined,
    answered: typeof item.answered === 'boolean' ? item.answered : undefined,
    commentCount: Number.isSafeInteger(item.commentCount) && item.commentCount >= 0 ? item.commentCount : undefined,
  }
}

export function createWorkbench(credentials, cli = runCli) {
  const providers = new Map()
  const pending = new Set()
  const defaultOrder = ['tapd', 'gitlab', 'github']
  const orderKey = 'DSH_WORKBENCH_UI_ORDER_V1'
  const groupOrderKey = id => orderKey + '_' + id.toUpperCase()
  const statusKey = (id, group) => 'DSH_WORKBENCH_UI_STATUSES_' + id.toUpperCase() + '_' + group.toUpperCase()
  const key = id => 'DSH_WORKBENCH_' + id.toUpperCase().replaceAll('-', '_')
  const load = async id => {
    const stored = await credentials.resolve(key(id))
    if (!stored) return null
    try {
      const parsed = JSON.parse(stored.value)
      return typeof parsed?.enabled === 'boolean' && parsed.values ? parsed : null
    } catch {
      return null
    }
  }

  function statusGroups(provider) {
    return ['gitlab', 'tapd'].includes(provider.id) ? provider.groupTabs : undefined
  }

  function validStatuses(value) {
    return Array.isArray(value) && value.length <= 250 &&
      value.every(status => typeof status === 'string' && status.length > 0 && status.length <= 100)
  }

  async function getVisibleStatuses(provider) {
    const groups = statusGroups(provider)
    if (!groups) return undefined
    const entries = await Promise.all(groups.map(async group => {
      try {
        const value = JSON.parse((await credentials.resolve(statusKey(provider.id, group)))?.value ?? 'null')
        if (validStatuses(value)) return [group, value]
      } catch {
        // Missing or invalid settings use the connector defaults.
      }
      return null
    }))
    return Object.fromEntries(entries.filter(Boolean))
  }

  async function describe(provider) {
    const saved = await load(provider.id)
    return {
      id: provider.id, label: provider.label, fields: provider.fields, groups: provider.groups,
      defaultStatus: provider.defaultStatus,
      groupTabs: provider.groupTabs && await groupOrder(provider),
      canUpdateMr: Boolean(provider.updateMr), canApproveMr: provider.canApproveMr,
      defaultStatusByGroup: provider.defaultStatusByGroup, overviewGroup: provider.overviewGroup,
      displayStatusGroups: statusGroups(provider),
      statusOptionsByGroup: provider.statusOptionsByGroup,
      visibleStatuses: await getVisibleStatuses(provider),
      historyOnDemand: provider.historyOnDemand,
      settingsHint: provider.settingsHint?.(saved?.values),
      values: Object.fromEntries(provider.fields.map(field => [
        field.id, saved?.values[field.id] ?? field.default ?? '',
      ])),
      enabled: saved?.enabled ?? true, configured: Boolean(saved),
    }
  }

  async function describeSafely(provider) {
    try {
      return await describe(provider)
    } catch {
      return { id: provider.id, label: provider.label, fields: provider.fields, groups: provider.groups,
        defaultStatus: provider.defaultStatus, groupTabs: provider.groupTabs, defaultStatusByGroup: provider.defaultStatusByGroup,
        values: {}, enabled: false, configured: false, unavailable: true }
    }
  }

  function register(provider) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(provider.id) || providers.has(provider.id)) {
      throw new Error('Invalid or duplicate workbench connector')
    }
    providers.set(provider.id, provider)
    return () => providers.delete(provider.id)
  }

  async function update(provider, input, options) {
    if (typeof input?.enabled !== 'boolean') throw fail('invalid-settings')
    if (!input.enabled) {
      const saved = await load(provider.id)
      if (!saved) throw fail('not-configured')
      await credentials.set(key(provider.id), JSON.stringify({ ...saved, enabled: false }))
      return describe(provider)
    }
    const values = settings(provider.fields, input.values)
    provider.validate?.(values)
    await provider.check({ ...options, values })
    await credentials.set(key(provider.id), JSON.stringify({ enabled: input.enabled, values }))
    return describe(provider)
  }

  async function readOrder(key) {
    try {
      const saved = JSON.parse((await credentials.resolve(key))?.value ?? 'null')
      return Array.isArray(saved) ? saved : []
    } catch {
      return []
    }
  }

  async function groupOrder(provider) {
    const saved = await readOrder(groupOrderKey(provider.id))
    return [...new Set([...saved.filter(group => provider.groupTabs.includes(group)), ...provider.groupTabs])]
  }

  async function platformOrder() {
    const saved = await readOrder(orderKey)
    const keys = [...defaultOrder, ...providers.keys()]
    const preferred = saved.filter(id => keys.includes(id))
    return [...new Set([...preferred, ...keys])]
  }

  async function list() {
    const order = await platformOrder()
    return Promise.all(order.filter(id => providers.has(id)).map(id => describeSafely(providers.get(id))))
  }

  async function saveOrder(order) {
    if (!Array.isArray(order) || order.length !== providers.size ||
        new Set(order).size !== order.length || order.some(id => !providers.has(id))) throw fail('invalid-settings')
    // Keep the slot of an uninstalled connector when reordering those currently installed.
    let index = 0
    const values = (await platformOrder()).map(id => providers.has(id) ? order[index++] : id)
    await credentials.set(orderKey, JSON.stringify(values))
    return list()
  }

  async function saveGroupOrder(id, order) {
    const tabs = providers.get(id)?.groupTabs
    if (!tabs || !Array.isArray(order) || order.length !== tabs.length ||
        new Set(order).size !== order.length || order.some(group => !tabs.includes(group))) throw fail('invalid-settings')
    await credentials.set(groupOrderKey(id), JSON.stringify(order))
    return { groupTabs: order }
  }

  async function saveVisibleStatuses(id, group, statuses) {
    const provider = providers.get(id)
    if (!provider || !statusGroups(provider)?.includes(group) || (statuses !== null && !validStatuses(statuses))) {
      throw fail('invalid-settings')
    }
    const value = statuses === null ? null : [...new Set(statuses)]
    const key = statusKey(id, group)
    if (value === null) await credentials.unset(key)
    else await credentials.set(key, JSON.stringify(value))
    return { statuses: value }
  }

  async function run(id, action, input, signal) {
    const provider = providers.get(id)
    if (!provider) throw fail('not-found')
    if (action === 'detail' || action === 'comments' || action === 'tapd-edit-options') {
      const read = action === 'tapd-edit-options' ? 'editOptions' : action
      if (!provider[read]) throw fail('not-found')
      const saved = await load(id)
      if (!saved?.enabled) throw fail('not-configured')
      return provider[read](input, { ...saved, signal })
    }
    // Serialize saves and refreshes for this connector. Other connectors remain independent.
    if (pending.has(id)) throw fail('busy')
    pending.add(id)
    try {
      const runtime = { signal, cli: (command, args) => cli(command, args, signal) }
      if (action === 'save') return await update(provider, input, runtime)
      if (action === 'clear') {
        await credentials.unset(key(id))
        return await describe(provider)
      }
      const saved = await load(id)
      if (!saved?.enabled) throw fail('not-configured')
      const options = { ...saved, ...runtime }
      if (action === 'update-mr' && provider.updateMr) return await provider.updateMr(input, options)
      if (action === 'tapd-transition' && provider.transition) return await provider.transition(input, options)
      if (action === 'tapd-edit-details' && provider.editDetails) return await provider.editDetails(input, options)
      if (action === 'items') {
        const history = provider.historyOnDemand && ['all', 'merged', 'closed', 'locked'].includes(input.history)
          ? input.history : undefined
        const result = await provider.list({ ...options, history })
        return { ...result, items: result.items.map(item => validItem(item, provider)).filter(Boolean) }
      }
      throw fail('not-found')
    } finally {
      pending.delete(id)
    }
  }

  return { register, list, run, saveOrder, saveGroupOrder, saveVisibleStatuses }
}

export function apply(ctx) {
  const workbench = createWorkbench(ctx.credentials)
  ctx.provide('workbenchSources', { register: workbench.register, runCli })
  ctx.effect(() => workbench.register(gitlab), 'workbench: GitLab connector')
  ctx.effect(() => workbench.register(github), 'workbench: GitHub connector')
  ctx.inject(['tools', 'credentials'], scope => {
    scope.effect(() => {
      const manager = scope.get('mcpManager')
      const server = resolveServer(manager, scope.tools)
      const unregister = workbench.register(createTapd(scope.tools, manager, server.name, scope.credentials))
      return async () => {
        unregister()
        await server.dispose?.()
      }
    }, 'workbench: TAPD connector')
  })
  attachGitLabForge(ctx, runCli)
  // Public brand artwork shipped with the plugin. Each route serves one fixed file.
  // Sources: github.githubassets.com/favicons/favicon.svg, GitLab app/assets/images/logo.svg,
  // and www.tapd.cn/img/new_home/tapd-logo.svg.
  for (const brand of ['github', 'gitlab', 'tapd']) {
    const file = `brand-${brand}.png`
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: `/dsh-workbench/assets/${file}`,
      async handler(req, res) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { Allow: 'GET, HEAD' }).end()
          return
        }
        const bytes = await readFile(new URL(`./assets/${file}`, import.meta.url))
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' })
        res.end(req.method === 'HEAD' ? undefined : bytes)
      },
    }), `workbench: ${brand} artwork`)
  }
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: route,
    async handler(req, res) {
      const admission = ctx.connection.admit(req)
      if (admission.peer?.principal.kind !== 'owner') {
        send(res, 403, { error: 'forbidden' })
        return
      }
      // A simple cross-site form or image cannot execute even an authenticated action.
      if (req.headers['x-dsh-workbench'] !== '1') {
        send(res, 403, { error: 'forbidden' })
        return
      }
      try {
        if (req.method === 'GET') {
          send(res, 200, { providers: await workbench.list() })
          return
        }
        if (req.method !== 'POST') {
          send(res, 405, { error: 'not-found' })
          return
        }
        const input = await readBody(req)
        if (input?.action === 'save-order') {
          send(res, 200, { providers: await workbench.saveOrder(input.order) })
          return
        }
        if (input?.action === 'save-group-order') {
          send(res, 200, await workbench.saveGroupOrder(input.id, input.order))
          return
        }
        if (input?.action === 'save-visible-statuses') {
          send(res, 200, await workbench.saveVisibleStatuses(input.id, input.group, input.statuses))
          return
        }
        const timeout = AbortSignal.timeout(25_000)
        const disconnect = new AbortController()
        res.once('close', () => disconnect.abort())
        const signal = AbortSignal.any([timeout, disconnect.signal])
        send(res, 200, await workbench.run(input?.id, input?.action, input, signal))
      } catch (error) {
        if (!res.destroyed) send(res, 400, { error: errorCode(error) })
      }
    },
  }), 'workbench: authenticated HTTP route')
}
