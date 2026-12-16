window.__ModuleLoader__.load({
  id: 'dsh-workbench',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const { IconBranchOutlineRegular, IconEllipsisOutlineRegular, IconListPenOutlineRegular,
      IconRefreshOutlineRegular, IconSearchOutlineRegular, Toast } = require('@deepseek-ai/dsh-client-ui-primitives')
    const h = React.createElement
    const { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } = React
    const tab = 'dsh-workbench'
    const route = '/dsh-workbench/api'
    const tapdSessionKeyPrefix = tab + ':tapd-session:'
    let openForgeReview
    let tapdSessionScope
    let tapdListPosition
    const appliedReviewDefaults = new WeakMap()
    let activeReview
    let workbenchHost = null
    const workbenchHostListeners = new Set()

    function setWorkbenchHost(node) {
      // The frame's main column survives the change from a global panel to a session.
      if (!node && activeReview) return
      const host = node?.parentElement ?? null
      if (host === workbenchHost) return
      workbenchHost = host
      for (const listener of workbenchHostListeners) listener()
    }

    function subscribeWorkbenchHost(listener) {
      workbenchHostListeners.add(listener)
      return () => workbenchHostListeners.delete(listener)
    }

    function WorkbenchSeat() {
      return h('div', { ref: setWorkbenchHost, hidden: true })
    }

    function WorkbenchContent() {
      const host = useSyncExternalStore(subscribeWorkbenchHost, () => workbenchHost)
      return host && createPortal(h('div', { className: 'dsh-wb-host' }, h(Panel)), host)
    }

    function isGitLabDiff(address) {
      const match = /^dsh-resource:\/\/forge-changes\/[^/]+\/change\/([^/]+)$/.exec(address)
      if (!match) return false
      try {
        return /\/-\/merge_requests\/\d+\/?$/.test(new URL(decodeURIComponent(match[1])).pathname)
      } catch {
        return false
      }
    }

    function gitLabReviewQueue(queue, confirmed) {
      const filtered = new WeakMap()
      const visible = record => record.kind !== 'published' || !confirmed.has(record.url)
      function withoutReceipts(snapshot, key) {
        if (!filtered.has(snapshot)) {
          const items = snapshot[key].filter(visible)
          filtered.set(snapshot, items.length === snapshot[key].length ? snapshot : { ...snapshot, [key]: items })
        }
        return filtered.get(snapshot)
      }
      return new Proxy(queue, {
        get(target, key) {
          if (key === 'getSnapshot') return () => withoutReceipts(target.getSnapshot(), 'records')
          if (key === 'fileComments') return (...args) => withoutReceipts(target.fileComments(...args), 'threads')
          // Batch results carry one link for the entire review. Its individual threads come from GitLab.
          if (key === 'finish') return submitted => target.finish(submitted)
          const member = Reflect.get(target, key, target)
          return typeof member === 'function' ? member.bind(target) : member
        },
      })
    }

    function GitLabChanges({ component, ...props }) {
      const { sidebar, tab: reviewTab } = props.useTabInfo()
      const { revision: navigationRevision, params } = reviewTab.navigation
      const choices = props.useStore(store => store.byTab[reviewTab.id])
      const review = activeReview?.address === reviewTab.contentId ? activeReview : undefined
      const expanded = sidebar.expanded
      const signal = reviewTab.signal
      useEffect(() => {
        if (!review || !params?.workbenchReview) return
        signal.addEventListener('abort', review.finish, { once: true })
        return () => signal.removeEventListener('abort', review.finish)
      }, [review, params, signal])
      useEffect(() => {
        if (review && params?.workbenchReview && !expanded) review.finish()
      }, [review, params, expanded])
      useEffect(() => {
        // Forge initializes its choices when it applies the navigation.
        if (!review || !params?.workbenchReview || !reviewTab.visible || choices?.navigated !== navigationRevision
          || appliedReviewDefaults.get(reviewTab.signal) === navigationRevision) return
        appliedReviewDefaults.set(reviewTab.signal, navigationRevision)

        if (!choices.hideTests) props.actions.toggledTests(reviewTab.id)
      }, [review, params, navigationRevision, reviewTab, choices, props.actions])
      return h(component, props)
    }

    function GitLabReviewContent({ component, ...props }) {

      const [confirmed, setConfirmed] = useState(() => new Set())
      const [revision, setRevision] = useState(0)
      const [notice, setNotice] = useState(null)
      const refreshedRevision = useRef(0)
      const queues = useMemo(() => new WeakMap(), [confirmed])
      const reviewQueue = useCallback(tab => {
        const queue = props.reviewQueue(tab)
        if (!queues.has(queue)) queues.set(queue, gitLabReviewQueue(queue, confirmed))
        return queues.get(queue)
      }, [props.reviewQueue, queues, confirmed])
      const readReview = useCallback(async (url, head, fresh, signal) => {
        const result = await props.changeRequestReview(url, head, fresh || refreshedRevision.current !== revision, signal)
        if (result.ok && !signal.aborted) {
          refreshedRevision.current = revision
          const urls = new Set(result.value.threads.flatMap(thread => thread.comments.map(comment => comment.url)))
          setConfirmed(previous => previous.size === urls.size && [...previous].every(url => urls.has(url)) ? previous : urls)
        }
        return result
      }, [props.changeRequestReview, revision])
      const submitReview = useCallback(async (url, review) => {
        const result = await props.submitReview(url, review)
        if (result.ok && (result.value.ok || result.value.code === 'unknown')) setRevision(value => value + 1)
        return result
      }, [props.submitReview])
      const translate = useCallback((key, params) => {
        const text = props.t(key, params)
        if (key === 'review.requestChanges') return text + '（' + props.t('review.commentOnly') + '）'
        return ['review.published', 'review.recheck', 'review.unknown', 'thread.openOnHost'].includes(key)
          ? text.replace('GitHub', 'GitLab') : text
      }, [props.t])
      const report = useCallback((key, params) => {
        if (key === 'review.published') setNotice(previous => (previous ?? 0) + 1)
        else props.report(key, params)
      }, [props.report])
      return h(React.Fragment, null,
        h(component, { ...props, t: translate, report, reviewQueue, submitReview, changeRequestReview: readReview }),
        notice !== null && h(Toast, { key: notice, text: translate('review.published'), tone: 'success',
          onDone: () => setNotice(previous => previous === notice ? null : previous) }),
      )
    }

    function registerGitLabForgeView(slots) {
      const body = 'sidebar.right.pane.tab'
      const title = 'sidebar.right.pane.tab.title'
      const key = '@deepseek-ai/dsh-experimental-client-ui-forge/changes'
      return slots.inject(title, () => {
        let original
        let store
        let wrapped
        let unregister
        const source = name => slots.entries(name).find(item =>
          item.options.key === key && item.locale === 'forgePanel' && item.component !== wrapped)
        const sync = () => {
          const changes = source(body)
          // Forge owns the body’s child slots. Keep its renderer and share its store with the title.
          const name = changes?.children ? title : body
          const entry = changes && source(name)
          if (entry === original && store === changes?.store) return
          original = entry
          store = changes?.store
          unregister?.()
          unregister = undefined
          if (!entry) return
          const component = name === title ? entry.component
            : props => h(GitLabReviewContent, { ...props, component: entry.component })
          wrapped = props => isGitLabDiff(props.useTabInfo().tab.contentId)
            ? h(GitLabChanges, { ...props, component }) : h(entry.component, props)
          unregister = slots.register({ name, key, priority: (entry.options.priority ?? 0) - 1,
            inject: entry.inject, store, locale: entry.locale }, wrapped)
        }
        const stopBody = slots.subscribe(body, sync)
        const stopTitle = slots.subscribe(title, sync)
        sync()
        return () => { stopBody(); stopTitle(); unregister?.() }
      })
    }
    const labels = {
      open: '开放', opened: '开放', merged: '已合并', closed: '已关闭', locked: '已锁定', draft: '草稿',
      success: '通过', failure: '失败', failed: '失败', error: '异常', pending: '等待', running: '运行中',
      expected: '等待检查', canceled: '已取消', skipped: '已跳过', manual: '需手动运行',
      approved: '已批准', changes_requested: '要求修改', review_required: '待评审',
      answered: '已解答', unanswered: '待解答', unmerged: '未合并（含已关闭）',
    }
    const mrStatusNames = {
      open: 'Open', opened: 'Open', draft: 'Draft', closed: 'Closed', merged: 'Merged', locked: 'Locked',
      unmerged: 'Unmerged (incl. closed)',
    }
    const statusName = (source, group, status) =>
      ((source?.id === 'gitlab' || (source?.id === 'github' && group === 'authored')) && mrStatusNames[status]) || display(status)
    const errors = {
      'invalid-settings': '请检查连接参数格式。',
      'missing-cli': '宿主找不到 CLI。请安装对应的 gh 或 glab，确认宿主可访问后重试。',
      'mcp-unavailable': 'TAPD MCP 工具暂不可用。可在 DSH 凭据中配置官方 API 凭据以启用备用查询。',
      'mcp-credential': '请在 DSH 本机凭据文件中添加 TAPD_ACCESS_TOKEN，或配置 TAPD 官方 API 凭据。',
      'mcp-connecting': 'TAPD MCP 正在启动。首次启动可能需要下载，请稍后再试。',
      'mcp-response': 'TAPD MCP 查询失败。请在 DSH 的 MCP 设置检查授权、工作区权限和工具版本。',
      'tapd-auth': 'TAPD 拒绝了当前凭据。请更新 DSH 的 TAPD_ACCESS_TOKEN，或配置 TAPD_API_USER 和 TAPD_API_PASSWORD，再测试连接。',
      'tapd-permission': 'TAPD 拒绝访问该接口。请确认令牌有权读取所填工作区的需求和缺陷。',
      'tapd-parameters': 'TAPD 拒绝了查询参数。请核对工作区 ID、昵称及 MCP 工具版本。',
      'tapd-api': 'TAPD 官方 API 查询失败。请检查网络和 TAPD 服务状态。',
      'tapd-workflow': 'TAPD 未返回可确认的流转规则。请刷新详情，或按住 ⌘ 单击列表标题在浏览器打开。',
      'tapd-write-token': '更新条目需要具备该工作区写权限的 TAPD 访问令牌。',
      'tapd-changed': '条目已在 TAPD 更新。请核对刷新后的详情再操作。',
      'tapd-write-unconfirmed': '暂时无法确认 TAPD 的更新结果。请核对刷新后的详情。',
      'tapd-edit-parameters': 'TAPD 无法保存所选人员或迭代。请核对当前工作区的选项。',
      'not-configured': '连接器尚未配置或已停用。',
      unauthorized: 'CLI 登录无效。请在本机终端重新登录。',
      forbidden: '没有读取权限，或 DSH 会话已失效。',
      'rate-limited': '平台请求受限，请稍后刷新。',
      timeout: '查询超时，请重试。',
      busy: '此连接器正在处理另一项操作，请稍后重试。',
      'not-found': '连接器已卸载或条目已不存在。',
      'mr-changed': 'MR 地址、状态或提交已变化。请刷新列表后再试。',
      'mr-update-failed': 'GitLab 未确认草稿状态变更。请刷新列表后重试。',
      'mr-approve-failed': 'GitLab 未确认批准。请刷新列表后重试。',
      'mr-approve-forbidden': '当前 GitLab 账号没有批准这条 MR 的权限。',
      upstream: '查询失败，请检查平台访问权限和网络。',
    }
    const display = value => value === '!closed' ? '未关闭' : (labels[value] ?? value)
    const statusKey = value => value === 'opened' ? 'open' : value
    const matchesStatus = (value, filter) => !filter || statusKey(value) === filter || (filter === 'open' && value === 'draft')
    const itemStatusKey = item => item.statusLabel || statusKey(item.status)
    function matchesItemStatus(item, filter) {
      if (filter === '!closed') return item.status !== 'closed'
      if (filter === 'unmerged') return ['open', 'draft', 'closed'].includes(item.status)
      if (filter === 'answered') return item.answered === true
      if (filter === 'unanswered') return item.answered === false && item.status === 'open'
      return item.statusLabel && filter ? item.statusLabel === filter || statusKey(item.status) === filter : matchesStatus(item.status, filter)
    }
    const defaultStatusFor = (source, group) => source?.defaultStatusByGroup?.[group] ?? source?.defaultStatus
    function visibilityKey(source, group, item) {
      return source.id === 'tapd' && group === 'story' ? itemStatusKey(item) : statusKey(item.status)
    }

    const hiddenTapdBugStatuses = new Set(['closed', 'rejected', 'resolved', 'verified'])

    function isVisible(item, source, group, filter = null) {
      const configured = source.visibleStatuses?.[group]
      if (configured) return configured.includes(visibilityKey(source, group, item)) && matchesItemStatus(item, filter)
      if (source.id === 'tapd' && (item.terminal || (group === 'bug' && hiddenTapdBugStatuses.has(item.status)))) return false
      return matchesItemStatus(item, filter ?? defaultStatusFor(source, group))
    }

    function visibilityOptions(source, group, rows) {
      const options = new Map()
      if (source.id === 'gitlab') {
        for (const value of group === 'review' ? ['open', 'draft'] : ['open', 'draft', 'merged', 'closed', 'locked']) {
          options.set(value, { value, label: statusName(source, group, value), defaultVisible: value === 'open' || value === 'draft' })
        }
      }
      for (const [value, label] of Object.entries(source.statusOptionsByGroup?.[group] ?? {})) {
        options.set(value, { value, label, defaultVisible: source.id !== 'tapd' || !hiddenTapdBugStatuses.has(value) })
      }
      for (const item of rows) {
        if (!item.groups.includes(group)) continue
        const value = visibilityKey(source, group, item)
        if (!value) continue
        const previous = options.get(value)
        if (previous && source.id === 'gitlab') continue
        options.set(value, {
          value, label: item.statusLabel || statusName(source, group, value),
          defaultVisible: Boolean(previous?.defaultVisible) || isVisible(item, { ...source, visibleStatuses: undefined }, group),
        })
      }
      for (const value of source.visibleStatuses?.[group] ?? []) {
        if (!options.has(value)) options.set(value, { value, label: statusName(source, group, value), defaultVisible: false })
      }
      return [...options.values()]
    }

    const historyPrefix = id => id + ':history:'
    const historyKey = (id, status) => historyPrefix(id) + status
    const historyStates = ['all', 'merged', 'closed', 'locked']
    function configuredHistory(source, group) {
      if (!source?.historyOnDemand || group === 'review') return undefined
      const states = source.visibleStatuses?.[group]?.filter(status => historyStates.includes(status)) ?? []
      return states.length > 1 ? 'all' : states[0]
    }
    const mergeItems = (base, history) =>
      [...new Map([...base, ...history].map(item => [item.id, item])).values()]
    const withoutHistory = (data, id) => Object.fromEntries(Object.entries(data)
      .filter(([key]) => !key.startsWith(historyPrefix(id))))
    const dateFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short' })
    const sessionDateFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short' })
    const icons = { tapd: IconListPenOutlineRegular, gitlab: IconBranchOutlineRegular, github: IconBranchOutlineRegular }
    const icon = (component, size = 16) => component && h(component, { size, 'aria-hidden': true })
    const githubLayoutKey = 'dsh-workbench.github.layout'
    const tapdRoleKey = 'dsh-workbench.tapd.role'
    const tapdRoleOptions = [['either', '包含我的'], ['owner', '处理人是我'], ['developer', '开发人员是我']]
    const githubNumber = item => item.number ?? /\/(?:pull|issues|discussions)\/(\d+)\/?(?:[?#]|$)/.exec(item.url)?.[1]
    const githubStatusOptions = {
      authored: ['open', 'unmerged'],
      issue: ['open', 'closed', ''],
      discussion: ['open', 'unanswered', 'answered', 'closed', ''],
    }

    function PlatformIcon({ id }) {
      return h('span', { className: 'dsh-wb-platform-icon', 'data-source': id, 'aria-hidden': true },
        icon(icons[id] ?? IconListPenOutlineRegular, 17))
    }

    function Badge({ value, prefix, label }) {
      const tone = ['failure', 'failed', 'error', 'changes_requested'].includes(value) ? 'error'
        : ['open', 'opened', 'success', 'approved', 'answered'].includes(value) ? 'success'
        : ['merged', 'running'].includes(value) ? 'accent'
        : ['pending', 'review_required', 'expected', 'unanswered'].includes(value) ? 'warning' : 'neutral'
      return h('span', { className: 'dsh-wb-badge', 'data-tone': tone },
        prefix ? prefix + ' · ' + (label ?? display(value)) : (label ?? display(value)))
    }

    async function request(body, signal) {
      const headers = { 'x-dsh-workbench': '1' }
      const init = { credentials: 'same-origin', headers, cache: 'no-store', signal }
      if (body) {
        headers['content-type'] = 'application/json'
        init.method = 'POST'
        init.body = JSON.stringify(body)
      }
      const response = await fetch(new URL(route, document.baseURI).href, init)
      if (response.status === 403) throw new Error(errors.forbidden)
      const data = await response.json()
      if (!response.ok) throw Object.assign(new Error(errors[data.error] ?? errors.upstream), { code: data.error })
      return data
    }

    function SortableTabs({ className, label, tabs, selected, onSelect, onReorder, busy }) {
      const draggedId = useRef(null)
      const [dragging, setDragging] = useState(null)
      const [target, setTarget] = useState(null)
      const sortable = tabs.length > 1 && !busy
      const draggedIndex = tabs.findIndex(tab => tab.id === dragging)

      function endDrag() {
        draggedId.current = null
        setDragging(null)
        setTarget(null)
      }

      return h('nav', { className, 'aria-label': label, onDragLeave: event => {
        if (!event.relatedTarget || !event.currentTarget.contains(event.relatedTarget)) setTarget(null)
      } }, tabs.map(({ id, label, ariaLabel, count }, index) => {
        const position = target === id && draggedIndex >= 0 && draggedIndex !== index
          ? (draggedIndex < index ? 'after' : 'before') : undefined
        return h('button', {
          key: id, type: 'button', 'aria-pressed': selected === id, 'aria-label': ariaLabel,
          draggable: sortable, title: sortable ? '拖拽调整顺序' : undefined,
          'data-dragging': dragging === id || undefined, 'data-drop-position': position,
          onClick: () => onSelect(id),
          onDragStart: event => {
            if (!sortable) {
              event.preventDefault()
              return
            }
            draggedId.current = id
            event.dataTransfer.effectAllowed = 'move'
            event.dataTransfer.setData('text/plain', id)
            setDragging(id)
          },
          onDragOver: event => {
            if (!sortable || !draggedId.current) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'move'
            setTarget(id)
          },
          onDrop: event => {
            const source = draggedId.current
            if (!sortable || !source) return
            event.preventDefault()
            endDrag()
            const from = tabs.findIndex(tab => tab.id === source)
            if (from < 0 || from === index) return
            const order = tabs.map(tab => tab.id)
            order.splice(from, 1)
            order.splice(index, 0, source)
            onReorder(order)
          },
          onDragEnd: endDrag,
        }, label, count != null && h('span', { className: 'dsh-wb-count' }, count))
      }))
    }

    function OrderSettings({ title, entries, onSave }) {
      const [order, setOrder] = useState(entries)
      const [pending, setPending] = useState(false)
      const [notice, setNotice] = useState('')
      const [failed, setFailed] = useState(false)
      const changed = order.some((entry, index) => entry.id !== entries[index]?.id)

      function move(index, direction) {
        const next = [...order]
        const destination = index + direction
        next[index] = order[destination]
        next[destination] = order[index]
        setOrder(next)
        setNotice('')
      }

      async function save() {
        setPending(true)
        setNotice('')
        setFailed(false)
        try {
          setOrder(await onSave(order.map(entry => entry.id)))
          setNotice('排序已保存')
        } catch (error) {
          setFailed(true)
          setNotice(error.message)
        } finally {
          setPending(false)
        }
      }

      return h('section', { className: 'dsh-wb-settings', 'aria-label': title },
        h('h3', null, title),
        h('ol', { className: 'dsh-wb-order' }, order.map((source, index) =>
          h('li', { key: source.id, className: 'dsh-wb-order-row' },
            h('span', null, source.label),
            h('div', { className: 'dsh-wb-actions' },
              h('button', { type: 'button', disabled: pending || index === 0,
                'aria-label': '上移 ' + source.label, onClick: () => move(index, -1) }, '上移'),
              h('button', { type: 'button', disabled: pending || index === order.length - 1,
                'aria-label': '下移 ' + source.label, onClick: () => move(index, 1) }, '下移'))))),
        h('div', { className: 'dsh-wb-setting-actions' },
          h('button', { type: 'button', className: 'dsh-wb-primary', disabled: pending || !changed,
            onClick: save }, pending ? '保存中…' : '保存排序')),
        notice && h('p', { className: 'dsh-wb-message', role: failed ? 'alert' : 'status' }, notice),
      )
    }

    function StatusSettings({ title, options, saved, onSave }) {
      const [draft, setDraft] = useState(null)
      const [pending, setPending] = useState(false)
      const [feedback, setFeedback] = useState(null)
      const values = draft ?? saved ?? options.filter(option => option.defaultVisible).map(option => option.value)

      function toggle(value, checked) {
        setDraft(checked ? [...values, value] : values.filter(entry => entry !== value))
        setFeedback(null)
      }

      async function save(statuses) {
        setPending(true)
        setFeedback(null)
        try {
          await onSave(statuses)
          setDraft(null)
          setFeedback({ text: statuses === null ? '已恢复默认状态' : '显示状态已保存' })
        } catch (error) {
          setFeedback({ text: error.message, error: true })
        } finally {
          setPending(false)
        }
      }

      return h('section', { className: 'dsh-wb-settings', 'aria-label': title },
        h('h3', null, title),
        options.length ? h('div', { className: 'dsh-wb-status-choices' },
          options.map(({ value, label }) => h('label', { key: value, className: 'dsh-wb-check' },
            h('input', { type: 'checkbox', checked: values.includes(value), disabled: pending,
              onChange: event => toggle(value, event.target.checked) }), label)))
          : h('p', { className: 'dsh-wb-meta' }, '工作台读取到条目后会列出可选状态。'),
        h('div', { className: 'dsh-wb-setting-actions' },
          h('button', { type: 'button', className: 'dsh-wb-primary', disabled: !options.length || pending || draft === null,
            onClick: () => save(values) }, pending ? '保存中…' : '保存状态'),
          (draft || saved) && h('button', { type: 'button', className: 'dsh-wb-quiet', disabled: pending,
            onClick: () => saved ? save(null) : setDraft(null) }, '恢复默认')),
        feedback && h('p', { className: 'dsh-wb-message', role: feedback.error ? 'alert' : 'status' }, feedback.text),
      )
    }

    function ConnectorSettings({ provider, onSave }) {
      const [values, setValues] = useState(provider.values)
      const [enabled, setEnabled] = useState(provider.enabled)
      const [pending, setPending] = useState(false)
      const [confirmClear, setConfirmClear] = useState(false)
      const [notice, setNotice] = useState(null)

      async function submit(action) {
        setPending(true)
        setNotice(null)
        try {
          const result = await request({ id: provider.id, action, values, enabled })
          setValues(result.values)
          setEnabled(result.enabled)
          setConfirmClear(false)
          setNotice({
            text: action === 'clear' ? '配置已清除' : enabled ? '连接测试通过，配置已保存' : '已停用',
          })
          onSave(result)
        } catch (error) {
          setNotice({ text: error.message, error: true })
        } finally {
          setPending(false)
        }
      }

      return h('form', { className: 'dsh-wb-settings', onSubmit: event => {
        event.preventDefault()
        if (!pending && !confirmClear) submit('save')
      } },
        h('div', { className: 'dsh-wb-source-head' },
          h('h3', null, h(PlatformIcon, { id: provider.id }), provider.label),
          h('span', { className: 'dsh-wb-meta' }, provider.configured ? (provider.enabled ? '已启用' : '已停用') : '未配置')),
        provider.settingsHint && !notice && h('p', { className: 'dsh-wb-message', role: 'status' },
          errors[provider.settingsHint]),
        h('div', { className: 'dsh-wb-form-fields' }, provider.fields.map(field => h('label', { key: field.id },
          field.label,
          h('input', {
            className: 'dsh-wb-field', type: field.type ?? 'text', value: values[field.id] ?? '',
            placeholder: field.placeholder, disabled: pending, required: enabled && field.required,
            onChange: event => setValues(previous => ({ ...previous, [field.id]: event.target.value })),
          }),
        ))),
        provider.configured && h('label', { className: 'dsh-wb-check' },
          h('input', { type: 'checkbox', checked: enabled, disabled: pending,
            onChange: event => setEnabled(event.target.checked) }), '启用'),
        h('div', { className: 'dsh-wb-setting-actions' },
          h('button', { type: 'submit', className: 'dsh-wb-primary', disabled: pending || confirmClear },
            pending ? '处理中…' : enabled ? '测试并保存' : '保存'),
          provider.configured && !confirmClear && h('button', { type: 'button', className: 'dsh-wb-quiet', disabled: pending,
            onClick: () => setConfirmClear(true) }, '清除配置')),
        confirmClear && h('div', { className: 'dsh-wb-confirm', role: 'group', 'aria-label': '确认清除配置' },
          h('p', null, `清除 ${provider.label} 的本机连接配置？`),
          h('div', { className: 'dsh-wb-actions' },
            h('button', { type: 'button', disabled: pending, onClick: () => setConfirmClear(false) }, '取消'),
            h('button', { type: 'button', className: 'dsh-wb-danger', disabled: pending,
              onClick: () => submit('clear') }, '确认清除'))),
        notice && h('p', { className: 'dsh-wb-message', role: notice.error ? 'alert' : 'status' }, notice.text),
      )
    }

    function singleLineTitle(item) {
      return item.title.replace(/[\r\n]+/g, ' ') || '未命名'
    }

    function tapdSessionKey(item) {
      return tapdSessionKeyPrefix + new URL(item.url).origin + ':' + item.id
    }

    function withTapdSessionLock(key, operation) {
      if (!navigator.locks) return operation(key)
      return navigator.locks.request(key, { ifAvailable: true }, lock => {
        if (!lock) throw new Error('这条 TAPD 正在处理，请稍后重试。')
        return operation(key)
      })
    }

    function parseTapdBinding(value) {
      if (!value) return null
      if (!value.startsWith('{')) return { sessionId: value }
      try {
        const binding = JSON.parse(value)
        return typeof binding?.sessionId === 'string' ? binding : null
      } catch {
        return null
      }
    }

    function readTapdBinding(item) {
      try {
        return parseTapdBinding(localStorage.getItem(tapdSessionKey(item)))
      } catch {
        return null
      }
    }

    function useTapdSessionSnapshot(source) {
      return useSyncExternalStore(
        useCallback(listener => source?.subscribe(listener) ?? (() => {}), [source]),
        () => source?.getSnapshot())
    }

    function TapdSessionPicker({ item, scope, binding, size, onCancel, onBound }) {
      const { sessions, workspaces } = scope
      const catalog = useTapdSessionSnapshot(sessions.list)
      const workspaceList = useTapdSessionSnapshot(workspaces.list)
      const bindingId = binding?.sessionId
      const options = useMemo(() => {
        const archived = new Set(workspaceList.archivedSessionIds)
        const workspaceTitles = new Map(workspaceList.items.flatMap(workspace =>
          workspace.sessionIds.map(id => [id, workspace.title])))
        return catalog.ids.map(id => catalog.byId[id])
          .filter(session => session && session.origin !== 'subagent' && !archived.has(session.id))
          .sort((a, b) => (b.id === bindingId) - (a.id === bindingId) || b.updatedAt - a.updatedAt)
          .map(session => ({
            id: session.id, title: session.displayTitle, workspace: workspaceTitles.get(session.id),
            time: session.updatedAt > 0 ? sessionDateFormat.format(session.updatedAt) : '',
            blank: session.blank ? session.id.slice(-6) : '',
          }))
      }, [bindingId, catalog, workspaceList])
      const key = tapdSessionKey(item)
      const optionGroup = useId()
      const [query, setQuery] = useState('')
      const [selected, setSelected] = useState(bindingId)
      const [pending, setPending] = useState(false)
      const [error, setError] = useState('')
      const terms = query.normalize('NFKC').toLowerCase().trim().split(/\s+/)
      const matching = options.filter(({ title, workspace }) => {
        const text = [title, workspace].join(' ').normalize('NFKC').toLowerCase()
        return terms.every(term => text.includes(term))
      })
      const canSave = !pending && selected !== bindingId && matching.some(option => option.id === selected)

      useEffect(() => {
        if (sessions.list.getSnapshot().phase === 'ready') return
        let cancelled = false
        sessions.refresh().then(() => {
          if (sessions.list.getSnapshot().phase !== 'ready') throw new Error()
        }).catch(() => {
          if (!cancelled) setError('暂时无法读取 DSH 会话，请重试。')
        })
        return () => { cancelled = true }
      }, [sessions])

      async function save(event) {
        event.preventDefault()
        if (!canSave) return
        setPending(true)
        setError('')
        try {
          await withTapdSessionLock(key, () => {
            if (!sessions.list.getSnapshot().ids.includes(selected)
              || workspaces.list.getSnapshot().archivedSessionIds.includes(selected)) {
              throw new Error('所选会话已归档或删除，请重新选择。')
            }
            if (parseTapdBinding(localStorage.getItem(key))?.sessionId !== bindingId) {
              throw new Error('绑定已变更，请重新打开菜单。')
            }
            localStorage.setItem(key, selected)
          })
          onBound(bindingId ? '已更换会话绑定' : '已绑定 DSH 会话')
        } catch (failure) {
          setError(failure.message || '无法保存会话绑定，请重试。')
        } finally {
          setPending(false)
        }
      }

      const label = bindingId ? '更换绑定' : '绑定已有会话'
      return h('form', { className: 'dsh-wb-session-picker', style: size, 'aria-label': label, onSubmit: save },
        h('input', { type: 'search', className: 'dsh-wb-field', 'aria-label': '按标题或工作区搜索会话',
          placeholder: '按标题或工作区搜索', value: query, autoFocus: true, disabled: pending,
          onChange: event => setQuery(event.target.value),
          onKeyDown: event => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
            event.preventDefault()
          } }),
        matching.length > 0
          ? h('div', { className: 'dsh-wb-session-options', role: 'radiogroup', 'aria-label': '选择 DSH 会话' },
            matching.map(option => h('label', { key: option.id, className: 'dsh-wb-session-option',
              'data-selected': option.id === selected },
            h('input', { type: 'radio', name: optionGroup, value: option.id, checked: option.id === selected, disabled: pending,
              onChange: () => setSelected(option.id) }),
            h('span', { className: 'dsh-wb-session-option-label' }, option.title,
              h('span', { className: 'dsh-wb-meta' },
                [option.workspace, option.time, option.blank].filter(Boolean).join(' · '))),
            option.id === bindingId && h('span', { className: 'dsh-wb-meta' }, '当前绑定'))))
          : !error && h('p', { className: 'dsh-wb-meta', role: 'status' },
            catalog.phase !== 'ready' ? '正在读取会话…' : options.length ? '没有匹配的会话' : '没有可绑定的会话'),
        error && h('p', { role: 'alert' }, error),
        h('div', { className: 'dsh-wb-actions' },
          h('button', { type: 'button', disabled: pending, onClick: onCancel }, '取消'),
          h('button', { type: 'submit', className: 'dsh-wb-primary', disabled: !canSave }, '保存绑定')))
    }

    async function openOrCreateTapdSession(scope, item, rememberList) {
      const { sessions, workspaces, uiSession, uiWorkspace, layout } = scope
      return withTapdSessionLock(tapdSessionKey(item), async key => {
        const navigation = layout.beginNavigation()
        const binding = parseTapdBinding(localStorage.getItem(key))
        let sessionId = binding?.sessionId
        const prompt = '处理 TAPD：' + singleLineTitle(item) + '\n' + item.url

        function open() {
          if (navigation.aborted) return
          rememberList()
          uiWorkspace.openSession(sessionId)
        }

        if (sessionId && !sessions.list.getSnapshot().ids.includes(sessionId)) {
          await sessions.refresh()
          const catalog = sessions.list.getSnapshot()
          if (catalog.phase !== 'ready') throw new Error('暂时无法读取 DSH 会话，请重试。')
          if (!catalog.ids.includes(sessionId)) sessionId = null
        }

        const workspaceList = workspaces.list.getSnapshot()
        if (sessionId && !workspaceList.archivedSessionIds.includes(sessionId)) {
          if (binding.firstPromptFailed && !navigation.aborted) {
            const input = scope.get('conversation')?.input
            if (input) await sessions.using(sessionId, { source: 'dsh-workbench' }, async reference => {
              const session = await reference.ready
              if (navigation.aborted) return
              const result = input.requestDraftInitialization(session, { prompt, whenDraftExists: 'append' })
              if (result === 'applied') localStorage.setItem(key, sessionId)
              // Open while retained so navigation can acquire the same draft.
              open()
            })
            else open()
          } else open()
          return
        }

        const current = uiSession.adapter.current.getSnapshot().key
        const workspace = workspaceList.items.find(entry => entry.sessionIds.includes(current))
          ?? await workspaces.initializeDefault()
        sessionId = await sessions.create({ workspaceId: workspace.workspaceId })
        localStorage.setItem(key, sessionId)

        try {
          const result = await sessions.using(sessionId, { source: 'dsh-workbench' }, async reference => {
            const session = await reference.ready
            return session.session.prompt([{ type: 'text', text: prompt }], 'queue')
          })
          if (!result.ok) throw new Error('首条消息发送失败')
        } catch {
          localStorage.setItem(key, JSON.stringify({ sessionId, firstPromptFailed: true }))
          throw new Error('首条消息发送失败。继续会话可打开待发送草稿。')
        }
        open()
      })
    }

    function Item({ item, provider, activeGroup, showKind, grouped, onMrUpdate, onCopy, onBindSession, onOpenTapd, rememberTapdList, tapdSelected, sessionCatalog, archivedTapdSessions }) {
      const [menu, setMenu] = useState(null)
      const [bindingSession, setBindingSession] = useState(null)
      const [confirmClose, setConfirmClose] = useState(false)
      const [pending, setPending] = useState(false)
      const [error, setError] = useState('')
      const actions = useRef(null)
      const menuButton = useRef(null)
      const isTapd = provider.id === 'tapd'
      const isGitLab = provider.id === 'gitlab'
      const canCopy = isTapd || isGitLab
      const canEdit = provider.canUpdateMr && matchesStatus(item.status, 'open')
      const canApprove = canEdit && provider.canApproveMr && activeGroup === 'review' && item.groups.includes('review')
      const canOpenForge = isGitLab && Boolean(openForgeReview)
      const binding = isTapd && tapdSessionScope ? readTapdBinding(item) : null
      const boundSessionId = binding?.sessionId
      const archived = archivedTapdSessions.has(boundSessionId)
      const catalogReady = sessionCatalog?.phase === 'ready'
      const session = sessionCatalog?.byId[boundSessionId]
      const hasActiveSession = Boolean(boundSessionId && !archived && sessionCatalog?.ids.includes(boundSessionId))
      const sessionAction = hasActiveSession ? '继续会话'
        : binding && !archived && !catalogReady ? '检查会话' : '新建会话'
      const sessionLabel = hasActiveSession ? '已绑定会话 · ' + (session?.displayTitle || 'DSH 会话')
        : archived ? '原会话已归档' : binding && catalogReady ? '原会话已删除' : ''

      function dismissMenu() {
        setMenu(null)
        setConfirmClose(false)
        setBindingSession(null)
      }

      useEffect(() => {
        if (!menu || pending) return
        function dismiss(event) {
          if (!actions.current?.contains(event.target)) dismissMenu()
        }
        document.addEventListener('pointerdown', dismiss)
        return () => document.removeEventListener('pointerdown', dismiss)
      }, [menu, pending])

      function placeMenu(height) {
        const button = menuButton.current
        const pane = button.closest('.dsh-wb-scroll')?.getBoundingClientRect()
        const rect = button.getBoundingClientRect()
        const below = (pane?.bottom ?? window.innerHeight) - rect.bottom
        const above = rect.top - (pane?.top ?? 0)
        const direction = below < height && above > below ? 'above' : 'below'
        setMenu(direction)
        return { maxBlockSize: Math.max(0, (direction === 'above' ? above : below) - 16),
          maxInlineSize: Math.max(0, rect.right - (pane?.left ?? 0) - 12) }
      }

      function toggleMenu() {
        if (menu) {
          dismissMenu()
          return
        }
        if (isTapd) placeMenu(binding ? 118 : tapdSessionScope ? 80 : 48)
        else placeMenu(canApprove ? 150 : canEdit ? 120 : 48)
      }

      function showSessionPicker() {
        setError('')
        setBindingSession(placeMenu(330))
      }

      useEffect(() => {
        if (!bindingSession) return
        const resize = () => setBindingSession(placeMenu(330))
        window.addEventListener('resize', resize)
        return () => window.removeEventListener('resize', resize)
      }, [Boolean(bindingSession)])

      async function unbindSession() {
        setPending(true)
        setError('')
        try {
          await withTapdSessionLock(tapdSessionKey(item), key => {
            if (parseTapdBinding(localStorage.getItem(key))?.sessionId !== boundSessionId) {
              throw new Error('绑定已变更，请重新打开菜单。')
            }
            localStorage.removeItem(key)
          })
          cancelMenu()
          onBindSession('已解除会话绑定')
        } catch (failure) {
          setError(failure.message || '无法解除会话绑定，请重试。')
        } finally {
          setPending(false)
        }
      }

      async function copyReference() {
        setError('')
        try {
          const title = singleLineTitle(item)
          await navigator.clipboard.writeText(isTapd ? '【' + title + '】\n' + item.url : item.url + '  ' + title)
          if (actions.current?.contains(document.activeElement)) menuButton.current?.focus({ preventScroll: true })
          dismissMenu()
          onCopy()
        } catch {
          setError('复制失败，请检查剪贴板权限后重试。')
        }
      }

      async function unarchiveSession() {
        dismissMenu()
        setPending(true)
        setError('')
        try {
          await withTapdSessionLock(tapdSessionKey(item), key => {
            if (parseTapdBinding(localStorage.getItem(key))?.sessionId !== boundSessionId) {
              throw new Error('绑定已变更，请重试。')
            }
            return tapdSessionScope.uiWorkspace.unarchiveSession(boundSessionId)
          })
        } catch (failure) {
          setError(failure.message || '无法取消会话归档，请重试。')
        } finally {
          setPending(false)
        }
      }

      async function openTapd() {
        dismissMenu()
        setPending(true)
        setError('')
        try {
          await openOrCreateTapdSession(tapdSessionScope, item, rememberTapdList)
        } catch (failure) {
          setError(failure.message || '无法打开 DSH 会话，请重试。')
        } finally {
          setPending(false)
        }
      }

      async function update(operation) {
        if (operation !== 'close') dismissMenu()
        setPending(true)
        setError('')
        try {
          const result = await request({ id: provider.id, action: 'update-mr', item: item.id, url: item.url,
            operation, headSha: item.headSha })
          dismissMenu()
          onMrUpdate(provider.id, item.id, result)
        } catch (failure) {
          setError(failure.message)
        } finally {
          setPending(false)
        }
      }

      async function openReview(trigger) {
        setMenu(null)
        setPending(true)
        setError('')
        try {
          await openForgeReview(item.url, trigger)
        } catch (failure) {
          setError(failure.message)
        } finally {
          setPending(false)
        }
      }

      function cancelMenu() {
        if (pending) return
        dismissMenu()
        if (confirmClose) setError('')
        menuButton.current?.focus({ preventScroll: true })
      }

      function onEscape(event) {
        if (event.key !== 'Escape' || !menu) return
        event.stopPropagation()
        cancelMenu()
      }

      const date = item.updatedAt ? new Date(item.updatedAt) : null
      const dateText = date && !Number.isNaN(date.getTime()) ? dateFormat.format(date) : ''
      const isDraft = item.status === 'draft'
      const number = provider.id === 'github' ? githubNumber(item) : undefined
      return h('li', { className: 'dsh-wb-row' },
        h('div', { className: 'dsh-wb-item-head' },
          h('a', {
            className: 'dsh-wb-title', href: item.url, target: '_blank', rel: 'noopener noreferrer',
            'aria-current': tapdSelected || undefined,
            onClick: isTapd || canOpenForge ? event => {
              if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
              event.preventDefault()
              if (isTapd) onOpenTapd(item, event.currentTarget)
              else if (!pending && !confirmClose) openReview(event.currentTarget)
            } : undefined,
          },
            item.title || '未命名'),
          (canEdit || canCopy) && h('div', {
            className: 'dsh-wb-mr-actions', onKeyDown: onEscape, ref: actions,
            onBlur: event => {
              if (!pending && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) dismissMenu()
            },
          },
            h('button', {
              className: 'dsh-wb-mr-trigger', type: 'button', ref: menuButton, 'aria-label': isTapd ? '更多 TAPD 操作' : '更多 MR 操作',
              'aria-expanded': Boolean(menu), disabled: pending, onClick: toggleMenu,
            }, icon(IconEllipsisOutlineRegular) || '⋯'),
            menu && h('div', { className: 'dsh-wb-mr-menu', 'data-direction': menu, role: 'group', 'aria-label': isTapd ? 'TAPD 操作' : 'MR 操作' },
              canCopy && !bindingSession && h('button', { type: 'button', disabled: confirmClose, onClick: copyReference }, '复制标题和链接'),
              isTapd && tapdSessionScope && !bindingSession && h('button', { type: 'button', disabled: pending,
                onClick: showSessionPicker }, binding ? '更换绑定' : '绑定已有会话'),
              binding && !bindingSession && h('button', { type: 'button', disabled: pending,
                onClick: unbindSession }, '解除绑定'),
              bindingSession && tapdSessionScope && h(TapdSessionPicker, { key: boundSessionId ?? '', item, scope: tapdSessionScope,
                binding, size: bindingSession, onCancel: cancelMenu,
                onBound: message => { cancelMenu(); onBindSession(message) } }),
              canApprove && h('button', { type: 'button', disabled: confirmClose, onClick: () => update('approve') }, 'Approve'),
              canEdit && h('button', { type: 'button', disabled: confirmClose, onClick: () => update(isDraft ? 'ready' : 'draft') },
                isDraft ? 'Mark as ready' : 'Mark as draft'),
              canEdit && h('div', { className: 'dsh-wb-mr-close' },
                h('button', { type: 'button', className: 'dsh-wb-danger', 'data-confirming': confirmClose,
                  onClick: () => { setConfirmClose(true); setError('') } }, 'Close merge request'),
                confirmClose && h('div', {
                  className: 'dsh-wb-mr-close-confirm', role: 'group', 'aria-label': '确认关闭 MR',
                },
                  h('button', { type: 'button', className: 'dsh-wb-danger', disabled: pending,
                    onClick: event => { if (event.detail < 2) update('close') } }, pending ? '正在关闭…' : '确认关闭'),
                  h('button', { type: 'button', autoFocus: true, disabled: pending, onClick: cancelMenu }, '取消')))))),
        h('div', { className: 'dsh-wb-row-foot' },
          h('div', { className: 'dsh-wb-meta dsh-wb-row-meta' },
            showKind && h('span', { className: 'dsh-wb-kind' }, provider.groups[item.groups[0]]),
            !grouped && item.project && h('span', null, item.project),
            item.iterationId && h('span', null, '迭代 · ' + (item.iterationName || item.iterationId)),
            number && h('span', null, '#' + number),
            dateText && h('time', { dateTime: date.toISOString(), title: date.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) }, dateText),
            item.labels?.map(label => h('span', { key: label }, label)),
            item.category && h('span', null, item.category),
            item.commentCount !== undefined && h('span', null,
              item.commentCount + (item.groups.includes('discussion') ? ' 条回复' : ' 条评论'))),
          h('div', { className: 'dsh-wb-tags' },
            (item.status || item.statusLabel) && h(Badge, { value: item.status,
              label: item.statusLabel || statusName(provider, item.groups[0], item.status) }),
            typeof item.answered === 'boolean' && h(Badge, { value: item.answered ? 'answered' : 'unanswered' }),
            item.checks && h(Badge, { value: item.checks, prefix: '检查' }),
            item.review && h(Badge, { value: item.review, prefix: '评审' }),
            pending && !confirmClose && h('span', { role: 'status' }, '处理中…'))),
        isTapd && tapdSessionScope && h('div', { className: 'dsh-wb-session-row' },
          sessionLabel && h('span', { className: 'dsh-wb-meta dsh-wb-session-caption', title: sessionLabel }, sessionLabel),
          archived && h('button', { className: 'dsh-wb-quiet dsh-wb-session-trigger', type: 'button',
            disabled: pending, onClick: unarchiveSession }, '取消归档'),
          h('button', { className: 'dsh-wb-quiet dsh-wb-session-trigger', type: 'button',
            disabled: pending, onClick: openTapd }, sessionAction)),
        hasActiveSession && binding?.firstPromptFailed && h('p', { className: 'dsh-wb-meta dsh-wb-session-warning' }, '首条消息发送失败'),
        error && h('p', { role: 'alert' }, error),
      )
    }

    function ItemList({ items, grouped, renderRow }) {
      if (!grouped) return h('ul', { className: 'dsh-wb-results' }, items.map(item => renderRow(item)))
      const repositories = new Map()
      for (const item of items) {
        const project = item.project || '未识别的仓库'
        if (!repositories.has(project)) repositories.set(project, [])
        repositories.get(project).push(item)
      }
      return h('div', { className: 'dsh-wb-repositories' }, [...repositories].map(([project, rows]) =>
        h('details', { className: 'dsh-wb-repository', key: project, open: true },
          h('summary', null, h('span', null, project), h('span', { className: 'dsh-wb-count' }, rows.length + ' 条')),
          h('ul', { className: 'dsh-wb-results' }, rows.map(item => renderRow(item, true))))))
    }

    const tapdHtmlTags = new Set(['p', 'div', 'span', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'del',
      'blockquote', 'ol', 'ul', 'li', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
      'pre', 'code', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr'])
    const tapdIgnoredTags = new Set(['script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'template'])

    function TapdRichText({ value, empty }) {
      const content = useMemo(() => {
        if (typeof value !== 'string' || !value.trim()) return empty
        const template = document.createElement('template')
        template.innerHTML = value
        function render(node, key) {
          if (node.nodeType === Node.TEXT_NODE) return node.textContent
          const tag = node.localName
          if (!tag || tapdIgnoredTags.has(tag)) return null
          if (tag === 'a' || tag === 'img') {
            let url
            try { url = new URL(node.getAttribute(tag === 'a' ? 'href' : 'src') || '') } catch {}
            const label = tag === 'img' ? node.getAttribute('alt') || '打开图片' : node.textContent
            return url && /^https?:$/.test(url.protocol) && !url.username && !url.password
              ? h('a', { key, href: url.href, target: '_blank', rel: 'noopener noreferrer' }, label || url.hostname)
              : label
          }
          const children = Array.from(node.childNodes, render)
          if (!tapdHtmlTags.has(tag)) return h(React.Fragment, { key }, children)
          if (tag === 'br' || tag === 'hr') return h(tag, { key })
          const props = { key }
          if (tag === 'td' || tag === 'th') {
            props.colSpan = Math.max(1, Math.min(100, Number(node.getAttribute('colspan')) || 1))
            props.rowSpan = Math.max(1, Math.min(100, Number(node.getAttribute('rowspan')) || 1))
          }
          return h(tag, props, children)
        }
        return Array.from(template.content.childNodes, render)
      }, [value, empty])
      return h('div', { className: 'dsh-wb-tapd-richtext' }, content)
    }

    function TapdPeopleField({ label, value, required, members, disabled, onChange }) {
      const listId = useId()
      const inputRef = useRef(null)
      const [search, setSearch] = useState('')
      const [showMatches, setShowMatches] = useState(false)
      const [activeIndex, setActiveIndex] = useState(-1)
      const selected = [...new Set(value.split(/[;；,，|]/).map(name => name.trim()).filter(Boolean))]
      const normalize = text => text.normalize('NFKC').trim().toLowerCase()
      const accounts = ({ account, aliases }) => [account, ...(aliases ?? [])].filter(Boolean)
      const query = normalize(search)
      const matches = query ? members
        .map(member => typeof member === 'string' ? { name: member } : member)
        .filter(member => !selected.includes(member.name)
          && (normalize(member.name).includes(query) || accounts(member).some(account => normalize(account).includes(query)))) : []
      const exactName = matches.find(({ name }) => normalize(name) === query)
      const exactAccounts = matches.filter(member => accounts(member).some(account => normalize(account) === query))
      const exact = exactName ?? (exactAccounts.length === 1 ? exactAccounts[0] : undefined)
      const expanded = showMatches && matches.length > 0
      const active = expanded ? matches[activeIndex] : undefined

      function update(names) {
        onChange(names.length ? names.join(';') + ';' : '')
      }

      function add(member) {
        if (!member) return
        update([...selected, member.name])
        inputRef.current.setCustomValidity('')
        setSearch('')
        setActiveIndex(-1)
        inputRef.current.focus()
      }

      function onKeyDown(event) {
        if (event.nativeEvent.isComposing) return
        if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && matches.length) {
          event.preventDefault()
          setShowMatches(true)
          const step = event.key === 'ArrowDown' ? 1 : -1
          const next = activeIndex < 0 && step < 0 ? matches.length - 1 : activeIndex + step
          setActiveIndex(Math.max(0, Math.min(matches.length - 1, next)))
        } else if (event.key === 'Enter' && (active || exact)) {
          event.preventDefault()
          add(active ?? exact)
        } else if (event.key === 'Escape' && showMatches && query) {
          event.preventDefault()
          setShowMatches(false)
          setActiveIndex(-1)
        }
      }

      useEffect(() => {
        if (active) document.getElementById(listId + '-' + activeIndex)?.scrollIntoView({ block: 'nearest' })
      }, [active?.name, activeIndex, listId])

      return h('fieldset', { className: 'dsh-wb-tapd-people', disabled },
        h('legend', null, label),
        selected.length > 0 && h('div', { className: 'dsh-wb-actions' },
          selected.map(name => h('button', { key: name, type: 'button', className: 'dsh-wb-quiet',
            'aria-label': '移除 ' + name, onClick: () => update(selected.filter(person => person !== name)) }, name + ' ×'))),
        h('div', { className: 'dsh-wb-tapd-people-search' },
          h('input', { ref: inputRef, className: 'dsh-wb-field', value: search, role: 'combobox',
            required: required && !selected.length, 'aria-label': label, placeholder: '搜索昵称或账号',
            'aria-autocomplete': 'list', 'aria-expanded': expanded, 'aria-controls': expanded ? listId : undefined,
            'aria-activedescendant': active ? listId + '-' + activeIndex : undefined,
            onFocus: () => setShowMatches(true),
            onBlur: () => { setShowMatches(false); setActiveIndex(-1) },
            onChange: event => {
              const input = event.currentTarget
              input.setCustomValidity(input.value.trim() ? '请从搜索结果选择项目成员。' : '')
              setSearch(input.value)
              setActiveIndex(-1)
              setShowMatches(true)
            },
            onKeyDown }),
          h('button', { type: 'button', disabled: !exact, 'aria-label': '添加 ' + label, onClick: () => add(exact) }, '添加')),
        expanded && h('ul', { id: listId, role: 'listbox', 'aria-label': '匹配成员', className: 'dsh-wb-tapd-people-results' },
          matches.map((member, index) => {
            const account = accounts(member).find(value => normalize(value).includes(query)) ?? member.account
            return h('li', { key: member.name, id: listId + '-' + index, role: 'option',
              'aria-selected': activeIndex === index,
              onMouseDown: event => event.preventDefault(),
              onClick: () => add(member),
            }, h('span', null, member.name), account && account !== member.name
              && h('span', { className: 'dsh-wb-meta' }, account))
          })),
        showMatches && query && !matches.length && h('p', { className: 'dsh-wb-meta', role: 'status' }, '没有匹配的项目成员'))
    }

    function TapdTransitionField({ field, value, members, disabled, onChange }) {
      const label = field.label + (field.required ? '（必填）' : '')
      if (field.inputType === 'people' && members?.length) {
        return h(TapdPeopleField, { label, value, required: field.required, members, disabled, onChange })
      }
      const timeInput = field.inputType === 'date' || field.inputType === 'datetime-local'
      return h('label', null, h('span', null, label),
        h('input', { className: 'dsh-wb-field', value, required: field.required, disabled,
          type: timeInput ? field.inputType : 'text', step: field.inputType === 'datetime-local' ? 1 : undefined,
          placeholder: field.inputType === 'people' ? '填写 TAPD 成员昵称' : undefined,
          onChange: event => onChange(event.target.value) }))
    }

    function TapdDetail({ item, onClose, onUpdated }) {
      const [detail, setDetail] = useState(null)
      const [detailError, setDetailError] = useState('')
      const [revision, setRevision] = useState(0)
      const [comments, setComments] = useState({ rows: [], page: 0, hasMore: false, loading: true, error: '' })
      const [choice, setChoice] = useState('')
      const [fields, setFields] = useState({})
      const [writing, setWriting] = useState(false)
      const [feedback, setFeedback] = useState(null)
      const [editing, setEditing] = useState(false)
      const [editOptions, setEditOptions] = useState(null)
      const [editError, setEditError] = useState('')
      const [editFields, setEditFields] = useState({})
      const closeButton = useRef(null)
      const editButton = useRef(null)
      const step = choice === '' ? null : detail?.steps[Number(choice)]
      const readRequest = useCallback((action, values, signal) =>
        request({ id: 'tapd', action, item: item.id, ...values }, signal), [item.id])

      useEffect(() => { closeButton.current?.focus({ preventScroll: true }) }, [])

      useEffect(() => {
        const abort = new AbortController()
        setDetail(null)
        setDetailError('')
        readRequest('detail', {}, abort.signal).then(value => {
          if (!abort.signal.aborted) setDetail(value)
        }).catch(error => {
          if (!abort.signal.aborted) setDetailError(error.message)
        })
        return () => abort.abort()
      }, [readRequest, revision])

      const loadComments = useCallback(async (page, signal) => {
        setComments(previous => ({ ...previous, loading: true, error: '' }))
        try {
          const result = await readRequest('comments', { page }, signal)
          if (signal?.aborted) return
          setComments(previous => {
            const rows = new Map((page === 1 ? [] : previous.rows).map(row => [row.id, row]))
            for (const row of result.comments) rows.set(row.id, row)
            return { rows: [...rows.values()], page, hasMore: result.hasMore, loading: false, error: '' }
          })
        } catch (error) {
          if (!signal?.aborted) setComments(previous => ({ ...previous, loading: false, error: error.message }))
        }
      }, [readRequest])

      useEffect(() => {
        const abort = new AbortController()
        loadComments(1, abort.signal)
        return () => abort.abort()
      }, [loadComments])

      useEffect(() => {
        if (!editing) return
        const abort = new AbortController()
        readRequest('tapd-edit-options', {}, abort.signal).then(options => {
          if (!abort.signal.aborted) setEditOptions(options)
        }).catch(error => {
          if (!abort.signal.aborted) setEditError(error.message)
        })
        return () => abort.abort()
      }, [editing, readRequest])

      function choose(value) {
        setChoice(value)
        setFeedback(null)
        setFields(Object.fromEntries((detail?.steps[Number(value)]?.fields ?? []).map(field => [field.key, field.value])))
      }

      function reloadDetail() {
        setChoice('')
        setEditing(false)
        setRevision(previous => previous + 1)
      }

      async function save(action, input, message) {
        if (writing) return
        setWriting(true)
        setFeedback(null)
        try {
          const result = await readRequest(action, {
            from: detail.status, modified: detail.modified, ...input,
          })
          setFeedback({ text: message(result) })
          reloadDetail()
          onUpdated()
        } catch (error) {
          setFeedback({ text: error.message, error: true })
          if (error.code === 'tapd-changed' || error.code === 'tapd-write-unconfirmed') {
            reloadDetail()
            onUpdated()
          }
        } finally {
          setWriting(false)
        }
      }

      function move(event) {
        event.preventDefault()
        if (step && !step.browserOnly) {
          save('tapd-transition', { to: step.status, name: step.name, fields }, result => '已流转至 ' + result.statusLabel)
        }
      }

      function setEditField(key, value) {
        setEditFields(previous => {
          const updated = { ...previous }
          if (value === (detail[key] ?? '')) delete updated[key]
          else updated[key] = value
          return updated
        })
      }

      function startEditing() {
        if (!detail?.canEditDetails) return
        choose('')
        setEditOptions(null)
        setEditError('')
        setEditFields({})
        setEditing(true)
      }

      function cancelEditing() {
        setEditing(false)
        requestAnimationFrame(() => editButton.current?.focus())
      }

      const currentIterationId = detail ? (detail.iterationId ?? '') : item.iterationId
      const currentIterationName = detail?.iterationName || (currentIterationId === item.iterationId && item.iterationName) || currentIterationId
      const editIterationId = editFields.iterationId ?? currentIterationId
      const iterations = editOptions?.iterations ?? []
      const assignmentLabels = { owner: '处理人', developer: '开发人员' }
      const canReadAssignments = typeof detail?.canEditDetails === 'boolean'
      return h('aside', { className: 'dsh-wb-tapd-detail', 'aria-label': 'TAPD 详情',
        onKeyDown: event => {
          if (event.key === 'Escape' && !event.defaultPrevented) {
            event.stopPropagation()
            if (editing) {
              if (!writing) cancelEditing()
            } else onClose()
          }
        },
      },
        h('header', { className: 'dsh-wb-tapd-detail-head' },
          h('div', { className: 'dsh-wb-actions' },
            h('span', { className: 'dsh-wb-meta' }, item.groups.includes('bug') ? 'TAPD 缺陷' : 'TAPD 需求'),
            h('button', { type: 'button', ref: closeButton, className: 'dsh-wb-quiet', onClick: onClose, 'aria-label': '关闭 TAPD 详情' }, '×')),
          h('h2', null, detail?.title || item.title),
          h('div', { className: 'dsh-wb-row-meta' },
            h(Badge, { value: detail?.status || item.status, label: detail?.statusLabel || item.statusLabel }))),
        h('div', { className: 'dsh-wb-tapd-detail-body' },
          feedback && h('p', { className: 'dsh-wb-notice', role: feedback.error ? 'alert' : 'status' }, feedback.text),
          detailError && h('div', { className: 'dsh-wb-actions' },
            h('p', { role: 'alert' }, detailError),
            h('button', { type: 'button', onClick: reloadDetail }, '重试详情')),
          !detail && !detailError && h('p', { className: 'dsh-wb-meta', role: 'status' }, '正在读取详情…'),
          detail && h('section', { className: 'dsh-wb-tapd-section', 'aria-label': '人员与迭代' },
            !editing ? h(React.Fragment, null,
              h('div', { className: 'dsh-wb-actions dsh-wb-tapd-edit-head' },
                h('h3', null, '人员与迭代'),
                detail.canEditDetails && h('button', { type: 'button', ref: editButton, className: 'dsh-wb-quiet',
                  onClick: startEditing, disabled: writing }, '编辑')),
              h('div', { className: 'dsh-wb-meta dsh-wb-row-meta' },
                Object.entries(assignmentLabels).filter(([key]) => canReadAssignments || key === 'owner').map(([key, label]) =>
                  h('span', { key }, label + ' · ' + (detail[key]?.split(/[;；,，|]/).map(name => name.trim()).filter(Boolean).join('、') || '未设置'))),
                canReadAssignments && h('span', null, '迭代 · ' + (currentIterationName || '未设置'))),
              !canReadAssignments && h('p', { className: 'dsh-wb-meta', role: 'status' },
                '完全退出并重新打开 DSH，即可查看和编辑开发人员与迭代。'))
              : h('form', { className: 'dsh-wb-tapd-flow', onSubmit: event => {
                event.preventDefault()
                if (Object.keys(editFields).length) save('tapd-edit-details', { fields: editFields }, () => '已保存人员与迭代')
              } },
                h('h3', null, '编辑人员与迭代'),
                editError && h('p', { role: 'alert' }, editError),
                !editOptions && !editError && h('p', { className: 'dsh-wb-meta', role: 'status' }, '正在读取工作区成员和迭代…'),
                editOptions && h(React.Fragment, null,
                  !editOptions.members.length && h('p', { className: 'dsh-wb-meta' }, '未能读取工作区成员，可移除现有人员。'),
                  Object.entries(assignmentLabels).map(([key, label]) => h(TapdPeopleField, {
                    key, label, value: editFields[key] ?? detail[key] ?? '', members: editOptions.members, disabled: writing,
                    onChange: value => setEditField(key, value),
                  })),
                  h('label', null, h('span', null, '迭代'), h('select', { className: 'dsh-wb-field', value: editIterationId || '',
                    disabled: writing || !editOptions.iterations, onChange: event => setEditField('iterationId', event.target.value) },
                  h('option', { value: '' }, '未设置'),
                  currentIterationId && !iterations.some(iteration => iteration.id === currentIterationId)
                    && h('option', { value: currentIterationId }, currentIterationName),
                  iterations.map(({ id, name }) => h('option', { key: id, value: id }, name)))),
                  !editOptions.iterations && h('p', { className: 'dsh-wb-meta' }, '未能读取工作区迭代。')),
                h('div', { className: 'dsh-wb-actions' },
                  h('button', { type: 'submit', className: 'dsh-wb-primary', disabled: writing || !Object.keys(editFields).length },
                    writing ? '保存中…' : '保存'),
                  h('button', { type: 'button', className: 'dsh-wb-quiet', disabled: writing, onClick: cancelEditing }, '取消')))),
          detail && h('section', { className: 'dsh-wb-tapd-section' },
            h('h3', null, '流转'),
            detail.workflowError ? h('div', { className: 'dsh-wb-actions' },
              h('p', { role: 'alert' }, errors[detail.workflowError] ?? errors['tapd-workflow']),
              h('button', { type: 'button', onClick: reloadDetail }, '重新读取流转规则'))
              : !detail.canWrite ? h('p', { className: 'dsh-wb-meta' }, errors['tapd-write-token'])
              : detail.steps.length === 0 ? h('p', { className: 'dsh-wb-meta' }, '当前没有下一步流转。')
              : h('form', { onSubmit: move, className: 'dsh-wb-tapd-flow' },
                h('select', { className: 'dsh-wb-field', value: choice, disabled: writing || editing, 'aria-label': '选择下一步',
                  onChange: event => choose(event.target.value) },
                  h('option', { value: '' }, '选择下一步'),
                  detail.steps.map((entry, index) => h('option', { key: index, value: index },
                    entry.name === entry.label ? entry.label : entry.name + ' · ' + entry.label))),
                step?.browserOnly && h('p', { className: 'dsh-wb-meta' }, '此步骤需要在 TAPD 网页处理。按住 ⌘ 单击列表标题可打开网页。'),
                step && !step.browserOnly && h(React.Fragment, null,
                  step.fields.map(field => h(TapdTransitionField, { key: choice + ':' + field.key, field,
                    value: fields[field.key], members: detail.members, disabled: writing,
                    onChange: value => setFields(previous => ({ ...previous, [field.key]: value })) })),
                  h('div', { className: 'dsh-wb-actions' },
                    h('button', { type: 'submit', className: 'dsh-wb-primary', disabled: writing }, writing ? '提交中…' : '确认流转'),
                    h('button', { type: 'button', className: 'dsh-wb-quiet', disabled: writing, onClick: () => choose('') }, '取消'))))),
          detail && h('section', { className: 'dsh-wb-tapd-section' },
            h('h3', null, '描述'),
            h(TapdRichText, { value: detail.description, empty: '暂无描述' })),
          h('section', { className: 'dsh-wb-tapd-section' },
            h('h3', null, '评论'),
            comments.rows.map(row => h('article', { key: row.id, className: 'dsh-wb-tapd-comment' },
              h('div', { className: 'dsh-wb-row-meta' }, h('strong', null, row.author), h('span', { className: 'dsh-wb-meta' }, row.created)),
              h(TapdRichText, { value: row.description, empty: '暂无内容' }))),
            comments.loading && h('p', { className: 'dsh-wb-meta', role: 'status' }, '正在读取评论…'),
            !comments.loading && !comments.error && !comments.rows.length && h('p', { className: 'dsh-wb-meta' }, '暂无评论'),
            comments.error && h('p', { role: 'alert' }, comments.error),
            (comments.error || comments.hasMore) && h('button', { type: 'button', disabled: comments.loading,
              onClick: () => loadComments(comments.page + 1) }, comments.error ? '重试评论' : '加载更多评论'))))
    }

    function Panel() {
      const restoreTapdList = useRef(tapdListPosition)
      const [providers, setProviders] = useState([])
      const [data, setData] = useState({})
      const [view, setView] = useState(restoreTapdList.current ? 'tapd' : null)
      const [group, setGroup] = useState(restoreTapdList.current?.group ?? '')
      const [status, setStatus] = useState(restoreTapdList.current?.status ?? null)
      const [search, setSearch] = useState(restoreTapdList.current?.search ?? '')
      const [tapdRole, setTapdRole] = useState(() => {
        try {
          const saved = localStorage.getItem(tapdRoleKey)
          return tapdRoleOptions.some(([value]) => value === saved) ? saved : 'either'
        } catch { return 'either' }
      })
      const [githubLayout, setGitHubLayout] = useState(() => {
        try { return localStorage.getItem(githubLayoutKey) === 'flat' ? 'flat' : 'grouped' }
        catch { return 'grouped' }
      })
      const [retrying, setRetrying] = useState(null)
      const [settingsId, setSettingsId] = useState(null)
      const [pending, setPending] = useState(true)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [orderChange, setOrderChange] = useState(null)
      const [orderError, setOrderError] = useState('')
      const [version, setVersion] = useState(0)
      const [tapdDetail, setTapdDetail] = useState(null)
      const tapdTrigger = useRef(null)
      const scrollPane = useRef(null)
      const [historyLoading, setHistoryLoading] = useState(false)

      async function refresh() {
        setPending(true)
        setError('')
        setNotice('')
        setOrderError('')
        try {
          const { providers: fresh } = await request()
          setProviders(fresh)
          setVersion(previous => previous + 1)
          await Promise.all(fresh.filter(source => source.enabled && source.configured).map(source => loadSource(source)))
          const history = fresh.find(source => source.id === historyId && source.enabled && source.configured)
          if (history) await loadSource(history, historyStatus)
        } catch (failure) {
          setError(failure.message)
        } finally {
          setPending(false)
        }
      }

      async function loadSource(source, history) {
        const key = history ? historyKey(source.id, history) : source.id
        if (history) setHistoryLoading(true)
        try {
          const result = await request({ id: source.id, action: 'items', history })
          setData(previous => ({ ...previous, [key]: result }))
        } catch (failure) {
          setData(previous => {
            const last = previous[key]
            const result = source.historyOnDemand && failure.code === 'rate-limited' && last && !last.error
              ? { ...last, rateLimited: true, cached: true }
              : { error: failure.message, items: [] }
            return { ...previous, [key]: result }
          })
        } finally {
          if (history) setHistoryLoading(false)
        }
      }

      useEffect(() => { refresh() }, [])

      function onSave(source) {
        setProviders(previous => previous.map(entry => entry.id === source.id ? source : entry))
        setData(previous => ({ ...withoutHistory(previous, source.id), [source.id]: undefined }))
        setVersion(previous => previous + 1)
        if (source.enabled && source.configured) loadSource(source)
      }

      function selectSource(id) {
        if (id !== 'tapd') setTapdDetail(null)
        setView(id)
        setGroup('')
        setStatus(null)
      }

      function selectGroup(id) {
        setTapdDetail(null)
        setView(active.id)
        setGroup(id)
        setStatus(null)
        if (active.id === 'github') setSearch('')
      }

      function selectStatus(value) {
        setView(active.id)
        setStatus(active.id === 'github' && value === defaultStatus ? null : value)
      }

      function changeGitHubLayout(value) {
        setGitHubLayout(value)
        scrollPane.current?.scrollTo(0, 0)
        try { localStorage.setItem(githubLayoutKey, value) } catch { /* keep the in-memory choice */ }
      }

      function selectTapdRole(value) {
        setTapdRole(value)
        scrollPane.current?.scrollTo(0, 0)
        try { localStorage.setItem(tapdRoleKey, value) } catch { /* keep the in-memory choice */ }
      }

      function matchesTapdRole(item) {
        return tapdRole === 'either' || item.tapdRoles?.includes(tapdRole)
      }

      function updateSearch(value) {
        setSearch(value)
        scrollPane.current?.scrollTo(0, 0)
      }

      function openTapdDetail(item, trigger) {
        tapdTrigger.current = trigger
        setTapdDetail(item)
      }

      function closeTapdDetail() {
        setTapdDetail(null)
        requestAnimationFrame(() => tapdTrigger.current?.focus({ preventScroll: true }))
      }

      function onMrUpdate(id, itemId, result) {
        const notice = { closed: 'MR 已关闭', draft: 'MR 已标记为草稿', opened: 'MR 已标记为就绪' }
        const approved = result.review === 'approved'
        setNotice(approved ? 'MR 已批准' : notice[result.status])
        setData(previous => {
          const source = previous[id]
          if (!source) return previous
          const items = source.items.map(row => row.id === itemId
            ? { ...row, ...result, groups: approved || result.status === 'closed'
              ? row.groups.filter(value => value !== 'review') : row.groups }
            : row).filter(row => row.groups.length > 0)
          return { ...withoutHistory(previous, id), [id]: { ...source, items } }
        })
      }

      async function savePlatformOrder(order) {
        const result = await request({ action: 'save-order', order })
        setProviders(previous => result.providers.map(source => previous.find(entry => entry.id === source.id) ?? source))
        return result.providers
      }

      const groupEntries = (source, tabs = source.groupTabs) => tabs.map(id => ({ id, label: source.groups[id] }))

      async function saveTabOrder(source, order) {
        const { groupTabs } = await request({ id: source.id, action: 'save-group-order', order })
        setProviders(previous => previous.map(entry => entry.id === source.id ? { ...entry, groupTabs } : entry))
        return groupEntries(source, groupTabs)
      }

      async function reorderTabs(order, source) {
        if (orderChange || pending) return
        if (!selected && active) setView(active.id)
        if (source && activeGroup) setGroup(activeGroup)
        setOrderChange({ provider: source?.id ?? null, order })
        setOrderError('')
        setNotice('')
        try {
          if (source) await saveTabOrder(source, order)
          else await savePlatformOrder(order)
          setNotice('排序已保存')
        } catch (failure) {
          setOrderError('排序保存失败。' + failure.message)
        } finally {
          setOrderChange(null)
        }
      }

      async function saveGroupStatuses(source, group, statuses) {
        const result = await request({ id: source.id, action: 'save-visible-statuses', group, statuses })
        setProviders(previous => previous.map(entry => entry.id === source.id
          ? { ...entry, visibleStatuses: { ...entry.visibleStatuses, [group]: result.statuses } }
          : entry))
        setStatus(null)
      }

      const selected = providers.find(source => source.id === view)
      const active = selected ?? providers[0]
      const setting = providers.find(source => source.id === settingsId)
      const editingOrder = settingsId === 'order'
      const editingStatuses = settingsId === 'statuses'
      const inSettings = editingOrder || editingStatuses || Boolean(setting)
      const sessionScope = !inSettings && active?.id === 'tapd' ? tapdSessionScope : undefined
      const sessionCatalog = useTapdSessionSnapshot(sessionScope?.sessions.list)
      const archivedSessionIds = useTapdSessionSnapshot(sessionScope?.workspaces.list)?.archivedSessionIds
      const archivedTapdSessions = useMemo(() => new Set(archivedSessionIds), [archivedSessionIds])
      const [, refreshBindings] = useState(0)
      useEffect(() => {
        if (!sessionScope) return
        function syncBinding(event) {
          if (event.key === null || event.key.startsWith(tapdSessionKeyPrefix)) {
            refreshBindings(revision => revision + 1)
          }
        }
        window.addEventListener('storage', syncBinding)
        return () => window.removeEventListener('storage', syncBinding)
      }, [sessionScope])
      const groupTabs = active?.groupTabs
      const explicitGroup = selected && group
      const activeGroup = explicitGroup || groupTabs?.[0]
      useLayoutEffect(() => {
        if (!restoreTapdList.current) scrollPane.current?.scrollTo(0, 0)
      }, [active?.id, activeGroup, status, settingsId])
      useLayoutEffect(() => {
        const saved = restoreTapdList.current
        if (!saved || pending) return
        restoreTapdList.current = null
        if (tapdListPosition === saved) tapdListPosition = undefined
        if (!inSettings && active?.id === 'tapd' && activeGroup === saved.group
          && status === saved.status && search === saved.search) scrollPane.current?.scrollTo(0, saved.scroll)
      }, [pending, inSettings, active?.id, activeGroup, status, search])

      function rememberTapdList() {
        tapdListPosition = { group: activeGroup, status, search, scroll: scrollPane.current?.scrollTop ?? 0 }
      }
      const hasTypes = active && Object.keys(active.groups).length > 1
      const allowedStatuses = active?.visibleStatuses?.[activeGroup]
      const defaultStatus = allowedStatuses ? '' : defaultStatusFor(active, activeGroup)
      const manualStatus = selected ? status : null
      const selectedStatus = manualStatus ?? defaultStatus ?? ''
      const searchTerms = search.normalize('NFKC').toLowerCase().trim().split(/\s+/).filter(Boolean)
      const hasTapdRoleFilter = active?.id === 'tapd' && tapdRole !== 'either'
      const hasFilters = searchTerms.length > 0 || manualStatus !== null || hasTapdRoleFilter
      const canShowHistory = activeGroup !== 'review' && active?.historyOnDemand
      const automaticHistory = configuredHistory(active, activeGroup)
      const historyStatus = manualStatus || automaticHistory || (!allowedStatuses && manualStatus === '' ? 'all' : undefined)
      const historySource = canShowHistory && historyStates.includes(historyStatus) ? active : undefined
      const historyId = historySource?.id
      const activeHistoryKey = historyId && historyKey(historyId, historyStatus)
      const hasHistory = activeHistoryKey && Boolean(data[activeHistoryKey])
      const openResult = historyId && Boolean(data[historyId])
      useEffect(() => {
        if (!pending && !inSettings && !historyLoading && !hasHistory && openResult && historySource?.configured && historySource.enabled) {
          loadSource(historySource, historyStatus)
        }
      }, [pending, inSettings, historyLoading, activeHistoryKey, hasHistory, openResult, historySource?.configured, historySource?.enabled])
      const savedStatusOptions = allowedStatuses && visibilityOptions(active, activeGroup, data[active.id]?.items ?? [])
        .filter(option => allowedStatuses.includes(option.value))
      const statuses = [...new Set([
        defaultStatus,
        ...(canShowHistory ? ['open', 'merged', 'closed', 'locked'] : []),
        ...(data[active?.id]?.items ?? []).filter(item => (!activeGroup || item.groups.includes(activeGroup)) &&
          (active?.id !== 'tapd' || (matchesTapdRole(item) && isVisible(item, active, activeGroup || item.groups[0], '')))).map(itemStatusKey),
      ].filter(Boolean))]
      if (selectedStatus && !statuses.includes(selectedStatus)) statuses.push(selectedStatus)
      const githubStatuses = active?.id === 'github' && githubStatusOptions[activeGroup]
      const options = (label, values, value, setValue) => h('select', {
        className: 'dsh-wb-field', 'aria-label': label, value, onChange: event => setValue(event.target.value),
      }, values.map(([key, title]) => h('option', { key, value: key }, title)))

      async function retrySource(source, history) {
        setRetrying(source.id)
        try {
          await loadSource(source, history)
        } finally {
          setRetrying(null)
        }
      }

      function renderSource(source) {
        const result = data[source.id === historyId ? activeHistoryKey : source.id]
        const groupForSource = activeGroup
        const groupError = result?.groupErrors?.[groupForSource]
        const sourceError = result?.error ?? (groupError && (errors[groupError] ?? errors.upstream))
        const isGitHub = source.id === 'github'
        const grouped = isGitHub && githubLayout === 'grouped'
        const visibleRows = source.id === historyId && allowedStatuses && !manualStatus && result && !result.error
          ? mergeItems(data[source.id]?.items ?? [], result.items)
          : result?.items ?? []
        const items = visibleRows.filter(item => {
          if (groupForSource && !item.groups.includes(groupForSource)) return false
          if (source.id === 'tapd' && !matchesTapdRole(item)) return false
          if (!isVisible(item, source, groupForSource ?? item.groups[0], manualStatus)) return false
          if (!searchTerms.length) return true
          const number = isGitHub && githubNumber(item)
          const searchable = [item.title, item.project, item.iterationName, item.id, number && '#' + number].filter(Boolean)
            .join(' ').normalize('NFKC').toLowerCase()
          return searchTerms.every(term => searchable.includes(term))
        }).sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
        const needsSetup = !source.configured || !source.enabled
        const heading = groupForSource ? source.groups[groupForSource] : source.label
        const retryPending = pending || historyLoading || retrying !== null
        return h('section', { key: source.id, className: 'dsh-wb-source' },
          h('div', { className: 'dsh-wb-source-head' },
            h('h3', null, h(PlatformIcon, { id: source.id }), heading),
            !needsSetup && result && !sourceError && h('span', { className: 'dsh-wb-count' }, items.length + ' 条')),
          needsSetup && h('div', { className: 'dsh-wb-empty' },
            h('p', { role: source.unavailable ? 'alert' : undefined }, source.unavailable ? '无法读取本机连接配置'
              : source.configured ? '连接已停用' : '尚未配置连接'),
            !source.unavailable && h('button', { type: 'button',
              onClick: () => setSettingsId(source.id) }, source.configured ? '管理连接' : '配置 ' + source.label)),
          !needsSetup && !result && h('p', { className: 'dsh-wb-empty', role: 'status' }, '读取中…'),
          !needsSetup && sourceError && h('div', { className: 'dsh-wb-empty' },
            h('p', { role: 'alert' }, sourceError),
            h('button', { type: 'button', disabled: retryPending,
              onClick: () => retrySource(source, source.id === historyId ? historyStatus : undefined) },
              retrying === source.id ? '重试中…' : '重试')),
          !needsSetup && result?.rateLimited && h('p', { className: 'dsh-wb-message', role: 'status' },
            result.cached ? 'GitLab 暂时限制请求，正在显示上次读取的结果。' : 'GitLab 暂时限制请求，本次仅显示已读取的条目。'),
          !needsSetup && (result?.limited || result?.limitedGroups?.includes(groupForSource)) && h('p', { className: 'dsh-wb-message', role: 'status' },
            '匹配条目较多，当前显示最近更新的结果。'),
          !needsSetup && result?.incomplete?.some(key => !groupForSource || key === groupForSource) &&
            h('p', { className: 'dsh-wb-message', role: 'status' },
              '部分查询失败：' + result.incomplete.filter(key => !groupForSource || key === groupForSource)
                .map(key => source.groups[key]).join('、')),
          !needsSetup && result && !sourceError && items.length === 0 &&
            h('p', { className: 'dsh-wb-empty' }, hasFilters ? '没有匹配的条目'
              : groupForSource === 'review' ? '暂无待评审的 MR' : '暂无条目'),
          !needsSetup && items.length > 0 && h(ItemList, { items, grouped, renderRow: (item, inGroup) =>
            h(Item, { key: version + ':' + item.id, item, provider: source, activeGroup, grouped: inGroup,
              showKind: !groupForSource && Object.keys(source.groups).length > 1,
              onMrUpdate, onCopy: () => setNotice('已复制标题和链接'),
              onBindSession: setNotice, rememberTapdList, sessionCatalog, archivedTapdSessions,
              onOpenTapd: openTapdDetail, tapdSelected: source.id === 'tapd' && tapdDetail?.id === item.id }) }),
        )
      }

      const platformOrder = orderChange?.provider === null
        ? orderChange.order.map(id => providers.find(source => source.id === id)) : providers
      const platformTabs = platformOrder.map(source => {
        const result = data[source.id]
        const history = configuredHistory(source, 'mine')
        const historical = history && data[historyKey(source.id, history)]
        const rows = historical && !historical.error ? mergeItems(result?.items ?? [], historical.items) : result?.items
        const count = rows && !result?.error && (!history || (historical && !historical.error))
          ? rows.filter(item => (source.id !== 'tapd' || matchesTapdRole(item)) && isVisible(item, source, item.groups[0])).length : null
        return { id: source.id, label: source.label, count,
          ariaLabel: count === null ? source.label : source.label + '，' + count + ' 条' }
      })
      const visibleGroupTabs = orderChange && orderChange.provider === active?.id ? orderChange.order : groupTabs
      const orderBusy = pending || Boolean(orderChange)

      const brand = !inSettings && ['github', 'gitlab', 'tapd'].includes(active?.id) ? active.id : null
      const showingTapdDetail = active?.id === 'tapd' && !inSettings && tapdDetail
      return h('section', { className: 'dsh-wb' },
        brand && h('div', {
          className: 'dsh-wb-watermark', 'data-source': brand, 'aria-hidden': true,
          style: { '--wb-mark-image': 'url("' + new URL('dsh-workbench/assets/brand-' + brand + '.png', document.baseURI).href + '")' },
        }),
        h('header', { className: 'dsh-wb-header' }, h('div', { className: 'dsh-wb-frame' },
          h('div', { className: 'dsh-wb-toolbar' },
            h('h2', null, inSettings ? '工作台设置' : '工作台'),
            inSettings
              ? h('button', { type: 'button', onClick: () => setSettingsId(null) }, '返回列表')
              : h('div', { className: 'dsh-wb-actions' },
                h('button', { type: 'button', disabled: orderBusy || historyLoading || retrying !== null, onClick: refresh },
                  icon(IconRefreshOutlineRegular, 14), pending ? '刷新中…' : '刷新'),
                h('button', { type: 'button', disabled: !providers.length || Boolean(orderChange),
                  onClick: () => setSettingsId('order') }, '设置'))),
          inSettings
            ? h('nav', { className: 'dsh-wb-platforms', 'aria-label': '选择要配置的平台' },
              h('button', { type: 'button', 'aria-pressed': editingOrder, onClick: () => setSettingsId('order') }, '平台排序'),
              providers.some(source => source.displayStatusGroups?.length) && h('button', {
                type: 'button', 'aria-pressed': editingStatuses, onClick: () => setSettingsId('statuses'),
              }, '显示状态'),
              providers.map(source => h('button', { key: source.id, type: 'button', 'aria-pressed': source.id === setting?.id,
                onClick: () => setSettingsId(source.id) }, source.label)))
            : providers.length > 0 && h(SortableTabs, { className: 'dsh-wb-platforms', label: '平台',
              tabs: platformTabs, selected: active?.id, onSelect: selectSource, onReorder: reorderTabs, busy: orderBusy }),
          !inSettings && providers.length > 0 &&
            h('div', { className: 'dsh-wb-filters' },
              visibleGroupTabs ? h(SortableTabs, { key: active.id, className: 'dsh-wb-subtabs', label: '条目分类',
                tabs: visibleGroupTabs.map(id => ({ id, label: active.groups[id] })), selected: activeGroup,
                onSelect: selectGroup, onReorder: order => reorderTabs(order, active), busy: orderBusy })
                : hasTypes && options('全部类型', [['', '全部类型'], ...Object.entries(active.groups)], explicitGroup || '', selectGroup),
              h('div', { className: 'dsh-wb-filter-controls', 'data-source': active?.id },
                active?.id === 'github' && h('div', { className: 'dsh-wb-subtabs', role: 'group', 'aria-label': 'GitHub 列表样式' },
                  [['grouped', '按项目'], ['flat', '单列表']].map(([value, label]) => h('button', { key: value, type: 'button',
                    'aria-pressed': githubLayout === value, onClick: () => changeGitHubLayout(value) }, label))),
                h('div', { className: 'dsh-wb-search' }, icon(IconSearchOutlineRegular), h('input', {
                  className: 'dsh-wb-field', type: 'search', value: search, 'aria-label': '搜索条目',
                  placeholder: '搜索标题、项目或编号', onChange: event => updateSearch(event.target.value),
                  onKeyDown: event => { if (event.key === 'Escape' && search) { event.stopPropagation(); updateSearch('') } },
                })),
                active?.id === 'tapd' && options('人员筛选', tapdRoleOptions, tapdRole, selectTapdRole),
                githubStatuses
                  ? options('状态', githubStatuses.map(code => [code, code ? statusName(active, activeGroup, code) : '全部状态']), selectedStatus, selectStatus)
                  : savedStatusOptions
                    ? options('全部状态', [['', '已选状态'], ...savedStatusOptions.map(({ value, label }) => [value, label])], selectedStatus, selectStatus)
                    : statuses.length > 0 && options('全部状态', [['', '全部状态'], ...statuses.map(code => [code, statusName(active, activeGroup, code)])], selectedStatus, selectStatus),
                hasFilters && h('button', { type: 'button', className: 'dsh-wb-quiet',
                  onClick: () => {
                    updateSearch('')
                    setStatus(null)
                    if (hasTapdRoleFilter) selectTapdRole('either')
                  } }, '重置'))),
          notice && !inSettings && h('p', { className: 'dsh-wb-notice', role: 'status' }, notice),
          orderError && !inSettings && h('p', { className: 'dsh-wb-notice', role: 'alert' }, orderError))),
        h('div', { className: 'dsh-wb-body' },
          h('div', { className: 'dsh-wb-scroll', ref: scrollPane }, h('div', { className: 'dsh-wb-frame dsh-wb-content' },
            error && h('p', { className: 'dsh-wb-notice', role: 'alert' }, error),
            pending && !providers.length && !error && h('p', { className: 'dsh-wb-empty', role: 'status' }, '正在读取工作台…'),
            !pending && !error && !providers.length && h('p', { className: 'dsh-wb-empty' }, '请在 DSH 插件管理中安装并启用连接器。'),
            inSettings && h('div', { className: 'dsh-wb-settings-grid', hidden: !editingOrder },
              h(OrderSettings, { title: '平台顺序', entries: providers, onSave: savePlatformOrder }),
              providers.filter(source => source.groupTabs?.length > 1).map(source => h(OrderSettings, {
                key: source.id, title: source.label + ' 子标签顺序', entries: groupEntries(source),
                onSave: order => saveTabOrder(source, order),
              }))),
            editingStatuses && h('div', { className: 'dsh-wb-settings-grid' },
              providers.flatMap(source => (source.displayStatusGroups ?? []).map(group => h(StatusSettings, {
                key: source.id + ':' + group, title: source.label + ' · ' + source.groups[group],
                options: visibilityOptions(source, group, data[source.id]?.items ?? []),
                saved: source.visibleStatuses?.[group],
                onSave: statuses => saveGroupStatuses(source, group, statuses),
              })))),
            inSettings ? providers.map(source => h('div', { key: source.id, hidden: source.id !== setting?.id },
              h(ConnectorSettings, { provider: source, onSave }))) : active && renderSource(active))),
          showingTapdDetail && h(TapdDetail, {
            key: tapdDetail.id, item: tapdDetail, onClose: closeTapdDetail, onUpdated: () => loadSource(active),
          })),
      )
    }

    const css = `
      /* DSH's slot wrapper has inline display: contents. */
      [data-slot="main"]:has(> .dsh-wb-host) > [data-slot="main.conversation"] { display: none !important; }
      .dsh-wb-host { flex: 1; min-block-size: 0; min-inline-size: 0; }
      .dsh-wb {
        --wb-text: var(--dsw-alias-label-primary, #edf1f9);
        --wb-muted: var(--dsw-alias-label-secondary, #b2bfd4);
        --wb-accent: var(--dsw-alias-link, #a4bfff);
        --wb-focus: var(--dsw-focus-ring-color, var(--wb-accent));
        --wb-canvas: color-mix(in srgb, rgb(from var(--dsw-alias-bg-layer-2, #131722) r g b / 1) 96%, var(--wb-accent));
        --wb-surface: color-mix(in srgb, var(--dsw-alias-bg-layer-1, #1c2230) 98%, var(--wb-accent));
        --wb-overlay: rgb(from color-mix(in srgb, var(--wb-surface) 80%, var(--dsw-alias-bg-overlay, var(--wb-surface))) r g b / 1);
        --wb-line: var(--dsw-alias-border-l2, #434e64);
        --wb-hover: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, var(--wb-text) 9%, transparent));
        --wb-success: color-mix(in srgb, var(--dsw-alias-state-success-primary, #81d5ae) 65%, var(--wb-text));
        --wb-error: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ff9ca5) 76%, var(--wb-text));
        --wb-warning: var(--dsw-alias-state-warn-label, #efae78);
        --wb-pad: 30px;
        display: flex;
        flex-direction: column;
        block-size: 100%;
        min-block-size: 0;
        min-inline-size: 0;
        overflow: hidden;
        container-type: inline-size;
        position: relative;
        isolation: isolate;
        color: var(--wb-text);
        background: var(--wb-canvas);
        font-size: 13px;
        line-height: 1.45;
      }
      .dsh-wb-watermark {
        position: absolute;
        z-index: -1;
        inset-inline-end: clamp(16px, 5cqi, 72px);
        inset-block-end: clamp(16px, 3.5cqi, 48px);
        inline-size: min(56%, 500px);
        block-size: min(60%, 460px);
        opacity: .20;
        pointer-events: none;
        background: var(--wb-mark-image) right bottom / contain no-repeat;
      }
      .dsh-wb-watermark[data-source=github] {
        opacity: .13;
        background: var(--wb-text);
        mask: var(--wb-mark-image) right bottom / contain no-repeat;
      }
      .dsh-wb-watermark[data-source=tapd] { inline-size: min(68%, 620px); }
      .dsh-wb *, .dsh-wb *::before, .dsh-wb *::after { box-sizing: border-box; }
      .dsh-wb [hidden] { display: none; }
      .dsh-wb h2, .dsh-wb h3, .dsh-wb p { margin: 0; }
      .dsh-wb ul, .dsh-wb ol { margin: 0; padding: 0; list-style: none; }
      .dsh-wb h2 { font-size: 26px; letter-spacing: -.035em; font-weight: 680; line-height: 1.2; }
      .dsh-wb h3 { font-size: 14px; font-weight: 650; line-height: 1.4; }
      .dsh-wb-frame { width: 100%; max-inline-size: 1130px; padding-inline: var(--wb-pad); margin-inline: auto; }
      .dsh-wb-header { flex: none; z-index: 2; background: var(--wb-surface); border-block-end: 1px solid var(--wb-line); }
      .dsh-wb-header > .dsh-wb-frame { display: grid; gap: 0; }
      .dsh-wb-toolbar, .dsh-wb-source-head, .dsh-wb-order-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        min-inline-size: 0;
      }
      .dsh-wb-toolbar {
        padding-block: 23px 15px;
        padding-inline-start: max(0px, calc(var(--dsh-frame-leading-clearance, 0px) - var(--wb-pad)));
        flex-wrap: wrap;
      }
      .dsh-wb-actions, .dsh-wb-filters, .dsh-wb-tags, .dsh-wb-subtabs, .dsh-wb-filter-controls {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
        min-inline-size: 0;
      }
      .dsh-wb button, .dsh-wb .dsh-wb-field {
        min-block-size: 33px;
        border: 1px solid var(--wb-line);
        border-radius: 8px;
        background: var(--wb-surface);
        color: inherit;
        font: inherit;
        padding: 5px 11px;
      }
      .dsh-wb button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; font-weight: 550; }
      .dsh-wb button, .dsh-wb select, .dsh-wb-check input { cursor: pointer; }
      .dsh-wb button:disabled { cursor: default; opacity: .55; }
      .dsh-wb button:hover:not(:disabled) { background: var(--wb-hover); }
      .dsh-wb button.dsh-wb-primary {
        background: var(--dsw-alias-button-primary-fill, var(--wb-accent));
        border-color: transparent;
        color: var(--dsw-alias-label-primary-foreground, #131722);
      }
      .dsh-wb button.dsh-wb-primary:hover:not(:disabled) { filter: brightness(.94); }
      .dsh-wb button.dsh-wb-quiet { border-color: transparent; background: transparent; color: var(--wb-muted); }
      .dsh-wb button.dsh-wb-quiet:hover:not(:disabled) { background: var(--wb-hover); color: var(--wb-text); }
      .dsh-wb :is(button, input, select, a, summary):focus-visible { outline: 2px solid var(--wb-focus); outline-offset: 2px; }
      .dsh-wb input.dsh-wb-field { width: 100%; min-inline-size: 0; }
      .dsh-wb select.dsh-wb-field { max-inline-size: min(100%, 15rem); }
      .dsh-wb-platforms {
        display: flex;
        gap: 16px;
        min-inline-size: 0;
        overflow-x: auto;
        scrollbar-width: thin;
        padding-inline: 3px;
        margin-inline: -3px;
      }
      .dsh-wb .dsh-wb-platforms button {
        justify-content: flex-start;
        padding: 8px 2px 10px;
        border: 0;
        border-block-end: 2px solid transparent;
        border-radius: 0;
        background: transparent;
        color: var(--wb-muted);
        white-space: nowrap;
      }
      .dsh-wb .dsh-wb-platforms button:is(:hover, [aria-pressed=true]) { background: transparent; color: var(--wb-text); }
      .dsh-wb .dsh-wb-platforms button[aria-pressed=true] { border-block-end-color: var(--wb-accent); font-weight: 680; }
      .dsh-wb .dsh-wb-platforms button:focus-visible { outline-offset: -3px; }
      .dsh-wb nav > button[draggable=true] { cursor: grab; position: relative; }
      .dsh-wb nav > button[data-dragging=true] { opacity: .55; }
      .dsh-wb nav > button[data-drop-position]::after {
        content: ''; position: absolute; inset-block: 3px; inline-size: 2px; border-radius: 1px;
        background: var(--wb-accent); pointer-events: none;
      }
      .dsh-wb nav > button[data-drop-position=before]::after { inset-inline-start: 0; }
      .dsh-wb nav > button[data-drop-position=after]::after { inset-inline-end: 0; }
      .dsh-wb-filters { justify-content: space-between; padding-block: 10px; border-block-start: 1px solid var(--wb-line); }
      .dsh-wb-filter-controls {
        display: grid;
        grid-auto-flow: column;
        grid-template-columns: minmax(160px, 230px);
        grid-auto-columns: max-content;
        margin-inline-start: auto;
      }
      .dsh-wb-filter-controls:is([data-source=github], [data-source=tapd]) { display: flex; justify-content: flex-end; }
      .dsh-wb-filter-controls:is([data-source=github], [data-source=tapd]) .dsh-wb-search { flex: 1 1 160px; max-inline-size: 230px; }
      .dsh-wb-search { position: relative; min-inline-size: 0; }
      .dsh-wb-search > svg { position: absolute; inset-inline-start: 10px; inset-block-start: 9px; color: var(--wb-muted); pointer-events: none; }
      .dsh-wb-search > input.dsh-wb-field { padding-inline-start: 32px; }
      .dsh-wb-search > input::placeholder { color: var(--wb-muted); }
      .dsh-wb-subtabs { gap: 2px; padding: 2px; border-radius: 9px; background: var(--wb-hover); }
      .dsh-wb .dsh-wb-subtabs > button { min-block-size: 29px; padding-inline: 9px; border-color: transparent; background: transparent; color: var(--wb-muted); }
      .dsh-wb .dsh-wb-subtabs > button[aria-pressed=true] { background: var(--wb-surface); border-color: var(--wb-line); color: var(--wb-text); font-weight: 650; }
      .dsh-wb-body { display: flex; position: relative; min-block-size: 0; flex: 1 1 0; }
      .dsh-wb-scroll { flex: 1 1 0; overflow: auto; min-block-size: 0; overscroll-behavior: contain; scrollbar-gutter: stable; }
      .dsh-wb-content { display: grid; gap: 16px; padding-block: 20px 28px; min-inline-size: 0; }
      .dsh-wb-source, .dsh-wb-settings {
        min-inline-size: 0;
        border: 1px solid var(--wb-line);
        border-radius: 13px;
        background: var(--wb-surface);
      }
      .dsh-wb-watermark ~ .dsh-wb-scroll .dsh-wb-source {
        background: linear-gradient(to left, color-mix(in srgb, var(--wb-surface) 65%, transparent), var(--wb-surface) 65%);
      }
      .dsh-wb-source-head h3 { display: flex; align-items: center; gap: 8px; overflow-wrap: anywhere; }
      .dsh-wb-platform-icon { display: grid; place-items: center; inline-size: 29px; block-size: 29px; flex: none; border-radius: 8px;
        color: var(--wb-accent); background: color-mix(in srgb, currentColor 10%, transparent); }
      .dsh-wb-platform-icon[data-source=gitlab] { color: var(--wb-warning); }
      .dsh-wb-platform-icon[data-source=github] { color: var(--wb-text); }
      .dsh-wb-source-head { padding: 11px 14px; min-block-size: 52px; }
      .dsh-wb-source-head > .dsh-wb-count { margin-inline-start: auto; }
      .dsh-wb-count { white-space: nowrap; color: var(--wb-muted); font-size: 11px; font-variant-numeric: tabular-nums; }
      .dsh-wb-count:empty, .dsh-wb-tags:empty, .dsh-wb-row-meta:empty { display: none; }
      .dsh-wb-results { border-block-start: 1px solid var(--wb-line); }
      .dsh-wb-repository { border-block-start: 1px solid var(--wb-line); }
      .dsh-wb-repository > summary {
        display: flex; align-items: center; gap: 9px; min-height: 40px; padding: 8px 14px;
        background: color-mix(in srgb, var(--wb-hover) 45%, transparent);
        cursor: pointer; font-weight: 650; overflow-wrap: anywhere;
      }
      .dsh-wb-repository > summary::before {
        content: ''; inline-size: 6px; block-size: 6px; flex: none;
        border: solid var(--wb-muted); border-width: 0 1.5px 1.5px 0; transform: rotate(-45deg);
      }
      .dsh-wb-repository[open] > summary::before { transform: rotate(45deg); }
      .dsh-wb-repository > summary > .dsh-wb-count { margin-inline-start: auto; font-weight: 400; }
      .dsh-wb-repository:last-child:not([open]) > summary { border-end-start-radius: 12px; border-end-end-radius: 12px; }
      .dsh-wb-repository:not(:last-child) .dsh-wb-row:last-child { border-radius: 0; }
      .dsh-wb-row { display: grid; gap: 6px; min-inline-size: 0; padding: 11px 14px 12px; }
      .dsh-wb-repository > .dsh-wb-results > .dsh-wb-row { padding-inline-start: clamp(40px, 7cqi, 46px); }
      .dsh-wb-row + .dsh-wb-row { border-block-start: 1px solid var(--wb-line); }
      .dsh-wb-row:hover { background: color-mix(in srgb, var(--wb-hover) 55%, transparent); }
      .dsh-wb-row:last-child { border-end-start-radius: 12px; border-end-end-radius: 12px; }
      .dsh-wb-item-head { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 9px; }
      .dsh-wb a.dsh-wb-title { justify-self: start; color: var(--wb-text); font-size: 13.5px; font-weight: 600; text-decoration: none; overflow-wrap: anywhere; }
      .dsh-wb a.dsh-wb-title:hover { color: var(--wb-accent); text-decoration: underline; }
      .dsh-wb-row-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 16px; }
      .dsh-wb-row-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 3px 9px; }
      .dsh-wb-row-meta > * { overflow-wrap: anywhere; }
      .dsh-wb-row-meta time { white-space: nowrap; font-variant-numeric: tabular-nums; }
      .dsh-wb-kind { font-weight: 550; }
      .dsh-wb-meta, .dsh-wb-message, .dsh-wb-empty, .dsh-wb-tags > [role=status] { font-size: 12px; color: var(--wb-muted); overflow-wrap: anywhere; }
      .dsh-wb-source > .dsh-wb-message, .dsh-wb-settings > .dsh-wb-message { padding: 7px 14px; }
      .dsh-wb-empty { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; padding: 19px 14px; border-block-start: 1px solid var(--wb-line); }
      .dsh-wb [role=alert] { color: var(--wb-error); }
      .dsh-wb-notice { margin-block: 8px; padding: 8px 10px; border-radius: 8px; color: var(--wb-success); background: color-mix(in srgb, currentColor 9%, transparent); }
      .dsh-wb-header .dsh-wb-notice { margin-block: 0 10px; }
      .dsh-wb-badge { --wb-tone: var(--wb-muted); border-radius: 6px; padding: 2px 7px; color: var(--wb-tone);
        background: color-mix(in srgb, var(--wb-tone) 11%, transparent); font-size: 11px; line-height: 1.45; overflow-wrap: anywhere; }
      .dsh-wb-badge[data-tone=error] { --wb-tone: var(--wb-error); }
      .dsh-wb-badge[data-tone=success] { --wb-tone: var(--wb-success); }
      .dsh-wb-badge[data-tone=accent] { --wb-tone: var(--wb-accent); }
      .dsh-wb-badge[data-tone=warning] { --wb-tone: var(--wb-warning); }
      .dsh-wb-mr-actions { position: relative; display: flex; gap: 4px; }
      .dsh-wb button.dsh-wb-mr-trigger { display: grid; place-items: center; inline-size: 29px; min-block-size: 27px; padding: 0;
        background: transparent; color: var(--wb-muted); border-color: transparent; border-radius: 6px; }
      .dsh-wb .dsh-wb-mr-trigger:is(:hover, [aria-expanded=true]) { background: var(--wb-hover); color: var(--wb-text); }
      .dsh-wb-mr-menu { position: absolute; inset-inline-end: 0; z-index: 1; display: grid; inline-size: max-content; padding: 4px;
        border: 1px solid var(--wb-line); border-radius: 9px; background: var(--wb-overlay); box-shadow: var(--dsw-shadow-lv2, 0 10px 28px #0004); }
      .dsh-wb-mr-menu[data-direction=below] { inset-block-start: calc(100% + 4px); }
      .dsh-wb-mr-menu[data-direction=above] { inset-block-end: calc(100% + 4px); }
      .dsh-wb .dsh-wb-mr-menu button { justify-content: flex-start; border-color: transparent; background: transparent; }
      .dsh-wb .dsh-wb-mr-menu button:hover:not(:disabled) { background: var(--wb-hover); }
      .dsh-wb-session-row { display: flex; align-items: center; gap: 10px; min-inline-size: 0; }
      .dsh-wb .dsh-wb-session-caption { min-inline-size: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .dsh-wb button.dsh-wb-session-trigger { flex: none; min-block-size: 24px; padding: 0 3px;
        color: var(--wb-accent); white-space: nowrap; font-size: 12px; }
      .dsh-wb .dsh-wb-session-warning { color: var(--wb-warning); }
      .dsh-wb-session-picker { display: flex; flex-direction: column; gap: 8px; padding: 6px;
        inline-size: min(355px, calc(100cqi - 2 * var(--wb-pad) - 35px)); overflow: auto; }
      .dsh-wb-session-picker > input, .dsh-wb-session-picker > .dsh-wb-actions { flex: none; }
      .dsh-wb-session-options { display: grid; align-content: start; gap: 3px; overflow: auto;
        min-block-size: 36px; max-block-size: 210px; padding: 2px; overscroll-behavior: contain; }
      .dsh-wb-session-option { display: flex; align-items: center; gap: 7px; padding: 5px 6px;
        border-radius: 6px; cursor: pointer; }
      .dsh-wb-session-option:is(:hover, [data-selected=true]) { background: var(--wb-hover); }
      .dsh-wb-session-option > input { margin: 0; flex: none; accent-color: var(--wb-accent); }
      .dsh-wb-session-option-label { flex: 1; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .dsh-wb-session-option-label > span { display: block; overflow: hidden; text-overflow: ellipsis; }
      .dsh-wb-session-option > .dsh-wb-meta { flex: none; }
      .dsh-wb-session-picker .dsh-wb-actions { justify-content: flex-end; padding: 2px; }
      .dsh-wb .dsh-wb-session-picker .dsh-wb-primary { background: var(--dsw-alias-button-primary-fill, var(--wb-accent)); }
      .dsh-wb .dsh-wb-session-picker .dsh-wb-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-fill, var(--wb-accent)); }
      .dsh-wb-mr-close { position: relative; display: grid; }
      .dsh-wb-mr-close > button[data-confirming=true] { visibility: hidden; }
      .dsh-wb-mr-close-confirm { position: absolute; inset: 0; display: flex; gap: 2px; }
      .dsh-wb-mr-close-confirm > button:first-child { flex: 1; }
      .dsh-wb-mr-close-confirm > button { white-space: nowrap; }
      .dsh-wb-title[aria-current=true] { text-decoration: underline; text-decoration-color: var(--wb-accent); }
      .dsh-wb-tapd-detail { flex: 0 1 48%; min-inline-size: 0; display: flex; flex-direction: column;
        border-inline-start: 1px solid var(--wb-line); background: var(--wb-surface); }
      .dsh-wb-tapd-detail-head { display: grid; flex: none; gap: 8px; padding: 12px 16px; border-block-end: 1px solid var(--wb-line); }
      .dsh-wb-tapd-detail-head h2 { font-size: 19px; overflow-wrap: anywhere; }
      .dsh-wb-tapd-detail-head .dsh-wb-actions > :first-child { margin-inline-end: auto; }
      .dsh-wb-tapd-detail-head button { min-block-size: 28px; }
      .dsh-wb-tapd-detail a { color: var(--wb-accent); }
      .dsh-wb-tapd-detail-body { display: grid; align-content: start; gap: 16px; padding: 16px; min-block-size: 0;
        overflow: auto; overscroll-behavior: contain; overflow-wrap: anywhere; }
      .dsh-wb-tapd-section, .dsh-wb-tapd-flow { display: grid; gap: 8px; min-inline-size: 0; }
      .dsh-wb-tapd-edit-head { justify-content: space-between; }
      .dsh-wb-tapd-section > button, .dsh-wb-tapd-flow > select { justify-self: start; }
      .dsh-wb-tapd-flow label { display: grid; gap: 4px; min-inline-size: 0; }
      .dsh-wb-tapd-people { display: grid; gap: 4px; min-inline-size: 0; border: 0; padding: 0; margin: 0; }
      .dsh-wb-tapd-people legend { padding: 0 0 4px; }
      .dsh-wb-tapd-people button.dsh-wb-quiet { min-block-size: 24px; padding: 2px 6px; background: var(--wb-hover); }
      .dsh-wb-tapd-people-search { display: flex; gap: 6px; }
      .dsh-wb-tapd-people-search input { flex: 1 1 0; }
      .dsh-wb-tapd-people-search button { flex: none; }
      .dsh-wb ul.dsh-wb-tapd-people-results { max-block-size: 160px; overflow: auto; overscroll-behavior: contain;
        padding: 4px; border: 1px solid var(--wb-line); border-radius: 8px; background: var(--wb-overlay); }
      .dsh-wb-tapd-people-results > li { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 4px 10px;
        padding: 5px 8px; border-radius: 6px; cursor: pointer; }
      .dsh-wb-tapd-people-results > li:is(:hover, [aria-selected=true]) { background: var(--wb-hover); }
      .dsh-wb-tapd-comment { padding-block: 8px; border-block-start: 1px solid var(--wb-line); }
      .dsh-wb-tapd-richtext { overflow: auto; white-space: pre-wrap; line-height: 1.65; }
      .dsh-wb-tapd-richtext :is(p, pre, blockquote, table, ol, ul) { margin-block: 4px; }
      .dsh-wb-tapd-richtext :is(ol, ul) { padding-inline-start: 20px; }
      .dsh-wb-tapd-richtext ol { list-style: decimal; }
      .dsh-wb-tapd-richtext ul { list-style: disc; }
      .dsh-wb-tapd-richtext :is(td, th) { border: 1px solid var(--wb-line); padding: 4px 7px; }
      .dsh-wb-tapd-richtext table { border-collapse: collapse; }
      @container (max-width: 720px) {
        .dsh-wb-body:has(.dsh-wb-tapd-detail) > .dsh-wb-scroll { visibility: hidden; }
        .dsh-wb-tapd-detail { position: absolute; inset: 0; border-inline-start: 0; }
      }
      .dsh-wb button.dsh-wb-danger { color: var(--wb-error); }
      .dsh-wb-confirm { justify-self: start; display: grid; gap: 8px; padding: 9px; border: 1px solid var(--wb-line); border-radius: 8px; }
      .dsh-wb-settings-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 250px), 1fr)); gap: 14px; align-items: start; }
      .dsh-wb-settings { display: grid; gap: 13px; padding: 15px; }
      .dsh-wb-content form.dsh-wb-settings { max-inline-size: 730px; }
      .dsh-wb-settings > .dsh-wb-source-head { min-block-size: 0; padding: 0 0 8px; border-block-end: 1px solid var(--wb-line); }
      .dsh-wb-order > li { min-block-size: 43px; border-block-end: 1px solid var(--wb-line); overflow-wrap: anywhere; }
      .dsh-wb-order > li:last-child { border-block-end: 0; }
      .dsh-wb-order > li button { min-block-size: 28px; padding-inline: 6px; }
      .dsh-wb-form-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 225px), 1fr)); gap: 12px; }
      .dsh-wb-settings label { display: grid; gap: 5px; }
      .dsh-wb-settings .dsh-wb-check { display: flex; align-items: center; gap: 6px; }
      .dsh-wb-check input { accent-color: var(--wb-accent); }
      .dsh-wb-status-choices { display: flex; flex-wrap: wrap; gap: 8px 14px; overflow-wrap: anywhere; }
      .dsh-wb-setting-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-block-start: 8px; border-block-start: 1px solid var(--wb-line); }
      @container (max-width: 640px) {
        .dsh-wb-frame { --wb-pad: 14px; }
        .dsh-wb-toolbar { padding-block: 15px 9px; }
        .dsh-wb h2 { font-size: 22px; }
        .dsh-wb-filter-controls { grid-template-columns: minmax(100px, 1fr); flex: 1 1 100%; }
        .dsh-wb-filter-controls:is([data-source=github], [data-source=tapd]) { justify-content: flex-start; }
        .dsh-wb-filter-controls:is([data-source=github], [data-source=tapd]) .dsh-wb-search { max-inline-size: none; }
        .dsh-wb-platforms { gap: 12px; }
        .dsh-wb-content { gap: 12px; padding-block-start: 12px; }
      }
      @container (max-width: 370px) {
        .dsh-wb-toolbar { padding-block-start: max(15px, min(44px, var(--dsh-frame-leading-clearance, 0px))); padding-inline-start: 0; }
        .dsh-wb-filter-controls { grid-template-columns: max-content 1fr; grid-auto-flow: row; }
        .dsh-wb-search { grid-column: 1 / -1; }
        .dsh-wb-header .dsh-wb-filter-controls select.dsh-wb-field { max-inline-size: 100%; }
        .dsh-wb-row { padding-inline: 11px; }
      }
    `

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.inject(['sessions', 'workspaces', 'uiSession', 'uiWorkspace', 'layout'], scope => {
          scope.effect(() => {
            tapdSessionScope = scope
            return () => { tapdSessionScope = undefined }
          }, 'workbench: TAPD session entry')
        })
        ctx.inject(['remote', 'remote.forgePanel', 'uiSession', 'layout', 'sidebarRight'], scope => {
          registerGitLabForgeView(scope.slots)
          scope.effect(() => {
            const selection = scope.uiSession.adapter.current
            const panel = scope.layout.panelInfo
            openForgeReview = async (url, trigger) => {
              const sessionId = selection.getSnapshot().key
              if (!sessionId) throw new Error('请先打开一个 DSH 会话，再回到工作台。')
              const navigation = scope.layout.beginNavigation()
              const result = await scope.remote.forgePanel.track(sessionId, url)
              if (!result.ok) throw new Error('DSH 无法打开这个 MR，请检查 Forge 和 GitLab 连接。')
              const panelId = panel.getSnapshot().activePanelId
              if (navigation.aborted || selection.getSnapshot().key !== sessionId
                || (panelId !== tab && !(panelId === null && activeReview))) return

              const address = 'dsh-resource://forge-changes/' + encodeURIComponent(sessionId) + '/change/' + encodeURIComponent(url)
              const review = {
                address, sessionId,
                finish: () => queueMicrotask(() => {
                  if (activeReview !== review) return
                  scope.layout.selectPanel(tab)
                  requestAnimationFrame(() => trigger.focus({ preventScroll: true }))
                }),
              }
              activeReview = review
              scope.layout.selectPanel(null)
              try {
                scope.sidebarRight.openResource(address, { destination: 'sidebar', params: { workbenchReview: true } })
                scope.sidebarRight.enterFullscreen()
              } catch {
                scope.layout.selectPanel(tab)
                throw new Error('MR 已关联到当前会话。请从会话右侧的审查面板打开变更。')
              }
            }
            const unsubscribeSession = selection.subscribe(() => {
              if (!activeReview || selection.getSnapshot().key === activeReview.sessionId) return
              activeReview = undefined
              if (panel.getSnapshot().activePanelId !== tab) setWorkbenchHost(null)
            })
            const unsubscribePanel = panel.subscribe(() => {
              const panelId = panel.getSnapshot().activePanelId
              if (!activeReview || panelId === null) return
              activeReview = undefined
              if (panelId !== tab) setWorkbenchHost(null)
            })
            return () => {
              unsubscribeSession()
              unsubscribePanel()
              openForgeReview = undefined
              activeReview = undefined
              if (panel.getSnapshot().activePanelId !== tab) setWorkbenchHost(null)
            }
          }, 'workbench: Forge review entry')
        })
        ctx.effect(() => {
          const style = document.createElement('style')
          style.textContent = css
          document.head.appendChild(style)
          return () => style.remove()
        }, 'workbench: styles')
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: tab,
        }, WorkbenchContent))
        ctx.slots.inject('main', () => {
          const unmountPanel = ctx.slots.register({
            key: tab,
            name: 'main',
          }, WorkbenchSeat)
          const unmountEntry = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
            name: 'sidebar.panellist', id: tab, order: 12, label: '工作台',
          }, ({ size = 16 }) => h('span', { 'aria-hidden': true, style: { fontSize: size, lineHeight: 1 } }, '▦')))
          return () => { unmountEntry(); unmountPanel() }
        })
      },
    }
  },
})
