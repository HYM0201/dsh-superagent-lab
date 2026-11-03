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
## 14. `fs.rmSync` 的 `maxRetries` 不对 EPERM 重试

```js
rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
// 实测：11.7 秒后仍然抛 EPERM
```

它只对 `ENOTEMPTY`（目录非空）重试，**不对权限拒绝重试**。Windows 上「刚关闭的数据库」「刚结束的子进程」会让目录暂时不可删，这时只能自己写循环等。

**判断方式**：`try { rmSync(...) } catch (e) { e.code === 'EPERM' }` 加计时。等 1 秒还失败就是没重试。

**正确做法**：`tests/fixtures/remove.ts` 的 `removeTree`，固定间隔重试 20 次。

## 15. Windows 上构造不出「文件被打开导致删不掉目录」

实测 6 种场景，只有 SQLite 不关闭才产生 EPERM：

| 场景 | 结果 |
|---|---|
| 空目录 | 首次成功 |
| 写入文件 | 首次成功 |
| 文件打开后关闭 | 首次成功 |
| **SQLite 打开不关闭** | **EPERM** |
| SQLite 关闭 | 首次成功 |
| SQLite + WAL | 首次成功 |

而且 `removeTree` 是同步阻塞的，**单进程内定时器永远不会触发**，所以「等待期间由另一个东西释放句柄」这个场景无法在测试里构造。

**正确做法**：用注入式测试（`removeTree(path, { remove, wait })`），注入抛 EPERM 的函数，精确验证重试次数与间隔。

## 16. 搜组件要搜属性名，不是组件名

我在面板里找布尔开关，搜 `Switch`、`checkbox`、`Toggle` 都没结果，就下了「面板没有开关组件」的结论。

实际 `settings-kit.tsx:64` 早就有 `SwitchRow`，**搜 `checked` 才找到**。

**判断方式**：找一个已知的布尔 UI（比如 Source 的「启用」开关），看它用什么组件。

## 17. 改大文件前先恢复，然后一次只做最小改动

我今天改 `src/executor/dsh.ts` 连续 4 次把结构改坏：删掉函数签名、括号不配平、字段重复声明。每次修补又引入新问题。

最后 `git checkout -- src/executor/dsh.ts` 恢复，然后只改 3 行（import、字段、委托），一次成功。

**判断方式**：如果已经连续修 2 次还没修好，停下来恢复重做，不要继续补。
