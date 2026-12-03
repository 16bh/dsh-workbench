const hostname = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i
const groups = { authored: '我建的 PR', issue: '我建的 Issue', discussion: '我建的 Discussion' }

function searchQuery(type, fragment, fields) {
  return `
    query($search: String!, $cursor: String) {
      search(type: ${type}, query: $search, first: 30, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          ... on ${fragment} {
            id title url number updatedAt
            repository { nameWithOwner }
            ${fields}
          }
        }
      }
    }
  `.trim()
}

const searches = {
  authored: {
    query: searchQuery('ISSUE', 'PullRequest', `
      state isDraft reviewDecision
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    `),
    qualifiers: ['is:pr is:open', 'is:pr is:closed is:unmerged'],
    details(pr) {
      return {
        status: pr.isDraft && pr.state === 'OPEN' ? 'draft' : pr.state.toLowerCase(),
        review: pr.reviewDecision?.toLowerCase(),
        checks: pr.commits.nodes[0]?.commit.statusCheckRollup?.state.toLowerCase(),
      }
    },
  },
  issue: {
    query: searchQuery('ISSUE', 'Issue', 'state labels(first: 2) { nodes { name } } comments { totalCount }'),
    qualifiers: ['is:issue is:open', 'is:issue is:closed'],
    details(issue) {
      return {
        status: issue.state.toLowerCase(),
        labels: issue.labels?.nodes?.map(label => label?.name),
        commentCount: issue.comments.totalCount,
      }
    },
  },
  discussion: {
    query: searchQuery('DISCUSSION', 'Discussion', 'closed isAnswered category { name isAnswerable } comments { totalCount }'),
    qualifiers: ['is:open', 'is:closed'],
    details(discussion) {
      return {
        status: discussion.closed ? 'closed' : 'open',
        category: discussion.category.name,
        answered: discussion.category.isAnswerable ? discussion.isAnswered : undefined,
        commentCount: discussion.comments.totalCount,
      }
    },
  },
}

async function viewer({ values, cli }) {
  return cli('gh', ['api', '--hostname', values.host, 'user'])
}

async function searchItems(options, login, group, qualifier) {
  const { query, details } = searches[group]
  const items = []
  let cursor
  for (let page = 0; page < 4; page++) {
    const args = ['api', '--hostname', options.values.host, 'graphql',
      '-f', 'query=' + query, '-f', `search=${qualifier} author:${login} sort:updated-desc`]
    if (cursor) args.push('-f', 'cursor=' + cursor)
    const response = await options.cli('gh', args)
    const search = response.data?.search
    if (!search || response.errors?.length) throw new Error('Invalid GitHub search response')
    for (const node of search.nodes) {
      if (!node?.id || node.state === 'MERGED') continue
      items.push({
        id: node.id, title: node.title, url: node.url, number: node.number,
        project: node.repository.nameWithOwner, updatedAt: node.updatedAt, groups: [group],
        ...details(node),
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
  const resultsByGroup = await Promise.all(Object.entries(searches).map(async ([group, { qualifiers }]) => [
    group, await Promise.allSettled(qualifiers.map(qualifier => searchItems(options, user.login, group, qualifier))),
  ]))
  const unique = new Map()
  const limitedGroups = []
  const incomplete = []
  const groupErrors = {}
  for (const [group, results] of resultsByGroup) {
    const pages = results.filter(result => result.status === 'fulfilled').map(result => result.value)
    if (!pages.length) {
      groupErrors[group] = results[0].reason?.code ?? 'upstream'
      continue
    }
    if (pages.length < results.length) incomplete.push(group)
    if (pages.some(page => page.limited)) limitedGroups.push(group)
    for (const { items } of pages) {
      for (const item of items) {
        // An item can change state between the open and closed searches.
        const earlier = unique.get(item.id)
        if (!earlier || item.updatedAt >= earlier.updatedAt) unique.set(item.id, item)
      }
    }
  }
  return { items: [...unique.values()], limitedGroups, incomplete, groupErrors }
}

export const provider = {
  id: 'github', label: 'GitHub', groups, groupTabs: Object.keys(groups), defaultStatus: 'open',
  fields: [{ id: 'host', label: 'GitHub 主机（gh 已登录）', default: 'github.com', required: true }],
  validate(values) {
    if (!hostname.test(values.host)) throw Object.assign(new Error(), { code: 'invalid-settings' })
  },
  check: viewer, list,
}
