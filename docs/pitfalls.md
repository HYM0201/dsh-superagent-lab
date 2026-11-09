# 这个仓库的坑（2026-11-02 一整夜的教训）

写给自己下次看。每条都标了「怎么发现的」，因为**判断标准比结论更重要**。

## 1. `lib/` 被 .gitignore 忽略，改完必须 `pnpm build`

**表现**：改源码、测试全绿、重启后行为没变。

**发现方式**：对比进程启动时间和 `lib/index.js` 的 mtime。进程更早 = 加载的是旧构建。

```powershell
$p = Get-Process -Id <宿主PID>
$p.StartTime -lt (Get-Item 'lib/index.js').LastWriteTime   # True 就是没生效
```

**这个仓库的构建产物是分包的**，不是单个 `index.js`：
- `src/sources/` → `lib/dsh-watch.js` / `lib/poll-*.js`
- `src/app/` 的 schema → `lib/index.js`

**找符号别只搜 `lib/index.js`**，要搜整个 `lib/`。

## 2. 同一条校验可能散在三个地方，改一处等于没改

`executor.directory` 的校验在：
1. `src/policy.ts` — 服务端 zod
2. `src/client/execution.tsx` 的 `pattern` 属性 — **浏览器先拦，host 根本收不到**
3. 测试里写死的 `/srv/...`

**发现方式**：改完第 1 处，直接调 API 试存，被拒。翻客户端代码才有第 2 处。

## 3. HTML `pattern` 用 `v` 标志编译，字符类里不能有 `\/`

```js
new RegExp('[A-Za-z]:[\\/].*', 'v')   // 抛 Invalid regular expression
```

**非法 pattern 等于没有 pattern**——浏览器静默丢弃，字段接受任何值。

**而测试看不见**：`<form>.requestSubmit()` 走的是表单校验路径，但没人断言 `validity.patternMismatch`。

**正确写法**：用 alternatives 而不是字符类，并加锚点。

```tsx
pattern={'^([A-Za-z]:(?:\\\\|/).*|\\\\\\\\.*|/.*)$'}
```

**必须配一条断言**，否则拼错永远绿：

```ts
expect(input.validity.patternMismatch).toBe(true)   // 对 relative/path
expect(input.validity.patternMismatch).toBe(false)  // 对 /srv/work
```

## 4. `store.settings()` 用 `parse`，一条收紧的规则会把服务锁死

服务在构造期读设置，`parse` 抛错 → 插件拒绝启动 → **面板也打不开，没法修**。

而且不会自愈：`SCHEMA_VERSION` 没变，迁移走不到。

**判断标准**：`store.settings()` 的读取路径必须宽容（`safeParse` + 回落 + `report`），写入路径必须严格（`saveSettings` 继续 `parse`）。

**验证方式**：把库里的值改成新规则拒绝的，跑一次 `settings()`。

## 5. 写文件的行尾：`WriteAllLines` 用平台默认 CRLF，仓库存 LF

PowerShell 里：
```powershell
[System.IO.File]::WriteAllLines($p, $lines)   # → CRLF，diff 显示全文件重写
```

**正确**：
```powershell
[System.IO.File]::WriteAllText($p, ($lines -join "`n") + "`n", (New-Object System.Text.UTF8Encoding($false)))
```

**判断方式**：`git diff --numstat` 显示「增删行数 ≈ 文件总行数」就是行尾污染，不是真改动。

## 6. 整块重写最容易丢东西

我把 `archive-tickets.mjs` 的循环整块重写，结果：
- 丢了 `scanned=/moved=/skipped=` 汇总行
- 括号配平错（`node --check` 报 `Unexpected end of input`）

**判断标准**：改完除了跑测试，**必须跑一次真实命令看输出**。测试不覆盖「汇总行存在」这种。

## 7. `new URL(import.meta.url).pathname` 不解码百分号

```js
new URL('file:///C:/Users/%E8%83%A1%E4%B8%80%E6%9C%A8/x.mjs').pathname
// → '/C:/Users/%E8%83%A1%E4%B8%80%E6%9C%A8/x.mjs'   （未解码）
fileURLToPath(same)  // → 'C:\\Users\\胡一木\\x.mjs'  （已解码）
```

**用途**：判断「脚本是被直接运行还是被导入」时，路径含中文会让守卫误判 → 脚本什么都不做还 exit 0。

**正确**：`resolve(fileURLToPath(import.meta.url))`。

## 8. 「测试通过」不等于「行为正确」，要反向验证

今晚三次靠反向验证发现真问题：

| 修复 | 撤掉后 | 说明 |
|---|---|---|
| `safeParse` → `parse` | 测试失败 | 断言有强度 |
| 新 pattern → 旧 pattern | 断言失败 | 真的在拦 |
| 撞名 alternate → 无 | 测试失败 | 真的在消歧 |

**判断标准**：一条新测试如果撤掉修复还通过，它就没有测到东西。

## 9. 已完成工单会吸收同会话的后续消息

`disposition.fanout` 指向旧票 → 不建新票 → 没有新 `taskKind`。

**这不是 bug**，是 `intake.ts` 有意设计，有 9 条测试守着。

**影响**：验证「新工单的某个字段」必须用**没有任何工单的会话**，且只发一句话。

## 10. 服务是 desktop-hosted，重启才能加载新代码

- `dsh plugin` 命令行对 desktop profile 不可用
- 改完必须重启 Electron 宿主
- 服务中断会杀掉正在跑的工单 → **半夜不要重启**

## 11. 检查服务是否健康

```powershell
curl -s -H "x-orchestrator-request: 1" "http://127.0.0.1:<port>/orchestrator/api/state"
```

端口每次重启会变，从 runtime context 的 GUI URL 取。

## 12. 数据库只读查询

```js
const { DatabaseSync } = require('node:sqlite')
const db = new DatabaseSync('E:\\dsh\\state\\superagent\\orchestrator.sqlite', { readOnly: true })
```

**表**：`kv` / `trigger` / `disposition` / `thread` / `ticket` / `decision` / `outbox` / `effect`
**关键 KV**：`settings-revision`、`settings-version:<n>`、`dsh-cursor:<sessionId>`

**注意**：不传 `readOnly` 会合并 WAL，可能改到运行中服务的状态。

## 13. PowerShell 里 `node -e "..."` 的引号会把参数切成垃圾文件

```powershell
node -e "import('./x.mjs').then(m=>console.log('exports:',Object.keys(m)))"
# → 生成一个名为 `console.log('exports` 的 0 字节文件
```

PowerShell 对 `(`、`'`、`:` 的处理让 commandlet 把片段当成路径参数。

**判断方式**：`git status` 出现 `??` 奇怪名字。

**正确做法**：临时脚本写文件再跑，跑完删掉。别在 PowerShell 里用 `node -e` 拼复杂 JS。

今晚这个错犯了三次（`tmp-*.cjs` 那批就是这么来的）。
## 14. `fs.rmSync` 的 `maxRetries` **会**对 EPERM 重试，但对同进程句柄无效

我先写的是反过来的结论，被评审当场证伪。实测（子进程持 SQLite，500ms 后关）：

| `maxRetries` | 结果 | 累计等待 |
|---|---|---|
| 0 | 61ms 抛 | — |
| 1 | 170ms 抛 | 51ms |
| 2 | — | 164ms |
| 3 | — | 328ms |
| 5 | 542ms 成功 | 1104ms |
| 20 | 531ms 成功 | 3393ms |

它**确实重试 EPERM，且指数退避**。原来那个「11.7 秒后仍然抛」的真实成因是另一件事：**同进程持着 SQLite 句柄，而 `removeTree` 用 `Atomics.wait` 阻塞事件循环，句柄永远不会被释放**——是死锁，不是没重试。

**所以自写循环的理由不是「`maxRetries` 不管 EPERM」**，而是：① 要能对注入的失败精确断言次数与间隔；② 要对 `ENOTDIR` 这类不该重试的错误立即抛出（`maxRetries` 不区分）。

**判断方式**：写探针，用子进程持句柄 + 不同 `maxRetries` 计时，别照抄别人的结论。

## 15. Windows 上构造不出「文件被打开导致删不掉目录」

实测 6 种场景，只有 SQLite 不关闭才产生 EPERM：

| 场景 | 结果 |
|---|---|
| 空目录 | 首次成功 |
| 写入文件 | 首次成功 |
| **普通文件 `fs.openSync` 持着** | **首次成功** ← Windows 允许删被打开的文件 |
| 文件打开后关闭 | 首次成功 |
| **SQLite 打开不关闭** | **EPERM** |
| SQLite 关闭 | 首次成功 |

我第一版「真 EPERM」用例就是用普通文件开的，写完先跑探针，输出 `A plain-file child: removed WITHOUT retry` —— 那条测试永远不会遇到 EPERM，等于没测。改成 SQLite 句柄后 `B sqlite child: removed after 353 ms` 才成立。

**判断方式**：写测试前先写探针跑一遍，看到真错误码再落测试。

**正确做法**：注入式测试（`removeTree(path, { remove, wait })`）验次数与间隔；另用子进程持 SQLite 验「真 EPERM 也能过」。

## 16. 搜组件要搜属性名，不是组件名

我在面板里找布尔开关，搜 `Switch`、`checkbox`、`Toggle` 都没结果，就下了「面板没有开关组件」的结论。

实际 `settings-kit.tsx:64` 早就有 `SwitchRow`，**搜 `checked` 才找到**。

**判断方式**：找一个已知的布尔 UI（比如 Source 的「启用」开关），看它用什么组件。

## 17. 改大文件前先恢复，然后一次只做最小改动

我今天改 `src/executor/dsh.ts` 连续 4 次把结构改坏：删掉函数签名、括号不配平、字段重复声明。每次修补又引入新问题。

最后 `git checkout -- src/executor/dsh.ts` 恢复，然后只改 3 行（import、字段、委托），一次成功。

**判断方式**：如果已经连续修 2 次还没修好，停下来恢复重做，不要继续补。

## 18. 反向验证不红，往往是 fixture 太「诚实」

今天有两次「删掉实现，测试仍然全绿」：

1. `tests/archive-restore.spec.ts` 四条全在直接调导出的 `restoreArchived()`，删掉 `launch()` 里那行调用，6 条全绿。补了 `tests/archive-resume.spec.ts`（真 Runtime、真 executor）才守住调用点。
2. 重建 worker Session 时不记模型，删掉 `recordModel` 那行，`assignment-model` 3 条仍全绿。成因是 `tests/fixtures/host.ts:257` 的 `resolveCallConfig: vi.fn(async value => value)` 是恒等返回——两次解析必然同值，测试分不出「记了第二次」与「沿用第一次」。

**判断方式**：每写一条「某处调用/某次解析生效」的测试，就删掉那一处跑一遍。若不红，问自己「fixture 让两种实现产生了相同的可观察结果吗」。

**修法**：让 fixture 的返回值**会变**（`mockImplementation(async value => ({ ...value, model: 'runner-after' }))`），或直接断言调用次数。

## 19. 断言错误要用 message，不是 code

`UserError` 抛出的 `message` 是英文文案，不是错误码。`rejects.toThrow('routeCleared')` 永远不红。

**判断方式**：失败信息里贴出实际 message，照抄它的片段。

## 20. 备份文件会进仓库，把「模块清单」测试弄红

我在 `src/` 与 `tests/` 旁边放 `.bak-*` 备份做反向验证，忘了删。`tests/docs.spec.ts` 的「列出 src 的每个模块」是把目录里每个文件与 007 架构表逐条比对，于是报 `expected [ 'src/policy.ts.bak-topic' ] to deeply equal []`——一次假失败，与我改的代码毫无关系。

**判断方式**：`docs.spec.ts` 红了先看它报的路径是不是备份。

**修法**：`.gitignore` 已加 `*.bak-*`；每轮反向验证结束都跑 `Get-ChildItem -Recurse -Filter *.bak-* -File` 确认清空。

## 21. 改测试时忘了「默认规则已经被改过」

`src/policy.ts` 的 `DEFAULT_RULES` 从 copy/visual 换成 task/maintenance 后，四个 spec 里硬编码 `rule_id: 'copy'` 的场景全部失败，报 `Exactly one assessment for every enabled rule is required`。这不是新缺陷，是默认值变了而测试还写着旧 id。

**判断方式**：看到 `assessmentOutcome` 抛「every enabled rule」，先看 spec 里写死的 rule id 是否还等于当前 `DEFAULT_RULES`。

**修法**：spec 里用 `settings.policy.rules[0].id` 取，或与默认值一起改。改完再跑一次 `model-surface`，它会以「legacy word」的形式暴露新规则文案里的禁用词（我写的 instruction 里有 `researching a topic`，被 `LEGACY` 表的 `/\btopics?\b/i` 抓到）。

## 22. 工单生命周期额度必须区分「人续的」与「宿主恢复的」

原熔断是 `ticket.assignments.length >= 10`。实测一张工单 23 次 Assignment 里只有 22 次是人的消息、另一张 17 次里只有 7 次——其余全是宿主重启或人按重试把同一件活再启动一次。用 Assignment 数作额度，等于「崩溃几次就把额度烧光」。

**修法**：额度数 `inputs.filter(kind === 'resumed').length`（只在 `wake()` 里产生，精确等于「人后来的消息续了几次」），另设 `MAX_RECOVERIES = 30` 管崩溃恢复，两者各自拒绝并在事件/通知/面板里说明是哪一种。

**验证方式**：把 `handovers()` 改成恒 0、把 `recoveries()` 改成恒 0、把计数换回 `assignments.length`，三次各自都会红（最后一次 2 failed，正好证明「旧口径把崩溃算成人说话」）。

## 23. 工单结束时不停订阅，僵尸工单会瓜分线程上每一条消息

`Thread.subscriptions` 只增不减：`end()` 不摘，只有 `markUnrelated`（worker 活着时主动说「与我无关」）或人在面板点 unsubscribe 会摘。于是一台机器上**所有历史工单永久挂在同一个会话线程上**。

实测（2026-11-03 12:53 冒烟）：在绑定会话里发一句「建 smoke.txt」，被两张前一天结束的工单同时截走——「在 H:\study 创建 test-b.txt」和「列出 H:\study 下有哪些文件」各起一个 worker，各自按**旧 mandate** 写了一个 smoke.txt 到自己目录，然后各自报 ready 结束。新工单一张都没建，`H:\dsh-workspace\_superagent-tickets` 一个文件都没有。三次发送 × 两张僵尸 = 6 次错误派工。

这也是 `MAX_ASSIGNMENTS` 撞到 22 次的原因：同一线程上七张旧工单在抢同一条消息。

**修法**：`end()` 末尾调 `retireSubscriptions(ticket)`——线程上所有 ended 工单里**只保留结束时间最新的一张**，其余摘掉。保留一张是为了「刚干完的活你还能接着说」这个真实用法。

**判断方式**：一条消息产生了 N 个 worker，先查 `thread.subscriptions` 里有几张 ended 工单。

## 24. 换默认规则时，四个 spec 里写死的 rule id 会一起红

`DEFAULT_RULES` 从 copy/visual 换成 task/maintenance 后，`tests/model-surface.spec.ts`、`tests/runtime.spec.ts`、`tests/policy.spec.ts`、`tests/runtime-concurrency.spec.ts` 里硬编码 `rule_id: 'copy'` 的场景全部报 `Exactly one assessment for every enabled rule is required`（`src/policy.ts:51`）。

改完还会剩 `legacy word "topic"`：新 task 规则文案里的 `researching a topic` 撞上 `LEGACY` 表的 `/\btopics?\b/i`。改成 `researching a subject`。

**判断方式**：看到「every enabled rule」，先比 spec 里的 rule id 与当前 `DEFAULT_RULES`；再跑一次 model-surface，它会以 legacy word 暴露新文案里的禁用词。

## 25. 断言运行时时序，要断言「动作」而不是「中间状态」

写 `resumes the ended ticket that finished last` 这条测试时，我断言 `ticket.ended` 变成 undefined 来证明「复活」。它一直失败——因为 worker 还在跑，跑完会 `report({state:'dropped'})` 又把工单结束掉，两次变化互相覆盖。

**判断方式**：证明「复活」应该断言 `assignments.length` 加一（复活必然派新 Assignment），而不是断言某个会被下一步改掉的字段。

## 26. 测试里的线程 key 前缀要用测试自己的 Source

我照抄了本会话的 `dsh:${CHAT}:om_1` 当线程 key，但那条测试用的是 feishu，实际 key 是 `feishu:oc_team:om_1`，于是 `store.threads.get(thread)!` 是 undefined，报 `Cannot read properties of undefined (reading 'subscriptions')`。

**判断方式**：报 `Cannot read properties of undefined` 而那一行是 `threads.get(...)!`，先打印 `store.threads.list().map(t => t.key)` 看真实 key。

## 27. 两个进程同时在跑 orchestrator，端口会变

重启后端口不是固定的：本次实测 `10559 → 21023 → 4798 → 13264`。每轮重启都要从运行时上下文里重新读 Web GUI URL，不能沿用上一轮的。

**判断方式**：`Invoke-RestMethod` 报 `无法连接到远程服务器`，先看上下文里的 URL 是不是变了。

## 28. 绑定会话的 agent 和 worker 会做同一件事，因为没人告诉它自己被接管了

`dsh` Source 绑定一个会话后，那个会话**自己的 agent 仍然存在**（source 字段说明原文就写着「绑定不会关闭该会话原有的智能体行为」）。工单接受时往该会话注入的确认，只写了「收到，我来做 X」——agent 读到这句话，并不知道已经有 worker 在做。

实测（2026-11-03 15:09）：一句「建 smoke.txt」，工单 20.6 秒干完（worker 写文件、回读、报 ready），但界面显示 **1 分 42 秒**。拆开看：会话 agent 从 15:09:46 开始，依次调 `working_directory`、`glob '*工单*/**'`、`Get-ChildItem`、`Get-Content` 两次 —— **全是读操作，一次都没写**。它是在自己搜一遍，搜到 worker 已经写好的文件，然后把它汇报给人。它没做错事，只是不知道活已经有人干了。

这是「双份时间 + 双份 token」的真身：不是两个 agent 抢着写，是一个在做、一个在重复确认。

**修法**：`src/sources/dsh-channel.ts` 的 `TAKEN_OVER` 标记，在注入文本前写明「这条消息已变成工单，有 worker 在处理，结果会回到这里，请不要重复工作」。注入不占 prompt 预算，且是那个 agent 真正读到的一段话。

**判断方式**：界面耗时远大于工单数据库里的 created→report 间隔，就去会话日志里查 tool/call —— 全是读操作说明它在重复确认。

## 29. orchestrator 的 prompt 预算只剩 1,000 字符，加一段话就红

`tests/model-surface.spec.ts` 的「keeps the orchestrator within its character budget」把 prompt + tools 限制在 59,000。现状 58,893（余 107 字符）。

我给 `prompts/dispatch.md` 加了说明「绑定会话的 agent 也在读同一句话」，三次分别是 +278、+177、+116 字符，**每次都超**。最后撤回：这条信息走注入文本，不走 prompt。

**判断方式**：改 `prompts/*.md` 前先算余量。加一句话就红，说明该走另一条通道。

## 30. 两条 spec 会因整机负载偶发超时，与改动无关

`tests/runtime.spec.ts` 的「runs a launch that fails for a passing reason again on the launch backoff three times」（要真跑三次退避，单跑 17.5 秒）与 `tests/runtime-concurrency.spec.ts` 的「runs prepare commands in the background」在 `pnpm check` 并发跑十几个文件时会撞 5,000ms 上限；单跑全绿。

**判断方式**：全量只红一条、单跑该文件全绿 → 判定负载，不追；连续两次全量都红才当回归。

## 31. 全量测试的失败不是随机的，是本机内存余量决定的

`pnpm check` 连续两次都在**不同**的文件上失败，报的全是 `Test timed out in 5000ms`，而每一个单跑都绿。把它当"负载抖动"放过去，就会漏掉真正原因。

实测：本机 15.78 GB 内存，**可用只剩 0.37 GB**，509 个进程占 8.67 GB，Memory Compression 占 1.8 GB。

`vitest run` 的默认 `maxWorkers` 等于 CPU 核数，每个 worker 都要加载完整 Runtime。内存不够时，测试在**自己的 setup 里**超时，而不是断言失败 —— 所以失败点看起来毫无关联。

**修法**：`vitest.config.ts` 加 `maxWorkers: 4`（提交 `28402e0`）。全量随即稳定：`1382 passed | 15 skipped`，82 秒。

**不要顺手把 `testTimeout` 从 5000 调大。** 那是把"真慢的测试"也掩盖过去。降并发只减少资源争用，不改变任何测试的语义——本来 5 秒够的仍然够，本来不够的仍然不够，那才是真问题。

**判断方式**：全量失败在不同文件间跳、报 timeout、单跑全绿 → 先看可用内存，别先怀疑代码。

## 32. 那条 launch backoff 测试自带 30 秒预算，仍可能不够

`tests/runtime.spec.ts:1619` 结尾写着 `, 30_000)` —— 仓库早知道自己是最重的一条，已给它 5 秒以外的预算。但在 4 个 worker 并行、内存见底时，**连 30 秒都不够**。

它要真跑 6 次 `runtime.pump()`（2 种错误 × 3 次退避），每次都是完整 Runtime。

**判断方式**：改了 `maxWorkers` 后如果只剩它一条红，不要再调参数，先确认本机内存；它 `--maxWorkers=1` 单跑 92 条全绿。

## 33. `lib` 的构建时间晚于提交时间，才说明改动真的进了运行实例

2026-11-03 的教训：`49b3eba` 在 17:39 提交，而 `lib` 还是 15:00 的旧构建；用户 18:34 重启后加载的仍是**没有该改动的版本**，等于白重启一次。

**判断方式**：重启前先比 `git log -1` 的提交时间与 `lib/index.js` 的 mtime。前者新于后者 → 先 `pnpm build` 再让用户重启。

**附带教训**：验证构建产物里有没有某段代码，用 `Get-ChildItem lib -Recurse` 全量搜，不要只 grep `lib/index.js` —— 我因此误判过一次（标记其实在 `lib/dsh-watch.js` 第 16 行）。

## 34. acknowledgement 天然拦不住会话 agent，因为它必须等判定

一次真实的端到端测量（2026-11-03 18:59，绑定会话 `session-eee96575`，消息「在 H:\study 建 ok.txt」）：

| 阶段 | 时刻 | 相对人说话 |
|---|---|---|
| 人说话 → Trigger 入库 | 18:59:10.931 | 0 秒 |
| **会话 agent 第一次动手** | 18:59:31.077 | **+20.1 秒** |
| Eval 判定完成 → Decision | 18:59:38.905 | +28.0 秒 |
| 工单创建 + acknowledgement 入队 | 18:59:38.905 | +28.0 秒 |
| 注入实际到达会话 | 18:59:54.395 | +43.5 秒 |

**acknowledgement 晚于会话 agent 动手 23.3 秒**。这不是实现把它排太后：`create()` 第 79 行已把它放在 `executor.start` 之前。它晚是因为**它必须等 Eval 出结果**，而 Eval 是一次 LLM 调用，28 秒。

**修法**：`intake.ts` 在 `queueForEval` 前写一条 `notice`（`HOLD_OFF`），说「正在评估，别动手」。它拿到的是 28→43 这段（15 秒），**拿不到前 20 秒**——那 20 秒是 DSH 自身启动，superagent 那时还没读到消息。

**判断方式**：任何「让人停手」的机制，只要它要等判定结果，就一定晚于会话 agent 的第一个动作。要更早就只能提前说一句不带结论的话。

## 35. 加一条 notice 会连带改掉四处测试，而且失败原因各不相同

加 `HOLD_OFF` 后四条约红，但**每条的失败理由都不同**，不能一起改：

1. `core-engine`「accept creates a ticket…」—— `expect(h.outbox).toEqual([ack])` 现在多了 notice。改为同时列两条，**并按顺序验证 notice 在前**（顺序就是语义：晚于 ack 就失去意义）。
2. 同文件「records an accept…」—— 该用例故意让 accept 失败，`expect(h.outbox).toEqual([])`。但它收到了人的消息，所以 notice 照样发出。改成只断言那条 notice。
3. 同文件「takes a new ticket's origin…」—— 混合批次（人 + bot），断言 ack。只有人的消息该有 notice，bot 的不该。
4. `runtime`「relays an explicit member mention…」—— 用 `find(args => args[1] === '+messages-reply')` 找**第一条**回复，notice 把它挤掉了。改为按正文 `收到，修复回归。` 找。

还有第五条更隐蔽：`expect(h.outbox.map(m => m.text)).toEqual(['ok'])` 断言"正文只有确认文本"。**notice 不是 acknowledgement**，正确改法是先 `filter(m => m.kind === 'acknowledgement')` 再比正文，而不是把 notice 的文本塞进期望数组。

**判断方式**：加一条新消息时，先跑相关 spec，逐条读**失败断言的含义**再改。四处一起"把期望值补上"会掩盖掉顺序、过滤、定位这三类不同问题。

## 36. 单条测试自己的预算也会不够，但改它和改全局是两回事

`tests/runtime.spec.ts` 那条 launch backoff 自带 `, 30_000)`。单跑 17.5 秒，4 个 worker + 0.45 GB 可用内存时**超过 30 秒**，连红三次。

§31 说「不要调大 `testTimeout`」，指的是**全局默认 5000**——那会让所有本该快的测试都变松。改某一条自己声明的预算不是同一类：它是按空闲机器定的，而它的工作量（6 次 `runtime.pump`）在全量并发时真的更大。

改到 `60_000` 后全量过。**界线**：单条预算可以按它自己的工作量调整，全局默认不动；如果某条真需要 60 秒而它的工作量并不比别人大，那是性能问题，不是预算问题。

## 37. `taskKind` 判成 `ops` 不是 bug，是提示词写明的定义

2026-11-03 我把「在 H:\study 建 ok.txt」被判成 `ops` 当成缺陷，理由是"建文件应该算 code"。查 `prompts/admission.md:25` 才发现产品自己的定义明确相反：

> `ops` for **creating, listing, counting, moving or cleaning files** and running a short command whose result is a fact rather than code.

库里四条工单印证判定是对的：

| title | taskKind |
|---|---|
| 在 H:\study 创建 ok.txt | ops |
| 在工单目录创建 smoke.txt | ops |
| 在双 agent 方案中择优，并评估 Y3/Y4/Y5 | code |
| 重启后 grill 需求并继续推进当前清单 | code |

**判据**：怀疑 `taskKind` 错了，先读 `prompts/admission.md` 第 25-28 行对四种 kind 的定义，再对齐工单实际产物。不要按"文件名/动词"直觉判断——同一段提示词第 28 行就写了「Judge task_kind from what the work produces, not from the words used」。

**这次没有改代码**：改动会让"建文件"走 `kimi-k2.7-code`，那条路由是给改源码用的，用在一个写 7 字节文件的任务上反而更贵更慢。

## 38. 工单在跑的时候，宿主自己的 process.env 也被换成了 worker 环境

`src/infra/environment.ts:142` 的 `applyEnvironment` 在 setup 时把 worker 环境写进**宿主进程自己的 `process.env`**，并保持到宿主结束（全仓只有一个调用点：`src/app/setup.ts:92`）。所以宿主一旦起来，它派生的一切都带着这套环境——包括操作者自己的工具调用。

2026-11-04 08:52 实测（一条工单在跑时，从 DSH 里起的 pwsh）：

| 观察点 | 值 |
|---|---|
| `$env:PATH` 第一段 | `E:\dsh\state\superagent\worker-bin` |
| `$env:GIT_CONFIG_GLOBAL` | `E:\dsh\state\superagent\worker-gitconfig` |
| `git config --global user.name` | 空（worker gitconfig 里有 `useConfigOnly = true`） |
| `Get-Command gh` | `...\worker-bin\gh.cmd` |
| `gh api user --jq .login` | `HYM0201-agent` |

后果三条：① 在 DSH 里跑 `git commit` 不带显式 `-c user.name` 会因 `useConfigOnly` 直接失败；② 操作者的 `gh` 调用实际走的是 agent 账号；③ 被 `blockedCommands` 挡掉的命令名，在操作者自己的 shell 里也会命中拒绝 shim。

**它顺带弄红了两条测试**：`tests/runtime.spec.ts` 的两条 restore 用例原本断言 `GIT_CONFIG_GLOBAL` 恢复后 `toBeUndefined()`。宿主在跑工单时，测试进程继承到的基线本来就不是 undefined，于是从 08:49 那次全量开始红。08:15 那次是绿的——代码没变，环境变了。

**修法**：断言改成「这次运行设的值不在了」（`not.toBe(workerGitConfig(directory))`）。它守的是「stop 有没有还原」这个真回归；断言绝对值等于 undefined 守的是机器状态，不是代码行为。

**判断方式**：在测试里断言「某个环境变量等于某个绝对状态」之前，先问它是不是这个进程自己设的。宿主、CI、别的工具都可能先把环境改了。要断言的是「我设的没了」，不是「世界上没有」。

## 39. 工单跑着的时候，同一会话的下一条消息会被吞进这一单，而且完成状态不看产物

2026-11-04 00:48–01:00 一次真实的两连发，把三个问题一次暴露：

| 时刻 (Z) | 事件 |
|---|---|
| 00:48:32 | Trigger `cd82328e96fc`「在 H:\study\logs 建 weekly\2026-11-w44.md…」→ Decision `caf0f483` accept → 工单 `2b4d935e` 开工（writer 路由 → `trae/glm-5.3-flash`） |
| 00:49:33 | Trigger `daae0f44c3de`「读 DELIVERY.md 核对测试与构建一节…」→ disposition `{"fanout":["2b4d935e…"],"acked":["2b4d935e…"]}`，**没有 evalId、没有 decisionId** |
| 01:00:33 | 工单 `ended = {by: executor, outcome: completed}`，reply 正文：「核对完成（只读），9 处不一致……**周报那一项本轮没有回报**」 |
| 实测 | `H:\study\logs\weekly\2026-11-w44.md` **不存在** |

三条独立的问题，别混在一起改：

1. **运行中的工单会吞掉同会话的所有后续消息，且不经 Eval**。`disposition` 里没有 `evalId` 就是证据：这条走的是「线程已有归属 → 直接投给归属者」的路径，所以哪怕内容和在跑的任务毫无关系，也会变成这一单的 `input`。对「一个会话轮着派活」的用法，这条几乎必然踩到。规避：等上一单结束再发，或换会话。根治要么让「线程有 running 工单」时仍走 Eval（多一次 28 秒级判定，且要防它给在跑的线程再开一单），要么在 intake 里加「与当前 assignment 的任务相似度」判据——两种都要动 `src/core/intake.ts` 的归属逻辑，不是提示词能解决的。
2. **`outcome: completed` 只反映 worker 自述，不核对产物**。worker 自己在回复里写了「周报那一项本轮没有回报」，工单照样记 completed。要修得让 executor 在收尾前核对「声明的产物是否存在」，而工单现在没有「期望产物」这个字段，属于数据模型改动。
3. **一个 assignment 收到两件事时，reply 只覆盖最后一件**。第一条请求的 acknowledgement 发过了、也进了 `inputs`，但没有独立的完成状态——同一单里多任务之间没有逐条对账。

**判断方式**：看到 `completed` 先别当成「事情做完了」。对文件类工单，去路径上 `Test-Path` 一下；对代码类工单，看 reply 里有没有指向具体产物的证据。工单的 `outcome` 是 worker 的自我評価，不是宿主的验证结论。

**这次没有改代码**：三条修法分别要动 intake 归属逻辑、ticket 数据模型、executor 收尾流程，而且宿主当时被明令不重启——改完也上不了线。全记在这里，等下一轮连同重启一起做。

## 40 工单说 completed，文件却不在：报告是 worker 的自述

§39 那次两连发里，工单 `2b4d935e` 以 `outcome: completed` 结束，回执正文自己写着「周报那一项本轮没有回报」，而 `H:\study\logs\weekly\2026-11-w44.md` 从未存在。整条记录里没有任何一处说「这项没做完」：`report` 就是 worker 的措辞，host 只是把它转述出去。

修法（窄，只做一件 host 能看见的事）：`Tickets.end()` 在 `by === 'executor'` 且 `outcome` 为 `completed` 或 `merged` 时，把工单自己的话（标题 + 来源 trigger 正文 + 各 trigger input 正文）过一遍，取出「创建类动词 + 文件名（+ 绝对路径）」组合出的路径，用注入的 `exists` 检查；一个都不在盘上时，把 `ended.reason` 记成 `completed, but <路径> was not written`，并向来源会话发一条 notice 说明「说做完了，但文件不在，说继续可以重试」。

判断口径（都是坑）：
- **删掉检查必须让测试变红**。加完两条用例后把 `this.unproduced(ticket)` 换成 `[]` 复跑，正好 1 红 1 绿。
- **`exists` 必须是注入的**，默认不检查。若默认接 `existsSync`，全套测试里那些假路径（`C:\ws\...`）会集体触发告警，把 testing 变成 noise。
- **工单的「原话」不在 inputs 里**。`create()` 只把来源 trigger 放进 `origin`，`triggersOf(ticket)` 只看得到后来的 trigger input；第一版只读 `title + inputs`，于是 `H:\study` 这个目录从没进过 regex，reason 记成 `completed, but ok.txt was not written` —— 少了目录，报出来的路径根本不存在，等于没报。要同时读 `repo.triggers.get(ticket.origin.triggerId)`。
- **notice 也走同一个来源 trigger**，同理会因为只看 inputs 而找不到渠道，静默不发。
- **「一个文件存在就算过」**：请求常同时点出一个要读的输入和一个要写的输出（「读 DELIVERY.md 核对…」），逐个判会把读的文件当产出报缺。
## 41 宿主只有一个 process.env，所以隔离只能按会话在 shim 里做

§38 记的是现象：工单在跑时，宿主自己的 `process.env` 被换成了 worker 环境，操作者的 `git commit` 和 `gh` 都跟着变。当时的修法是只改测试（断言「我设的那个值不在了」而不是「世界上没有」），把病根留着。这一轮动了病根，结论和最初的计划完全不同。

**为什么原计划不成立**：`D:dshesourcesappdsh
ode_modules@deepseek-aidsh-shell-envlibindex.js` 只提供 `DSH_*` 命名空间，`register({ name, variables, resolve })` 的 key 必须以 `DSH_` 开头且不能占用 `DSH_HOME/DSH_SHELL/DSH_SESSION_ID/DSH_PROFILE/DSH_PROFILE_DIR`（第 64-66 行），承载不了 `PATH` 或 `GIT_CONFIG_GLOBAL`；`dsh-tool-pwsh` 的 `execute` 只把 `dshEnv: ctx.shellEnv.collect(exec)` 放进 request（`lib/index.js:642`），不带 `env`；`dsh-pwsh-local` 真正 spawn 时是 `env: { ...ENV_OVERRIDES, ...spec.env, ...spec.dshEnv }`（`lib/index.js:223-226`），底座来自 `dsh-subprocess` 的 `scrubbedParentEnv()`（`lib/index.js:50-56`，取 `process.env` 去掉 `/KEY|PASSWORD|SECRET|TOKEN/i` 与 `DSH_*`）。也就是说：一个宿主里的所有会话共用一个 `process.env`，子进程继承它，「把 worker 环境只给 worker」在环境变量这一层做不到。`PATH` 尤其必须共享——没有 per-session 通道。

**改成的做法**：让 `git` 也有 shim，由 shim 按 `DSH_SESSION_ID` 决定要不要注入隔离配置。worker 会话 id 是确定的 `worker-<ticketId>`（`src/executor/dsh.ts` 的 `workerSessionId`），所以 shim 里一句 `if /I "!DSH_SESSION_ID:~0,7!"=="worker-" (` 就够；POSIX 侧是 `case "${DSH_SESSION_ID:-}" in worker-*)`。宿主环境只保留共用部分（`hostVariables`，即清空 `GH_TOKEN/GIT_LOCATION/GIT_AUTHOR_*` 这些屏障项），隔离配置改由 `workerShellVariables` 交给 shim。

**坑（都踩过）**：
- **`%%~$PATH:I` 不能用来运行时解析 git**。写完 `resolvingBody` 后测试报 `'"E:\Git"' 不是内部或外部命令`、exit 9009：`cmd` 的 PATH 搜索对「名字不带扩展名」的行为和 `where` 不一致，而且在已改写过的 PATH 上更容易失败。改成**写入时解析**：`resolveProgram('git', { exclude: dir })` 拿到绝对路径再写进批处理，和 `gh` 的做法一致；解析不到就不写 shim（保持旧行为），由 setup 自己的 git 检查去报错。
- **`--show-origin` 输出里的路径被加了引号并把反斜杠翻倍**（`file:"C:\\x\\worker-gitconfig"`）。断言 `.toContain(workerGitConfig(dir))` 会假红——我第一次就是这么红的。比较前把 `"` 去掉、`\\\\` 折回 `\\`。
- **测试里 PATH 要带机器真实条目**。`systemPath()` 不含 git 的安装目录，只用它加 `worker-bin` 会让 shim 找不到 git，报 `git is not on this machine's PATH`。
- **`GIT_CONFIG_GLOBAL` 不能再断言「绝对不存在」**。宿主进程里可能还留着上一版泄漏的值（本机当时就有 `E:\dsh\state\superagent\worker-gitconfig`），所以断言写成 `.not.toBe(workerGitConfig(本轮的 directory))`：能抓住「这次又写进去了」这个回归，又不会被机器现状误伤。
- **`forwardingBody` 的 guard 必须放在 `setlocal DisableDelayedExpansion` 之前**，否则 `!DSH_SESSION_ID:~0,7!` 不再展开。
- **guard 本身要先单独验**。我写了个只有 guard 的 `.cmd`，手工喂 `worker-t1` / `session-t1` 两次，确认前者能设值、后者不能，再去查别处——省掉一轮盲目怀疑。

**反向验证**：把 `WORKER_SESSION_PREFIX` 从 `'worker-'` 改成 `'workerZ-'` 复跑，新用例立刻红（`expected 'file:E:\dsh\state\superagent\worker-g…' to contain 'C:\Windows\Temp\environment-…\wo…'`）；改回即绿。注意：直接删 `...workerGuard(workerEnv)` 那一行如果替换没命中（CRLF 与缩进），会得到假的「删了也不红」，所以改常量比删行更可靠。

**判断方式**：想知道某个环境变量到底给了谁，别看代码注释，去看生成的 shim 文件——`writeEnvironment` 跑完后 `worker-bin\git.cmd` 里那段 `if /I ... worker-` 就是全部答案。

## 42 会话被删掉之后，工单会从头再跑一遍；顺带两条 Windows 事实

第 39 条记的「一个 assignment 收到两件事，reply 只覆盖最后一件」在 2026-11-04 修了一部分：工单收尾时现在会去磁盘上核对产物（第 38 条），也会在**首条消息已经不在会话里**的时候，把上一轮的报告一并交给 worker（`src/executor/dsh.ts` 的 `progressOf`）。但「从头再跑」这件事本身仍然成立，因为 worker 的判断依据只有那句报告，它并不会真的接着上一轮的上下文继续。

判断方式：`relays(`worker-${id}`)` 里带 `progress` 才是续跑，不带就是重跑。删掉 `progressOf` 的调用不会让任何一条测试变红，只有那条断言会——所以这类「上下文丢失后的补课」必须显式断言，不能靠行为差异。

两条 Windows 事实，都是这一轮踩出来的：

1. **`.cmd` 由 cmd.exe 按控制台代码页读取**。把 UTF-8 的 `C:\Users\胡一木\…` 写进批处理，会被读成 `C:\Users\鑳′竴鏈╘…`，git 打不开配置，而且**退出码是 0、输出是空列表**——最坏的失败形状。所以 shim 里不写绝对路径，改在运行时用 `!DSH_SHIM_SELF!\..\worker-gitconfig` 拼（`%~dp0` 会被 `%`→`%%` 的转义毁掉）。判断方式：批处理里出现一个非 ASCII 字面路径，就是这颗雷。
2. **按名字找程序会找到别的部署的 shim**。`resolveProgram('git', { exclude: dir })` 只看 PATH，而 PATH 上可能已经有 `…\superagent\worker-bin`，于是转发链变成 shim → shim，每个 shell 都被喂上那个部署的配置。判断方式：解析外部程序时先把所有 `worker-bin` 目录从 PATH 里剔掉（`withoutWorkerBins`），再解析。

## 43 report.json 里写了 skipped，收尾就该说「没做完」

第 42 条让工单在结束时去核对产物，但那只管「文件在不在」。worker 有时会自己在
`report.json` 的 `skipped` 里写「周报那项没做」——以前这条信息没有任何人读，工单照样记
`completed`，人看到的就是一句「已完成」。

现在 `end()` 会读 `skipped`，把结束原因拼成 `completed, but <事项> was left undone`，并往来源会话发一条
notice（id `notice:<ticket>:skipped`）列出这些事项，提示说「继续」可以重试。

两条判断口径：

1. **「完成」是 worker 的自述，host 只能说「它自己声明了什么」**。所以措辞是 `completed, but …`，
   不是把 outcome 改掉——把 `completed` 换成 `partial` 会改掉所有下游消费者（含 GitHub 回写与面板状态），
   收益远小于风险。
2. **notice 的文案就是断言的锚点**。第一版测试按 `left undone` 过滤 notice，而正文写的是
   `leaves these undone`，结果拿到空数组——测试红的原因不在逻辑，在文案。写断言前先 `grep` 一遍要匹配的原文。

## 44 人要把第二件事单独开单，只能自己说标记词；「另外，」不算

一个会话同时挂着一张在跑的工单，人又说了一句话，只有两条现成的路：排队给它，或者用「改成／别做」把这张单停掉重判。两条都不对的时候——人其实想另开一单——系统不能自己猜。

**为什么不猜。** 按目录范围猜（「H:\study 之外就算另一件事」）判错没有任何提示，代价是改错文件；按措辞猜更糟，措辞是人写的，同一句「顺便把 X 也改一下」在不同人嘴里是「同一件事的补充」或「另一件事」。所以定成显式标记：消息以 `另外：` `另一个：` `新任务：` `另开一单：` `separately:` `separate task:` `new task:` 开头，才另开一单，其余一律追加给当前工单。

**冒号不能省。** 第一版写成「标记词 + 边界」（同时接受空格、逗号、冒号），被一条既有测试抓住：`另外，导出按钮的文案也需要改。` 被判成「另开一单」，于是这条消息不再是那张工单的输入，`orchestrator_trigger_handback` 直接抛 `Trigger does not belong to this worker`。中文的「另外，」是连接词，等于「还有一点」，和「另开一单」是反义。**中文标点在这里是语义，不是分隔符。**

三条口径：

1. **标记只决定「给不给这张单」，不决定工单死活。** `separated()` 只把工单从 `reached` 里摘掉（不给它输入），不 `end()`；停单仍然是「改成／别做」那条路，而且必须由策略判为 explicit 的人说。
2. **必须在 addInput 之前算。** 输入一旦落进工单，再摘就没意义了。
3. **disposition 要留痕。** `{"fanout":[],"separated":["<ticket>"]}` 让事后能看出「这句话为什么没进那张单」，而不是看起来像被吞了。

## 45 工单跑着的时候收到几条人的消息，收尾要说出来

一张工单在跑，人又发了几条，这些消息会作为 input 投给它（`readAt` 从 `undefined` → `null` 表示已投递未读 → 字符串表示已读）。但 worker 会不会因此多做一件事，host 不知道；报告里如果没提，人看到的就是一句「已完成」。

现在的做法是 `end()` 数一遍「已投递给人的消息」（`input.kind === 'trigger' && input.readAt !== undefined`，再 `.filter(trigger => trigger.human)`），发一条 notice：`N message(s) arrived while this Ticket was running. What it reported is above; if something you asked for in that message is missing, say 继续 to have it taken on.`

三条口径：

1. **`readAt !== undefined` 才是「交给了 worker」。** `undefined` 是「从没投递过」，那种会被 `untaken()` 退回 Eval，计进来就重复了。
2. **不写进 `ended.reason`。** 收到几条是事实；「worker 做漏了」是判断，而判断已经由 `report.json` 的 `skipped`／`unproduced` 负责。把猜测塞进 reason 会让「结束原因」同时承担两种可信度。
3. **测试要先 `settle()`。** 不投递就还是 `undefined`，计数为 0，测试会以「没触发」的方式假绿。

## 46 在 Windows 上把正文当命令行参数传，第一处换行之后全丢

回写 GitHub 的第一版把评论体写成 `-f body=${text}\n\n<!-- dsh-superagent:${marker} -->` 一次性交给 CLI。单元测试过了（替身把参数原样返回），真机上也返回 `sent`，但 GitHub 上的评论只有正文、标记整段消失，于是幂等检查永远找不到自己那条，**同一条评论连发两次**。

**根因**：`Commands.run` 在 Windows 上把命令拼成一条命令行交给 `cmd /s /c`（`windowsVerbatimArguments`）。`cmd` 的命令行在第一个换行处结束，参数里换行之后的内容整个丢失；而标记恰恰在 `\n\n` 之后。POSIX 上同一个参数没问题，所以这类错误只在真机出现。

**现在的做法**：正文写进状态目录下的 `writeback-<marker>.json`，用 `gh api --input <file>` 读，`finally` 里删掉临时文件。文件名就是标记，重试覆盖自己那份，不会堆文件。

三条口径：
1. **凡是要穿过 `cmd` 的字符串，都不能含换行**——注释、prompt、多行正文都一样。检测方式是断言「没有任何一个参数含 `\n`」，而不是断言正文长得对。
2. **替身测不出命令行限制**。用假 `commands` 断言参数内容只能证明「我拼的字符串对」，证明不了「它真的到了对端」。凡是跨进程边界的格式，至少要有一条真机验证。
3. **幂等标记要放在对端能看见的位置**。写在会被截断的那一段之后，等于没写，而且失败是静默的。

## 47. 一条注入就是一轮回答：三句「已转交」是这么来的

2026-11-04 17:39 的一次真实请求，路由会话里出现了三条 `已转交`。会话日志（`session.v4.jsonl.zstd`，逐帧解压）给出了完整因果：

| seq | 事件 | 内容 |
|---|---|---|
| 159 | user/message | 人的原话 |
| 157 | user/message（dsh-superagent，append） | 旧的 acknowledgement，带 `This message became a Ticket` 前缀 |
| 158 | user/message（dsh-superagent，append） | 旧的 reply，同样带那个前缀 |
| 164/167 | agent/inbox/spliced next-step | 同一条 notice 被塞进正在跑的回合 |
| 165/171/177 | assistant/message | 三句 `已转交`，一问一答 |

三个独立事实：

1. **注入就是一轮**。`AgentDelivery.send` 的 `{ inject }` 走 `agent.inject()`，会话回合正在跑时它被 splice 到下一步，模型就把这一行当成一条新消息回答一次。想让会话「别回」，只能不注入。
2. **前缀盖在了结果上**。`dsh-channel` 有一段 `message.kind === 'acknowledgement' ? X : X` 的三元——两个分支相同，于是 reply 也带上了 `do not repeat the work or reply to it yourself`。人看到的是「已转交」，而不是 worker 报的文件。
3. **这条提示从来没赶上**。ack 在第 43.5 秒到，而会话 agent 的首步在 20 秒就已经发生；它省不下那 80 秒，只多花一轮。

改法（`dsh-channel.ts` 的 `worthWriting`、`intake.ts` 的 `holdOff`）：

- 绑定会话只收**结果**和**需要它决定的东西**（批准、产物缺失、运行期收到几条），这三类本来就说清了要做什么，原样写入，不加前缀；
- `acknowledgement` 不写（会话 agent 在同一秒已经答过人了）；
- hold-off（`HOLD_OFF`/`TAKEN_ON`）对 `dsh` 通道不再发——别的通道没有自己的 agent，仍然要发。

判断方式：一次请求只应出现一条 `已转交`；worker 的结果要能原句读出来。反向验证：把 `worthWriting` 或 hold-off 的 `source === 'dsh'` 判断改坏，对应测试立刻红。

## 48. 判定卡被 steer 进一个空闲会话，等于没投递

新用户视角的第一条实测：发一句「在 H:\study 建 probe-f.txt」，六分钟后什么都没发生，库里只多一条 `unavailable / timeout`。

三条事实拼起来才是原因：

| 环节 | 实际行为 |
|---|---|
| `MasterAssessor` 投递候选卡 | `host.deliver('candidate:<evalId>', …)`，`runtime.ts:156` 里写的是 `sessions.prompt(masterId, id, text, 'steer')` |
| `AgentDelivery.send` | `steer` → `agent.steer(message)`；它只把一个步骤插进**正在跑**的回合，会话空闲时无处可插 |
| 判定计时 | `candidateDelivered` 在 `deliver` 返回之后立刻调用，120 秒的期限就开始走；卡没被读过也照走 |

于是：主会话空闲 → 卡片丢掉 → 一次 120 秒到期后重投（`REQUEUES = 2`）→ 三次都落空 → `unavailable`。一条消息被冻约六分钟，然后静默消失。

改法：候选卡是「让会话开一次判定」，不是「打断正在说的话」，所以用 `queue`（`agent.followup`）——空闲时它自己起一轮，忙时排在当前回合之后。`src/app/assessment.ts` 的 `deliver` 多一个 mode 参数，`runtime.ts` 透传给 `sessions.prompt`，卡片那一处传 `'queue'`；worker 报告与其它中继仍然 steer。

判断方式：`tests/runtime.spec.ts` 的「queues a candidate card, because an idle Session has no step to steer one into」直接断言投递模式是 `queue`——把它改回 `steer` 就红。

顺带记住：**重启宿主不能修这个**。重启只清掉积压，判定照样把卡 steer 到一个刚启动、还没跑的会话里，所以 22:36 那次重启后第一条探针仍然三连超时。机器状态不是原因，投递模式才是。

## 49. 判定卡送进会话，会话却不跑：判定不能只有会话一条路

一条消息进来后，`MasterAssessor` 把候选卡经 `AgentDelivery.send(..., 'queue')` 投给主会话，投递返回成功，
`candidateDelivered` 立刻开始计 120 秒。三次重投用尽，评估以 `unavailable / timeout` 结束 —— 人只看到一句
「已转交」，之后什么都没有。

现场证据（2026-11-04 23:04–23:14，宿主 23:01:01 启动）：

| 观察点 | 读数 |
| --- | --- |
| `effect` 表 | 空 —— `src/app/effects.ts` 成功即删行，说明投递没抛错 |
| health | `assessment: ready, Nothing waiting` —— 卡送出后 340 毫秒就记「处理完」 |
| 会话文件 | 最后一次写入正好是那条「评估超时」通知，之后再无写入 |
| 会话投影缓存 `inbox` | `next-turn` 为空，`next-step` 里躺着没人消费的 notice |
| `sessionStats` | `turns: 8`，停在 22:36 那轮 |

结论：卡确实投出去了，但会话 agent 没有为它起一轮。`dsh-agent-loop` 的 `wakeDriver` 只在 `phase.kind === 'idle'`
时才会 `kick()`，而 `kick()` 的 `catch (_error) {}` 会把异常吞掉、不留日志 —— 于是「没跑」和「跑起来立刻失败」
在现场完全一样，两种都表现为「卡在队列里没人读」。

判断方式：投递返回成功不等于被读。要看「会话有没有为它开一轮」——会话文件的最后写入时间、`sessionStats.turns`
是否增加、投影缓存 `next-turn` 是否还有这条 —— 三者都不动，就是没人读。

做法：判定不能只依赖会话醒着。`MasterAssessor` 现在在投递之后（以及请求入队时）挂一个
`FALLBACK_MS = 45_000` 的兜底：到点仍未被判定，就用 `src/app/assess-model.ts` 直接调一次模型得出同一个
`Assessment`，再走同一条 `decide` → `assessmentOutcome`。回退比会话弱（不读线程、不读仓库），所以只作兜底，
会话仍优先；判定前重新确认 eval 仍是同一次，避免覆盖会话迟到的答案。

## 50. 写进空闲会话的消息，不会自己开始一轮

回执是按「消息」写进绑定会话的，而写进去的动作有两种：`inject` 把它塞进当前回合的下一步，`queue` 让它排成一轮新的开始。空闲会话没有「当前回合」，`inject` 写进去的东西就一直躺着。

**现场**（2026-11-04 真实一单）

| 观察 | 读数 |
|---|---|
| 工单结束、回执生成 | 17:17 |
| 回执真正出现在会话历史里 | 17:39:39（`surfaceOp: append`） |
| 中间发生了什么 | 会话没动静，直到下一条人的消息进来才把队列一起带走 |

**改法**（`src/sources/dsh-channel.ts`）：`sendDsh` 改成 `host.delivery.send(agent, message.id, message.text, 'queue', signal)`。回归测试断言 `mode: 'queue'`；把它改回 `{ inject }` 时，那条用例红在 `- "mode": "queue"` 上。

**判断方式**：看到「结果等了很久才出现」或者「她说过一句之后结果才冒出来」，先看投递模式，不要先怪模型慢。判据是会话历史里那条消息的 `surfaceOp` 是不是在下一条人的消息之后才有。

**反例的边界**：`queue` 会真的起一轮，所以只给「人正等着的结果」用。回执（acknowledgement）不该发，提示（notice）只在需要人做事时才发——一条请求三次「已转交」是另一个坑（§47）。


## 51. 兜底判不了「显式请求」，因为它复用了会话那条路

判定卡投进会话没人读时，兜底（`src/app/assessment.ts` 的 `fallback`）会在 45 秒后用一次直判模型调用替它决定。这条路上有一个自己给自己下的绊子：`fallback` 原本调用 `decide(triggerId, result)`，而 `decide` 是主会话的工具实现，它经 `evalFor` 检查候选，遇到 `candidate.strength === 'explicit'` 就抛 `EXPLICIT`（"这是显式请求，应该用 orchestrator_route 路由，不是拿来判定的"）。

于是所有 `addressed: 'direct'` 的消息——定时条目到点造出来的触发、@ 直呼——在兜底里必抛，被 `catch` 吞掉只留一行 console.error，Electron 宿主的 stdout 看不见。表现是「兜底从未生效」，而机制其实一直在跑。

| 现场读数 | 值 |
|---|---|
| `thread.evaluating.strength` | `explicit`（`basis.via: 'addressed'`） |
| `evaluating.deadline` | 比 `delivered` 晚 `eval.timeoutSeconds`，即 600 秒 |
| 45 秒后 | 没有新 decision，`effect` 表空（成功即删） |
| 会话文件 | 不增长（卡没被读） |

改法：兜底改走 `record(triggerId, result)`——同样用 `assessmentOutcome(result, settings, candidate.strength)` 算结论、同样交给 `Engine.decide` 做策略校验，只是不经过那条「有会话在，让它去路由」的守卫。有会话时它仍然先答，兜底只在没人答时发言。

判断方式：给兜底写测试时，只用一个 `inferred` 候选是不够的——那恰好是 `decide` 放行的形状。必须再加一条 `strength: 'explicit'` 的用例，否则这条路坏了整夜都不会红。

## 52. 判定要等多久：22.5 秒、115 秒，和我一次读错的 5 分钟

同一套兜底，不同请求的实测延迟差两个量级：

| 请求 | 触发 → 决策 | 工单开始 → 产物 |
| --- | --- | --- |
| 建一个空文件 | 69 秒 | 8 秒 |
| 读目录写 800 字摘要 | **22.5 秒** | 4 分 30 秒 |
| 读目录写 400 字摘要 | **115 秒** | 3 分 50 秒 |

三条事实：①判定本身不比工单慢，慢的是工单；②同一类请求 22.5 秒和 115 秒都出现过，差别在模型当时的排队，不在请求内容；③**我曾经在第五分钟看了一眼就说「重请求永远不出决策」，而那条请求 115 秒时已经 accept 了 —— 结论是我读错了，不是系统坏了**。

改法：判定预算写成 `JUDGE_MS = 240_000`（`src/app/assess-model.ts`），失败写 `judge.log`。它是给「模型很慢」留的余量，不是修一个已被证实的静默超时。

**后续（2026-11-06 六域审计）**：这三个数各写各的——会话窗口 45 秒、判定预算 240 秒、Eval 期限 120 秒（`eval.timeoutSeconds`）——于是「慢但成功」的判定注定输：Eval 先过期，Trigger 以新的 `evalId` 重新入队，判定回来时 `candidate(triggerId).evalId` 已经不同，`src/app/assessment.ts` 原来那行活性校验把它丢掉，而调用本身还要跑满四分钟。上面表里 115 秒那行当时能 accept，是因为 Eval 期限配得比默认长。

现在的界线：`JUDGE_MS` 只是上限，真正约束调用的是 `MasterAssessor.remaining(evalId, triggerId)`——Eval 自己期限的剩余量；`arm()` 也用 `min(FALLBACK_MS, 剩余)`，会话窗口不会超过 Eval 的命。判定被期限截断时写 `console.warn`（不是 `console.error`），因为「被期限收口」和「调用失败」在日志里必须能分开。判据在 `tests/assessment.spec.ts` 的 `bounds a judgement by the Eval deadline, and keeps one that comes back inside it`：把 `fallback` 里那个 `setTimeout(bounded.abort, left)` 去掉，第一条断言立刻红；把 `remaining` 改成恒返回 `undefined`，第二条（60 秒返回的有效判定被采纳）红。

判断方式：一个「判定明明成功却没决策」的现场，先比 `decision` 表里该 trigger 的记录数与 `judge.log` 的行数——日志有、决策没有，就是回得比 Eval 晚；两个都没有，才是调用没发出。

判断方式：判定有没有发生，只认 `decision` 表里那条记录的时间戳，不要用「我看了五分钟没动静」代替它；比较两条请求的快慢之前，先把两条时间戳都取出来。
## 53. 计划里的一项沉默，就是永久等待：没人会发现，除非时钟发现

工单拆成计划之后，每一项都有自己的 Assignment 和自己的 worker 会话。沉默从任何一条路径都看不出来：工单是 open 的，
没有 Eval 在等，也不会有新消息进来。`subtaskDeadline`、`subtaskExpired`、`planExpired` 三个判定函数从一开始就写好了，
但**没有任何东西调用它们** —— 于是 worker 挂了、会话被删了、模型一直超时，那一项永远停在 `running`，整张工单永远不结束。

这不是疏忽，是「谁负责看表」没定下来：判定函数写在模型里，看表的循环写在引擎里，两边都以为对方会调。

修法：`Tickets.expirePlans(at)` 扫一遍 open 的工单，把过了自己期限的项判 `failed` 并 `blockDependents`，把过了整轮期限的
等待项与运行项一起判失败；由 `Engine.evaluateDue()` 每两秒调一次（`Passes` 本来就在驱动它）。两条界线：

- **`createdAt` 晚于当前时钟的计划不动** —— 那是两个时钟不一致，不是一轮结束了；测试夹具用的就是未来时间戳，
  没有这条守卫，夹具里的计划会被立刻判定超时。
- **只在 `state === 'running'` 的轮次上动手** —— 已经 `settlePlan` 的轮次不该再被改写。

判断方式：把 `Engine.evaluateDue()` 里那行调用注掉，`tests/plan-run.spec.ts` 的「fails an item whose worker never
reports」立刻红；改回来就绿。**测试里的时钟必须是可推进的**（`now: () => clock` 然后改 `clock`），夹具固定时间戳
加真实时钟只能得到「永远不过期」的假绿。

## 54. 工单卡片再写一次，两个地方会静默吞掉它

工单的卡片要更新（巡检恢复了、审查有结论了），同一个 `message.id` 带更大的 `version` 再写一次。这条链上曾有两处让它
悄无声息地什么都不发生：

- `receipts.add` 是 `INSERT OR IGNORE`。同一个 id 的第二版撞上主键，插不进去，但调用返回成功，outbox 里什么都没有。
- `dsh` 通道按 `message.id` 去重：`AgentDelivery.holds()` 认为这条已经写进会话历史了，第二版的文本根本没进。

也就是说，只改一处不够：一处让新版本没入库，另一处让新版本没进会话，两处都失败时表现完全一样——页面上那句「已更新」是假的。

改法与判据：`add` 改成有语义的写入（未发就替换内容、已发就重新入队并保留 `ref`、dropped 不复活、版本没涨就什么都不做），
dsh 通道的投递 key 用 `${id}#v${version}`。把 `add` 退回 `INSERT OR IGNORE`，`tests/card-version.spec.ts` 的
「records a newer writing of what has been sent again as pending」与「puts a newer writing at the end of the queue」立刻红；
把 dsh 的 key 退回 `message.id`，「is not skipped as already written」立刻红。

顺带记一条同一个坑的第二处：`src/sources/github-channel.ts` 发评论时还是 `-f body=...`，正文里的换行会被 `cmd /s /c`
截断，marker 一起被吃掉，于是幂等扫描永远找不到自己那条，同一条评论连发两次。§46 当时只修了 `src/app/github-write.ts`，
通道这处漏了。现在正文一律走 `--input <file>`，新用例直接断言「没有任何一个参数字符串含换行」。

## 55. plan 拆成多个 subtask 时，prepare 的 `-B` 会把前一个 subtask 的 commit 抹掉

一张工单在 plan 模式下跑多项，每一项都以同一个 `DSH_SUPERAGENT_DIR` 调用一次 prepare。prepare 里的
`worktree add -f -B` 强制重置分支，所以第二项开始时，分支被退回 base，第一项已经提交的内容回到未跟踪状态。
实测 2026-11-09 那单一共两项：`1ad399e Add smoke.txt ...` 出现过，第二项开始后消失，最终 `git status`
只剩 `?? smoke.txt`。

**这不是 bug，是取舍没写下来**：`-B` 加上 rmdir 与再 prune，换来的是「任何一次重跑都给一个干净的 base」，
代价是「多项之间不累积」。对「一次请求 = 一条指令」的单步任务是正确行为——第二项从 base 重来，
和第一项没做过的效果相同，恰好是想要的。

**用的时候避开**：需要多项累积的活（先建目录、再在其中写文件、再改权限）不要交给 plan 模式，
写成**一条**工单的指令里的连续几步，由同一个 worker 依次做。真有跨多项累积的需求，再改 `-B`，
判据是：prepare 前用 `git rev-parse --verify refs/heads/agent/<name>` 判断分支已存在，存在就走不带 `-b`
的 add，不存在才建。改完必须补一条反向用例——同一目录连续两次 prepare，第二次要能看到第一次的 commit。

连带一条：`report.json` 的 `changedFiles` 是 worker 的自述。它写 `skipped: []` 不代表一定没跳过，
只代表 worker 认为没跳（§40 同源）。