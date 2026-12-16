import { createHash } from 'node:crypto'

const sha = /^[a-f0-9]{40}$/i
const namespaceSegment = /^[a-z0-9_][a-z0-9_.-]*$/i
const unsupported = { code: 'failed', message: '请在 GitLab 工作台或网页执行此操作。' }
const stale = { code: 'stale', message: 'MR 的提交已更新，请刷新后重新查看。' }
const tooLarge = { code: 'too-large', message: 'GitLab 返回的变更超过工作台读取上限。' }
const diffStatsQuery = `query WorkbenchDiffStats($path: ID!, $iid: String!) {
  project(fullPath: $path) {
    mergeRequest(iid: $iid) { diffStatsSummary { additions deletions } }
  }
}`

function readFailure(error) {
  if (error.code === 'stale') return stale
  if (error.code === 'unauthorized' || error.code === 'missing-cli') {
    return { code: 'unauthenticated', message: '请在本机通过 glab 登录 GitLab。' }
  }
  if (error.code === 'not-found') return { code: 'not-found', message: 'GitLab 条目不存在或当前账号无权读取。' }
  if (error.code === 'too-large') return tooLarge
  return { code: 'unavailable', message: '暂时无法读取 GitLab 变更。' }
}

const uncertainReview = { ok: false, code: 'unknown', message: 'GitLab 未确认完整提交结果，请在 MR 中核对已发布的评论和评审。' }

function reviewFailure(error, written) {
  if (written) return uncertainReview
  if (error.code === 'stale' || error.code === 'mr-changed') return { ok: false, ...stale }
  if (['unauthorized', 'forbidden', 'not-found'].includes(error.code)) {
    return { ok: false, code: 'failed', message: '当前 GitLab 账号无法向此 MR 提交评审。' }
  }
  if (error.code === 'invalid-request') {
    return { ok: false, code: 'failed', message: 'GitLab 拒绝了评审内容或评论位置，请刷新后重试。' }
  }
  if (error.code === 'rate-limited') {
    return { ok: false, code: 'failed', message: 'GitLab 当前请求受限，请稍后发布。' }
  }
  return uncertainReview
}

function commentPosition(version, comment) {
  const { path, side, startLine, endLine } = comment
  if (!['L', 'R'].includes(side) || !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) ||
      startLine < 1 || endLine < startLine) return undefined
  const file = version.diffs.find(entry => (entry.deleted_file ? entry.old_path : entry.new_path) === path)
  if (!file?.diff) return undefined
  let oldLine = 0
  let newLine = 0
  let start
  let inHunk = false
  for (const line of file.diff.split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      start = undefined
      inHunk = true
      continue
    }
    if (!inHunk || ![' ', '+', '-'].includes(line[0])) continue
    const positionCode = `${oldLine}_${newLine}`
    const lines = {}
    if (line[0] !== '+') lines.old_line = oldLine++
    if (line[0] !== '-') lines.new_line = newLine++
    const selected = side === 'L' ? lines.old_line : lines.new_line
    if (selected === startLine) start = { lines, positionCode }
    if (selected !== endLine || !start) continue

    const position = {
      position_type: 'text', old_path: file.old_path, new_path: file.new_path,
      base_sha: version.base_commit_sha, start_sha: version.start_commit_sha, head_sha: version.head_commit_sha,
      ...lines,
    }
    if (startLine !== endLine) {
      const hash = createHash('sha1').update(file.new_path || file.old_path).digest('hex')
      // GitLab's line code includes both diff cursors, even on added or removed lines.
      const rangePoint = point => ({ ...point.lines, line_code: `${hash}_${point.positionCode}`,
        type: point.lines.old_line === undefined ? 'new' : point.lines.new_line === undefined ? 'old' : undefined })
      position.line_range = { start: rangePoint(start), end: rangePoint({ lines, positionCode }) }
    }
    return position
  }
}

function reviewThread(discussion, url, headSha) {
  const first = discussion.notes?.[0]
  const position = first?.position
  if (!position || position.position_type !== 'text' || typeof discussion.id !== 'string') return undefined
  const side = Number.isSafeInteger(position.new_line) ? 'R' : 'L'
  const key = side === 'R' ? 'new_line' : 'old_line'
  const path = position.new_path || position.old_path
  const endLine = position.line_range?.end?.[key] ?? position[key]
  const startLine = position.line_range?.start?.[key] ?? endLine
  if (!path || !sha.test(position.head_sha) || !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) ||
      startLine < 1 || endLine < startLine) return undefined
  const anchor = { commit: position.head_sha, startLine, endLine }
  return {
    id: discussion.id, path, side, subject: 'line', original: anchor,
    current: position.head_sha === headSha ? anchor : null,
    diffHunk: null, resolved: Boolean(first.resolved), viewerCanReply: false, viewerCanResolve: false,
    comments: discussion.notes.filter(note => !note.system && Number.isSafeInteger(note.id)).map(note => ({
      id: String(note.id), author: note.author?.username ? { login: note.author.username,
        avatarUrl: note.author.avatar_url ?? null, bot: Boolean(note.author.bot) } : null,
      body: note.body, createdAt: note.created_at, pending: false, url: url + '#note_' + note.id,
      viewerCanEdit: false, viewerCanDelete: false,
    })),
  }
}

const gitPath = path => /[\s"\\]/u.test(path) ? JSON.stringify(path) : path

function unifiedDiff(file) {
  const oldPath = gitPath('a/' + file.old_path)
  const newPath = gitPath('b/' + file.new_path)
  const lines = ['diff --git ' + oldPath + ' ' + newPath]
  if (file.new_file) lines.push('new file mode ' + file.b_mode)
  else if (file.deleted_file) lines.push('deleted file mode ' + file.a_mode)
  else if (file.a_mode !== file.b_mode) lines.push('old mode ' + file.a_mode, 'new mode ' + file.b_mode)
  if (file.renamed_file) lines.push('rename from ' + gitPath(file.old_path), 'rename to ' + gitPath(file.new_path))
  lines.push('--- ' + (file.new_file ? '/dev/null' : oldPath), '+++ ' + (file.deleted_file ? '/dev/null' : newPath))
  const patch = file.diff ?? ''
  return lines.join('\n') + '\n' + patch + (patch && !patch.endsWith('\n') ? '\n' : '')
}

function snapshot(ref, mr, stats) {
  const headSha = mr.sha ?? mr.diff_refs?.head_sha
  if (!sha.test(headSha) || !['opened', 'closed', 'merged', 'locked'].includes(mr.state)) {
    throw new Error('GitLab merge request status is not available')
  }
  return {
    ref, url: mr.web_url, title: mr.title, state: mr.state === 'opened' ? 'open' : mr.state === 'merged' ? 'merged' : 'closed',
    draft: Boolean(mr.draft ?? mr.work_in_progress), author: mr.author?.username ?? null,
    headBranch: mr.source_branch, headSha, baseBranch: mr.target_branch, baseSha: mr.diff_refs?.base_sha,
    additions: stats?.additions ?? 0, deletions: stats?.deletions ?? 0,
    mergeability: mr.has_conflicts ? 'conflicting' : 'unknown',
    mergeReady: false, mergeMethods: [], branchUpdates: [], reviewDecision: 'none', reviewers: [],
    reviewersTruncated: false, canRequestReviews: false, checks: [], checksRollup: 'none',
    checksTruncated: false, canRerunChecks: false, unresolvedThreads: 0, threadsTruncated: false,
    closingIssues: [], closingIssuesTruncated: false, updatedAt: mr.updated_at, closedAt: mr.merged_at ?? mr.closed_at ?? null,
  }
}

export function createForgeProvider(configuredHost, runCli) {
  const forge = 'workbench-gitlab'
  const host = configuredHost()
  function repository(url) {
    if (url.protocol !== 'https:' || url.host !== configuredHost() || url.username || url.password) return undefined
    const segments = url.pathname.slice(1).split('/')
    if (segments.length < 2 || !segments.every(segment => namespaceSegment.test(segment))) return undefined
    return { forge, host: url.host, owner: segments.slice(0, -1).join('/'), name: segments.at(-1) }
  }

  const projectPath = repo => repo.owner + '/' + repo.name
  const projectEndpoint = repo => 'projects/' + encodeURIComponent(projectPath(repo))
  const mrEndpoint = ref => projectEndpoint(ref.repository) + '/merge_requests/' + ref.number
  const changeRequestUrl = ref => 'https://' + ref.repository.host + '/' + projectPath(ref.repository) +
    '/-/merge_requests/' + ref.number

  function request(host, endpoint, signal, { text, input } = {}) {
    signal.throwIfAborted()
    if (host !== configuredHost()) throw Object.assign(new Error(), { code: 'not-found' })
    const args = ['api', '--hostname', host, '--method', input === undefined ? 'GET' : 'POST', endpoint]
    if (input !== undefined) args.push('--header', 'Content-Type: application/json', '--input', '-')
    return runCli('glab', args, signal, { text, input })
  }

  async function readMr(ref, signal) {
    return request(ref.repository.host, mrEndpoint(ref), signal)
  }

  async function readDiffStats(ref, signal) {
    const result = await runCli('glab', ['api', '--hostname', ref.repository.host, 'graphql',
      '-f', 'query=' + diffStatsQuery, '-f', 'path=' + projectPath(ref.repository), '-f', 'iid=' + ref.number], signal)
    signal.throwIfAborted()
    const stats = result?.data?.project?.mergeRequest?.diffStatsSummary
    return Number.isSafeInteger(stats?.additions) && stats.additions >= 0 &&
      Number.isSafeInteger(stats?.deletions) && stats.deletions >= 0 ? stats : null
  }

  async function readApprovals(ref, signal) {
    return request(ref.repository.host, mrEndpoint(ref) + '/approvals', signal)
  }

  async function readVersion(ref, headSha, signal) {
    const host = ref.repository.host
    const endpoint = mrEndpoint(ref)
    const [current] = await request(host, endpoint + '/versions?per_page=1', signal)
    if (!current || current.head_commit_sha !== headSha || !Number.isSafeInteger(current.id)) throw stale
    const version = await request(host, endpoint + '/versions/' + current.id, signal)
    const mr = await readMr(ref, signal)
    if (version.head_commit_sha !== headSha || (mr.sha ?? mr.diff_refs?.head_sha) !== headSha ||
        (mr.diff_refs?.base_sha && mr.diff_refs.base_sha !== version.base_commit_sha)) throw stale
    if (version.overflow || version.state === 'overflow' || version.diffs?.some(file => file.too_large || file.collapsed)) {
      throw tooLarge
    }
    if (version.state !== 'collected' || !Array.isArray(version.diffs)) throw new Error('GitLab diff is still being collected')
    return version
  }

  return {
    forge, hosts: host ? [host] : [], label: 'GitLab', changeRequestNoun: 'merge-request',
    repositoryFromRemote() { return undefined },
    changeRequestFromUrl(value) {
      try {
        const url = new URL(value)
        const match = url.pathname.match(/^(.*)\/-\/merge_requests\/([1-9]\d*)\/?$/)
        if (!match || !Number.isSafeInteger(Number(match[2]))) return undefined
        url.pathname = match[1]
        const repo = repository(url)
        return repo && { repository: repo, number: Number(match[2]) }
      } catch {
        return undefined
      }
    },
    changeRequestUrl,
    async fetch(refs, signal) {
      return new Map(await Promise.all(refs.map(async ref => {
        const { repository: repo, number } = ref
        const key = (forge + ':' + repo.host + '/' + projectPath(repo) + '#' + number).toLowerCase()
        try {
          const [mr, stats] = await Promise.all([
            readMr(ref, signal),
            readDiffStats(ref, signal).catch(error => { signal.throwIfAborted(); return null }),
          ])
          return [key, snapshot(ref, mr, stats)]
        } catch (error) {
          signal.throwIfAborted()
          return [key, readFailure(error)]
        }
      })))
    },
    async findByHead() { return [] },
    async readiness(host, signal) {
      try {
        await request(host, 'user', signal)
        return { state: 'ready', message: null }
      } catch (error) {
        signal.throwIfAborted()
        const failure = readFailure(error)
        return { state: failure.code === 'unauthenticated' ? 'unauthenticated' : 'unavailable', message: failure.message }
      }
    },
    async markReady() { return unsupported },
    async merge() { return unsupported },
    async diff(ref, headSha, signal) {
      try {
        const version = await readVersion(ref, headSha, signal)
        return version.diffs.map(unifiedDiff).join('')
      } catch (error) {
        signal.throwIfAborted()
        return readFailure(error)
      }
    },
    async fileText(ref, commit, path, signal) {
      try {
        const mr = await readMr(ref, signal)
        const source = commit === (mr.sha ?? mr.diff_refs?.head_sha) && Number.isSafeInteger(mr.source_project_id)
          ? 'projects/' + mr.source_project_id : projectEndpoint(ref.repository)
        return await request(ref.repository.host, source + '/repository/files/' + encodeURIComponent(path) + '/raw?ref=' +
          encodeURIComponent(commit), signal, { text: true })
      } catch (error) {
        signal.throwIfAborted()
        return readFailure(error)
      }
    },
    fileUrl(ref, commit, path) {
      return 'https://' + ref.repository.host + '/' + projectPath(ref.repository) + '/-/blob/' +
        encodeURIComponent(commit) + '/' + path.split('/').map(encodeURIComponent).join('/')
    },
    async readReview(ref, headSha, signal) {
      try {
        const [discussions, approvals] = await Promise.all([
          request(ref.repository.host, mrEndpoint(ref) + '/discussions?per_page=100', signal),
          readApprovals(ref, signal).catch(() => { signal.throwIfAborted() }),
        ])
        const mr = await readMr(ref, signal)
        if ((mr.sha ?? mr.diff_refs?.head_sha) !== headSha) return stale
        const reviewEvents = ['comment', 'request-changes']
        if (mr.state === 'opened' && (approvals?.user_can_approve === true || approvals?.user_has_approved === true)) {
          reviewEvents.push('approve')
        }
        return { headSha, viewer: null, pendingReview: null, viewerCanReview: false, reviewEvents, truncated: discussions.length === 100,
          threads: discussions.map(discussion => reviewThread(discussion, mr.web_url, headSha)).filter(Boolean) }
      } catch (error) {
        signal.throwIfAborted()
        return readFailure(error)
      }
    },
    async submitReview(ref, review, signal) {
      const single = review.kind === 'comment'
      const comments = single ? [review.comment] : review.comments
      const approve = !single && review.event === 'approve'
      const summary = single ? '' : review.event === 'request-changes' ? '**请求更改**\n\n' + review.body : review.body
      const host = ref.repository.host
      const endpoint = mrEndpoint(ref)
      const url = changeRequestUrl(ref)
      let version
      let needsApproval = false
      try {
        if (approve) {
          const approvals = await readApprovals(ref, signal)
          needsApproval = approvals.user_has_approved !== true
          if (approvals.state !== 'opened' || (needsApproval && approvals.user_can_approve !== true)) {
            return { ok: false, code: 'failed', message: '当前账号无法批准此 MR，请刷新后重试。' }
          }
        }
        if (comments.length) version = await readVersion(ref, review.headSha, signal)
        else {
          const mr = await readMr(ref, signal)
          if ((mr.sha ?? mr.diff_refs?.head_sha) !== review.headSha) throw stale
        }
      } catch (error) {
        signal.throwIfAborted()
        return { ok: false, code: error.code === 'stale' ? 'stale' : 'failed', message: readFailure(error).message }
      }
      const messages = []
      for (const comment of comments) {
        if (typeof comment.body !== 'string' || !comment.body.trim()) {
          return { ok: false, code: 'failed', message: '请填写评论内容。' }
        }
        const position = commentPosition(version, comment)
        if (!position || !sha.test(position.start_sha) || !sha.test(position.base_sha)) {
          return { ok: false, code: 'failed', message: '评论位置已变化，请刷新并重新选中变更行。' }
        }
        messages.push({ body: comment.body, position })
      }
      if (summary.trim()) messages.push({ body: summary })
      if (!messages.length && !approve) return { ok: false, code: 'failed', message: '请填写评审内容。' }

      let written = 0
      let receipt = url
      try {
        const viewer = needsApproval ? await request(host, 'user', signal) : null
        for (const input of messages) {
          if (written) {
            const mr = await readMr(ref, signal)
            if ((mr.sha ?? mr.diff_refs?.head_sha) !== review.headSha ||
                (version && mr.diff_refs?.base_sha && mr.diff_refs.base_sha !== version.base_commit_sha)) throw stale
          }
          const discussion = await request(host, endpoint + '/discussions', signal, { input })
          const note = discussion?.notes?.[0]
          if (!Number.isSafeInteger(note?.id)) return uncertainReview
          written++
          receipt = url + '#note_' + note.id
        }
        if (needsApproval) {
          const approval = await request(host, endpoint + '/approve', signal, { input: { sha: review.headSha } })
          if (viewer?.id == null || !Array.isArray(approval?.approved_by) ||
              !approval.approved_by.some(entry => String(entry.user?.id) === String(viewer.id))) return uncertainReview
        }
        return { ok: true, url: receipt }
      } catch (error) {
        return reviewFailure(error, written)
      }
    },
  }
}

