const hostname = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i
const query = `
  query($search: String!, $cursor: String) {
    search(type: ISSUE, query: $search, first: 30, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        ... on PullRequest {
          id title url state isDraft updatedAt reviewDecision
          repository { nameWithOwner }
          commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
        }
      }
    }
  }
`.trim()

async function viewer({ values, cli }) {
  return cli('gh', ['api', '--hostname', values.host, 'user'])
}

async function searchPullRequests(options, login, state) {
  const items = []
  let cursor
  for (let page = 0; page < 4; page++) {
    const args = ['api', '--hostname', options.values.host, 'graphql',
      '-f', 'query=' + query, '-f', 'search=is:pr is:' + state + ' author:' + login + ' sort:updated-desc']
    if (cursor) args.push('-f', 'cursor=' + cursor)
    const response = await options.cli('gh', args)
    const search = response.data?.search
    if (!search || response.errors?.length) throw new Error('Invalid GitHub search response')
    for (const pr of search.nodes) {
      if (!pr?.id) continue
      items.push({
        id: pr.id, title: pr.title, url: pr.url, project: pr.repository.nameWithOwner,
        updatedAt: pr.updatedAt, groups: ['authored'],
        status: pr.isDraft && pr.state === 'OPEN' ? 'draft' : pr.state.toLowerCase(),
        review: pr.reviewDecision?.toLowerCase(),
        checks: pr.commits.nodes[0]?.commit.statusCheckRollup?.state.toLowerCase(),
      })
    }
    if (!search.pageInfo.hasNextPage) return { items, limited: false }
    cursor = search.pageInfo.endCursor
    if (!cursor) throw new Error('Missing GitHub search cursor')
  }
  return { items, limited: true }
}

export async function list(options) {
  const user = await viewer(options)
  if (!/^[\w-]+$/.test(user.login ?? '')) throw new Error('Invalid GitHub identity')
  const results = await Promise.allSettled([
    searchPullRequests(options, user.login, 'open'),
    searchPullRequests(options, user.login, 'closed'),
  ])
  if (results.every(result => result.status === 'rejected')) throw results[0].reason
  const pages = results.filter(result => result.status === 'fulfilled').map(result => result.value)
  // The same PR can appear in both searches if it closes while the requests run.
  const unique = new Map()
  for (const item of pages.flatMap(page => page.items)) {
    const earlier = unique.get(item.id)
    if (!earlier || item.updatedAt >= earlier.updatedAt) unique.set(item.id, item)
  }
  return {
    items: [...unique.values()], limited: pages.some(page => page.limited),
    incomplete: pages.length === results.length ? [] : ['authored'],
  }
}

export const provider = {
  id: 'github', label: 'GitHub', groups: { authored: '我创建的 PR' }, defaultStatus: 'open',
  fields: [{ id: 'host', label: 'GitHub 主机（gh 已登录）', default: 'github.com', required: true }],
  validate(values) {
    if (!hostname.test(values.host)) throw Object.assign(new Error(), { code: 'invalid-settings' })
  },
  check: viewer, list,
}

