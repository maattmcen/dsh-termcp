# dsh-termcp

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件：把 [termcp](https://github.com/open-mcp-ai/termcp) 接进 dsh。

两件事，一件下行一件上行：

- **下行** — termcp 是 MCP server，它的 `term` 工具直接成为 dsh 的原生工具；termcp daemon 自己的
  Web UI 内嵌进面板。
- **上行** — termcp 的 extension 自己发出的通知回到 dsh，投进**指定会话**。这是本插件存在的另一半理由：
  MCP 只规定了客户端怎么问，没规定服务端怎么开口。

## 安装

```bash
dsh plugin --profile web add dsh-termcp
```

重启 `dsh web` 生效。卸载：`dsh plugin --profile web remove dsh-termcp`。

关掉 term 网页不会关闭 DSH 的 MCP 管道。管道意外断开时，面板会取消连接和订阅标记，
插件会自动重新握手、订阅并挂载工具；连续失败的重试间隔从 1 秒逐步延长到 30 秒。
已经发出但没收到回复的命令不会重放。daemon 的无人连接退出时间仍由 `--idle-timeout` 控制。

## 模型得到什么

一个工具：`term`。收一行 termcp DSL（`cmd`），返回这一行读到的内容。

本机与远程是同一棵树：`host → session → channel/file/forward/peer`。`connect <host>` 开会话，
`ls` 列出当前可抄的地址，`help [verb]` 查用法。

termcp 自己的规则（能力发现、审核门禁、人在环）随 MCP 握手下发，不在这里重复。

### 插件里的 tool 也走这一条

一个 ext 可以让 dsh 挂它自己的插件（见下面「一个 ext 文件夹，两个运行时」）。**那些插件的 tool
不进 dsh 的 tool 表**，否则每多挂一个插件，模型每次请求就多背几个 schema。

它们被**收进桥**：

```
插件的 ctx.tools.register(...)          ← 收集，不进 dsh
        ↓
bridge-server.mjs  （MCP 端点，stdio 或 http）
        ↓
termcp 里一个叫 dsh-bridge 的 ext
        ↓
模型：term  →  get <handle> tools  →  call <handle> <tool> {…}
```

所以 dsh 的工具表宽度永远是 1。插件自己的报错原样穿过去 —— 插件 `throw new Error('X')`，模型
看到的就是 `X`，不是「调用失败」。

## 三个入口

| 入口 | 在哪 | 关掉之后 |
| :-- | :-- | :-- |
| 侧栏图标 | 主面板 | 面板不可达 |
| 对话头部按钮 | 会话里，「在旁边打开」 | 右侧列不可用 |
| 右侧列标签 | `termcp-console` | — （永远注册，已开的标签不会变成打不开） |

两个入口默认开启，在 **设置 → 插件 → Termcp** 里关。关掉是**卸载**，不是隐藏。

## 面板里显示什么

就是终端。一个 iframe，指向 termcp daemon 的 Web UI —— 终端渲染、WebSocket、会话列表都由 termcp
提供，插件不重写。

**右上角的齿轮不是设置。** 它回答的是一个看终端看出问题时才会问的问题：**哪个 ext 往我的
harness 里放了什么**。

```
analysis      会话 analysis
  ./analysis-hook.mjs    钩子 2 · analysis:collect, analysis:publish
  ./report-hook.mjs      钩子 0
uniTerm       会话 未指定
  无插件
scratch       会话 scratch
  ./gone.mjs             未挂载
```

- 每行一个 ext，下面挂它要求 dsh 装的插件，每个插件后面是**它实际注册的钩子**
- `钩子` 来自 cordis 自己的 `fiber.getEffects()` 账本，不是另算的计数
- `未挂载` = 配置里写了、cordis 里没有 → 插件 import 失败了。**这是唯一值得看的情况，所以两个
  列表都要显示**

## 设置 → 插件 → Termcp

通用配置，两样东西：

- **终端地址** — 留空就跟随服务端实际连上的 daemon 地址（单一真相），只有反代或容器端口需要改
- **入口开关** — 上面那三个入口的前两个

## 一个 ext 文件夹，两个运行时

```
~/.termcp/extensions/analysis/
  config.toml          termcp 的一半：怎么起、说什么 MCP
  config.local.toml    termcp 的一半：这台机器的值
  dsh/index.mjs        dsh 的一半：挂进 harness 什么
```

**termcp 不认识 `dsh/`。** `Store.List()` 只认含 `config.toml` 的目录，`SaveTemplate` 只写
`config.toml`，`Delete` 才删目录 —— 所以两个运行时共用一个文件夹，而不共用一套契约。termcp
不该知道 dsh 存在，`dsh/index.mjs` 也不该知道 termcp 的模板长什么样。

于是安装和卸载就是文件夹：

```bash
cp -r analysis ~/.termcp/extensions/     # 两边一起装
rm -rf ~/.termcp/extensions/analysis     # 两边一起卸
```

**termcp 不监视扩展目录，但第一次读它就是一个触发点。** 手写进去的文件夹不产生事件，
可一旦有人读到它，reconciler 就会把它接进来并推 `ext_state`。

dsh-termcp 替你做这件事：它扫到你的文件夹、看到里面声明了 `[dsh]`，就发一条
`edit ext <名字> --apply` —— 这是同一个动作的显式动词，只点名一个（而 `ls ext` 会把机器上
每一个扩展都问一遍），改不了任何配置。然后 termcp 推 `ext_state`，两边都知道了。

**dsh-termcp 没有定时器。** 它在四个时刻扫描：启动、收到 `ext_state`、**模型调用 `term`**、
以及有人读状态卡。第三条是 headless 里唯一会发生的那个。所以：

- dsh 跑着：`cp -r` 进去，然后随便用一次 `term`（或打开一次扩展卡片）就看得见；
- daemon 单独跑着：`ls ext` 一下，或者重启 daemon。

`dsh/index.mjs` 是一个普通的 dsh 插件，没有新格式：

```js
export const name = 'analysis-hook'
export const inject = ['tools']

export function apply(ctx, config) {
  // ctx.plugin()、ctx.effect()、ctx.tools 都是真的，和 dsh 自己的插件一模一样
  // config 来自下面 [dsh] 表里那一行的 config = { … }
}
```

**它的 tool 走桥，不进 dsh 的 tool 表**（见「模型得到什么」）。模型通过
`term call <dsh-bridge 的 handle> <tool>` 拿到它。

### 声明的两种写法

文件夹约定在本地能用，但要显式写会话名、cwd、或给插件传 config，就在 `config.toml` 里加一个
`[dsh]` 表：

```toml
name = "analysis"
target = "internal"
enabled = true
resident = true
command = "C:/Program Files/nodejs/node.exe"
mode = "pipe"
args = ["D:/tools/analysis.mjs"]

[dsh]
plugins = [{ name = "./dsh/index.mjs", config = { tag = "from-the-ext" } }]
session = "我的分析"
cwd     = "D:/proj"
```

`termcp` 不读这个表 —— 它原样保留，并在 `get ext analysis` 的 `unrecognised` 里点名它。
所以扩展目录拷到另一台机器，dsh 那一半跟着走，没有东西留在这边。

不写 `[dsh]` 时，只要旁边有一个 `dsh/index.mjs`，就等于 `plugins = ["./dsh/index.mjs"]` ——
约定是那个键的默认值，不是第二套机制。`plugins` 必须是**列表**，裸字符串会被拒绝。

**目录名就是场景名，也就是它的会话名。** 挂上之后，这个 ext 发来的事件投进一个叫
`analysis` 的会话 —— 什么都不用配。要改就在自己的 profile 里覆盖：

```yaml
- id: termcp
  config:
    scenes:                          # 按名字覆盖上面那一行，整行替换
      - name: analysis
        session: 我的分析
        cwd: D:/proj
```

### 两边不在一台机器上时

**termcp 在哪台机器上，dsh-termcp 就在哪台机器上。** 桥的两头都是 dsh-termcp，中间是 termcp
本体 —— termcp 连的是它自己起的插件，所以插件必须长在它那台机器上。

```
机器 A                                机器 B（termcp 在这儿）
  dsh                                   dsh + dsh-termcp
   └ dsh-termcp ── endpoint ──┐           └ 插件在这儿被挂载
                              │
                        termcp（B）────── 连它自己起的 ext
```

B 上的 dsh-termcp 用默认的 `daemon stdio`，桥注册到本机 termcp，路径和地址都成立。
A 上的 dsh-termcp 用 `endpoint` 指过去，**桥关掉**：

```yaml
# 机器 A：只是用一个远处的 termcp，插件不在这边
- id: termcp
  config:
    endpoint: http://rock64:18765/stream   # 已经在那儿跑着的一个实例
    args: ["--auth-token", "…"]            # 它绑的不是回环地址，所以它有 token
    bridge: { mode: off }
```

**A 从 B 那儿拿到的只是路由，不是插件。** relay 和桥是一个包的两头，B 的 dsh-termcp 已经在挂载
B 的扩展了；A 要的只是「某个 ext 的事件该进哪个会话」。所以 A 读 B 的 `[dsh]` 表时只看
`session` / `cwd` / `createSession`，`plugins` 连解析都不进 —— 不挂载、不报错、也不提示。

后果是 A 的模型通过 `term` 能看到 B 的每一套工具（`ls ext` 找 `dsh-bridge`，然后
`call <handle> <tool>`），而 B 那些扩展说的话会进 A 上同名的会话。

**不要试图让远程反连本机端点。** 桥注册的每一样东西 —— 中继脚本的路径、node 可执行文件、
端点地址 —— 都在本机文件系统里，让 rock64 去 spawn 它们只会得到一条不存在的命令。`endpoint`
指向别的主机而桥开着时，插件直接拒绝启动并说明该怎么办。

（`endpoint` 指向**本机**是允许的 —— 同一台机器上另一个端口、或自己起的 daemon，文件系统共用。）

**`endpoint` 不是 `args` 里的第二个参数。** 这两个形状不能互换：

| | 干什么 |
| :-- | :-- |
| `daemon stdio --host H --port P` | **保证**那儿有实例，没有就起一个。它起的是服务器，所以 `--host` 是**绑定地址**：非回环要 token，指向另一台机器就变成一台假装成那台机器的本机实例 |
| `stdio <url>` | 一个**已经跑着**的实例的客户端。什么都不起，连不上就是连接错误 |

所以远程必须用第二个。把 URL 塞进 `daemon stdio` 的参数里会被拒
（`unknown arguments: http://…`）—— 这个 README 之前教的就是那个写法，从来没工作过。

**它的意思是「工具在那边跑，读的也是那边的文件」。** `read internal file <路径>`
读的是 rock64 的磁盘；`ls ext` 列的是 rock64 上的扩展。

**`dsh/index.mjs` 是被 `import()` 的，所以它读得到哪台机器的文件，就决定了它在哪台跑。**
A 去 import B 上的文件，等于让 B 的代码拿到 A 的权限（工作区文件、模型凭据）—— 不这么干。
B 上跑一份 dsh-termcp 就绕开了：代码在它自己那台机器上跑。


**一个会话 id 只能对应一个 cwd。** dsh 用 id 认身份、用 cwd 定存储位置，同一个 id 落在两个 cwd
就是两个文件，之后那个 profile 的每次 `list()` 都抛错。两个场景可以喂同一个会话（这是功能），
但对它住在哪儿意见不一的话，加载时直接失败 —— 合并之后也检查，因为两个源各自合法仍然可能互相矛盾。

### 桥的两条传输，以及为什么两条都要

默认 `stdio`。选它不是因为简单，是因为它**只要 termcp 能起进程就行**：不开监听端口，也不需要
dsh 在跑 web server —— headless 启动里根本没有 `webServer`，http 形态没地方挂。

`http` 用在另一种场合：termcp 在另一台机器上，没有子进程可以起，只能拨过去。那时把 `url` 填成
那台机器能到的地址，并在前面加 token —— 这个端点的入站请求能碰到**所有被收集的插件 tool**。

```yaml
# 默认，什么都不用写
- id: termcp
  config:
    bridge: { mode: stdio }

# termcp 在别的机器上
- id: termcp
  config:
    bridge:
      mode: http
      port: 18790                 # 固定端口，不然对端不知道该拨哪里
      url: http://myhost:18790/mcp

# 两种都要
- id: termcp
  config:
    bridge: { mode: both }        # 同一个端点，两个 ext，各自独立可卸
```

两条路进的是同一个处理器，语义只有一份（`bridge-server.mjs`）；`bridge-stdio.mjs` 只是把管道
上的行原样 POST 过去。

但两种形态在 termcp 那边**不是同一个动作**：stdio 的通道随进程起来；http 的扩展在 `create ext
--url` 之后只是个空会话，得再 `open ext` 才拨号。桥自己做了这一步，所以模型从 `ls ext` 抄到的
地址是能直接调的。

**端点默认只听 loopback。** 要绑到别的地址就得配 token，否则拒绝启动 —— 入站请求能碰到
**所有**收集到的插件 tool，插件自己的权限不在路上：

```yaml
- id: termcp
  config:
    bridge:
      mode: http
      host: 0.0.0.0
      token: ${BRIDGE_TOKEN}      # 桥把它作为 --headers 发给 termcp（走数据），中继也用它
```

**装的是扩展，不是文件。** 桥用 `create ext` 把自己注册进 termcp，不是往
`~/.termcp/extensions/` 写一个 `config.toml`。这两个不一样，且实测过：指令会顺手跑 reconciler，
手写的文件夹在**运行中**的 daemon 里会永远停在 `probing`，一分钟也不动。

**一个扩展就是一份文档，写一次。** termcp 的扩展语法里已经**没有字段 flag** 了 ——
`--command` / `--url` / `--args` / `--headers` / `--mode` / `--enabled` 那一批全删了，因为它们
无法保住作者写的注释和键序，而文档是整份写的。剩下的是 `--template`，它收 TOML 本身：

```
create ext <name> --template $1      args: ["name = \"…\"\n…"]
```

**带结构的东西都走数据，不写进命令行。** 上面那份 TOML、tool 的参数，都是。termcp 先把行切成词
再读，所以让它们是 JSON 的那些引号在途中就被吃掉了：

```
call <h> <tool>        args: [{…}]
create … --template $1 args: ["…toml…"]
```

`[dsh]` 表就写在同一份文档里，termcp 不读它，但会原样保留、并在 `get ext` 的
`unrecognised` 里点名。

## 端口与主机

termcp 没有端口环境变量，只有 daemon 的 `--host/--port`；`daemon stdio` 保证那个地址上有实例应答，
没有就自己起一个。

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml —— 你的层在包内 patch 之后应用，同名行覆盖
- id: termcp
  config:
    host: 127.0.0.1
    port: 19000
    args: []          # 其余原样交给 `termcp daemon stdio`，例如 [--disable-auth]
```

改端口后，设置页的地址也要跟着改——那是浏览器侧的输入，不读宿主配置。

## 依赖

- Node 18+。
- `@open-mcp-ai/termcp` — 挑选并下载当前平台的预编译二进制，约 13 MB，首次启动时发生。

协议自己实现（`mcp.mjs`，四个动词），不用 `@deepseek-ai/dsh-mcp-client`：那座桥是通用的，
而这里只需要握手、调工具、订阅、收通知。

## 调试

```bash
termcp daemon status           # 那个地址上有没有实例
termcp daemon stop             # 停掉；手动启动的实例它停不掉，得自己 kill
```

状态接口：`GET /dsh-termcp/status`（dsh 的 web server 上，需要 token）。

桥在 headless 启动里的话是被吞掉的。想看挂载决策：

```bash
DSH_TERMCP_DEBUG=/tmp/dsh-termcp.log dsh --profile headless "..."
```

它会写：连上了谁、端点在哪、收了多少 tool、哪个插件挂上了、哪个目录为什么被跳过。

## 开发

```bash
npm install
npm test           # 197 条断言，7 个文件；不需要 daemon
npm run probe      # 端到端：钩子 → MCP → 事件 → 会话（需要 daemon）
npm run probe:bridge   # 端到端：插件 tool → 桥 → termcp ext → term call
npm run probe:ext      # termcp 怎么才会挂载一个新 ext（三条反例）
```

`npm test` 不需要 daemon。`npm run probe*` 需要，见 [TEST.md](TEST.md)。

| 文件 | 管什么 |
| :-- | :-- |
| `index.mjs` | 装配：连接、工具、场景、订阅、上行路由、桥、状态接口 |
| `mcp.mjs` | MCP over stdio，四个动词 |
| `events.mjs` | 一个通知是什么意思（纯函数，可单独测） |
| `scenes.mjs` | 场景从哪来（文件夹 / 配置）、校验、合并、平铺成挂载集 |
| `sessions.mjs` | 投递到一个会话：活着的 / 存过的 / 新建的 |
| `bridge.mjs` | 近端：挂插件时把 `tools` 换成收集器 |
| `bridge-server.mjs` | 远端：收集到的 tool 说成 MCP |
| `bridge-stdio.mjs` | 远端：把管道上的行转给上面的端点 |
| `client.js` | 浏览器半边：三个入口、面板、齿轮抽屉、设置卡片 |

## 许可

MIT。
