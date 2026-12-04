# dsh-termcp 设计

> 状态：三个环节都已实现，各有可跑的检查（`npm test`）。termcp 侧的 ext 事件
> （变更 / 启停）尚未发出 —— 见 §6。

## 0. 一句话

dsh-termcp 是住在 DSH 进程里的 Host 插件。它 spawn 一个 `termcp daemon stdio`，
在那一根管道上做三件事：把 `term` 工具注入 dsh、把 ext 声明的插件挂进进程、
把 termcp 推上来的事件交给 agent。

## 1. 一个子进程，三种用途

```
termcp daemon stdio  ←── stdio，换行分隔 JSON-RPC ───→  dsh-termcp
                                                          │
   ① tools/list ──▶ ctx.tools.register('term')            │
   ② termcp/subscribe {ext:"*"} ──▶ agent.inject()        │
   ③ ls ext / get ext ──▶ ctx.plugin() / fiber.dispose()  │
```

**只有 MCP。** 没有 `/api/extensions`、没有 `/api/term`、没有 WebSocket。
一个子进程，一条管道，一套协议。

## 2. 文件

| 文件 | 行数 | 职责 |
| :-- | --: | :-- |
| `mcp.mjs` | 210 | 最小 MCP client：initialize / tools/list / tools/call / 通知 |
| `events.mjs` | 95 | 通知路由（帧 / 状态 / 未知），纯函数 |
| `scenes.mjs` | 234 | 场景从哪来（文件夹 / 配置）、校验、合并、平铺成挂载集 |
| `sessions.mjs` | 214 | 会话路由：live → resume → create |
| `bridge.mjs` | 190 | 桥的近端：挂插件时只把 `tools.register` 改成收集 |
| `bridge-server.mjs` | 250 | 桥的远端：收集到的 tool 说成 MCP（HTTP） |
| `bridge-stdio.mjs` | 90 | 桥的远端：管道上的行原样 POST 给上面的端点 |
| `index.mjs` | 590 | Host：连接、工具、场景、订阅、上行路由、桥、状态接口 |
| `client.js` | 700 | 浏览器半边：三个入口、面板、齿轮抽屉、设置卡片 |

`mcp.mjs` 故意不是通用 MCP client：没有 resources、没有 prompts、没有 sampling、
不声明任何客户端能力。它实现的四个动词就是 `index.mjs` 问的全部。

## 3. 一个 ext 文件夹，两个运行时

```
~/.termcp/extensions/analysis/
  config.toml          termcp 的：怎么起、说什么 MCP
  config.local.toml    termcp 的：这台机器的值
  dsh/index.mjs        dsh 的：挂进 harness 什么
```

**一个文件夹 = 一个东西。** `cp -r` 是装，`rm -rf` 是卸，没有孤儿状态。

### 3.1 termcp 不认识 `dsh/`

实测（`internal/extensions/store.go`）：

| 事实 | 位置 |
| :-- | :-- |
| `List()` 只列含 `config.toml` 的子目录 | `store.go:443` |
| `SaveTemplate` 只写 `config.toml` | `store.go:238` |
| `Delete` 才删整个目录 | `store.go:599` |

所以 `dsh/` 对 termcp 是不存在的东西：不读、不校验、不删。**两个运行时共用目录，不共用契约。**
termcp 不该知道 dsh 存在，`dsh/index.mjs` 也不该知道模板长什么样。

`dsh/index.mjs` 就是个普通 dsh 插件（`export const name` / `inject` / `export function apply`
—— cordis 的 `isApplicable` 认 `object.apply`，模块命名空间正好满足），它自己的相对导入按自己
的位置解析，`node_modules` 向上找。没有新格式，没有要解析的配置。

### 3.2 目录名 = 场景名 = 会话名

零配置要有零配置的样子。`dsh/index.mjs` 存在即挂载，事件投进一个和目录同名的会话。

这不是猜，是同一条命名约定第三次生效：termcp 用目录名做 ext 名，dsh 用目录名做场景名，场景缺省
的会话名就是它自己。**默认值在源里填（`session: entry.name`），不在 schema 里猜** ——
`session` 在配置里写着就是"我说的"，只有文件夹这条源能给出零配置的那个答案。

一个 ext 想要多个插件，`index.mjs` 里自己 `ctx.plugin()` 两个就行 —— 它拿到的是真的 ctx。

### 3.3 两条源，第二条只为第一条够不到的东西存在

```
folders   <root>/*/dsh/index.mjs      正常安装的全部配置
config    profile 里的 scenes         按名字覆盖，或补一个文件夹给不了的
```

`overlayScenes` 按名字**整体替换**，不合并。插件清单是一组要挂的东西，而"半份清单"是没人写过的
那个答案 —— 谁写得更具体谁赢，整行赢。

合并之后**再校验一次**：两个源各自合法，仍然可能对同一个 session 的 cwd 意见不一。

### 3.4 跨机器：每一台跑自己的一半

**桥的两头都是 dsh-termcp，中间是 termcp 本体。** 近端收插件的 tool，远端说成 MCP 让 termcp
挂成 ext —— 所以 termcp 连着的是它自己起的插件，不是别处的东西。

这就决定了跨机器只有一种拓扑：**termcp 在哪台机器上，dsh-termcp 就在哪台机器上。**

```
机器 A                              机器 B（termcp 在这儿）
  dsh                                 dsh + dsh-termcp
   └ dsh-termcp ── endpoint ──┐         └ 插件在这儿被挂载
                              │
                        termcp（B）──── 连它自己起的 ext
```

B 上的 dsh-termcp 用 `daemon stdio`（或 loopback 的 `endpoint`），桥把插件注册到本机 termcp，
路径和地址都成立。A 上的 dsh-termcp 用 `endpoint` 指过去，**桥必须关**：

```yaml
# 机器 A：只是用一个远处的 termcp
- id: termcp
  config:
    endpoint: http://rock64:18765/stream
    args: ["--auth-token", "…"]
    bridge: { mode: off }
```

**不是靠远程反连本机端点解决的**，那条路不要走：桥注册的每一样东西 —— 中继脚本的路径、node
可执行文件、端点地址 —— 都在本机文件系统里。让远程的 termcp 去 spawn 它们，得到的是一条不存在的
命令，或者一个指向它自己 loopback 的地址。`index.mjs` 于是直接拒绝
（`endpoint` 指向别的主机 + 桥开着），并说明该怎么办。

**loopback 的 `endpoint` 是允许的** —— 那是「同一台机器上另一个端口/自己起的 daemon」，文件系统
是共用的，桥成立。

**`endpoint` 不是 `args` 里的位置参数。** 两个形状不能互换：

| | 干什么 |
| :-- | :-- |
| `daemon stdio --host H --port P` | **保证**那儿有实例，没有就起一个。它起的是服务器，`--host` 是**绑定地址**：非回环要 token，指向别的机器就变成一台假装成那台机器的本机实例 |
| `stdio <url>` | 一个**已经跑着**的实例的客户端。什么都不起，连不上就是连接错误 |

把 URL 塞进 `daemon stdio` 的参数里会被拒（`unknown arguments: http://…`）。

**它的意思是「工具在那边跑，读的也是那边的文件」。** `read internal file <路径>` 读的是
rock64 的磁盘，`ls ext` 列的是 rock64 上的扩展。

**扩展目录也跟着换边，但只为了路由。** 这一点容易漏：场景默认是从本机 `~/.termcp/extensions/`
扫出来的，而 `endpoint` 指向另一台机器时，那个目录跟对面的 daemon 没关系 —— 读到的要么是空的
（看起来就像「这台机器没装扩展」），要么是另一套。所以 `loadScenes()` 在 `endpoint` 非回环时改走
termcp 自己：`ls ext --all` 当目录列表，`get ext <name> --template` 当文件。

**但拿到的只有会话映射，不是插件。** relay 和桥是一个包的两头，B 上的 dsh-termcp 已经在挂载
B 的扩展了；A 要的只是「某个 ext 的事件该进哪个会话」。所以远程那个 reader 是 `routingOnly`：
`[dsh]` 表里的 `session` / `cwd` / `createSession` 读，`plugins` 连解析都不进 —— 不是「解析失败
然后告警」，是根本不走那条分支。一个声明了插件列表的远程 ext 既不挂载也不报警，因为那不是
这边的活。

同一个 reader（`readScenesFromManifests`，IO 和 `routingOnly` 都是参数），所以两条路的 scene
形状一样。termcp 拒绝渲染文档的扩展（parked / broken）直接跳过、不吭声 —— 这个 reader 是在问
**整台机器**上的 ext，不是只问自己的。

**每个名字只问一次。** pass 在每次 `term` 调用时都跑（§3.5），而远程读一份文档是一个往返 ——
十个扩展就是每次工具调用十一个调用。所以文档缓存在 `seen` 里，生命周期等于插件；换掉的代价是
重启。更细的规则是按名字的 `ext_state` 把那一项丢掉，等真有运营者在两边都跑着的时候改 `[dsh]`
再说。

想把这个「一次」也省掉，需要 termcp 在 `ls ext --json` 里给出未识别的键名 —— 现在那一行只有
`last_failure` / `name` / `next_retry` / `status`，`[dsh]` 不在里面，所以没有便宜的标记可筛。

**不 eval 远程源码。** 让 A 去 import B 上的 `dsh/index.mjs`，等于让 B 的代码拿到 A 的权限
（工作区文件、模型凭据），而 termcp 的审核门禁管的是 `term` 调用，不是 dsh 里的代码执行 ——
一道门不能替另一道门作保。B 上跑一份 dsh-termcp 就绕开了这个问题：代码在它自己那台机器上跑。

顺带记下两条否决掉的路，都是实测：

| 否决的 | 为什么 |
| :-- | :-- |
| ext 模板里放 `[dsh]` 表的旧理由 | 曾经顶层未知表被 decode 静默丢弃。**rc2 实测已改**：`[dsh]` 原样保留，`get ext` 的 `unrecognised` 点名它，`get ext --template` 逐字节读回 |
| `get ext` 的 `holes:` | 那玩意儿只在 HTTP webui 的 JSON 里（`webui/handler_extension.go:48`），MCP 的 `get ext` 渲染的是消解后的 TOML |


### 3.5 没有定时器，但有四个触发器

文件夹会在插件活着的时候出现，而 termcp 不会宣告这件事 —— 它不知道那些文件夹有 dsh 半边。
但「出现了」不是「现在就要挂载」：`cp -r` 进去之后用一次 `term` 或打开一次扩展卡片就看见了，
而那正是值得去读磁盘的时刻。所以 pass 的触发是：

| 触发器 | headless 里有吗 | 抓什么 |
| :-- | :-- | :-- |
| 启动 | 有 | 磁盘上已经有的一切 |
| `ext_state` 通知 | 有 | 新建、删除、状态变化（包括本插件自己 `--apply` 引起的那个）| 
| **模型调用 `term`** | 有 | 运行时拷进来的文件夹 |
| 读 `/dsh-termcp/status` | **没有**（没有 web server）| 同上，给开着卡片的人 |

第三条是承重的：headless 部署里没有 web server，前两条碰不到「运行时拷进来的文件夹」，
而模型只要用 `term` 就在读这个世界。没有它，headless 下新增一个 ext 只能重启。

定时器解决不了它真正面对的问题：一个正在被写入的目录不是一包东西，而时钟分不出那半秒和写完了。

## 4. 四个环节

### ① 工具注入

`ctx.tools.register` 一个工具 `term`，参数只留 4 个（`cmd` / `run` / `timeout` /
`encoding`），输出是纯文本。

**不注入 termcp 的 server instructions**（1793 字节）。DSL 是自描述的 ——
`cmd:""` 返回引导，`cmd:"help"` 列指令 —— 要的时候问，不要的时候不占。

失败的调用是 MCP 的 `isError: true` 结果，不是 JSON-RPC error；两者都要变成 throw，
否则模型会把拒绝当输出读。

### ② 挂载

```
ls ext --all                     → 每个 enabled 的 ext 名
get ext <name>                   → holes[] 里找 dsh_mounts
  → import(name) → ctx.plugin(mod, config)
```

`reconcile()` 是**幂等**的，三个来源调它：启动、`ext_state` 通知、有人读状态卡。

子插件用 `import()` 解析 —— 从 `index.mjs` 出发，正好落在 profile 的
`node_modules`，也就是 `dsh plugin add` 装东西的地方。

失败逐条记录并跳过，不影响其他条目。

### ③ 桥：插件的 tool 不进 dsh 的 tool 表

一个被挂载的插件，通常不是为了让模型看见它的 tool 才被挂的（钩子、监听器、工作区集成）。
但 `ctx.tools.register` 是全局的：挂一个插件，模型每次请求就多背几个 schema，永远。

所以挂载时**只把 `tools.register` 改成收集**，ctx 上别的都是真的（`effect`、`logger`、
`agents`）。插件没有被适配，一个方法被改道。

```
插件的 ctx.tools.register(…)          ← 收集进 Map，不进 dsh
        ↓
bridge-server.mjs   MCP 端点（stdio / http 两条传输，一个处理器）
        ↓
termcp 里一个叫 dsh-bridge 的 ext
        ↓
模型：term → get <handle> tools → call <handle> <tool> {…}
```

dsh 的工具表宽度永远是 1。

**为什么是白名单而不是子类。** 收集发生在入口，所以一个该给模型看的 tool，插件自己注册到
真 service 上就行，或者运维事后提升一个。桥里没有任何东西能"不小心"发布。

**只有 `register` 和 `get` 是桥的业务，其余继承真的 service。** 这是安全属性不是偷懒：
`definitions()` / `schemas()` / `view()` 正是模型工具表被建出来的地方，把收集结果合进去
等于把每个 tool 原样塞回桥存在就是为了缩短的那张表。`get(name)` 两边都查 —— 插件问自己
注册的 tool 应该找得到，而按名字查不是列举，加宽不了模型看到的。

一开始是手写的方法桩，它当天就过时了：`restrict` / `view` / `has` 是 `not a function`，
一个为某个 agent 限制 dsh tool 的插件拿到的是 TypeError 而不是效果。改成继承，整个面一次性正确。

**`when` 在调用点求值。** dsh 用它在每一步决定准入；桥下的 tool 只有一步（那次调用），
所以条件在那里问。丢掉它（原行为）会让 `when: () => false` 变成一个永远会跑的 tool。

**同名不覆盖。** 两个 ext 都管自己的 tool 叫 `echo`，谁都没错。原行为是第二个静默替换第一个，
于是 ext-a 的 tool 从桥里消失了，而 ext-a 还挂着、还以为自己可达。现在先到的保留裸名
（常见情况是一个 ext，模型该看到 `echo` 而不是 `ext-a__echo`），撞名的带 owner 前缀，并在日志里说。

**卸载必须带走 tool。** `fiber.dispose()` 拆的是插件自己的 effect，而 tool 进的是这个插件
不拥有的 Map —— 只返回 disposer 的桩会让插件没了之后 `term call` 还能调到它，
也就是调进一个不存在的插件。`mountCollecting` 因此自己持有 disposer。

**两条传输，一个处理器。**

| | 怎么起 | 为什么 |
| :-- | :-- | :-- |
| `stdio` | termcp 起中继子进程 | 不开监听端口；headless 启动没有 `webServer`，http 形态没地方挂 |
| `http` | termcp 拨端点 | 没有第二个进程；termcp 在另一台机器时唯一可行 |
| `both` | 两种都注册 | 同一个端点，两个名字，各自独立可卸 |

**注册走 `create ext` 指令，不是写文件。** 指令会顺手跑 reconciler，手写的
`config.toml` 在运行中的 daemon 里会永远停在 `probing`（实测，`probe/late-ext.mjs`）。

**一个扩展是一份文档，写一次。** 语法层已经没有字段 flag 了（`--command` / `--url` /
`--args` / `--headers` / `--mode` / `--enabled` 那一批），因为它们无法保住作者写的注释和
键序，而文档是整份写的：`create ext <name> --template $1`，TOML 作为数据（`args: ["…"]`）。
`[dsh]` 表写在同一份文档里，termcp 不读它，但会原样保留，并在 `get ext` 的 `unrecognised`
里点名。生成它的函数是 `bridgeTemplate()`，两头共用一份。

**http 是两步。** 一个 `url` 扩展创建后只是个空会话，`open ext` 才拨号 —— stdio 的通道
随进程起来，没有这个缝。

**端点默认只听 loopback。** `bridge.host` 一旦不是回环地址，没有 `bridge.token` 就拒绝启动：
入站请求能碰到**所有**收集到的插件 tool，插件自己的权限不在路上。

### ④ 上行事件与会话路由

事件带着 `extension` 名字来。按名字找场景：

```
sceneFor(scenes, extension)?.session
  ├ 有 session → router.deliver(session, msg)   live → resume → create
  └ 没有       → router.broadcast(msg)          所有 live agent
```

三段式的判据是 `ctx.sessionPersistence.stat(id)`，不是 try/catch 猜：

| 状态 | 动作 |
| :-- | :-- |
| live（`ctx.agents.get`） | `inject`，不建不恢复 |
| 磁盘上有日志（`stat`） | `agents.resume({resumeSessionId})`，然后 `inject` |
| 都没有 | `agents.create({sessionId, meta:{cwd}})`，然后 `inject` |
| 都没有 + `createSession: false` | 跳过，不凭空建 |

**会话 id 就是映射。** `CreateAgentOptions.sessionId` 是调用方给的，不是自动生成的 ——
场景写 `session: analysis`，重启后用同一个 id `resume` 就能找回同一条日志。
不需要任何地方存这张表。

**谁建谁拆。** `AgentHandle.dispose()` 会移除会话，所以路由器只 dispose 自己拿到的
handle；live 会话一律不碰。卸载 dsh-termcp 拆掉它建的那些，持久化日志留下，下次还能恢复。

### ④.1 上行事件

`termcp/subscribe {ext:"*"}` 订阅一次。路由在 `events.mjs`：

| 通知 | 做什么 |
| :-- | :-- |
| `notifications/termcp/ext`（peer 自己的帧） | 交给 agent，不重挂 |
| `notifications/termcp/ext_state`（通道结束） | 交给 agent，且重挂 |
| **其他任何 `notifications/termcp/*`** | **重挂** |

**未知方法触发重挂，而不是被丢掉。** termcp 拥有这套词汇并且会长 ——
ext 变更、启停、以后还有什么。按名字列一张表意味着每次加一个都要改两个仓库。
猜错的代价是一次什么也不做的 reconcile；丢掉的代价是一个悄悄不再符合声明的挂载。

消息是 `notice` 形态（一行摘要 + 展开看载荷），摘要按 dsh 的 120 字符上限截断。

#### 命名会话用 `followup()`，广播用 `inject()`

一开始两处都写 `inject()`，理由是"帧只是上下文，唤醒 idle agent 等于让任何挂载的 server
都能起一轮"。**实测推翻了它**：`inject` 把消息排进 `next-step` 且不唤醒 driver，空闲会话
永远不动它 —— 进程退出时那一条以 `outcome: "canceled"` 被丢掉。会话建了、路由对了、消息
没了。

```
inject   → next-step，不唤醒 → 进程退出即丢弃
followup → next-turn，唤醒   → 会话真的跑一轮
```

所以：**场景点名了会话，就 `followup`** —— 那条消息是给这个会话的，它应该被回答。
**没点名（广播）仍然 `inject`** —— 那是环境信息，不能让它给每个活着的 agent 各起一轮。

#### 一个会话跑起来需要两样东西

都不是可选的，但类型上都标着 `?`，缺了也不报错 —— 直到第一轮装配 prompt 时炸：

| 缺 | 症状 |
| :-- | :-- |
| `agentOptions.model` | `prompt variable "{{model}}" has no value` |
| `meta.cwd` | `prompt variable "{{cwd}}" has no value` |

两者都是「agent 建好了、事件在里面、它答不了」。所以 `sessions.mjs` 从
`ctx.get('agentDefaultModel')` 取默认模型，并且**永远传 cwd**（场景没写就用
`process.cwd()`，和 dsh 自己的 launcher 一致）。

#### create 输掉竞争时要 resume

`stat` 说"没有"和"我查不到"是两回事，前者才允许 create。而两个 dsh 进程跑同一套场景时，
两边都会看到"没有"然后各自 create —— 输的那个不该丢事件。所以 create 失败后试一次
resume：对面先建好了，日志已经在了，那就该 resume。

## 5. 生命周期

| 事件 | 处理 |
| :-- | :-- |
| 插件加载 | spawn → 握手 → 注册工具 → 订阅 → 首次 reconcile |
| ext 变更 | `ext_state` 通知 → debounce 250ms → reconcile |
| 模型用 `term` | 一次成功调用之后 → debounce 250ms → reconcile |
| 读状态卡 | 同上，给开着卡片的人 |
| 插件卸载 | `ctx.effect` 依次：清桥的健康检查 → dispose 所有子插件 → 关子进程 |

桥的健康检查是**唯一**的定时器（15 秒，`get ext dsh-bridge` 看 `liveness.alive`），
因为它死了模型就够不到任何 tool，而那个死法没有任何事件可订。

**全部在 `ctx.effect` 作用域内。** 没有东西活过卸载 —— `test-host.mjs` 断言
卸载后 `term` 从注册表消失。

## 6. 等 termcp 做的

### 6.1 扩展目录不被监视 —— 但第一次读它就是触发点

termcp **不监视**扩展目录：`cp` / `git` / 编辑器落下的文件不产生任何事件，而周期巡扫是故意删掉的
（issue #183）。一个从没被 reconcile 过的模板，**第一次被读时**会走 `askOnce()` → `syncNamed()`
进 reconciler 的队列，于是它自己起来并推 `ext_state`。发现缺口的那次读顺手把缺口关上。

**但「读」有两种，本插件挑贵的那个说清楚。** `ls ext` 也会 reconcile，代价是**机器上每一个**
扩展都被问一遍；`edit ext <n> --apply` 是同一个动作的显式动词，只点名一个，改不了任何配置。
所以 `loadScenes` 扫到名字之后逐个 `--apply`（每个名字一次，`nudged` 记账），然后等 termcp
推事件。

本插件**没有定时器**。pass 的触发是启动、`ext_state`、模型调用 `term`、以及有人读状态卡（§3.5）。
第三条是 headless 里唯一会发生的那个。

### 6.1a `ext_state` 好了，peer 自己的帧还是拉取

`notifications/termcp/ext_state` 修好了：订阅者不需要 attach 就能收到完整生命周期，而且词是那次转变
（`probing` / `available` / `unavailable` / `idle` / `ended`），不只 `ended`。

`notifications/termcp/ext` —— peer 自己发的帧 —— 发布点挪对了地方：`publishExtEvent` 曾经只在
pump 的 `route()` 里，而等自己 id 的 `call` 用**自己的游标**读同一批字节，谁读走一帧谁就是唯一
看到它的人。现在发布在帧离开流的那一处（`mcpRecvFrameOnce` 返回前），`call` 和 `read --frame`
都经过它，谁读谁发、恰好一个发。

**但「谁读谁发」也意味着没人读就不发。** 实测：一次 `call` 发布的是**上一次** `call` 的帧 ——
peer 是先回答后说话，它的帧总落在回复之后，也就是读者停下之后。两次 `call` 之间没有任何人在读，
所以一个扩展主动说的话，要等到模型下次用 `term` 才出来。对 dsh-termcp 的工具路径无所谓，
对事件路径是要紧的（TEST.md #2）。有订阅者时就把 pump 建起来能关掉它 —— `hasExtWatchers()`
已经存在，现在只用来防止被订阅的扩展被当成空闲回收。

### 6.1b `ls ext` 仍然把死掉的 ext 报成 `available`

实测（当前构建）：kill 一个 `resident` ext 的子进程，`ls ext --all` 依旧
`zz-dv available 8ca04c1443b1:74`，而 `get ext zz-dv` 说 `"alive": false, status: available`。
检测、报错、恢复三样都在（那个 handle 调用会答 `connection_failed: process has exited`，
`open ext` 能重新拉起并给新 handle），**只有那一列在说谎**。

本插件**不轮询它**：每个 ext 每轮一次往返换来的只是一条日志，而死掉的 ext 的 dsh 半边照样值得
挂载（它的 tool 走桥、不走那条通道）。桥自己的那个 ext 例外：它死了模型就够不到任何 tool，所以那一个
是 15 秒查一次的（见 §5）。

### 6.2 其余

1. **文件夹出现 / 消失本身不发通知。** 要有人读一次（或者本插件替它 `--apply`，见 6.1）它才会
   被 reconcile，然后才谈得上 `ext_state`。一个**配置写坏了**、永远不会 `available` 的文件夹，
   除了 `get ext` 里的 `last_failure` 之外没有任何信号 —— 而按 6.1 的理由这里也不该加目录监听：
   写坏到一半的文件会被读成一个真实的故障。
2. **ext 无法按名字寻址。** `call zz-probe ping` 不认名字，只认 handle
   （`746b1832b5a7:1`），而 handle 每个会话都变。钩子只能先 `ls ext` 解析一遍。
3. **`termcp daemon stop` 停不掉手动启动的实例。** 开发时改一次 ext 模板就得自己 kill。
4. ~~**`ls ext` 只有给人看的表格。**~~ **已修**：`ls ext --json` 原样给出工具自己的回复。
   表仍然是给人读的，它的列不可拆 —— 地址列里放的是地址，而地址自己可能带空格（`<session> mcp:2`）。
5. **`rm ext` 有时发两次 `ended`。** 在一个 attach 过的 ext 上观察到两条一模一样的
   `{"extension":"zz-e1","state":"ended"}`。订阅方做幂等处理就行，但重复本身不该有。

### 6.3 已修（实测确认）

- **`ext_state` 覆盖整个生命周期**，不需要 attach：`create ext` 来 `probing`/`available`，
  `rm ext` 来 `ended`。
- `mode = "pipe"` 缺失时**不再**静默停在 `probing` —— 但那不是修好：现在它报 `available`，
  而 handle 是裸会话、调用答 `the frame is not JSON`（见 TEST.md #1）。
- TOML 里 Windows 反斜杠不再被静默吃掉：`command = "C:\Program Files\…"` 现在被拒。
- 订阅一个不存在的 ext 不再静默：答
  `no extension is named "x"; this instance has code-mode, dsh-bridge, uniTerm`。
- `[dsh]` 这类额外表原样保留，`get ext` 的 `unrecognised` 点名它，
  `get ext --template` 逐字节读回 —— 远程场景因此可达。
- `create ext` 不再是安装所必需：一次读（`ls ext` 或 `edit ext <n> --apply`）就是触发点，
  然后它自己起来。

## 7. 配置

```yaml
- id: termcp
  name: dsh-termcp
  config:
    host: 127.0.0.1
    port: 18765
    mount: true        # false = 只注入工具，不读 ext
    args: []           # 其余原样交给 `termcp daemon stdio`，例如 ["http://rock64:18765/stream"]
    extensionDir: ~/.termcp/extensions   # 默认值，通常不用写
    sceneRoots: []     # 额外的 ext 目录（跨机器时 dsh 半边放哪儿）
    scenes: []         # 按名字覆盖文件夹里的场景
    bridge:            # 插件的 tool 怎么到 termcp（见 §4③）
      mode: stdio      # stdio | http | both | off
      name: dsh-bridge # termcp 里的 ext 名；both 时是 <name>-stdio / <name>-http
      port: 0          # 端点端口；0 = 让系统选
      host: 127.0.0.1  # 非回环地址时必须配 token，否则拒绝启动
      url: null        # termcp 该拨的地址（http 时）；默认用端点自己的
      token: null      # 端点的 bearer token
```

## 8. 明确不做的

- **hooks / handler 解析**（spec §4.3）。dsh 没有现成的 handler 注册命名空间，
  要求子插件改代码就破坏了"行为与原生加载一致"。等真需要。
- **作用域**。现在全局注册，一台机上所有 agent 看到同一份工具面。
  termcp 侧限制能力即可，dsh 侧不做。
- **状态回报回 termcp**。单向。`get ext` 不知道 dsh 挂没挂上；知道的是齿轮抽屉
  （`/dsh-termcp/status` 里的 `bridge.state`）。
- **把收集的 tool 合进 `definitions()` / `view()`**。那正是模型工具表被建出来的地方。
- **`when` 当成工具表准入**。桥下的 tool 不在那张表里，所以在调用点问（见 §4③）。
- **从远程挂载 dsh 半边**。一个 ext 的代码属于它所在的那台机器，而那里的 dsh-termcp 已经
  在挂了。A 这边只从远程拿路由（哪个 ext 的事件进哪个会话），`plugins` 不解析也不报警（§3.4）。
  要真在两台机器上各跑一半，两边各起一份 dsh-termcp，桥在 termcp 那台。
- **界面插件热加载**。`client.js` 那个 iframe 页是静态的。
- **offload**。把 dsh 现有的 mcp-client 实例转成 termcp ext。独立话题。

## 9. 依赖

- `@open-mcp-ai/termcp`（npm 依赖）—— 解析出 wrapper 的绝对路径，让 pnpm 钉住版本。
  **不用 `npx`**：Windows 上 `npx` 是 `.cmd`，Node 拒绝无 shell 地 spawn；
  开 shell 要拼引号，而且 npm CLI 自举要 3.4 秒。
- 无 MCP SDK 依赖。协议层是 `mcp.mjs`。
- `@deepseek-ai/dsh-mcp-client` **不再使用**。它导出面里没有 cordis Service，
  全树只有 `dsh-acp` import 它，所以去掉对别人零影响。
