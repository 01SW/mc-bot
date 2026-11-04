# mc-bot —— Minecraft 基地自动化机器人

> 把机器人放在基地里，让它长期在线并承担自动化生产工作。

本仓库是一个 Minecraft 机器人项目，用 [mineflayer](https://github.com/PrismarineJS/mineflayer) 驱动。目标场景是**基地内值守 + 自动化生产**：机器人登录服务器后常驻基地，持续完成重复性劳动。

当前版本是这一目标的基础设施层：**登录 → 进服 → 保持在线 → 自动重连 → 自动进食**。代码已按**功能模块化**重构：每个行为都是 `lib/features/` 下的独立模块，可在配置里单独启停；基地内的具体生产任务会以同样方式作为新模块接入。

> 项目处于**重新开发阶段**：不保留与旧版本配置、旧路径的向后兼容，文档与配置均以当前代码为准。

## 登录方式支持情况

| 登录方式 | 配置 | 说明 | 状态 |
| --- | --- | --- | --- |
| 外置登录（Yggdrasil / Authlib-Injector / Drasl） | `auth.mode: "yggdrasil"` | 账号 + 密码，令牌自动校验 / 刷新 / 重新登录 | ✅ 已完成 |
| 离线账户（offline） | `auth.mode: "offline"` | 仅用户名，不做正版校验，适用于离线模式服务器 | ✅ 已完成 |
| 微软正版登录（Microsoft / MSA） | `auth.mode: "microsoft"` | 正版账号设备码授权，令牌缓存在本地 | ✅ 已完成 |

登录方式通过 `auth.mode` 选择，配置校验会拒绝未知模式。所有 provider 都返回同一种 session 结构；微软正版需要在连接层注入已认证的 session（`lib/connection.js` 已处理），不会重复触发授权。

### 离线账户

```toml
[auth]
mode = "offline"
username = "Steve"   # 1-16 个字符，不含空白；password 可留空
```

离线模式不读取也不写入 `data/session.json`：每次连接都直接用用户名生成离线 UUID，不访问任何认证服务器。

### 微软正版账户

```toml
[auth]
mode = "microsoft"
username = "you@example.com"   # 微软账号邮箱或任意唯一标识；password 留空
```

首次运行（或授权缓存失效）时，日志会打印授权网址和设备码：

1. 用浏览器打开日志中的网址（通常是 <https://www.microsoft.com/link>）；
2. 输入日志里的代码并完成微软账号登录；
3. 程序会自动继续连接，不需要重启。

令牌缓存在 `data/msa-cache/`（目录 `0700`、文件 `0600`，整个 `data/` 已被 gitignore）。之后重连会静默复用/刷新令牌；只有刷新令牌也失效时才需要重新做设备码授权。切换微软账号时，改 `auth.username`（缓存按它隔离）或删除 `data/msa-cache/` 后重新授权即可。

> 微软正版账号只能登录 **online-mode=true 的 Mojang 正版服务器**。`mc.ws01.ltd` 是外置登录（Drasl / authlib-injector）服务器，不接受微软账号；测试时请把 `server.host` / `server.port` 指向正版服务器。

## 登录成功后的默认行为

机器人成功进入服务器（spawn）后，以下模块**默认全部启用**，无需额外参数：

- **autoReconnect**：掉线、被踢、登录/进服超时、长时间收不到数据包都会自动重连。
- **autoEat**：饱食度 `<= eatThreshold`（默认 16）时自动吃背包里的安全食物。
- **movementGuard**：补发 `tick_end`，兼容 26.3 服务端；必要时可切换为屏蔽移动包。
- **idleWatchdog**：连接假死（长时间无数据包）时主动断开重连。
- **deathRespawn**：意外死亡后自动重生。
- **healthAlert**：生命值过低时写一条告警。
- **chatLog**：把聊天/系统消息写进日志。

每一项都可以在 `data/config.toml` 的 `features.<模块名>.enabled` 里关闭。**关闭的模块不会创建实例，也不再校验它的参数**。

连接成功时会打印一次位置/生命/饱食度摘要；之后不再周期性打印在线状态，需要时在交互控制台输入 `status` 查看。旧配置里的 `[features.heartbeat]` 已经移除，保留只会产生“未知功能模块”的告警，可以直接删掉。

## 模块化架构

### 两个作用域

| 作用域 | 生命周期 | 例子 |
| --- | --- | --- |
| `connection`（连接级） | 每次连接创建一次，连接结束按逆序销毁 | autoEat、movementGuard、healthAlert |
| `session`（会话级） | 整个进程一个，跨连接保存状态 | autoReconnect（重连退避计数） |

连接级模块只通过连接层提供的 `control` 接口与外部交互：

```js
control.onSpawn(fn)       // 进服后执行（注册时已进服则立即执行）
control.later(ms, fn)     // 连接内定时任务，连接结束自动清理；返回取消函数
control.addCleanup(fn)    // 连接结束时清理
control.disconnect(kind)  // 主动断开（由主循环决定是否重连）
control.lastPacketAt()    // 最近一次入站数据包时间（看门狗用）
control.isActive()        // 连接是否仍然有效
```

模块之间不直接依赖，新增功能不需要改动主循环。

### 内置模块

| 模块 | 作用域 | 默认 | 主要参数 | 说明 |
| --- | --- | --- | --- | --- |
| `movementGuard` | connection | 启用 | `mode: "auto" \| "tick-end" \| "block"` | 移动包兼容修复 |
| `idleWatchdog` | connection | 启用 | `intervalMs` | 假死检测，超时阈值见 `reconnect.idleWatchdogMs` |
| `autoEat` | connection | 启用 | `eatThreshold`、`checkIntervalMs`、`eatTimeoutMs`、`foodPriority`、`foodDenylist` | 自动进食 |
| `deathRespawn` | connection | 启用 | `delayMs` | 死亡自动重生 |
| `healthAlert` | connection | 启用 | `threshold` | 低血量告警 |
| `chatLog` | connection | 启用 | — | 聊天/系统消息记录 |
| `autoReconnect` | session | 启用 | —（退避参数在 `reconnect.*`） | 自动重连策略 |

查看当前配置下的模块状态：

```bash
node index.js --list-features
node index.js --check          # 校验配置 + 列出模块，不连接
```

### 新增一个功能模块

1. 在 `lib/features/` 新建文件，导出以下字段：

```js
module.exports = {
  name: 'myFeature',            // 模块名，也是 features.myFeature 的配置键
  scope: 'connection',          // 或 'session'
  description: '一句话说明',
  defaults: { enabled: true },  // 自动并入默认配置
  validate (featureConfig) { return [] },   // 只在该模块启用时调用
  create ({ bot, logger, config, featureConfig, control }) {
    return { start () {}, stop () {} }
  }
}
```

2. 在 `lib/features/index.js` 的 `FEATURES` 数组里注册。
3. 如需配置模板，在 `config.example.toml` 的 `features` 里加一行（可选，默认值会自动补齐）。
4. 跑 `node index.js --check` 与 `npm test`。

配置默认值、参数校验、启停逻辑都由注册表自动汇总，不需要改 `lib/config.js` 或主循环；除非新模块需要新的“会话级策略”。

## 目录结构

```
config.example.toml  配置模板（不含账号密码，可安全提交；复制到 data/config.toml 使用）
index.js             入口：参数解析 → 配置加载 → 自检 / 启动主循环
lib/
  app.js             主循环：认证 → 连接 → 结果分类 → 重连决策（只做编排）
  config.js          默认值合并、校验、配置路径解析
  cli.js             参数解析、--help / --check / --list-features
  connection.js      单次连接生命周期 + 功能模块的创建/驱动/销毁
  console.js         交互式终端：日志 + 固定输入行、历史、Tab 补全
  console-commands.js 控制台命令（status / say / reconnect / exit 等）
  kick.js            踢出原因分类
  lock.js            单实例锁
  logger.js          带时间戳和轮转的文件日志
  auth/
    index.js         登录方式注册表（按 auth.mode 选择 provider）
    yggdrasil.js     外置登录（validate / refresh / authenticate + 令牌缓存）
    offline.js       离线账户（用户名 → 离线 session，不请求认证服）
    microsoft.js     微软正版登录（设备码授权 + 本地令牌缓存）
    errors.js        AuthError / 令牌脱敏
  features/
    index.js         功能模块注册表（默认值、校验、启停汇总）
    auto-eat.js      自动进食
    auto-reconnect.js 自动重连策略（含退避计算）
    movement-guard.js 移动包兼容修复
    idle-watchdog.js 连接假死检测
    death-respawn.js 死亡自动重生
    health-alert.js  低血量告警
    chat-log.js      聊天/系统消息记录
  protocol/movement.js  tick_end 补发 / 移动包屏蔽
  util/                异步工具、格式化工具
test/                单元测试（模块开关、配置校验、进食、重连、认证、控制台）
tools/status-ping.js 查询服务器版本 / 在线人数（不登录）
tools/eat-live-test.js 真实进食自检
run.sh / start.sh / stop.sh  前台 / 后台启停脚本

data/                运行时数据目录（整个目录被 gitignore，不提交）
  config.toml        实际使用的配置（TOML，含账号密码，0600 权限）
  session.json       令牌缓存（外置登录自动生成，0600 权限）
  msa-cache/         微软登录令牌缓存（自动生成，目录 0700 / 文件 0600）
  instance.lock      单实例锁（自动生成）
  console_history    交互控制台命令历史（自动生成，0600 权限）
  bot.pid            后台进程 pid（start.sh 写入）
  logs/afk.log       运行日志（自动轮转，最多 5 份）
  logs/console.log   后台模式的控制台输出
```

`data/` 里全是运行时数据，**不在 Git 里记录**：仓库只跟踪 `config.example.toml` 模板。

## 快速开始

```bash
cd /home/ws01/source/ws01.ltd/mc-bot

mkdir -p data && cp config.example.toml data/config.toml   # 首次：填写账号/密码（已有 data/config.toml 可跳过）
node index.js --check                # 校验配置并查看模块状态（不连接）

npm install              # 已安装可跳过
npm test                 # 单元测试
./run.sh                 # 前台交互运行：日志 + 命令行，Ctrl+C 两次退出
./run.sh --verbose       # 同上，但会多打印调试日志
./run.sh --no-console    # 关闭命令行，只输出普通日志
```

`./run.sh` 就是前台模式（推荐测试阶段用）：进程会一直占着终端，**日志既显示在终端也照常写入 `data/logs/afk.log`**；终端里会保留一个 `mc-bot>` 命令提示符，可以直接输入命令（见下文「交互式控制台」）。它只是帮你检查依赖后 `exec node index.js "$@"`，所以你传的参数（`--verbose`、`--once`、`--duration=60` 等）都会原样传给程序。

后台常驻（关闭 SSH 也不会退出，长期挂机时用）：

```bash
./start.sh           # 启动（自动使用 --no-console）
./stop.sh            # 停止
tail -f data/logs/afk.log # 看日志
```

## 交互式控制台

前台运行且 `stdin` / `stdout` 都是真实终端时，程序会自动启用交互控制台：日志正常向上滚动，底部始终保留一行 `mc-bot>` 提示符，可以边看日志边输入命令。

```bash
./run.sh
# ...
mc-bot> status
mc-bot> say hello
```

- 日志输出时会临时清掉输入行再恢复，**不会冲掉正在输入的内容**（折行、中文宽字符由 readline 计算）。
- `↑` / `↓` 翻命令历史，历史保存在 `data/console_history`（0600，gitignore）。
- `Tab` 补全命令。
- `Ctrl+C`：输入行有内容时先清空；空行时**连按两次**退出。也可以直接输入 `exit`。
- `Ctrl+D`（EOF）：只关闭交互控制台，机器人继续运行，日志改为普通输出。
- 后台/管道/`systemd`/`./start.sh` 模式会自动退回普通日志；前台也可以显式加 `--no-console` 关闭控制台。

| 命令 | 说明 |
| --- | --- |
| `help [命令]` / `?` | 显示命令列表或某个命令的用法 |
| `status` | 登录方式、连接状态、角色、位置、生命、饱食度、在线时长 |
| `players` | 列出当前可见玩家 |
| `inv` | 查看背包：显示全部 46 格（含空槽），按终端宽度分列（别名 `inventory` / `bag`） |
| `say <文本>` | 发送聊天消息；以 `/` 开头会作为命令发送 |
| `whisper <玩家> <文本>` | 发送私聊（别名 `msg` / `tell`） |
| `respawn` | 死亡状态下请求重生 |
| `reconnect` | 立即断开并重连（不强制刷新令牌） |
| `relogin` | 下次连接强制刷新登录令牌后重连 |
| `features` | 查看功能模块开关 |
| `debug [on\|off]` | 查看或切换调试日志 |
| `clear` | 清屏（保留历史命令） |
| `version` | 显示程序、客户端协议和 Node 版本 |
| `exit` / `quit` | 断开连接并退出程序 |

设置 `NO_COLOR=1` 可以关闭控制台颜色。控制台只负责显示和命令输入，登录、连接、自动重连仍由原来的主循环处理。

## 配置说明（data/config.toml）

配置格式为 **TOML**（支持 `#` 中文注释），固定从 `data/config.toml` 读取（可用 `--config=路径` 覆盖其他位置）；首次从 `config.example.toml` 复制。带完整注释的字段说明见模板本身。

### server

| 字段 | 说明 | 默认 |
| --- | --- | --- |
| `server.host` / `server.port` | 游戏服务器地址 | `mc.ws01.ltd:25565` |
| `server.version` | 客户端协议版本，见常见问题 | `1.21.4` |

### auth

| 字段 | 说明 | 默认 |
| --- | --- | --- |
| `auth.mode` | 登录方式：`yggdrasil` / `offline` / `microsoft` | `yggdrasil` |
| `auth.authServer` | 外置认证地址（仅 `yggdrasil` 使用） | `https://login.ws01.cc/auth` |
| `auth.sessionServer` | 会话校验地址（仅 `yggdrasil` 使用） | `https://login.ws01.cc/session` |
| `auth.username` | 外置登录账号；离线模式是游戏内用户名；微软模式是账号邮箱或唯一缓存标识 | 模板留空，需自行填写 |
| `auth.password` | 外置登录密码；离线 / 微软模式可留空 | 模板留空，需自行填写 |

### features

`features` 下每个表是模块名，`enabled` 为总开关，其余字段是该模块参数：

```toml
[features.movementGuard]
enabled = true
mode = "auto"

[features.idleWatchdog]
enabled = true
intervalMs = 10000

[features.autoEat]
enabled = true
eatThreshold = 16
checkIntervalMs = 30000
eatTimeoutMs = 12000

[features.deathRespawn]
enabled = true
delayMs = 1500

[features.healthAlert]
enabled = true
threshold = 10

[features.chatLog]
enabled = true

[features.autoReconnect]
enabled = true
```

| 字段 | 说明 | 默认 |
| --- | --- | --- |
| `autoEat.eatThreshold` | 饱食度低于等于该值时进食（1-20） | `16` |
| `autoEat.checkIntervalMs` | 饱食度检测间隔 | `30000`（30 秒） |
| `autoEat.eatTimeoutMs` | 单次进食等待服务器确认的超时 | `12000` |
| `autoEat.foodPriority` | 可选：自定义食物优先顺序 | 内置列表（熟肉 > 面包 > 苹果…） |
| `autoEat.foodDenylist` | 可选：禁止自动食用的物品 | 内置黑名单，见下 |
| `movementGuard.mode` | `auto` / `tick-end` / `block` | `auto` |
| `idleWatchdog.intervalMs` | 假死检测间隔 | `10000` |
| `deathRespawn.delayMs` | 死亡后等待多久重生 | `1500` |
| `healthAlert.threshold` | 生命值低于等于该值时告警 | `10` |

**永远不会自动食用**：金苹果、附魔金苹果（珍贵且饱食度满也能吃，容易被白白消耗）、紫颂果（会把角色随机传送，可能被传离基地或传到危险位置）、河豚/蜘蛛眼/毒土豆/腐肉/可疑的炖菜/不祥之瓶（负面效果）。

### reconnect / log

| 字段 | 说明 |
| --- | --- |
| `reconnect.*` | 重连退避、超时、看门狗阈值（是否重连由 `features.autoReconnect.enabled` 控制） |
| `log.dir` / `log.file` | 日志目录与文件名 |
| `log.maxBytes` / `log.maxFiles` | 单文件上限与保留份数（默认 10MB × 5） |

## 工作原理（为什么它能一直挂着）

1. **原地站立**
   `physicsEnabled: false`，mineflayer 不做本地物理模拟，角色不会自己走动或下落；程序也不按任何移动键，保证机器人稳定留在基地原位、不额外消耗饱食度。

2. **修复 26.3 服务端的“移动包”踢出**
   该服是 26.3 + ViaVersion，而 mineflayer 最高只到 26.1。26.3 服务端要求客户端每个物理刻发送 `client_tick_end`，否则第二个位置包就会被
   `multiplayer.disconnect.invalid_player_movement` 踢掉。`movementGuard` 会在每次发送 `position` / `position_look` / `look` 后补发 `tick_end`
   （对应 mineflayer issue [#4189](https://github.com/PrismarineJS/mineflayer/issues/4189) 的解决方案），实测连续在线稳定。
   如果哪天服务端连这个也不认，主循环判定踢出原因是移动包后会自动切换成**完全屏蔽移动包**模式重连，仍然保持在线。

3. **令牌自动续期（本服令牌是单次的，这点很重要）**
   启动时优先读取 `data/session.json` 里的缓存令牌并 `POST /validate`：
   - 有效 → 直接复用（不会反复用密码登录，避免风控）；
   - 失效 → `POST /refresh` 刷新并写回缓存；
   - 刷新被拒（令牌被吊销）→ 才用账号密码 `POST /authenticate` 重新登录。

   **实测该服（Drasl）的 accessToken 在角色进入游戏的那一刻就被作废**（同一枚令牌无法用于第二次进服，`validate`/`refresh` 都会返回 403）。
   所以每次掉线重连都必须用账号密码重新登录——这是服务端行为，不是程序的问题。程序已经针对这一点做了优化：
   - 进过服之后再重连，跳过两次注定失败的校验/刷新请求，直接密码登录（日志会写明原因）；
   - 两次密码登录之间至少间隔 `reconnect.minAuthIntervalMs`（默认 10s），防止风控/限流；
   - 仍在登录阶段就失败（还没进服）时，缓存令牌依旧有效，会优先走校验/刷新，不会盲目用密码。

4. **重连与看门狗（默认开启）**
   - 登录超时 60s、进服超时 90s → 主动断开，交给重连逻辑；
   - `idleWatchdog`：连续 120s 收不到任何数据包（保活包每 ~15s 一次）→ 主动断开重连；
   - `autoReconnect`：退避 2s → 4s → 8s …… 最长 120s，带 ±20% 抖动；稳定在线 2 分钟后重试计数清零；
   - 踢出原因会分类（令牌 / 重复登录 / 移动包 / 封禁），重复登录会等 30s 再连。

5. **进食**
   `autoEat` 每 30 秒检查 `bot.food`，`<= eatThreshold` 时从背包挑一种安全的食物：切到手上 → `use_item` → 吃满 → 换回原来的手持物品。整个过程中角色不移动、不跳、不回头看。
   如果服务端没有回进食确认包，会再用“饱食度是否真的上升”兜底判断，避免误报失败。

## 自测与调试

```bash
node index.js --check                 # 校验配置 + 列出模块状态，不连接
node index.js --list-features         # 只列出模块及启停状态
node index.js --once                  # 只连一次（约 20 秒）后退出，验证账号/服务器/协议
node index.js --duration=60           # 只跑 60 秒
node index.js --simulate-drop=15      # 进服 15 秒后强制断线，验证自动重连
node index.js --verbose               # 更详细的日志（调试级别）
node index.js --version=26.1          # 临时换协议版本
node index.js --block-movement        # 本次运行屏蔽所有移动包（需 movementGuard 启用）
node index.js --no-console            # 关闭交互控制台，只输出普通日志
node tools/status-ping.js             # 看服务器版本/在线人数，不需要登录
node tools/eat-live-test.js           # 真实进食自检（需要当前饱食度 < 20，会真的吃掉一个食物）
```

单测：`npm test`；语法检查：`npm run check`。

离线登录可以用任意 `online-mode=false` 的服务端验证：把 `auth.mode` 设为 `"offline"` 并填好用户名，先 `node index.js --check` 确认配置，再 `node index.js --once` 连接。离线模式不会访问认证服务器，也不会生成 `data/session.json`。

微软正版登录必须连接 **online-mode=true 的 Mojang 正版服务器**。配置好后运行 `node index.js --once`，首次会打印授权网址和设备码；在浏览器完成授权后程序会自动连接（`--once` 的 20 秒连接窗口从授权完成后开始计算）。令牌缓存在 `data/msa-cache/`，之后重连不需要再次授权。

## 实测记录

| 项目 | 结果 |
| --- | --- |
| 原地不动 | 20 秒内所有出站 `position` 包坐标完全一致，位移 `0.0000`，无 `player_input`/`entity_action`/`swing_arm` 等动作包 |
| 连续在线 | 6 分钟单次连接稳定，在线状态正常；90s / 110s / 120s 多次复测无踢出 |
| 真实进食 | 饱食度 `16 -> 20`，熟牛肉 `18 -> 17`，服务端回了 `entity_status 9` 确认包，进食后 5 秒仍在线 |
| 掉线重连 | `--simulate-drop` 连续 5 次强制断线全部自动恢复；服务端认证服务抽风（`authservers_down`）时也能自动重连 |
| 令牌失效 | 缓存令牌 403 → 刷新 403 → 自动密码登录，恢复在线 |
| 离线登录 | 本地 vanilla 1.21.4（`online-mode=false`）实测：成功 spawn、单次在线 20s、连续 2 次强制断线后自动重连均正常；未生成 `data/session.json` |
| 微软设备码 | 真实请求 Microsoft 设备码成功，日志输出 `https://www.microsoft.com/link` 和 8 位代码 |
| 微软 session 注入 | 用伪造的微软 session 连接本地 1.21.4 服务端：成功 spawn 并在线 8s，未触发第二次微软登录 |
| 微软正版登录 | 真实微软账号在 online-mode=true 正版服（Fabric，26.3 + ViaVersion，以 1.21.4 客户端连接）完成设备码授权并成功 spawn，单次在线 20s；重连复用缓存令牌，服务器一次瞬时 `unverified_username` 踢出后自动重连成功 |
| 交互式控制台 | PTY 实测：启动提示符正常；`help` / `status` / `say` / `reconnect` / `debug` / `exit` 均生效；`reconnect` 跳过退避并恢复在线；`--no-console` 正确退回普通日志 |
| 背包查看 | 本地离线服实测 `inv` 输出正常；显示全部 46 格（含空槽）并按终端宽度分列，80 列终端下约 10–14 行；中文名覆盖 1.21.4 的 1385 个物品 |
| 回归测试 | `npm test` 64 项全部通过；`npm run check` 通过 |

## 常见问题

**为什么角色一动不动？**
当前版本只做“登录 + 保活 + 进食”这一层，机器人待在基地原位最稳：不会走丢、不会掉进坑里，也不会因为移动额外消耗饱食度。后续接入生产任务时，移动会由任务模块显式控制。

**运行起来后怎么输入命令？**
用 `./run.sh` 在真实终端里前台运行，底部会出现 `mc-bot>` 提示符，输入 `help` 查看命令。`./start.sh` 是后台模式，没有交互终端；需要看日志用 `tail -f data/logs/afk.log`。如果前台运行但不想看到提示符，加 `--no-console`。

**如何临时关闭某个功能？**
把 `data/config.toml` 里对应模块的 `enabled` 改成 `false`，例如：

```toml
[features.autoEat]
enabled = false
```

关闭的模块不会创建实例，其参数也不再校验。改动后可用 `node index.js --check` 确认。

**关闭 autoReconnect 会怎样？**
连接断开后进程直接退出（不再重试登录/连接），认证失败时也直接退出。如果希望“断开就退出、由外部拉起”，这是预期行为；systemd 的 `Restart=always` 会重新启动进程，相当于另一种形式的重连。

**关闭 movementGuard 会怎样？**
不再补发 `tick_end`，在 26.3 服务端上很可能因 `multiplayer.disconnect.invalid_player_movement` 被踢；只有在服务端不要求 `tick_end` 时才建议关闭。

**如何新增一个功能模块？**
见上文「模块化架构 → 新增一个功能模块」：新建文件、注册、跑 `--check` 和 `npm test`。配置默认值与参数校验会自动生效。

**现在能用离线账户或微软正版登录吗？**
都可以。

- 离线账户：把 `auth.mode` 改成 `"offline"`，填好 `auth.username`，`password` 留空；客户端会用该用户名生成离线 UUID，不访问认证服务器。
- 微软正版：把 `auth.mode` 改成 `"microsoft"`，`auth.username` 填微软账号邮箱或任意唯一标识，`password` 留空；首次运行按日志提示完成设备码授权，之后令牌会自动缓存和刷新。微软账号只能进 online-mode=true 的 Mojang 正版服务器。

**为什么每次重连日志里都在用账号密码登录？**
因为该服的 accessToken 是**单次**的：角色一进服，这枚令牌就被服务端作废，重连时 `validate`/`refresh` 必然返回 403，只能用密码重新登录。程序已经识别这种情况，会跳过注定失败的两步直接登录，并保证两次密码登录至少间隔 10 秒。挂机本身很少掉线，所以实际登录次数很少。

**协议版本选哪个？**
服务端 26.3 + ViaVersion，任何被支持的老版本都能进。默认 `1.21.4`（协议 769，服务器状态里报告的也是 769）。如果哪天登录报版本不兼容，改成 `26.1`（mineflayer 支持的最新版本）即可，两者都实测可稳定在线。

**日志里偶尔出现 `multiplayer.disconnect.authservers_down` 怎么办？**
那是服务端自己连不上认证服务器（不是你的账号或令牌问题）。程序会至少等待 15 秒再重连，通常一次就恢复；如果持续出现，说明认证服在维护，挂着等它恢复即可。

**背包里没食物了怎么办？**
程序不会自己跑去捡东西（那需要移动）。饱食度低于阈值又找不到食物时，日志会每 10 分钟写一条 `饱食度偏低，但背包里没有可安全食用的食物` 的错误。请上线补货，或者把食物放进背包（放在快捷栏或背包里都行，程序会自动切手）。

**会不会被判定为多开 / 顶号？**
同一个账号同时只应该有一个实例。程序用 `data/instance.lock` 防止本机重复启动；如果确认没有实例在跑但提示已存在，删掉该文件即可。

**密码明文放在 data/config.toml 安全吗？**
文件权限已设为 `600`，并且整个 `data/` 都在 `.gitignore` 中；仓库里只提交了不含密码的 `config.example.toml`。首次部署先 `mkdir -p data && cp config.example.toml data/config.toml` 再填账号密码。

**日志太大？**
`data/logs/afk.log` 超过 10MB 自动轮转，保留 5 份；`data/logs/console.log` 是 `start.sh` 捕获的控制台输出，可定期清理。

## 用 systemd 常驻（可选，比 start.sh 更稳）

```ini
# /etc/systemd/system/mc-bot.service
[Unit]
Description=mc-bot Minecraft base automation bot
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/home/ws01/source/ws01.ltd/mc-bot
ExecStart=/usr/bin/env node index.js
Restart=always
RestartSec=10
User=ws01

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now mc-bot
journalctl -u mc-bot -f
```
