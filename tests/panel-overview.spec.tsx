// @vitest-environment jsdom
// The overview.
import { expect, it } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { usePanel, mount, remount, all, find, tab, click, text } from './fixtures/panel.tsx'
import { server, droppedReply, threadSummary } from './fixtures/panel-server.ts'

usePanel()
it('leads the overview with the pending Tickets, then problems, the last day and the Executor, each linking to its stage', async () => {
  await mount()
  expect(tab(zh['tab.overview']).getAttribute('aria-selected')).toBe('true')
  expect(all('[role="tab"]').map(tab => tab.textContent)).toEqual(['概览', '来源', '触发', '评估', '执行', '设置'])
  // The two cards sit side by side above the funnel, so their titles are the tile heads and the rest stay Section titles.
  expect(all('.dt-tile-head').map(head => head.textContent)).toEqual(['待处理工单2', '执行器详情 ›', '累计', '按任务类型详情 ›'])
  expect(all('.dt-section-title').map(title => title.textContent)).toEqual(['系统问题2', '过去 24 小时详情 ›'])
  expect(all('.dt-cards .dt-ticket-stage').map(item => item.textContent)).toEqual(['待回答', '待处理失败'])
  expect(all('.dt-cards .dt-att-what').map(item => item.textContent)).toEqual(['飞书 来源异常', '评估未完成：这个文案好奇怪'])
  // Actions sit below the title and Threads, apart from the stage, each with its icon.
  expect(all('.dt-ticket').every(row => row.querySelector('.dt-ticket-stage button, .dt-ticket-stage a') === null
    && [...row.querySelectorAll('.dt-ticket-actions button, .dt-ticket-actions a')].every(action => action.querySelector('svg')))).toBe(true)
  expect(text()).toContain('来源会在每次轮询时自动重试')
  expect(text()).toContain('需要确认按钮颜色')
  // The Executor card comes first on the board, so its counts read before the funnel's; the numbers themselves are unchanged.
  expect(all('.dt-stat').map(stat => stat.textContent)).toEqual(['执行中2 / 3', '排队0', '等待新触发1',
    '到达12', '被过滤2', '已评估5', '接单或续做1'])
  expect(all('.dt-chip').map(chip => chip.textContent)[0]).toBe('GitHub#42CI 失败1')
  expect(document.querySelector('.dt-chip-problem')?.textContent).toBe('CI 失败1')
  expect(document.querySelector<HTMLAnchorElement>('a.dt-chip-link')?.href).toBe('https://github.com/acme/widgets/pull/42')
  await click(all('.dt-tile-head .dt-more-link').at(-1)!)
  expect(tab(zh['tab.execution']).getAttribute('aria-selected')).toBe('true')
})

it('re-evaluates or dismisses an unjudged Eval from the problem list', async () => {
  await mount()
  await click(zh.requeue)
  expect(server.requests.some(request => request.path === 'triggers/e3/requeue' && request.method === 'POST')).toBe(true)
  await click(zh.dismiss)
  expect(server.requests.some(request => request.path === 'decisions/u1/dismiss' && request.method === 'POST')).toBe(true)
  expect(server.requests.filter(request => request.path === 'overview').length).toBeGreaterThan(2)
})

it('opens the Thread of an unjudged Eval at its Trigger from the problem list', async () => {
  await mount()
  await click('评估未完成：这个文案好奇怪')
  expect(server.requests.some(request => request.path.startsWith('threads/feishu:oc_1:om_root'))).toBe(true)
  expect(document.querySelector('.dt-highlight')?.textContent).toContain('message e3')
})

it('follows the last day\'s counts to the status of each stage', async () => {
  await mount()
  // Arrived Triggers include filtered ones, which have no Thread, so no list has that count to link to.
  expect(all('.dt-stat button').map(button => button.textContent)).toEqual(['2', '1'])
  await click(all('.dt-stat button')[0]!)
  expect(tab(zh['tab.source']).getAttribute('aria-selected')).toBe('true')
  await click(zh.sourceFilteredTitle)
  expect(text()).toContain('looks wrong')
  expect(text()).toContain(zh['reason.source_disabled'])
})

it('offers each Ticket that needs a person its actions on the overview: answer in its Channel, retry or open a failed worker, and stop',
  async () => {
  await mount()
  expect(all('.dt-ticket-actions a').map(link => [link.textContent, link.getAttribute('href')])).toEqual([['去飞书回答',
    'https://applink.feishu.cn/client/chat/open?openChatId=oc_1']])
  expect(all('.dt-ticket-note').map(note => note.textContent)).toContain('LlmError: no adapter registered for provider "provider-a"')
  await click(zh.retry)
  await click(zh.confirm)
  expect(server.requests.some(request => request.path === 'tickets/t4/retry' && request.method === 'POST')).toBe(true)
  await click(all('.dt-ticket-actions button').find(button => button.textContent === '打开 Session')!)
  expect(server.opened).toEqual(['worker-t4'])
  await click(all('.dt-ticket-actions button').filter(button => button.textContent === '停止').at(-1)!)
  await click(zh.confirm)
  expect(server.requests.some(request => request.path === 'tickets/t4/stop' && request.method === 'POST')).toBe(true)
  expect(text()).not.toContain('截图工具')
})

it('shows paused processing as a system problem with its resume action, and says so on the Policy records', async () => {
  server.settings = { ...server.settings, paused: true }
  await mount()
  expect(text()).toContain(zh.problemPaused)
  await click(zh['tab.eval'])
  expect(text()).toContain(zh.evalRecordsPaused)
  await click(zh.resumeWhere)
  expect(tab(zh['tab.execution']).getAttribute('aria-selected')).toBe('true')
  await click(zh['tab.overview'])
  await click(find(zh.resumeProcessing, '.dt-att button'))
  await click(zh.confirm)
  expect(server.requests.find(request => request.path === 'executor/pause')).toMatchObject({ method: 'POST', body: { paused: false } })
})

it('offers the step that fixes a settings problem as a button on the overview', async () => {
  server.settings = { ...server.settings, policy: { ...server.settings.policy, sources: { feishu: { allowed: [], admission: {} },
    github: { allowed: [], admission: {} } } } }
  await mount()
  expect(text()).toContain(zh.problemNoAllowed)
  await click(zh.actionAddAllowed)
  expect(tab(zh['tab.settings']).getAttribute('aria-selected')).toBe('true')
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['term.eval'])
})

it('counts the messages not sent in the last day, linking to the Source status, and shows nothing when there are none', async () => {
  await mount()
  expect(all('.dt-stat-label').map(label => label.textContent)).not.toContain(zh.flowDroppedLabel)
  server.dropped = [droppedReply('m2', 1, 'feishu', 'channelGone'), droppedReply('m1', 2, 'github', 'channelIgnored'), droppedReply('m0',
    30, 'feishu', 'channelGone')]
  await remount()
  const stat = all('.dt-stat').find(item => item.querySelector('.dt-stat-label')?.textContent === zh.flowDroppedLabel)!
  expect(stat.textContent).toBe(`${zh.flowDroppedLabel}2`)
  await click(stat.querySelector('button')!)
  expect(tab(zh['tab.source'])?.getAttribute('aria-selected')).toBe('true')
})

it('names a failing part of dsh-superagent itself by its label', async () => {
  server.health = { launch: { state: 'error', detail: 'spawn failed' }, relay: { state: 'ready', detail: 'Nothing waiting' } }
  await mount()
  expect(all('.dt-cards .dt-att-what').map(item => item.textContent)).toContain(zh.problemRuntime.replace('{name}', zh['health.launch']))
  expect(text()).toContain('spawn failed')
})

it('words a refused retry in the interface language by its code', async () => {
  await mount()
  // Simulate another user retrying the ticket after the overview loaded.
  server.person = server.person.map(ticket => ticket.id === 't4' ? { ...ticket, actions: { ...ticket.actions, retry: false } } : ticket)
  await click(find(zh.retry, '.dt-ticket-actions button'))
  await click(zh.confirm)
  expect(document.querySelector('.dt-toast')?.textContent).toBe(zh['userError.notRetryable'])
  expect(text()).not.toContain('Only an open ticket can be retried, and only when its worker last reported failed or blocked and no person has sent a message since, or when delivering an Input to its worker failed')
})

it('shows the overview in English', async () => {
  await mount(en)
  expect(all('.dt-tile-head').map(head => head.textContent)).toEqual([`${en.pendingTickets}2`, `${en['term.executor']}${en.details}`,
    en.lifetimeTitle, `${en.byKindTitle}${en.details}`])
  expect(all('.dt-section-title').map(title => title.textContent)).toEqual([`${en.problems}2`, `${en.lastDay}${en.details}`])
  expect(all('.dt-cards .dt-ticket-stage').map(item => item.textContent)).toEqual([en['stage.answer'], en['stage.failed']])
  expect(all('.dt-stat-label').map(label => label.textContent)).toEqual([en.executingLabel, en.queuedLabel, en.idleLabel,
    en.flowReceivedLabel, en.flowFilteredLabel, en.flowJudgedLabel, en.flowAcceptedLabel])
})

it('lists the unavailable Evals one by one, without the health entry that counts them as a failure of dsh-superagent', async () => {
  server.health.evals = { state: 'error', detail: '1 Eval(s) unavailable in the last hour without a later judgement' }
  await mount()
  expect(all('.dt-cards .dt-att-what').map(item => item.textContent)).toEqual(['飞书 来源异常', '评估未完成：这个文案好奇怪'])
  expect(text()).not.toContain(zh['health.evals'])
})

it('says when no Source is on, an Eval is past its deadline or a message keeps failing, each with the way to it', async () => {
  for (const kind of ['feishu', 'github']) server.settings.sources[kind] = { ...server.settings.sources[kind]!, enabled: false }
  server.threads = [threadSummary({ key: 'github:9', title: '#9 迟迟未决', stage: 'evaluating',
    evaluating: { id: 'v9', triggers: 1, strength: 'inferred', startedAt: '2026-08-31T23:58:00Z', deadline: '2026-09-01T00:00:00Z' } })]
  server.failing = [{ id: 'm1', channel: { source: 'github', thread: 'github:42', address: { number: '42' } },
    text: '已修复', attempts: 4,
    error: 'HTTP 502 from GitHub' }]
  await mount()
  const titles = () => all('.dt-cards .dt-att-what').map(item => item.textContent)
  // The Feishu Source is off, so its error is no problem any more.
  expect(titles()).toEqual([zh.problemNoSource, '评估超时未决定：#9 迟迟未决', '评估未完成：这个文案好奇怪', 'GitHub 回复发送失败（已重试 4 次）'])
  expect(text()).toContain('HTTP 502 from GitHub')
  await click(zh.actionOpenSources)
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['settingsGroup.source'])
  await click(tab(zh['tab.overview']))
  await click('评估超时未决定：#9 迟迟未决')
  expect(server.requests.some(request => request.path.startsWith('threads/github:9'))).toBe(true)
})

// What the board draws is computed, not read: the two helpers are tested directly so a shape can be pinned down without
// a whole page around it.
it('fills one slot per worker, running first, then queued, and leaves the rest as empty shells', async () => {
  const { overviewSlots } = await import('../src/client/overview.tsx')
  expect(overviewSlots({ running: 2, queued: 1, maxWorkers: 3 })).toEqual(['running', 'running', 'queued'])
  expect(overviewSlots({ running: 0, queued: 0, maxWorkers: 3 })).toEqual(['empty', 'empty', 'empty'])
  // A deployment that never set a limit still gets one slot, not none: an empty strip would say the Executor is missing.
  expect(overviewSlots({ maxWorkers: 0 })).toEqual(['empty'])
  expect(overviewSlots({})).toEqual(['empty'])
  // More work than slots fills every slot and stops there.
  expect(overviewSlots({ running: 9, queued: 9, maxWorkers: 3 })).toEqual(['running', 'running', 'running'])
  expect(overviewSlots({ maxWorkers: 16 })).toHaveLength(16)
})

it('measures each funnel stage against the largest fixed one, and keeps a zero stage visible', async () => {
  const { overviewRatios } = await import('../src/client/overview.tsx')
  const flow = overviewRatios({ received: 12, filtered: 2, judged: 5, accepted: 1, dropped: 0 })
  expect(flow.ratios).toEqual({ received: 100, filtered: 17, judged: 42, accepted: 8, dropped: 0 })
  expect(flow.empty).toBe(false)
  // Nothing arrived: the funnel is empty rather than a row of full bars, and no stage divides by zero.
  const none = overviewRatios({ received: 0, filtered: 0, judged: 0, accepted: 0, dropped: 0 })
  expect(none.empty).toBe(true)
  expect(none.ratios).toEqual({ received: 0, filtered: 0, judged: 0, accepted: 0, dropped: 0 })
})

it('reads a partial Overview answer as zeros instead of NaN', async () => {
  // `tests/client.spec.tsx` serves an overview without `received` or `dropped`; a bare divide would put `NaN%` on screen.
  const { overviewRatios } = await import('../src/client/overview.tsx')
  const flow = overviewRatios({})
  expect(flow.empty).toBe(true)
  expect(Object.values(flow.ratios).every(value => Number.isFinite(value))).toBe(true)
  // A field that arrives as a number but not a finite one - NaN from a bad sum upstream - must read as zero too, or the
  // bar's width becomes `NaN%` and the whole row disappears.
  const broken = overviewRatios({ received: Number.NaN, judged: 4, accepted: 1 })
  expect(broken.received).toBe(0)
  expect(Object.values(broken.ratios).every(value => Number.isFinite(value))).toBe(true)
  // Counts are never negative, and a bar sized from one would be a negative width, which CSS drops: the stage would go
  // invisible rather than empty.
  const negative = overviewRatios({ received: -3, judged: 2 })
  expect(negative.received).toBe(0)
  expect(Object.values(negative.ratios).every(value => value >= 0 && Number.isFinite(value))).toBe(true)
})

it('draws the slot strip from the Executor counts, with the running slots filled and the rest hollow', async () => {
  await remount()
  const slots = all('.dt-slot')
  // The fixture's Executor reports 2 running of 3 workers, so the strip is three wide with two filled.
  expect(slots).toHaveLength(3)
  expect(all('.dt-slot[data-state=\'running\']')).toHaveLength(2)
  // The empty one carries no state at all, which is what draws it hollow.
  expect(all('.dt-slot[data-state]')).toHaveLength(2)
  expect(document.querySelector('.dt-slots')?.getAttribute('aria-hidden')).toBe('true')
})

it('sizes the funnel bars from the counts, so the numbers falling away is visible', async () => {
  await remount()
  expect(all('.dt-funnel-row').map(row => row.getAttribute('data-stage'))).toEqual(['received', 'filtered', 'judged', 'accepted'])
  expect(all('.dt-funnel-fill').map(fill => (fill as HTMLElement).style.width)).toEqual(['100%', '17%', '42%', '8%'])
})

it('offers the Sources page when nothing waits for a person, and when nothing has arrived', async () => {
  // Nothing pending and nothing arrived: both cards say so and both link to where a Source is turned on.
  server.person = []
  await remount()
  const pending = document.querySelector('.dt-tile:first-child .dt-empty')
  expect(pending?.textContent).toContain(zh.needsYouNone)
  // The empty card is not a dead end: it carries the same way in that the funnel's empty state does.
  expect([...(pending?.querySelectorAll('button') ?? [])].map(button => button.textContent)).toEqual([zh.actionOpenSources])
  await click(zh.actionOpenSources)
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['settingsGroup.source'])
})


// What the deployment has done over its whole life, from the usage answer the same poll reads.
it('shows the lifetime figures and how the work divides by kind, not only the last day', async () => {
  await mount()
  // Four figures a person judges the automation by: how many Tickets, how many launches, how long it worked, and how
  // many of the ended ones completed.
  expect(all('.dt-kpi-value').map(value => value.textContent)).toEqual(['30', '96', '7h 48m', '74 / 87'])
  expect(all('.dt-kpi-label').map(label => label.textContent))
    .toEqual([zh.lifetimeTickets, zh.lifetimeAssignments, zh.lifetimeWorked, zh.lifetimeOutcome])
  // Completed out of ended, so a healthy deployment reads as healthy; a ratio of Tickets would count still-open work as
  // unfinished business rather than as work in progress.
  expect(all('.dt-kpi').map(kpi => kpi.getAttribute('data-tone'))).toEqual(['neutral', 'neutral', 'neutral', 'success'])
  // The kinds, largest first, each with its share against the largest one.
  expect(all('.dt-kind-label').map(label => label.textContent))
    .toEqual([zh["taskKind.ops"], zh["taskKind.writer"], zh["taskKind.code"], zh["taskKind.research"]])
  expect(all('.dt-kind-value').map(value => value.textContent)).toEqual(['23', '4', '2', '1'])
  expect(all('.dt-kind-fill').map(fill => (fill as HTMLElement).style.width)).toEqual(['100%', '17%', '9%', '4%'])
})

// A deployment that has never run a Ticket has nothing to show there, and a row of zeros would look like a measurement.
it('leaves the lifetime figures out entirely when no Ticket has ever run', async () => {
  server.usage = { ...server.usage, totals: { tickets: 0, assignments: 0, timeMs: 0, completed: 0, failed: 0 }, kinds: [] }
  await remount()
  expect(all('.dt-kpi')).toEqual([])
  expect(all('.dt-kind')).toEqual([])
  // The rest of the page still reads: only the two blocks that need that history are gone.
  expect(all('.dt-slot').length).toBeGreaterThan(0)
})
