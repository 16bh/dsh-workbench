import { createForgeProvider } from './gitlab-forge.js'

const hostname = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/i
const positiveId = /^[1-9]\d{0,19}$/
const commitSha = /^[0-9a-f]{40}$/i
const groups = { mine: '我建的MR', review: '待审查的MR' }
const listCache = new Map()
const cacheDuration = 90_000
const staleDuration = 15 * 60_000
const pageSize = 100
const draftMutation = `mutation WorkbenchSetDraft($projectPath: ID!, $iid: String!, $draft: Boolean!) {
  mergeRequestSetDraft(input: { projectPath: $projectPath, iid: $iid, draft: $draft }) {
    errors
    mergeRequest { draft title updatedAt }
  }
}`

async function api({ values, cli }, endpoint, method = 'GET', fields = []) {
  return cli('glab', ['api', '--hostname', values.host, '--method', method, endpoint, ...fields])
}

async function query(options, filter, identity, state, filters) {
  const items = []
  for (let page = 1; page <= 3; page++) {
    const params = new URLSearchParams({
      scope: 'all', order_by: 'updated_at', sort: 'desc',
      per_page: String(pageSize), page: String(page), [filter]: String(identity),
      ...filters,
    })
    if (state) params.set('state', state)
    const rows = await api(options, 'merge_requests?' + params)
    if (!Array.isArray(rows)) throw new Error('Invalid GitLab MR list')
    items.push(...rows)
    if (rows.length < pageSize) return { items, limited: false }
  }
  return { items, limited: true }
}

async function reviewQueue(options, identity) {
  const withoutLikes = { 'not[my_reaction_emoji]': 'thumbsup' }
  const results = await Promise.allSettled([
    query(options, 'reviewer_id', identity, 'opened', withoutLikes),
    query(options, 'assignee_id', identity, 'opened', withoutLikes),
  ])
  const succeeded = results.filter(result => result.status === 'fulfilled')
  const throttle = results.find(result => result.status === 'rejected' && result.reason.code === 'rate-limited')
  if (throttle) throw throttle.reason
  if (!succeeded.length) throw results[0].reason
  const limited = succeeded.some(result => result.value.limited)
  const unique = new Map()
  for (const result of succeeded) {
    for (const mr of result.value.items) {
      if (mr.state === 'opened' && mr.author?.id != null && String(mr.author.id) !== String(identity)) {
        unique.set(mr.project_id + ':' + mr.iid, mr)
      }
    }
  }
  const candidates = [...unique.values()]
  const items = []
  let incomplete = succeeded.length !== results.length
  for (let offset = 0; offset < candidates.length; offset += 6) {
    if (options.signal?.aborted) return { items, limited, incomplete: true }
    const batch = await Promise.allSettled(candidates.slice(offset, offset + 6).map(async mr => {
      if (!positiveId.test(String(mr.project_id)) || !positiveId.test(String(mr.iid))) return null
      const approvals = await api(options, 'projects/' + mr.project_id + '/merge_requests/' + mr.iid + '/approvals')
      if (!Array.isArray(approvals.approved_by)) throw new Error('Invalid GitLab approval list')
      return approvals.approved_by.some(entry => String(entry.user?.id) === String(identity)) ? null : mr
    }))
    const throttle = batch.find(entry => entry.status === 'rejected' && entry.reason.code === 'rate-limited')
    if (throttle) throw throttle.reason
    for (const entry of batch) {
      if (entry.status === 'rejected') incomplete = true
      else if (entry.value) items.push(entry.value)
    }
  }
  return { items, limited, incomplete }
}

async function loadList(options, identity) {
  const state = options.history ?? 'opened'
  const queries = [query(options, 'author_id', identity, state)]
  if (!options.history) queries.push(reviewQueue(options, identity))
  const responses = await Promise.allSettled(queries)
  const throttled = responses.find(response => response.status === 'rejected' && response.reason.code === 'rate-limited')
  if (responses.every(response => response.status === 'rejected')) throw (throttled ?? responses[0]).reason
  const items = new Map()
  const incomplete = new Set()
  let limited = false
  for (const [index, response] of responses.entries()) {
    const group = index === 0 ? 'mine' : 'review'
    if (response.status === 'rejected') {
      incomplete.add(group)
      continue
    }
    if (response.value.incomplete) incomplete.add(group)
    limited ||= response.value.limited
    for (const mr of response.value.items) {
      if (group === 'mine' && String(mr.author?.id) !== String(identity)) continue
      const id = String(mr.project_id) + ':' + String(mr.iid)
      const existing = items.get(id)
      if (existing) {
        if (!existing.groups.includes(group)) existing.groups.push(group)
        continue
      }
      items.set(id, {
        id, groups: [group], title: mr.title, url: mr.web_url, updatedAt: mr.updated_at,
        project: new URL(mr.web_url).pathname.split('/-/')[0].replace(/^\/+/, '') + ' !' + mr.iid,
        status: (mr.draft ?? mr.work_in_progress) && mr.state === 'opened' ? 'draft' : mr.state,
        headSha: mr.sha,
      })
    }
  }
  return { items: [...items.values()], limited, incomplete: [...incomplete], rateLimited: Boolean(throttled) }
}

export async function list(options) {
  const user = await api(options, 'user')
  if (!positiveId.test(String(user.id))) throw new Error('Missing GitLab identity')
  const now = Date.now()
  const key = JSON.stringify([options.values.host, String(user.id), options.history ?? 'opened'])
  for (const [cacheKey, entry] of listCache) {
    if (now - entry.checkedAt >= staleDuration && now >= entry.retryAt) listCache.delete(cacheKey)
  }
  const cached = listCache.get(key)
  if (cached && now < cached.retryAt) {
    if (cached.result) return { ...cached.result, rateLimited: true, cached: true }
    throw Object.assign(new Error(), { code: 'rate-limited' })
  }
  if (cached?.result && now - cached.checkedAt < cacheDuration) return { ...cached.result, cached: true }

  let result
  try {
    result = await loadList(options, user.id)
  } catch (error) {
    if (error.code !== 'rate-limited') throw error
    listCache.set(key, { ...cached, checkedAt: cached?.checkedAt ?? now, retryAt: now + cacheDuration })
    if (cached?.result) return { ...cached.result, rateLimited: true, cached: true }
    throw error
  }
  if (result.rateLimited && cached?.result) {
    listCache.set(key, { ...cached, retryAt: now + cacheDuration })
    return { ...cached.result, rateLimited: true, cached: true }
  }
  listCache.set(key, { result, checkedAt: now, retryAt: result.rateLimited ? now + cacheDuration : 0 })
  while (listCache.size > 16) listCache.delete(listCache.keys().next().value)
  return result
}

function targetMr(input) {
  const [project, iid, extra] = typeof input.item === 'string' ? input.item.split(':') : []
  if (extra || !positiveId.test(project) || !positiveId.test(iid)) {
    throw Object.assign(new Error(), { code: 'invalid-settings' })
  }
  return { project, iid, path: 'projects/' + project + '/merge_requests/' + iid }
}

async function setDraft(options, target, mr, draft) {
  if ((mr.draft ?? mr.work_in_progress) === draft) {
    return { status: draft ? 'draft' : 'opened', title: mr.title, updatedAt: mr.updated_at }
  }
  const suffix = '!' + target.iid
  const reference = mr.references?.full
  const projectPath = typeof reference === 'string' && reference.endsWith(suffix)
    ? reference.slice(0, -suffix.length)
    : (await api(options, 'projects/' + target.project)).path_with_namespace
  if (typeof projectPath !== 'string' || !projectPath.includes('/')) {
    throw Object.assign(new Error(), { code: 'mr-changed' })
  }
  const response = await api(options, 'graphql', 'POST', [
    '--raw-field', 'query=' + draftMutation,
    '--raw-field', 'projectPath=' + projectPath,
    '--raw-field', 'iid=' + target.iid,
    '--field', 'draft=' + draft,
  ])
  const outcome = response.data?.mergeRequestSetDraft
  const updated = outcome?.mergeRequest
  if (response.errors?.length || outcome?.errors?.length || updated?.draft !== draft) {
    const messages = [...(response.errors ?? []).map(error => error.message), ...(outcome?.errors ?? [])]
    const code = messages.some(message => /permission|not authorized|not have access|not allowed/i.test(message))
      ? 'forbidden' : 'mr-update-failed'
    throw Object.assign(new Error(), { code })
  }
  return { status: draft ? 'draft' : 'opened', title: updated.title, updatedAt: updated.updatedAt }
}

export async function updateMr(input, options) {
  if (!['draft', 'ready', 'close', 'approve'].includes(input.operation)) {
    throw Object.assign(new Error(), { code: 'invalid-settings' })
  }
  const target = targetMr(input)
  const mr = await api(options, target.path)
  if (typeof input.url !== 'string' || mr.web_url !== input.url) {
    throw Object.assign(new Error(), { code: 'mr-changed' })
  }
  if (input.operation === 'approve') {
    const headSha = mr.sha ?? mr.diff_refs?.head_sha
    if (mr.state !== 'opened' || !commitSha.test(input.headSha) || input.headSha !== headSha) {
      throw Object.assign(new Error(), { code: 'mr-changed' })
    }
    const user = await api(options, 'user')
    const identity = String(user.id)
    const participants = [...(mr.assignees ?? []), ...(mr.reviewers ?? []), mr.assignee]
    if (!positiveId.test(identity) || mr.author?.id == null || identity === String(mr.author.id) ||
        !participants.some(account => String(account?.id) === identity)) {
      throw Object.assign(new Error(), { code: 'mr-approve-forbidden' })
    }
    let response
    try {
      response = await api(options, target.path + '/approve', 'POST', ['--raw-field', 'sha=' + headSha])
    } catch (error) {
      if (['unauthorized', 'forbidden'].includes(error.code)) {
        throw Object.assign(new Error(), { code: 'mr-approve-forbidden' })
      }
      throw error
    }
    if (!Array.isArray(response?.approved_by) || !response.approved_by.some(entry => String(entry.user?.id) === identity)) {
      throw Object.assign(new Error(), { code: 'mr-approve-failed' })
    }
    const key = JSON.stringify([options.values.host, identity, 'opened'])
    const cached = listCache.get(key)
    if (cached?.result) {
      const items = cached.result.items.map(item => item.id === input.item
        ? { ...item, groups: item.groups.filter(group => group !== 'review') } : item)
      listCache.set(key, { ...cached, result: { ...cached.result, items: items.filter(item => item.groups.length) } })
    }
    return { review: 'approved' }
  }
  let result
  if (input.operation === 'close') {
    if (mr.state !== 'opened' && mr.state !== 'closed') throw Object.assign(new Error(), { code: 'mr-changed' })
    const closed = mr.state === 'closed' ? mr
      : await api(options, target.path, 'PUT', ['--raw-field', 'state_event=close'])
    if (closed.state !== 'closed') throw Object.assign(new Error(), { code: 'mr-changed' })
    result = { status: 'closed', updatedAt: closed.updated_at }
  } else {
    if (mr.state !== 'opened') throw Object.assign(new Error(), { code: 'mr-changed' })
    result = await setDraft(options, target, mr, input.operation === 'draft')
  }
  for (const key of listCache.keys()) {
    if (JSON.parse(key)[0] === options.values.host) listCache.delete(key)
  }
  return result
}

export const provider = {
  id: 'gitlab', label: 'GitLab', groups, groupTabs: ['mine', 'review'], defaultStatus: 'open',
  canApproveMr: true,
  overviewGroup: 'mine',
  historyOnDemand: true,
  fields: [{ id: 'host', label: 'GitLab 主机（glab 已登录）', default: 'gitlab.com', required: true }],
  validate(values) {
    if (!hostname.test(values.host)) throw Object.assign(new Error(), { code: 'invalid-settings' })
  },
  check: options => api(options, 'user'), list, updateMr,
}

export function attachGitLabForge(ctx, runCli) {
  ctx.inject(['forge', 'credentials'], scope => {
    const configRef = 'DSH_WORKBENCH_GITLAB'
    let forgeHost
    let registration
    const forgeProvider = () => createForgeProvider(() => forgeHost, runCli)
    let revision = 0
    async function loadForgeHost() {
      const requested = ++revision
      let host
      try {
        const stored = await scope.credentials.resolve(configRef)
        const saved = stored && JSON.parse(stored.value)
        if (saved?.enabled && typeof saved.values?.host === 'string' && hostname.test(saved.values.host)) {
          host = saved.values.host.toLowerCase()
        }
      } catch {
        // A disabled or unreadable connection must not be used by Forge.
      }
      if (requested !== revision) return
      // Forge reserves each host for one provider. Leave native connections in place.
      if (host && scope.forge.viewerSources?.().some(source => source.hosts.includes(host))) host = undefined
      if (host === forgeHost) return
      forgeHost = host
      registration?.replace?.(forgeProvider())
    }
    scope.on('credentials/reference-updated', ref => {
      if (ref === configRef) return loadForgeHost()
    })
    scope.on('forge/providers-changed', name => {
      if (name === 'gitlab') return loadForgeHost()
    })
    scope.effect(async () => {
      await loadForgeHost()
      registration = scope.forge.register(forgeProvider())
      return registration
    }, 'workbench: GitLab Forge provider')
  })
}

