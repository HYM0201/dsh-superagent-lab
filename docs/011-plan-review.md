# 011 — 计划编排的自查（Codex 评审未能运行）

`codex_workflow_review` 两次都在证据层被拒，第三次把仓库真拷贝到会话 cwd 下、按相对路径提交后**证据层通过了**，但评审模型那一跳返回
`403 INSUFFICIENT_BALANCE`（账户余额不足）。所以这份改动没有第三方评审结论，下面是作者自查的记录，按严重程度排列。

## 自查发现的缺陷（已修）

### 1. 计划项沉默时没有任何人看表

`subtaskDeadline`、`subtaskExpired`、`planExpired` 三个判定函数在阶段一就写好了，但全仓库没有一处调用。后果是：worker 会话被删、模型一直超时、执行器没接上——任何一项沉默，该子任务永远停在 `running`，整张工单永远不结束，而且**没有任何路径能发现**（工单是 open 的，没有 Eval 在等，也没有新消息进来）。

修法：`Tickets.expirePlans(at)` 扫 open 工单，把过了自己期限的项判 `failed` 并 `blockDependents`，把过了整轮期限的等待项与运行项一起判失败；由 `Engine.evaluateDue()` 每两秒驱动。两条守卫：`createdAt` 晚于当前时钟的计划不动（那是时钟不一致）；只在 `state === 'running'` 的轮次上动手。

反向验证：注释掉 `evaluateDue` 里那行，`tests/plan-run.spec.ts` 的「fails an item whose worker never reports」立刻红。

### 2. 计划里除最后一项外永远启动不了

`launchQueued` 原本要求 `latestAssignment(ticket)?.id === assignmentId`。计划是并发启动的，第一项排进去时它已经不是最新 Assignment，于是被判定为「已被替换」直接 return。改成按 id 找该 Assignment 并要求它未结束（`state !== 'ended'`），单任务路径的语义不变：被替换的 Assignment 本来就是 `ended`。

### 3. 图校验在重问之外

第一版把 `planFrom` 的校验放在 `run()` 里，`askPlan` 的重问因此只对「不是 JSON / schema 不合」生效；环和超限属于**图**的问题，模型本来能改，却直接失败。改成 `askPlan(ask, input, signal, check)`，`Planner.plan` 把 `answer => planFrom(answer, size)` 传进去，校验发生在重试循环内。

## 已知限制（未做，写在这里而不是留着当隐藏行为）

1. **计划运行期间人发的新消息仍投给工单会话**，子任务会话收不到。要改得先定语义：广播给所有运行中的项，还是只转交编排者。现在等于「计划跑起来之后，人的插话不进入任何 worker」。
2. **失败不停整轮**：一项失败只连带跳过它的下游，独立分支继续跑完再结算。这是一条产品选择，不是遗漏，但没写进 `USER_GUIDE`。
3. **`stop` 按 assignment 停**：逐项停止有效，但没有「一次停掉整轮」的入口；人从面板停止会走 `end()`，逐条 `executor.stop`。
4. **执行器侧只验证了会话命名与解析**：`startSubtask` 与 `launch` 的完整链路有单元测试覆盖（`tests/plan-run.spec.ts` 的 11 条走的是假执行器），**真实 DSH 会话没有跑过**，因为宿主还停在旧构建上。`executor.plan.enabled` 因此保持 `false`。
5. **`docs/007-architecture.md` 已登记** `src/core/plan.ts`、`src/core/plan-schema.ts`、`src/app/plan-model.ts`、`src/app/planning.ts` 与 `tests/plan.spec.ts`、`tests/planning.spec.ts`、`tests/plan-run.spec.ts`、`tests/plan-session.spec.ts`；`src/core/plans.ts`（Codex 计划里的调度模块）最终没有单独建文件，调度写在 `Tickets` 里，因为它要改的每一处都在那里。

## 下一步的验收顺序

1. 重启宿主，确认 `lib/index.js` 时间戳晚于进程启动时间；
2. `PUT settings/executor` 打开 `plan.enabled`（其余默认：6 项、单层、240 / 1200 / 3600 秒）；
3. 发一条三件的复合请求，看是否拆成三项、三项是否各有自己的会话、失败项是否连带跳过；
4. 真机确认后再决定限制 1 和 2 要不要改。

## Independent review (a sub-agent, 2026-11-05 14:05)

The Codex reviewer could not run (no balance), so the same brief went to a DSH sub-agent. Verdict: **not ready**. What it
found, and where each item stands after this pass:

| # | Severity | Finding | State |
|---|---|---|---|
| 1 | blocker | `src/core/assignments.ts:110` routes a report by "first running Assignment", and `orchestrator_report` carries no identity: with two independent items, the second item's `ready` finishes the first. | **Open.** Needs the worker's identity threaded from the tool to `Assignments.report`. |
| 2 | blocker | `src/core/tickets.ts:196` set `assignment.state = 'ended'` before the branch, so a `progress` report ended the Assignment and the next report threw `assignmentEnded`. | Fixed: only a terminal report ends it. |
| 3 | should-fix | `launchFailed` still requires the newest Assignment, so a failed launch of an earlier item is swallowed. | Open. |
| 4 | should-fix | Input delivery, `stopWork` and `resume` still address the Ticket's Session: a person's message during a plan creates an ownerless `worker-<ticket>` Session, and only the first running item is resumed after a restart. | Open, and now stated as a limit rather than implied to work. |
| 5 | should-fix | `'stopped'` is unreachable: nothing sets `plan.state = 'stopped'` when a person stops the Ticket. | Open. |
| 6 | nit | `Date.parse` failure yields `NaN`, so both deadline checks are false and a plan never expires. | Open. |

Two of its test-quality claims are accepted: `tests/plan-run.spec.ts` calls `engine.subtaskReported` with an Assignment
directly, so neither blocker 1 nor 2 was ever exercised through `engine.report`; and the progress test asserted the item
was still `running` without asserting its Assignment was still usable — which is exactly what blocker 2 broke.

The 40 plan tests still pass after fix 2, which is the point the reviewer made: they do not cover the routes that failed.

## Fixed after the review (2026-11-05, second round)

| # | Fix | Test |
|---|---|---|
| 1 | A report is routed by the Session that sent it, not by "the running assignment"; the same lookup now backs delivered/turnEnded/deliveryFailed/interrupted | `tests/plan-report.spec.ts` (4) |
| 2 | Any item's launch failure is recorded on that item, not only the last one's | full suite (dedicated test still owed) |
| 3 | Session addressing per item (phantom worker session, stop, resume) | not done yet |
| 4 | Stopping a Ticket now stops its plan: running items fail, waiting items are skipped | `tests/plan-report.spec.ts` ("stops the plan with the ticket") |
| 5 | An unreadable timestamp counts as expired instead of never timing out | `tests/plan.spec.ts` ("treats an unreadable timestamp as already expired") |
| 6 | `tests/plan-run.spec.ts` reports through `engine.report`, so a misrouted report is visible | that file; reverting the routing turns it red |

## What P3 changed, and the one part it deliberately left out

| Item | State | Where |
| --- | --- | --- |
| A queued input is delivered to its own item's Session, not to `worker-<ticketId>` | Fixed | `src/executor/dsh.ts` `deliverQueued` / `deliverInput` use `sessionOf` |
| Stopping a ticket stops every Session its items run in | Fixed | `sessionsOf` + `stopWork` stop each of them under one tracked promise |
| A ticket counts as running while any of its items still works | Fixed | `running(ticket)` asks each running Assignment's Session |
| A restart interrupts every running item and re-queues every pending one | Fixed | `resume()` iterates `assignments` instead of the first and the last |
| A message a person sends while a plan runs reaches every running item | Fixed | `runningItems` + `deliverQueued` delivers it to each of their Sessions |

### One message, several items

Fanning out is now the behaviour, and it is a decision with a cost worth writing down: a person's sentence starts one model
turn per running item and each of them may answer, so the ticket ends with several replies and one summary notice. That is
what "the plan is working on it" means here; a message that concerns only one item is better sent after the plan settles, or
with the item named in it.
