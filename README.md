# mc-bot —— Minecraft 基地自动化机器人

> 把机器人放在基地里，让它长期在线并承担自动化生产工作。

本仓库是一个 Minecraft 机器人项目，用 [mineflayer](https://github.com/PrismarineJS/mineflayer) 驱动。目标场景是**基地内值守 + 自动化生产**：机器人登录服务器后常驻基地，持续完成重复性劳动。

当前版本在基础设施层之上加入了**基础移动/寻路能力**、**自动砍树模块**和**背包白名单清理模块**：登录 → 进服 → 保持在线 → 自动重连 → 自动进食 →（可选）自动砍树/补种/存箱 →（可选）定期清理背包杂物。代码已按**功能模块化**重构：每个行为都是 `lib/features/` 下的独立模块，可在配置里单独启停；基地内的具体生产任务会以同样方式作为新模块接入。移动是基础能力，没有任务调用时角色不会自己走动。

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

机器人成功进入服务器（spawn）后，以下常驻模块**默认启用**，无需额外参数：

- **autoReconnect**：掉线、被踢、登录/进服超时、长时间收不到数据包都会自动重连。
- **autoEat**：饱食度 `<= eatThreshold`（默认 16）时自动吃背包里的安全食物，**一次进食任务会一直吃到饱（food=20）**；背包食物总数低于 `minFoodCount` 时自动去配置的食物点位取食物。
- **movementGuard**：补发 `tick_end`，兼容 26.3 服务端；必要时可切换为屏蔽移动包。
- **idleWatchdog**：连接假死（长时间无数据包）时主动断开重连。
- **deathRespawn**：意外死亡后自动重生。
- **healthAlert**：生命值过低时写一条告警（配置 `alert/` 后同时发邮件）。
- **chatLog**：把聊天/系统消息写进日志。
- **邮件告警（可选，默认关闭）**：配置 `alert/` 后，死亡、模块异常、进程异常、长时间离线/恢复会发邮件，详见下文「alert（邮件告警）」。

另外，**基础移动能力**随每个连接创建（pathfinder + 物理），但没有任务调用时不会移动；**treeFarm** / **farm** 默认关闭，需要配置树点/农田坐标后手动启用（见下文）；**inventoryCleanup** 也默认关闭，需要先配好垃圾箱点位（见下文）。

每一项都可以在 `data/config/<模块名>/config.toml` 的 `enabled` 里关闭。**关闭的模块不会创建实例，也不再校验它的参数**。

连接成功时会打印一次位置/生命/饱食度摘要；之后不再周期性打印在线状态，需要时在交互控制台输入 `status` 查看。旧的 `heartbeat` 模块已经移除；旧版配置里的 `[features.heartbeat]` 也不再支持，可以直接删掉。

## 模块化架构

### 两个作用域

| 作用域 | 生命周期 | 例子 |
| --- | --- | --- |
| `connection`（连接级） | 每次连接创建一次，连接结束按逆序销毁 | autoEat、movementGuard、healthAlert |
| `session`（会话级） | 整个进程一个，跨连接保存状态 | autoReconnect（重连退避计数） |

连接级模块只通过连接层提供的基础设施与外部交互：

```js
control.onSpawn(fn)       // 进服后执行（注册时已进服则立即执行）
control.later(ms, fn)     // 连接内定时任务，连接结束自动清理；返回取消函数
control.addCleanup(fn)    // 连接结束时清理
control.disconnect(kind)  // 主动断开（由主循环决定是否重连）
control.lastPacketAt()    // 最近一次入站数据包时间（看门狗用）
control.isActive()        // 连接是否仍然有效
control.tasks             // 连接级 TaskLock（任务互斥）
control.services          // 连接级共享服务（目前有 queue：任务队列）
```

每个连接还会创建以下基础服务，作为 `create()` 的额外参数传给模块：

- `movement`：基于 `mineflayer-pathfinder` 的移动服务。物理默认开启，但只有显式调用 `movement.gotoNear()` / `gotoBlock()` 才会移动；同一连接上的寻路请求会串行排队，避免两个模块同时设置 pathfinder 目标而互相取消；`movementGuard=block` 或 `--block-movement` 时服务不可用，任务应直接跳过。
- `tasks`：连接级任务锁。生产任务用 `acquire(name, timeoutMs)` 在挖掘/放置/开箱等关键动作前后持锁；**锁只覆盖“操作角色/窗口”的短动作**（毫秒级），走路/寻路阶段不持锁——寻路本身已经由 `movement` 的串行队列排他，把几十秒的寻路时间算进锁里只会让别的模块等锁超时。任务队列启用时，队列负责“同一时刻只跑一个周期任务”，锁仍然要持有，因为 `inventoryCleanup` / `trash` 这类不经过队列的模块也会占用角色；队列关闭时 `autoEat` 退回 `tryAcquire()`，拿不到锁就跳过本轮。
- `services`：连接级共享服务注册表。模块在 `create()` 里把服务挂上去，后创建的模块通过 `control.services` 取用；目前只有 `taskQueue` 写入的 `queue`（任务队列），模块之间仍然不直接互相引用。
- `whitelist`：连接级背包白名单注册表。需要长期保留某些物品的模块在 `create()` 里注册，清理模块每轮汇总一次：

  ```js
  whitelist.register('treeFarm', {
    description: '砍树模块：目标树种的原木/树苗、垫脚方块',
    items: () => ['oak_log', 'oak_sapling', 'dirt']  // 延迟求值，查询时才调用
  })
  ```

  同一个 `id` 重复注册会覆盖旧来源；`register()` 返回注销函数。`autoEat` 注册所有可安全食用的食物，`treeFarm` 注册 `treeTypes` 对应的原木/树苗和 `stepBlock`。模块关闭时不会注册，它需要的物品就不会被白名单保护。
- `alerts`：进程级邮件告警服务（未配置时存在但不会发信）。模块可调用 `alerts.notify(event, { level, title, details, dedupeKey })` 主动告警；不关心邮件时忽略即可。

模块之间不直接依赖，新增功能不需要改动主循环。

### 内置模块

| 模块 | 作用域 | 默认 | 主要参数 | 说明 |
| --- | --- | --- | --- | --- |
| `movementGuard` | connection | 启用 | `mode: "auto" \| "tick-end" \| "block"` | 移动包兼容修复 |
| `taskQueue` | connection | 启用 | `allowDuplicate`（可被单个任务覆盖） | 周期任务排队串行执行；进食可插队（详见下文） |
| `idleWatchdog` | connection | 启用 | `intervalMs` | 假死检测，超时阈值见 `reconnect.idleWatchdogMs` |
| `autoEat` | connection | 启用 | `eatThreshold`、`checkIntervalMs`、`eatTimeoutMs`、`foodPriority`、`foodDenylist`、`minFoodCount`、`restockFoodCount`，点位在 `food-points/` | 自动进食 / 食物补货 |
| `deathRespawn` | connection | 启用 | `delayMs` | 死亡自动重生 |
| `treeFarm` | connection | **关闭** | `intervalMs`、`keepSaplings`、`useTool`、`dryRun` 等，点位在 `trees/`、`chests/`、`sapling-points/` | 自动砍树/补种/捡掉落/存箱（需要坐标） |
| `farm` | connection | **关闭** | `keepSeedStacks`、`fillEmpty`、`avoidCrops`、`dryRun` 等，点位在 `farms/`、`chests/`、作物表在 `crops/` | 自动收获/补种/存箱/丢多余种子（需要坐标） |
| `trash` | connection | 启用 | `containerTypes`，点位在 `points/` | 通用垃圾箱，供 treeFarm、farm、inventoryCleanup 存放多余物品 |
| `inventoryCleanup` | connection | **关闭** | `intervalMs`、`alwaysKeep`、`keepTools`、`dryRun` | 背包白名单清理：非白名单物品定期存入 trash 点位 |
| `healthAlert` | connection | 启用 | `threshold` | 低血量告警（日志 + 邮件） |
| `chatLog` | connection | 启用 | — | 聊天/系统消息记录 |
| `autoReconnect` | session | 启用 | —（退避参数在 `reconnect.*`） | 自动重连策略 |

> 邮件告警是独立于功能模块的通知通道，配置在 `alert/` 目录，不受功能模块开关影响；默认关闭，需要填写 SMTP 后手动开启。

查看当前配置下的模块状态：

```bash
node index.js --list-features
node index.js --check          # 校验配置 + 列出模块，不连接
```

### 新增一个功能模块

1. 在 `lib/features/` 新建文件，导出以下字段：

```js
module.exports = {
  name: 'myFeature',            // 模块名，也是配置目录里的文件夹名
  scope: 'connection',          // 或 'session'
  description: '一句话说明',
  defaults: { enabled: true },  // 自动并入默认配置
  validate (featureConfig) { return [] },   // 只在该模块启用时调用
  create ({ bot, logger, config, featureConfig, control, movement, tasks, services, alerts, whitelist }) {
    return { start () {}, stop () {} }
  }
}
```

2. 在 `lib/features/index.js` 的 `FEATURES` 数组里注册。
3. 如需配置模板，在 `config.example/<模块名>/` 下放 `config.toml`（点位多的模块再声明 `collections` 并把点位拆成每个点位一个文件）。
4. 跑 `node index.js --check` 与 `npm test`。

配置默认值、参数校验、启停逻辑都由注册表自动汇总，不需要改 `lib/config.js` 或主循环；模块目录、点位目录也自动按注册表生成。

## 目录结构

```
config.example/      配置模板目录（不含账号密码，可安全提交；整体复制到 data/config 使用）
index.js             入口：参数解析 → 配置加载 → 自检 / 启动主循环
lib/
  app.js             主循环：认证 → 连接 → 结果分类 → 重连决策（只做编排）
  config.js          配置目录解析、分文件加载、默认值合并与校验
  cli.js             参数解析、--help / --check / --list-features
  connection.js      单次连接生命周期 + 功能模块的创建/驱动/销毁
  console.js         交互式终端：日志 + 固定输入行、历史、Tab 补全
  console-commands.js 控制台命令（status / say / reconnect / exit 等）
  kick.js            踢出原因分类
  lock.js            单实例锁
  logger.js          带时间戳和轮转的文件日志（含最近日志环形缓冲 + 告警钩子）
  task-lock.js       连接级任务互斥锁（autoEat / 生产任务共用）
  task-queue.js      连接级任务队列（周期任务串行执行、进食等紧急任务插队）
  movement/index.js  基础移动服务（pathfinder + 物理 + 安全 Movements）
  courier/route.js   运输路线解析/校验/航点细分（纯函数，走测工具与 courier 模块共用）
  alerts/
    index.js         邮件告警中心（模板、去重、限流、队列、重试）
    email.js         SMTP 发送（nodemailer，支持 465 隐式 TLS / 587 STARTTLS）
    offline-monitor.js 离线/恢复判断（含频繁掉线累计）
  auth/
    index.js         登录方式注册表（按 auth.mode 选择 provider）
    yggdrasil.js     外置登录（validate / refresh / authenticate + 令牌缓存）
    offline.js       离线账户（用户名 → 离线 session，不请求认证服）
    microsoft.js     微软正版登录（设备码授权 + 本地令牌缓存）
    errors.js        AuthError / 令牌脱敏
  features/
    index.js         功能模块注册表（默认值、校验、启停汇总）
    task-queue.js    任务队列模块（把队列挂到连接共享服务上）
    auto-eat.js      自动进食
    auto-reconnect.js 自动重连策略（含退避计算）
    movement-guard.js 移动包兼容修复
    idle-watchdog.js 连接假死检测
    death-respawn.js 死亡自动重生
    tree-farm.js     自动砍树/补种/存箱（treeFarm）
    farm.js          自动收获/补种/存箱/丢多余种子（farm）
    health-alert.js  低血量告警
    chat-log.js      聊天/系统消息记录
  protocol/movement.js  tick_end 补发 / 移动包屏蔽
  util/                异步工具、格式化工具
test/                单元测试（模块开关、配置校验、进食、移动/任务锁/任务队列、砍树逻辑、种植逻辑与全周期、告警、控制台）
tools/status-ping.js 查询服务器版本 / 在线人数（不登录）
tools/eat-live-test.js 真实进食自检
tools/movement-live-test.js 真实移动自检（走 4 格，验证 pathfinder/移动包）
tools/courier-live-test.js  物资运输走测（v0）：长距离航点行走 + 开箱取放
tools/courier-route.example.toml  走测路线模板（复制到 data/courier-route.toml 再改坐标）
run.sh / start.sh / stop.sh  前台 / 后台启停脚本

data/                运行时数据目录（整个目录被 gitignore，不提交）
  config/            实际使用的配置目录（TOML，含账号密码；整体被 gitignore）
    config.toml      基础参数（server / auth / reconnect / log）
    alert/           邮件告警（config.toml + email.toml）
    <模块名>/config.toml      模块开关与参数
    <模块名>/<点位目录>/*.toml 每个文件一个点位
  session.json       令牌缓存（外置登录自动生成，0600 权限）
  msa-cache/         微软登录令牌缓存（自动生成，目录 0700 / 文件 0600）
  instance.lock      单实例锁（自动生成）
  console_history    交互控制台命令历史（自动生成，0600 权限）
  bot.pid            后台进程 pid（start.sh 写入）
  logs/afk.log       运行日志（自动轮转，最多 5 份）
  logs/console.log   后台模式的控制台输出
```

`data/` 里全是运行时数据，**不在 Git 里记录**：仓库只跟踪不含凭据的 `config.example/` 模板目录。

## 快速开始

```bash
cd /home/ws01/source/ws01.ltd/mc-bot

mkdir -p data && cp -r config.example data/config   # 首次：填写账号/密码（已有 data/config 可跳过）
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
| `alert status` / `alert test` | 查看邮件告警状态 / 发送测试邮件（别名 `mail` / `email`） |
| `features` | 查看功能模块开关 |
| `debug [on\|off]` | 查看或切换调试日志 |
| `clear` | 清屏（保留历史命令） |
| `version` | 显示程序、客户端协议和 Node 版本 |
| `exit` / `quit` | 断开连接并退出程序 |

设置 `NO_COLOR=1` 可以关闭控制台颜色。控制台只负责显示和命令输入，登录、连接、自动重连仍由原来的主循环处理。

## 配置说明（data/config/）

配置是一个**目录**，不是单个大文件：基础参数在 `data/config/config.toml`，每个功能模块在 `data/config/<模块名>/` 下有自己独立的文件夹；支持任意多点位的模块再把点位拆成“每个点位一个文件”，文件名就是标签，增删点位就是增删文件。

配置格式为 **TOML**（支持 `#` 中文注释）。默认读取 `data/config/`（可用 `--config=目录` 覆盖其他位置），首次从 `config.example/` 整体复制。带完整注释的字段说明见模板本身。

```
data/config/
  config.toml                  # 基础：server / auth / reconnect / log
  alert/
    config.toml                # 告警策略
    email.toml                 # SMTP 账号
  taskQueue/config.toml        # 任务队列：是否允许同名任务重复入队
  autoEat/
    config.toml                # 模块开关 + 参数
    food-points/               # 食物点位：每个 .toml 一个点位
      1号食物箱.toml
  treeFarm/
    config.toml
    trees/                     # 树点
    chests/                    # 原木容器
    sapling-points/            # 树苗补给容器
  farm/
    config.toml
    crops/                     # 作物表（有文件就整体替换默认五种）
    farms/                     # 农田
    chests/                    # 收获容器
  trash/
    config.toml
    points/                    # 垃圾箱点位
  inventoryCleanup/config.toml
  healthAlert/config.toml
  chatLog/config.toml
  autoReconnect/config.toml
  ...                          # 其余模块同理
```

规则：

- `config.toml` 只放基础参数；`[features.*]` / `[alert]` 已不再支持（写了会告警并忽略）。
- 模块目录可以不存在，缺失时全部使用模块默认值；`<模块>/config.toml` 只放 `enabled` 和参数，**点位不能写在这里**（会直接报错并提示该放到哪个目录）。
- 只往点位目录放了文件、却没写 `<模块>/config.toml` 时，模块会保持默认值（`farm` / `treeFarm` 默认关闭），`--check` 会给出告警提示。
- 点位目录里每个 `*.toml` 就是一个点位，文件名（去掉 `.toml`）自动成为标签（`farm` 的农田名、`treeFarm` 的树点标签）；`*.toml.example` 不会被加载。
- 校验报错会直接指出文件，例如 `farm/farms/西边小麦田.toml 的 from.x 必须是 ...`，不会再让你去大文件里数数组下标。

### config.toml：server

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

### 模块配置：<模块名>/config.toml

每个模块在自己的目录里配置，`enabled` 是总开关，其余字段是该模块参数；不创建模块目录时全部使用默认值。

```toml
# autoEat/config.toml
enabled = true
eatThreshold = 16
checkIntervalMs = 30000
eatTimeoutMs = 12000
minFoodCount = 10          # 背包食物不足时去食物点位补货；0=关闭
restockFoodCount = 64
```

支持任意多点位的模块（`autoEat` / `trash` / `treeFarm` / `farm`）把点位拆成每个点位一个文件：

```toml
# autoEat/food-points/1号食物箱.toml
x = 110
y = 64
z = 100
# stand = { x = 109, y = 64, z = 100 }  # 可选：容器在高处时的站位
```

其余简单模块同理，例如：

```toml
# movementGuard/config.toml
enabled = true
mode = "auto"              # auto / tick-end / block

# idleWatchdog/config.toml
enabled = true
intervalMs = 10000

# deathRespawn/config.toml
enabled = true
delayMs = 1500

# healthAlert/config.toml
enabled = true
threshold = 10

# chatLog/config.toml
enabled = true

# autoReconnect/config.toml
enabled = true
```

| 字段 | 说明 | 默认 |
| --- | --- | --- |
| `autoEat.eatThreshold` | 饱食度低于等于该值时进食（1-20） | `16` |
| `autoEat.checkIntervalMs` | 饱食度检测间隔 | `30000`（30 秒） |
| `autoEat.eatTimeoutMs` | 单次进食等待服务器确认的超时 | `12000` |
| `autoEat.foodPriority` | 可选：自定义食物优先顺序 | 内置列表（熟肉 > 面包 > 苹果…） |
| `autoEat.foodDenylist` | 可选：禁止自动食用的物品 | 内置黑名单，见下 |
| `autoEat.minFoodCount` | 背包安全食物总数低于该值时去食物点位补货；`0` 关闭 | `0` |
| `autoEat.restockFoodCount` | 补货目标数量（取到该数量或食物点拿空） | `64` |
| `autoEat/food-points/*.toml` | 食物点位（箱子/木桶/漏斗），一个文件一个；支持 `stand` 站位 | 空 |
| `movementGuard.mode` | `auto` / `tick-end` / `block` | `auto` |
| `idleWatchdog.intervalMs` | 假死检测间隔 | `10000` |
| `deathRespawn.delayMs` | 死亡后等待多久重生 | `1500` |
| `healthAlert.threshold` | 生命值低于等于该值时告警 | `10` |

**永远不会自动食用**：金苹果、附魔金苹果（珍贵且饱食度满也能吃，容易被白白消耗）、紫颂果（会把角色随机传送，可能被传离基地或传到危险位置）、河豚/蜘蛛眼/毒土豆/腐肉/可疑的炖菜/不祥之瓶（负面效果）。

### taskQueue（任务队列，默认启用）

`treeFarm` / `farm` 可以**同时启用**：它们不再“到点各自直接跑一轮”，而是把周期任务丢进同一个连接级任务队列，由队列**依次执行**。所以砍树和种植不会交叉进行（以前虽然靠任务锁互斥关键动作，两轮周期仍会交错），日志里也能清楚看到当前轮到谁。

```toml
# taskQueue/config.toml
enabled = true
allowDuplicate = false   # false=队列里已有同名任务时不再入队（默认）；true=每个周期都入队
```

工作方式：

- **周期只负责入队**：`treeFarm` / `farm` 各自按 `intervalMs` 把任务放进队列（上一轮结束后才开始计下一轮，不会自己重叠）。想让两者错开就改各自的间隔：例如砍树 `intervalMs = 300000`（5 分钟）、种植 `intervalMs = 480000`（8 分钟）。
- **队列串行执行**：同一时刻只跑一个任务，先入队先执行。所以“砍树 5 分钟到了、种植也正好到点”时，种植只会排在砍树后面等，等砍树这一轮结束才轮到自己。
- **去重**：默认 `allowDuplicate = false`，队列里已经有同名任务（含正在执行）时，这次入队直接忽略——即使某一轮跑得比周期还慢，也不会越堆越多；改成 `true` 则每个周期都会增加一个待执行任务（适合“每个周期都必须跑一次”的场景，注意周期小于实际耗时时队列会持续变长）。
- **插队（进食）**：`autoEat` 的进食任务优先级最高。饱食度低于阈值时它直接入队并请求插队：正在执行的砍树/种植会在**下一个安全点**停下（当前挖掘/开箱动作会做完，寻路会被立即中止），队列先执行进食，吃完再把被中断的任务放回队首继续。暂停/继续都会写日志。
- **让出是协作式的**：队列不会强行打断正在 await 的操作，而是给任务打 `preempted` 标记并调用它的 `interrupt()`；任务在循环里检查标记后尽快返回。因此最坏要等当前这一小段动作（例如一棵树/一次开箱）结束，通常只有几秒；超过 10 秒还没让出会打 warn 提示排查。
- **关闭队列**：`enabled = false` 时各模块退回“自己定时跑一轮”的行为，仍靠任务锁互斥关键动作，但两轮周期会交错执行。
- 不经过队列的模块（`inventoryCleanup` / `trash` 等）继续用任务锁与队列里的任务互斥。
- 上面的 5 分钟 / 8 分钟只是示例；默认值仍是 `intervalMs = 300000`，实际间隔按需要改，队列不关心具体数字。

**新模块如何接入**：任何连接级模块都可以复用这个队列（不用改队列代码）。`taskQueue` 在模块创建顺序里排得比较靠前，后创建的模块直接取 `control.services.queue` 即可：

```js
// 在模块 create() 里（queue 不存在 = taskQueue 被关闭，退回自己执行）
const queue = control && control.services ? control.services.queue : null
if (queue) {
  queue.register('myTask', {
    label: '我的任务',
    priority: 10,                 // 0=后台、10=生产、100=紧急（可插队）
    allowDuplicate: false,        // 可选：单个任务覆盖队列的全局去重策略
    run: (job) => runOnce(job),   // job.preempted / job.stopped 为 true 时要在安全点返回
    interrupt: () => movement.stop() // 可选：被插队时立即中止寻路
  })
}

// 周期到点：只入队，不直接执行
setInterval(() => {
  if (queue) queue.enqueue('myTask', { reason: '每 N 分钟' })
  else runOnce(null)
}, intervalMs)
```

关键约定：`run(job)` 里要在关键循环检查 `job.preempted`（让出）和 `job.stopped`（连接结束）；被插队让出后**不要**自己安排下一次执行——队列会把被中断的任务放回队首，插队任务结束后自动重跑。任务内部的关键动作仍要自己拿 `control.tasks`，因为不走队列的模块也在用同一把锁。

> 队列模式下 `autoEat` 进食**不再因为“角色被占用”跳过**：它会让生产任务让出后立刻进食。只有背包里完全没有安全食物时才会退避 10 分钟，避免每 30 秒反复打断生产任务。

### treeFarm（默认关闭）

自动砍树模块需要配置坐标，默认不启用。**树点填“泥土那一格”**（不是树苗/原木那一格），箱子填方块坐标；一个树点对应一个 1x1 树干。点位都在 `treeFarm/` 下按目录分文件，完整注释见 `config.example/treeFarm/`。

```toml
# treeFarm/config.toml
enabled = true
intervalMs = 300000
treeTypes = ["oak", "birch", "spruce"]
useTool = "never"          # never=空手；auto=优先用耐久足够的斧子
keepSaplings = 4
maxSaplings = 16
requireLeaves = true
dryRun = false
```

```toml
# treeFarm/trees/东边第一棵.toml   ← 泥土那一格；文件名就是标签
x = 100
y = 64
z = 100
# sapling = "oak_sapling"       # 可选；显式指定后不会换成其他树种
# stand = { x = 101, y = 66, z = 100 }  # 可选：高台/阶梯上的站位，用于砍高树
```

```toml
# treeFarm/chests/1号箱.toml
x = 110
y = 64
z = 100
# stand = { x = 109, y = 64, z = 100 }  # 可选：容器在高处时，先走到这个站位再开
```

```toml
# treeFarm/sapling-points/树苗箱.toml
x = 111
y = 64
z = 100
# stand = { x = 110, y = 64, z = 100 }  # 可选：树苗容器在高处时的站位
```

| 字段 | 说明 | 默认 |
| --- | --- | --- |
| `trees/` / `chests/` | 树点（泥土格）和容器坐标（箱子/木桶/漏斗），每个文件一个，可任意多 | 空，启用时必须配置 |
| `intervalMs` | 每轮间隔（接入任务队列后即入队间隔），上一轮结束后再计时，不会重叠 | `300000` |
| `maxCycleMs` | 单轮最长执行时间，超时留给下一轮 | `600000` |
| `treeTypes` | 目标树种：oak/birch/spruce/jungle/acacia/cherry/pale_oak | `oak, birch, spruce` |
| `useTool` | `never` 空手；`auto` 使用剩余耐久 > `minToolDurability` 的斧子 | `never` |
| `keepSaplings` | 至少保留的树苗数；低于该值会去 `sapling-points/` 补货，小于树点数量时自动抬高到树点数量 | `0` |
| `maxSaplings` | 背包树苗上限；补货目标数量；`0` = 不限制 | `0` |
| `sapling-points/` | 树苗补给容器（箱子/木桶/漏斗），每个文件一个；支持 `stand` | 空 |
| `requireLeaves` | 必须附近有树叶才认作树，降低误砍建筑风险 | `true` |
| `maxLogsPerTree` / `maxTreeHeight` | 单棵树原木数、高度上限 | `64` / `24` |
| `structureGuardRadius` | 树点旁几格内出现其他目标树种原木时保守跳过；`0` 关闭 | `1` |
| `structureGuardIgnoreTrees` | `true` 时把旁边“自带树叶”的原木当作小树忽略（树场里掉落的树苗长成小树时不再长期跳过） | `false` |
| `stepBlock` | 7 格高树自动垫 1 格用的方块（dirt/cobblestone/木板/原木）；`false` 关闭 | `dirt` |
| `maxTreesPerCycle` | 每轮最多处理几棵树；`0` = 不限制 | `0` |
| `collectDrops` / `dropRadius` / `dropWaitMs` | 是否捡原木/树苗；全部砍完后等待多久再**扫描一次**地面掉落（只扫一遍） | `true` / `8` / `4000` |
| `chestTypes` | 允许打开的容器：chest/trapped_chest/barrel/hopper | 全部 |
| `dryRun` | 只扫描并打印计划，不移动/不破坏/不存放；**首次配置强烈建议先开** | `false` |
| `pathTimeoutMs` / `actionTimeoutMs` | 单次寻路 / 挖掘/放置/开箱超时 | `30000` / `15000` |

行为说明：

- 每轮按点闭环：有树就砍 → 等/捡附近的原木和树苗 → 补种；全部点处理完再存原木。这样砍完马上能用的树苗不会漏种。
- 每轮都会全量扫描所有点；所以“开始时没树苗、砍完才捡到”会在同一轮或下一轮自动补种。
- 只支持 1x1 树干；深色橡木/红树需要 2x2 布局，v1 会跳过并告警。
- 砍树前先判断能否从地面直接砍完。不能时**保留最下面一节原木作为垫脚**，先砍上面够得到的，再跳到底部原木上继续砍；还不够时用背包里的 `stepBlock`（优先泥土/圆石/木板，没有就用原木就地取材）垫高。
- 上方全部砍完后，会依次拆掉临时垫脚方块和底部保留的原木，回到地面，不留下垫脚木。
- **垫高有护栏**：只有贴着目标树干（水平 ≤ `STEP_MAX_HORIZONTAL`=3 格）时才允许垫高，单次最多垫 `STEP_MAX_CLIMB`=4 格；垫了仍然够不到就原路拆回落地，不会把方块垫光、把角色留在高塔上（2026-11-15 事故：离目标 7 格原地向上垫了 17 格，够不到任何树也下不来）。
- **卡住自救**：一轮里连续 `STUCK_TIMEOUT_LIMIT`=3 次寻路超时就判定角色被卡住，先拆掉自己垫的方块落地、必要时从树冠清理树叶下来，并跳过本轮剩余点位，不再让每个点都白等 30 秒 `pathTimeoutMs`；日志会打一条明确的 `连续 N 次寻路超时，角色可能被卡住` 告警。
- 补种/放置前会再确认一次可及范围（`unreachable-after-move`），避免寻路“假成功”后干等 5 秒 `blockUpdate` 超时。
- **建筑安全**：只沿树点正上方的垂直树干取原木，不再向四周 BFS；树点旁边紧贴的原木建筑会被 `structureGuardRadius`（默认 1 格）识别并保守跳过，不会连带着砍掉。`structureGuardRadius=0` 可关闭该保护，不建议；树场里经常有掉落树苗长成的小树，可设 `structureGuardIgnoreTrees=true` 只忽略“带树叶的原木”，既保住建筑又能把小树点继续跑起来。
- 高处原木优先尝试点位配置的 `stand` 高台；没配置时尝试寻路靠近。仍然够不到的会标记为未完成，不为了一个点卡死整轮。
- 如果树干底部已砍空、上方还有悬空原木（够不到或被 `maxLogsPerTree` 截断），下一轮/同一轮会尝试回收；回收失败只冷却 2 分钟，不会直接锁 30 分钟。
- 如果机器人为了靠近原木走到树叶上，移动失败时会尝试向下清理脚底树叶回到地面，然后重试寻路/存箱。
- 已确认是树的点位，树叶消失但仍有竖直原木时按“残树”继续砍/回收，不会锁 30 分钟；`no-leaves` 且没有原木的点冷却 2 分钟，其他不可达/布局不支持的点冷却 5 分钟。
- 双箱会自动去重；优先最近且还有空间的箱子；所有箱子满时告警，原木留在背包，下一轮再试。
- 背包树苗低于 `keepSaplings` 且还有树要砍/点要补时，会先去 `sapling-points/` 取树苗（取到 `maxSaplings` 或 `keepSaplings`）；树苗点位也空时，本轮不再砍伐，避免把树砍空。
- 多余树苗不会直接 `toss` 到脚下（会被立刻捡回来）：每轮结束时先把超过 `maxSaplings` 的部分存回 `sapling-points/`；如果树苗箱也满了，再存进 `trash/points/` 通用垃圾箱；都满时告警，避免占满背包导致木头吸不进去。
- 任务调度：接入任务队列（`taskQueue` 默认启用）后，每个周期到点只入队，和 `farm` 串行执行、不会交叉；队列未启用时退回“自己定时跑一轮”。
- 任务锁：挖掘、放置、开箱期间会持有 `control.tasks`，避免 `inventoryCleanup` / `trash` 这类不走队列的模块在关键动作中途占用角色（关掉箱子窗口或打断挖掘）。存箱时锁只覆盖“开箱 → 存入 → 关箱”，走到容器站位的寻路阶段不持锁（否则 `inventoryCleanup` 走去几十格外的垃圾箱时会把锁占满 15~30 秒，导致本轮存箱失败）。
- 存箱容错：多个容器共用同一个 `stand` 时，走到站位失败后不会对同站位的下一个容器再等一次超时；已经在服务端交互距离内则不再寻路；寻路超时会等 1.2 秒重试一次（这类超时大多是瞬时卡住）。错误日志会写明失败原因（前往容器超时 / 角色被占用 / 打开失败 / 容器已满），只有真的满箱才提示清理容器。

### farm（自动收获 / 补种 / 存箱，默认关闭）

种植模块同样需要坐标，默认不启用。**一块农田 = 一个长方体区域**，机器人只处理区域内的作物。区域框的是**作物所在的那一层**，不是耕地那一层：耕地在 `y=63`、作物长在 `y=64`，就填 `y = 64`。

```toml
# farm/config.toml
enabled = true
intervalMs = 300000
keepSeedStacks = 1           # 每种种子至少留一组（64 个），超出部分按下面规则存箱/丢弃
fillEmpty = true
avoidCrops = true
dryRun = false
```

```toml
# farm/farms/西边小麦田.toml   ← 文件名就是日志里的田名
crop = "wheat"               # 可选：空地用它补种；不填则空地保持原样
from = { x = 100, y = 64, z = 100 }
to = { x = 108, y = 64, z = 108 }
```

```toml
# farm/chests/收获箱.toml
x = 110
y = 64
z = 100
# stand = { x = 109, y = 64, z = 100 }  # 可选：容器在高处时，先走到这个站位再开
```

```toml
# farm/crops/tomato.toml
# 作物表：crops/ 为空时用默认的原版五种（小麦/胡萝卜/马铃薯/甜菜根/地狱疣）。
# 一旦 crops/ 里出现 .toml 就会整体替换默认表，所以增删作物时要把想保留的也各写一个文件。
block = "tomato_crop"        # 田里的作物方块
seed = "tomato_seeds"        # 补种用的物品
products = ["tomato"]        # 收获物（存箱）
matureAge = 5                # 成熟所需的 age 值
soil = "farmland"            # 必须长在什么方块上
# ageProperty = "age"        # 可选：成熟度方块属性名（默认 "age"）
```

| 字段 | 说明 | 默认 |
| --- | --- | --- |
| `farms/` | 农田区域，每个文件一块；`from`/`to` 是作物层的两个对角（顺序无所谓），可选 `crop`（必须是 `crops/` 里的作物名，文件名即田名） | 空，启用时必须配置 |
| `chests/` | 收获物存放容器（箱子/木桶/漏斗），每个文件一个；支持 `stand` | 空，启用时必须配置 |
| `crops/` | 作物表，决定收获/补种哪些作物。每个文件一种，文件名即 `name`；目录为空时用默认原版五种（小麦/胡萝卜/马铃薯/甜菜根/地狱疣） | 五种原版作物 |
| `keepSeedStacks` | 每种种子在背包里至少留几组（1 组 = 64 个）；`0` = 不留 | `1` |
| `fillEmpty` | 是否给空地补种（用该农田的 `crop`） | `true` |
| `avoidCrops` | 寻路把作物方块当障碍，避免经过时撞碎作物（耕地是“脚下格”，pathfinder 不看 `blocksToAvoid`，靠田埂走道解决） | `true` |
| `intervalMs` | 每轮间隔（接入任务队列后即入队间隔），上一轮结束后再计时，不会重叠 | `300000` |
| `maxCycleMs` | 单轮最长执行时间，超时留给下一轮 | `600000` |
| `maxPlotsPerCycle` | 每轮最多收获几格；`0` = 不限制 | `0` |
| `collectDrops` / `dropRadius` / `dropWaitMs` | 是否捡掉落物；收完后等多久再**扫描一次**地面掉落（只扫一遍）。`dropWaitMs=0` = 不等待、立即扫一次 | `true` / `4` / `1500` |
| `chestTypes` | 允许打开的容器：chest/trapped_chest/barrel/hopper | 全部 |
| `dryRun` | 只扫描并打印计划，不移动/不破坏/不存放；**首次配置强烈建议先开** | `false` |
| `pathTimeoutMs` / `actionTimeoutMs` | 单次寻路 / 收获/放置/开箱超时 | `30000` / `15000` |

行为说明：

- 每轮流程：先扫描所有农田，然后**逐块田闭环**处理——收这块田的成熟作物 → 等/捡这块田的掉落 → 立刻补种这块田（先补刚收的，再补原有空地）→ 再处理下一块田；全部田处理完才存箱/丢多余种子。所以最早收的格子只等“本块田”的收/捡/补（实测空窗中位约 15s），而不是等所有田都收完；掉落物暴露在田里的时间也更短。和 `treeFarm` 一样是“按田闭环、全量扫描”，所以“开始没种子、收完才捡到种子”会在同一轮或下一轮自动补上。
- **补种失败会立即重试一次**：第一次放置被服务端拒绝（回复丢失 / 被保护插件挡）、放置位临时被占、站位被挡这类瞬时问题，会重新靠近后再放一次；仍失败才留给下一轮。周期日志里会显示 `补种重试 N（成功 M）`；而“没种子 / 土壤不对 / 够不到（已进冷却）”这类重试也没用的原因不会重试。
- **容器将满提前告警**：存箱/丢种子时如果打开容器后剩余空格 ≤2，会打一条 warn（同一容器 10 分钟内最多一条），提示尽快增加容器或接漏斗自动取走，避免等完全装满后才报 error、物品堆在背包里。
- **补种用的种子通常来自本轮收获**：作物收获会掉对应种子（小麦/甜菜根掉 0~3 个，胡萝卜/马铃薯/地狱疣本身就是种子）。所以出发去收获时身上可以没有该作物的种子；背包里留一组种子的规则就是为了兜住“这次没掉够”的偶发情况。
- 成熟判断按方块成熟度属性：默认读 `age`（小麦/胡萝卜/马铃薯 `age=7`，甜菜根/地狱疣 `age=3`），作物表里可以用 `ageProperty` 改成模组用的属性名（例如 `growth`）。
- 作物表完全由配置驱动：`block`/`seed`/`products`/`matureAge`/`soil` 都能改，所以加一个同机制的模组作物只需要加一项配置，删掉某项就不再收获/补种它。
- 作物表只支持**“种在下方方块顶面”**的作物（小麦/胡萝卜/马铃薯/甜菜根/地狱疣这类竖直生长的）；可可这类种在树干侧面、或需要指定放置面的作物不支持（会一直报 `soil-mismatch`）。
- 默认作物表只放**原版里“收获后能拿回种子、需要补种”的五种**（小麦/胡萝卜/马铃薯/甜菜根/地狱疣）。西瓜/南瓜是“茎保留、只摘果实”，火把花/瓶子草收获后不返还种子，机制不同，默认没有加入；如果你的服务器/模组让它们也符合“收获→补种”，按上面的格式加一项即可（收获不返还种子的作物要靠背包里留的那一组种子撑着，用完需要手动补充）。
- **空地补种后置**：扫描到的空地先记下来，等本轮其他位置都收完（背包里已经有种子）再补种，避免一开始没种子就空跑。补种用的作物类型取该农田的 `crop`：
  - 田里种的就是 `crop` → 用 `crop` 补种；
  - 田里这次一格作物都没看到、但**上一次看到的是别的作物** → 也不改种（比如整块胡萝卜田被收空后，不会下一轮按 `wheat` 整片改种）；
  - 田里从来没有见过作物、区块也加载全了、没有别的方块占着 → 按 `crop` 补种（新开垦的田）；
  - 田里其他位置种的是**别的作物**，和 `crop` 不一致 → 不擅自改种，保持空地原样并推送一条告警（`logger.error`，配置 `alert/` 后会发邮件），日志里会写明田里实际种的是什么；
  - 田里看不到作物表里的作物，但有**被其他方块占着的格子**（石头/火把/没配置的作物等；水沟不算）→ 同样不补种，告警里会列出占用方块名和坐标，方便判断是装饰物还是 y 填错层；
  - 本轮区块没加载全、又没看到作物 → 不补种（没看到不等于真的空），告警提示等下一轮；
  - 没配 `crop` → 空地不补种，只在日志里提示。
- **种子保留与分流（每种种子留一组）**：
  - 每种种子在背包里固定留 `keepSeedStacks` 组（默认 1 组 = 64 个），不管田里此刻种没种这种作物；这样偶发一次没捡到种子也不会空出地块；
  - 种子≠收获物（小麦、甜菜根等）：超出一组的种子丢进 `trash/points/` 的垃圾箱（不会 `toss` 到脚下，免得立刻被捡回来）。**没配垃圾箱时会改存收获箱并告警**——否则这些种子既不会被丢、又被白名单保护着不被背包清理清掉，最终会占满背包让模块停摆；
  - 本轮因为超时/够不到/等锁而没补上的格子，会按格数多留一些种子（最多再多一组），避免下一轮要用的种子被提前倒掉；
  - 种子=收获物（胡萝卜、马铃薯、地狱疣等）：超出一组的数量作为收获物存进 `chests`；
  - 马铃薯额外掉的有毒马铃薯算收获物，全部存箱；
  - 作物表里没有的物品（例如没配置的 `pumpkin_seeds`）既不存也不丢，交给背包清理/人工处理。
- **不踩作物**：MC 里实体穿过作物方块会把它直接撞碎（而且不掉落），落到耕地上还会把耕地踩成泥土（模块自己不会翻地，踩坏就永久种不了）。所以 `avoidCrops=true` 时：
  - 作物方块会加进 pathfinder 的 `blocksToAvoid`。作物占的是“脚所在的那一格”，pathfinder 会把它当障碍绕开；
  - 站位候选一律排除“脚下是耕地/灵魂沙”的格子，机器人只会停在田埂/走道上，也不会站在要补种/收获的格子上。
  - 注意：耕地是“脚下面那一格”，pathfinder 只判断它是否实心、不看 `blocksToAvoid`，**所以寻路途中仍可能经过没有作物的空地，或者从高处落到耕地上**（后者会把耕地踩坏）。因此农田要走道，并且尽量让走道与田面齐平、不要有明显落差。
  - **水渠/水沟**：田里 1 格深的水沟很容易变成陷阱——为了抄近路走进去后，两侧是作物/耕地，在水里爬不出来（实测踩进去后连续寻路超时、整轮停摆，还可能把耕地踩成泥土）。所以作业期间会临时把 pathfinder 的液体代价调高（`liquidCost`，默认 1 → 200），让它宁可绕走道也不进水；万一还是掉进去/站进田里，本轮结束或下一轮开始时会自动尝试走回最近的安全走道（先允许走水路，再用跳跃兜底），成功后在日志里打 `已从农田/水中脱困`。
  - **代价是长满作物的田中间进不去**，需要按下面的布局建议留出可站立的走道；够不到的格子会跳过，并在本轮日志里汇总告警（`够不到 N 格`）。
- 找站位时只在“脚下是实心方块、脚和头都是空气、并且站在这里眼睛够得到目标”的格子里选，所以不会建议站在作物格上；补种时如果机器人正好站在作物格里，会先让开再放种子。
- 空手收获：手持工具时先收回背包，避免拿斧子/剑拆作物白掉耐久。
- 补种/收获前都会再判一次可及范围，避免寻路“假成功”后干等 5 秒 `blockUpdate` 超时。
- 卡住保护：一轮里连续 3 次寻路超时就判定角色被卡住，跳过本轮剩余格子（不再每格白等 30 秒），日志会打一条告警。
- **`collectDrops` 建议保持 `true`**：补种用的种子来自“收获后捡到的掉落物”。如果把它关掉，多数掉落物不会被自动吸到，补种会稳定进入“没有种子”的 `error` 告警。`dropWaitMs=0` 只是“不等待、立即扫一次”，不会关闭捡掉落。
- **诊断信息**：
  - 区域里一格作物格都认不出来、或作物读不出成熟度时，分别有 `error` 告警；后者会提示检查 `crops[].ageProperty`（模组换了属性名时最容易踩）；
  - 服务端没确认收获/补种（领地保护、反作弊、严重卡顿）会给该格 2 分钟冷却，不会每轮为同一格等满超时；
  - 背包空位不足 2 格时提前停止本轮收获（继续收只会让掉落物吸不进来），本轮结束前会先存箱；
  - 收获/补种/开箱/捡掉落都会检查“本轮是否已中止”（死亡、超时、连接结束），中止的周期日志会标 `[中止]` 而不是“完成”。
- **注意 `autoEat` 会吃胡萝卜/马铃薯**：它们是 edible 食物，饥饿时可能被自动吃掉，导致“补种时种子不够”。用种植模块时建议在 `autoEat/config.toml` 里加 `foodDenylist = ["carrot", "potato"]`，或者保证背包里有更好的食物。
- 补种失败且背包没有对应种子时按 `error` 记录（默认会触发邮件告警），提示收获物/掉落物可能没捡到；有种子但聊天/服务器没确认时只记 `warn`。
- 存箱复用 `trash` 的容器工具：就近优先、容器满时物品留在背包并在下一轮重试，锁只覆盖“开箱 → 存入 → 关箱”。
- 任务调度：接入任务队列（`taskQueue` 默认启用）后，每个周期到点只入队，和 `treeFarm` 串行执行、不会交叉；队列未启用时退回“自己定时跑一轮”。
- 任务锁：收获/放置/开箱期间持有 `control.tasks`，不会出现“进食切手持物打断收获”或“开箱时被自动进食关窗口”（队列模式下进食会等本轮让出后再执行）。
- 需要人工提前开垦和种植：模块不做翻地、放水、施肥，也不会去别的箱子取种子。

**农田布局建议**：因为机器人不能踩作物，田里要有能站人、能走通的走道，例如：

```
作物 作物 走道 作物 作物
作物 作物 走道 作物 作物
作物 作物 走道 作物 作物
```

走道可以是任意可站立的方块（路径方块/泥土/木板等，只要不是耕地），机器人站在走道上收获两侧 4 格内的作物。**注意不要紧贴仙人掌/岩浆块/营火**：这些方块上面也会被判定为“能站”，但站上去会持续掉血，模块会尽量排除，但走道本身就别放在它们旁边。9x9 的整片田中间 3x3 会够不到，会被跳过；如果确实想收中间，把田拆成多条 2~3 格宽的窄垄，中间留水沟/走道即可。

### trash（通用垃圾箱）

所有模块都可以复用的垃圾箱点位。`treeFarm` 的树苗箱满了以后，会把多余树苗存到这里；`farm` 的小麦种子/甜菜种子超过补种数量后也会丢到这里；`inventoryCleanup` 会把背包里非白名单的物品存到这里。

```toml
# trash/config.toml
enabled = true
containerTypes = ["chest", "trapped_chest", "barrel", "hopper"]
```

```toml
# trash/points/垃圾箱.toml   ← 一个文件一个点位，文件名就是标签
x = 110
y = 64
z = 100
# stand = { x = 109, y = 64, z = 100 }  # 可选：容器在高处时的站位
```

| 字段 | 说明 | 默认 |
| --- | --- | --- |
| `points/` | 垃圾箱容器点位（箱子/木桶/漏斗），每个文件一个，可任意多；支持 `stand` | 空 |
| `containerTypes` | 允许存放的容器类型 | chest/trapped_chest/barrel/hopper |

### inventoryCleanup（背包白名单清理，默认关闭）

生产模块只清理自己关心的物品，时间一长背包里会积压木棍、泥土之类的杂物，最后连木头都存不进去。`inventoryCleanup` 负责统一兜底：**定期扫描背包，只保留白名单里的物品，其他物品存进 `trash/points/` 的点位**（不会直接丢在地上）。

白名单由**已启用的其他模块**在连接建立时自动注册，模块关闭就不再提供：

| 来源模块 | 加入白名单的物品 |
| --- | --- |
| `autoEat` | 所有可安全食用的食物（`foodDenylist` 里的不会加入） |
| `treeFarm` | `treeTypes` 对应的原木/树苗，以及 `stepBlock` 垫脚方块 |
| `farm` | `crops` 作物表里各作物的种子与收获物 |
| 本模块 | `alwaysKeep` 里手动列出的物品 |

也就是说，`autoEat` 开着，食物就不会被清掉；`treeFarm` 开着，树苗和原木就不会被清掉；`farm` 开着，作物种子和收获物就不会被清掉；新增的生产模块在 `create()` 里调用 `whitelist.register()` 即可接入，不需要改清理模块。

`farm` 的注册范围是**作物表里每一项的 `seed` 和全部 `products`**，不区分能不能吃。这点很重要：`wheat`、`nether_wart`、`beetroot` 这类收获物不是可食用食物，`autoEat` 不会把它们加进白名单，只能靠 `farm` 自己注册，否则会被 `inventoryCleanup` 当垃圾倒掉。改 `crops` 配置时白名单会自动跟着变：删掉一种作物，它的种子/收获物就不再受保护。

```toml
# inventoryCleanup/config.toml
enabled = false
intervalMs = 300000          # 每轮检查间隔（至少 60000）
initialDelayMs = 15000       # 进服后多久开始第一次清理
dryRun = false               # true=只打印会丢弃哪些物品，不移动/不开箱
keepTools = true             # 不丢弃工具/武器/盾/打火石/不死图腾（盔甲/副手始终保留）
alwaysKeep = []              # 额外手动白名单，例如 ["torch", "cobblestone"]
allowEmptyWhitelist = false  # 白名单为空时是否照样清理（false=跳过）
pathTimeoutMs = 30000
actionTimeoutMs = 15000
```

| 字段 | 说明 | 默认 |
| --- | --- | --- |
| `intervalMs` | 检查间隔，最小 60000 | 300000 |
| `initialDelayMs` | 进服后首次清理延迟 | 15000 |
| `dryRun` | 只扫描并打印要丢的物品，不移动/不开箱 | false |
| `keepTools` | 保护镐/斧/锹/锄/剑/鱼竿、剪刀、打火石、刷子、盾、不死图腾 | true |
| `alwaysKeep` | 手动白名单物品名 | 空 |
| `allowEmptyWhitelist` | 白名单为空时是否仍然清理（危险，默认拒绝） | false |
| `pathTimeoutMs` / `actionTimeoutMs` | 寻路 / 开箱存入超时 | 30000 / 15000 |

行为要点：

- 每轮扫描**快捷栏 + 主背包**（mineflayer 的存入接口覆盖范围；穿戴中的盔甲和副手始终保留）。没有非白名单物品时不会移动，只有确实需要丢弃时才去垃圾箱。
- 仓库型任务用 `tryAcquire` 抢任务锁：`treeFarm` / `farm` 正在挖掘/收获/开箱时直接跳过，60 秒后重试，不会排队卡住生产任务。锁只在“开箱 → 存入 → 关箱”期间持有，走去垃圾箱的寻路阶段不持锁；因此垃圾箱离得再远也不会挡住生产任务的存箱窗口。
- 垃圾箱满了或点位不可用时，物品留在背包并在下一轮重试，同时按 10 分钟间隔告警；不会把物品 `toss` 到脚下。
- 白名单为空（例如 `autoEat` / `treeFarm` / `farm` 都关了、`alwaysKeep` 也没配）时默认跳过清理，避免把背包清空；确实想清空时把 `allowEmptyWhitelist` 设为 `true`。
- 任何一个白名单来源读取异常时，本轮直接跳过（名单不完整，继续清理可能把该模块的物品当垃圾丢掉）。
- 第一次启用建议先 `dryRun = true` 跑一轮，确认日志里的“会丢弃”列表符合预期后再关闭演练。

### reconnect / log

| 字段 | 说明 |
| --- | --- |
| `config.toml` 的 `reconnect.*` | 重连退避、超时、看门狗阈值（是否重连由 `autoReconnect/config.toml` 的 `enabled` 控制） |
| `config.toml` 的 `log.dir` / `log.file` | 日志目录与文件名 |
| `config.toml` 的 `log.maxBytes` / `log.maxFiles` | 单文件上限与保留份数（默认 10MB × 5） |

### alert（邮件告警，默认关闭）

长期挂机时没人天天看日志。配置 `alert/` 后，机器人会通过 SMTP 把关键事件发到邮箱；它独立于功能模块开关，默认关闭（`alert/config.toml` 的 `enabled = false`），没填 SMTP 时不会发任何邮件。

**会发邮件的场景**

| 场景 | 级别 | 说明 |
| --- | --- | --- |
| 机器人死亡 | 错误 | 附带死亡坐标、维度、生命/饱食度、在线时长；`deathRespawn` 启用时随后自动重生 |
| 生命值过低 | 警告 | `healthAlert/config.toml` 的 `threshold` 触发；恢复后再次低于阈值会重新提醒 |
| 功能模块异常 | 错误 | 模块启动/停止/`onSpawn` 异常，以及模块内部 `logger.error`（由 `minLevel` 控制） |
| 未捕获异常 | 错误 | `uncaughtException` / `unhandledRejection`；1 分钟内连续 3 次会先尽量发信再退出 |
| 长时间离线 | 错误 | 连续离线，或反复短暂进服但一直没稳定在线，超过 `offlineAlertMs` |
| 恢复在线 | 提示 | 离线告警发出后，重新稳定在线时通知 |
| 进程启动/退出 | 提示 | 可选，`startupNotify` / `shutdownNotify` |
| 定时状态报告 | 提示 | 可选，`heartbeatHours` |

> 死亡告警在连接层处理，即使关闭 `deathRespawn` 模块也仍然会发；低血量告警需要 `healthAlert` 模块开启。

**配置示例**

```toml
# alert/config.toml
enabled = true
minLevel = "error"            # error（推荐）/ warn（会很吵）
dedupeMs = 600000             # 同类告警 10 分钟内只发一封（日志类错误至少 6 小时）
maxPerHour = 12               # 每小时最多 12 封，防止故障刷屏
includeRecentLogs = 40        # 邮件里附最近 40 行日志
offlineAlertMs = 600000       # 连续离线/未稳定 10 分钟告警；0=关闭
offlineRepeatMs = 86400000    # 一直没恢复则每 24 小时再提醒；0=只提醒一次
heartbeatHours = 0            # 24 = 每天一封状态报告
```

```toml
# alert/email.toml
host = "smtp.qq.com"
port = 465
secure = true
requireTLS = true
user = "bot@example.com"
password = "SMTP 授权码"       # 不是邮箱登录密码
to = ["you@example.com"]
```

**常见 SMTP**

| 服务 | host | port | secure | 密码 |
| --- | --- | --- | --- | --- |
| QQ 邮箱 | `smtp.qq.com` | 465 | true | 邮箱设置里生成的“授权码” |
| 163 邮箱 | `smtp.163.com` | 465 | true | 授权码 |
| Gmail | `smtp.gmail.com` | 465 | true | 应用专用密码（需开启两步验证） |
| 企业/自建 | `smtp.example.com` | 587 | false | 登录密码；`requireTLS=true` 会强制 STARTTLS |

**字段**

| 字段 | 说明 | 默认 |
| --- | --- | --- |
| `alert/config.toml`: `enabled` | 总开关 | `false` |
| `alert/config.toml`: `minLevel` | 哪些日志额外发邮件：`error` / `warn` | `error` |
| `alert/config.toml`: `dedupeMs` | 同一类告警最短重复间隔（日志类错误另有 6 小时下限，避免故障期间刷屏） | `600000`（10 分钟） |
| `alert/config.toml`: `maxPerHour` | 每小时最多发几封；`0` = 不限制 | `12` |
| `alert/config.toml`: `includeRecentLogs` | 邮件附带最近多少行日志；`0` = 不附带 | `40` |
| `alert/config.toml`: `startupNotify` / `shutdownNotify` | 启动/退出通知 | `false` |
| `alert/config.toml`: `offlineAlertMs` | 连续离线/未稳定在线多久后告警；`0` = 关闭 | `600000`（10 分钟） |
| `alert/config.toml`: `offlineRepeatMs` | 一直没恢复时重复提醒间隔；`0` = 只提醒一次 | `86400000`（24 小时） |
| `alert/config.toml`: `heartbeatHours` | 定时状态报告间隔；`0` = 关闭 | `0` |
| `alert/email.toml`: `host` / `port` / `secure` | SMTP 地址、端口、是否隐式 TLS | 必填 / `465` / `true` |
| `alert/email.toml`: `requireTLS` | `secure=false` 时强制 STARTTLS | `true` |
| `alert/email.toml`: `user` / `password` | SMTP 账号和授权码；无认证的内网中继可留空 | 有认证时必填 |
| `alert/email.toml`: `from` | 发件人；留空使用 `user` | 空 |
| `alert/email.toml`: `to` | 收件人，字符串或数组 | 必填 |
| `alert/email.toml`: `subjectPrefix` | 主题前缀 | `[mc-bot]` |
| `alert/email.toml`: `timeoutMs` | SMTP 连接/发送超时 | `20000` |
| `alert/email.toml`: `tlsRejectUnauthorized` | 校验证书；只有自签证书的内网 SMTP 才改 `false` | `true` |

**验证**

```bash
node index.js --check          # 校验 alert/ 配置，不连接、不发信
node index.js --test-email     # 按配置发送一封测试邮件
```

交互控制台也可以输入 `alert status` 查看发送统计，或 `alert test` 发测试邮件。邮件里会附上主机名、账号/服务器、连接状态、位置、生命/饱食度、最近断开原因和最近日志，正常情况下不用再登录服务器翻日志。

**防刷屏**

- 同类事件在 `dedupeMs` 内只发一封，下一封会注明“期间另有 N 次未发送”；日志类错误（密码错误、网络异常、模块报错）至少 6 小时才重复；
- 每小时最多 `maxPerHour` 封，超出的直接丢弃并写一条本地日志；
- 离线提醒默认 10 分钟触发，之后每 24 小时才重复；
- 启动/退出/心跳默认关闭，需要时再开。

> 邮件发不出去时先看 `--test-email` 的报错：465 配 `secure=true`、587 配 `secure=false`，QQ/163 必须用授权码而不是登录密码，`from` 留空会使用 `user`。另外，进程被 `kill -9`、断电或内核 OOM 直接杀掉时来不及发邮件；长期部署建议用 systemd `Restart=always` 并配合外部监控，邮件告警主要负责“程序还活着但机器人出问题”的情况。

## 工作原理（为什么它能一直挂着）

1. **移动是基础能力，但默认不移动**
   每个连接都会加载 `mineflayer-pathfinder`，`physicsEnabled: true`，但所有控制键默认松开；只有任务显式调用 `movement.gotoNear()` / `gotoBlock()` 才会走动。pathfinder 只有一个 goal，所以同一连接的寻路请求会排队串行执行（失败/超时后自动轮到下一个），两个模块不会互相取消目标。`movementGuard=block` 或 `--block-movement` 时，连接层会关闭物理并禁用移动服务，避免“客户端动了、服务端没动”的错位。

2. **任务队列 + 任务互斥**
   每个连接有一个任务队列（`taskQueue`，默认启用）：`treeFarm` / `farm` 周期到点只入队，队列串行执行，同一时刻只有一个周期任务在跑；`autoEat` 的进食任务优先级最高，可以请求插队——正在跑的生产任务在下一个检查点让出（寻路会被立即中止），吃完再把被中断的任务放回队首继续。关闭 `taskQueue` 时退回各模块自己定时跑一轮。
   同时每个连接还有一把 `TaskLock`（`taskQueue` 之外的兜底互斥）：`treeFarm` / `farm` 在挖掘/收获/放置/开箱等关键动作前后 `acquire()/release()`，`inventoryCleanup` / `trash` 这类不走队列的后台模块用它跟队列里的任务互斥。这样不会出现“进食切手持物打断挖掘”或“开箱时被自动进食关窗口”。锁的持有时长被刻意压到“毫秒级”：走路不持锁（寻路有独立的串行队列），只有开箱/存入/关箱这类会操作窗口或背包的动作才持锁，避免后台任务（背包清理走几十格去垃圾箱）把生产任务的存箱窗口顶掉。

3. **修复 26.3 服务端的“移动包”踢出**
   该服是 26.3 + ViaVersion，而 mineflayer 最高只到 26.1。26.3 服务端要求客户端每个物理刻发送 `client_tick_end`，否则第二个位置包就会被
   `multiplayer.disconnect.invalid_player_movement` 踢掉。`movementGuard` 会在每次发送 `position` / `position_look` / `look` 后补发 `tick_end`
   （对应 mineflayer issue [#4189](https://github.com/PrismarineJS/mineflayer/issues/4189) 的解决方案），原地待机场景实测连续在线稳定；26.3 测试服上的移动/建筑安全测试见「实测记录」。
   如果哪天服务端连这个也不认，主循环判定踢出原因是移动包后会自动切换成**完全屏蔽移动包**模式重连，仍然保持在线。

4. **令牌自动续期（本服令牌是单次的，这点很重要）**
   启动时优先读取 `data/session.json` 里的缓存令牌并 `POST /validate`：
   - 有效 → 直接复用（不会反复用密码登录，避免风控）；
   - 失效 → `POST /refresh` 刷新并写回缓存；
   - 刷新被拒（令牌被吊销）→ 才用账号密码 `POST /authenticate` 重新登录。

   **实测该服（Drasl）的 accessToken 在角色进入游戏的那一刻就被作废**（同一枚令牌无法用于第二次进服，`validate`/`refresh` 都会返回 403）。
   所以每次掉线重连都必须用账号密码重新登录——这是服务端行为，不是程序的问题。程序已经针对这一点做了优化：
   - 进过服之后再重连，跳过两次注定失败的校验/刷新请求，直接密码登录（日志会写明原因）；
   - 两次密码登录之间至少间隔 `reconnect.minAuthIntervalMs`（默认 10s），防止风控/限流；
   - 仍在登录阶段就失败（还没进服）时，缓存令牌依旧有效，会优先走校验/刷新，不会盲目用密码。

5. **重连与看门狗（默认开启）**
   - 登录超时 60s、进服超时 90s → 主动断开，交给重连逻辑；
   - `idleWatchdog`：连续 120s 收不到任何数据包（保活包每 ~15s 一次）→ 主动断开重连；
   - `autoReconnect`：退避 2s → 4s → 8s …… 最长 120s，带 ±20% 抖动；稳定在线 2 分钟后重试计数清零；
   - 踢出原因会分类（令牌 / 重复登录 / 移动包 / 封禁），重复登录会等 30s 再连。

6. **进食（可插队）**
   `autoEat` 每 30 秒检查 `bot.food`，`<= eatThreshold` 时从背包挑一种安全的食物：切到手上 → `use_item` → 吃满 → 换回原来的手持物品。背包安全食物总数低于 `minFoodCount` 时，会先去 `food-points/` 取食物（只取安全食物，取到 `restockFoodCount` 或食物点拿空）；高处容器用 `stand` 指定站位。
   任务队列启用时，进食以最高优先级入队：如果 `treeFarm` / `farm` 正在执行，队列会请求它暂停，进食完成后再继续被中断的任务；补货属于后台任务，只在队列里没有更高的任务时才执行。队列关闭时退回旧行为：进食/补货用 `tryAcquire` 抢任务锁，抢不到就跳过本轮。
   `bot.consume()` 只代表“服务器收到了使用物品”，并不保证饱食度真的上升，所以进食后会等 `health` 包确认（最多 1.2 秒）；没涨就立即再吃一口（最多 2 次）。两次都没涨才按 10 分钟节流告警，避免把“偶尔没吃到”刷成告警。
   如果服务端没有回进食确认包，会再用“饱食度是否真的上升”兜底判断，避免误报失败。

## 自测与调试

```bash
node index.js --check                 # 校验配置 + 列出模块状态，不连接
node index.js --check --verbose       # 同上，并列出实际加载的每个配置文件
node index.js --check --config=目录   # 用另一套配置目录（多账号 / 测试服）
node index.js --list-features         # 只列出模块及启停状态
node index.js --once                  # 只连一次（约 20 秒）后退出，验证账号/服务器/协议
node index.js --duration=60           # 只跑 60 秒
node index.js --simulate-drop=15      # 进服 15 秒后强制断线，验证自动重连
node index.js --verbose               # 更详细的日志（调试级别）
node index.js --version=26.1          # 临时换协议版本
node index.js --block-movement        # 本次运行屏蔽所有移动包（需 movementGuard 启用）
node index.js --no-console            # 关闭交互控制台，只输出普通日志
node index.js --test-email            # 按 alert/config.toml 发送测试邮件
node tools/status-ping.js             # 看服务器版本/在线人数，不需要登录
node tools/eat-live-test.js           # 真实进食自检（需要当前饱食度 < 20，会真的吃掉一个食物）
node tools/movement-live-test.js      # 真实移动自检：向前走 4 格，验证 pathfinder/移动包
node tools/courier-live-test.js --route=data/courier-route.toml --dry-run   # 物资运输走测（先演练）
# treeFarm：先保持 dryRun=true，运行 node index.js --duration=120 观察扫描日志，确认后再改 false
```

单测：`npm test`；语法检查：`npm run check`。

### 物资运输走测（v0）

`tools/courier-live-test.js` 用来在正式写 `courier` 模块之前，先验证长距离运输最关键的三件事：**航点行走、目标区块加载、开箱取放**。

```bash
cp tools/courier-route.example.toml data/courier-route.toml   # data/ 已被 gitignore
# 改坐标：源容器、目标容器、拐点
node tools/courier-live-test.js --route=data/courier-route.toml --dry-run
node tools/courier-live-test.js --route=data/courier-route.toml
```

- 路线 = 进服点 → `[[waypoints]]` 拐点 → 源容器；取货后原路返回 → 目标容器。
- `[[waypoints]]` 只填拐点；`path` 模式按 `maxSegment`（默认 48 格）自动细分，`tunnel` 模式拐点就是目标。相邻拐点之间必须是能直着走的路段（隧道直段、直楼梯），拐弯和高度变化处各放一个拐点。
- `path` 模式每段先轮询目标方块是否加载（`bot.blockAt` 非空），再 `waitForChunks` → 寻路 → 校验到达偏差；失败按 `retries` 重试，仍失败就中止整条链，不跳过。
- 输出每段的等区块时间、段耗时、重试次数，最后写 `data/logs/courier-live-report.json`，方便对比不同 `maxSegment` / 隧道宽度。
- `--dry-run` 只走路线、开箱查看，不真正取放；第一次跑建议先 dry-run。
- 走测不处理进食和战斗：出发前把饱食度吃满，只在你自己修好的安全通道里跑。
- 它只验证行走和开箱，不做运输调度；`courier` 模块（job/loop、状态落盘、失败回基地）等走测通过后再写。

#### 怎么让机器人走隧道

**航点只是“要到达的点”，不是“路线”**：`path` 模式下 A* 会在相邻两个航点之间自己选最短路径。只给基地和农场两个端点，它会走地面/洞穴，不会知道你的隧道。

要让机器人走隧道，三件事：

1. **航点放进隧道里**：入口、每个拐弯、每层台阶各放一个。直段不用管——脚本按 `maxSegment` 自动细分，细分点仍在隧道里。
2. **隧道封死**：侧壁不要有通向洞穴/地表的洞。A* 在封闭隧道里没有别的路可走，只能沿隧道到下一个航点。
3. **台阶/竖井每层放航点**：不要在台阶两端只放两个点，直线细分会从楼梯中间穿过去（点落在实心方块里，走不到）。

两种模式：

| `travelMode` | 行为 | 适合 |
| --- | --- | --- |
| `"path"`（默认） | A* 寻路；`maxDeviation` 每 0.5 秒检查是否偏离航点连线，超过就中止并报“偏离航点连线” | 天空桥、有拐弯/台阶的隧道、需要绕障碍 |
| `"tunnel"` | 不做 A*，直接朝下一个拐点按住前进；第一段（进服点→隧道入口）仍用 A*；卡住跳一下，仍卡住退回 A* | 地底直隧道，拐点可以放得很稀 |

`tunnel` 模式的第一个拐点要放在**隧道入口**（从进服点到入口要有通路），因为第一段仍用 A*。天空桥建议用 `path`：A* 的 `maxDropDown=4` 不会让它从桥上跳下去，但还是要加护栏；上桥的楼梯要放航点。地底直隧道建议用 `tunnel`：它不寻路，天然不会从侧洞绕出去。

> 26.3 测试服：本地用 Paper 26.3 + ViaVersion/ViaBackwards，端口 25600，1.21.4 客户端可通过 ViaBackwards 进入。26.3 的命令名有变化，例如随机刻是 `random_tick_speed`（不是 `randomTickSpeed`），`keep_inventory` 等 gamerule 也改成了 snake_case，搭测试场景时注意。另外实测发现 **26.3 里未浇水的耕地会退化**（耕地→土→草，上面的作物随之消失），搭种植场景时必须给农田浇水，否则会出现随机空地块。

离线登录可以用任意 `online-mode=false` 的服务端验证：把 `auth.mode` 设为 `"offline"` 并填好用户名，先 `node index.js --check` 确认配置，再 `node index.js --once` 连接。离线模式不会访问认证服务器，也不会生成 `data/session.json`。

微软正版登录必须连接 **online-mode=true 的 Mojang 正版服务器**。配置好后运行 `node index.js --once`，首次会打印授权网址和设备码；在浏览器完成授权后程序会自动连接（`--once` 的 20 秒连接窗口从授权完成后开始计算）。令牌缓存在 `data/msa-cache/`，之后重连不需要再次授权。

## 实测记录

| 项目 | 结果 |
| --- | --- |
| 基础移动 | 本地 vanilla 1.21.4 离线服实测：pathfinder 加载成功，从 `(5.5, -60.0, -2.5)` 走到 `(8.5, -60.0, -2.5)`（目标 4 格，`GoalNear` 范围 1，实际水平位移 3.0 格），无踢出/回弹 |
| 待机不动 | 没有任务调用时移动服务不设置任何控制键；`--block-movement` / `movementGuard.mode=block` 会关闭物理并禁用移动服务 |
| 自动砍树 | 本地 1.21.4 离线服实测：2 个树点（1 棵树 + 1 个空点）、1 个箱子；一轮砍 4 个原木、补种 2 棵树苗、存入 4 个原木，箱子数据确认 `oak_log x4`，耗时约 21s |
| 高台砍高树 | 本地 1.21.4：7 格高树干 + `stand` 高台；顶部原木被砍掉、补种成功、箱子有原木存入 |
| 修复后长跑 | 本地 1.21.4 受控短树：6 分钟 3 轮，箱子 `0 -> 32`（2 次增长），树苗最低 56，0 次树苗为 0；修复前 12 分钟长跑为箱子 `0 -> 64`、树苗最低 47，但最后两轮出现未完成树，已针对悬空原木/树冠卡住加入回收与 2 分钟重试 |
| 白桦一小时 | 本地 1.21.4 自然白桦（4 点 + stand 高台、randomTickSpeed=100）：122 次快照、35 个周期，箱子 `54 -> 372`（14 次增长），树苗最低 90、0 次为 0；砍 318 原木、补种 51、存入 318，`success: true`。发现 1 个点位因 stand 路径被树叶挡住，1 个高处原木会每 2 分钟重试但仍未回收；另外 3 个点继续工作，箱子仍持续增长 |
| 种植一小时 | 本地 Paper 26.3 + ViaBackwards（平地、和平、4 块田共 48 格：小麦/胡萝卜/马铃薯/甜菜根，作物行与水源行交替、两侧留走道；`random_tick_speed=100`）：60 分钟 25 个周期、260 次快照；作物箱 `0 -> 1453`（25 次增长、0 次下降：小麦 223、马铃薯 472、胡萝卜 533、甜菜根 219、毒马铃薯 6），垃圾箱收到 632 个多余种子（小麦种子 325、甜菜种子 307）；收获 840、补种 839 + 补空地 1 = 840，捡掉落 1345，`够不到 0`、写入 `success: true`。每格收割→补种间隔中位 60s、p90 75s，仅 1 次补种被服务端拒绝（2 分钟后由补空地逻辑补上），全程无 5 分钟以上的空地 |
| 种植一小时（按田闭环优化后） | 同一台本地 Paper 26.3 + ViaBackwards、同一块 48 格田（`random_tick_speed=100`）：60 分钟 28 个周期；作物箱 `396 -> 2361`（**29 次增长、0 次下降**，本轮净新增 1965：小麦 420、马铃薯 748、胡萝卜 843、甜菜根 338、毒马铃薯 12），垃圾箱共 1202 个多余种子（小麦种子 670、甜菜种子 532）；收获 1095、补种 1095、捡掉落 2018，`够不到 0`、`跳过 0`；周期耗时平均 68.4s（60~81s，优化前 83.3s）。每格空窗中位 **15s**、p90 15s、p99 30s、最长 30s、**0 次超过 2 分钟**（优化前 60s/75s/75s/210s）。过程中发现并修复“为了抄近路掉进 1 格深水沟后爬不出来、整轮停摆”的问题（临时提高 `liquidCost` + 卡住自动脱困）；满箱时实测能提前告警 `只剩 0 格空格`，存箱失败会重试一次。2 个单箱（54 格）1 小时用掉 41 格，约 1.3~1.5 小时会满，长挂需要加箱子或接漏斗 |
| 任务队列（砍树+种植+进食插队） | 本地 Paper 26.3 + ViaBackwards（1.21.4 客户端）实测两轮、合计约 91 分钟：砍树/种植在同一连接上**串行交替**执行，任务重叠 **0 次**、连接断开 0 次、队列相关 ERROR 0、等待任务锁失败 0。进食插队共 10 次（第一轮 8 次、第二轮 2 次），全部为“请求 → 当前周期暂停 → 进食 → 被中断任务回到队首继续”，从请求到让出实测 **0.2~3.4s**（最长一次 3.4s）。第一轮 51 分钟（4 树点 + 4 块田 40 格）：砍树 11 轮/19 棵/109 原木/补种 19/存 104，种植 14 轮/收获 304/补种 295/存箱 450，进食 11 次全部成功；第二轮 40 分钟（2 树点 + 4 块田）：砍树 10 轮/3 棵/13 原木/存 13，种植 16 轮/收获 485/补种 474/存箱 747，`allowDuplicate=false` 下队列平均等待 6.2s、最长 107s（排在长周期后面），没有任务堆积。测试中修复了“插队中断存箱时误报 ERROR”的问题 |
| 任务队列测试环境备注 | 26.3 + ViaBackwards 下客户端偶尔会“贴着方块/水沟”状态失步（表现为连续寻路超时、机器人原地不动，旧版日志同样出现），与本队列无关；测试中把农田水渠盖下半砖（水仍在 -61 保湿、机器人踩砖不会掉进去）、树点间隔拉大后运行稳定。后续长跑建议：水渠加可站立盖板、树干周围留空、必要时重连一次 |
| 建筑防误砍 | 本地 1.21.4 实测：树 A 旁 3 格白桦原木墙，树 A 正常砍 4 原木/补种/存箱，墙完好；树 B 旁 1 格原木墙，触发 `nearby-logs` 跳过，树和墙都保留。单测也覆盖了垂直树干取木与 `structureGuardRadius` 跳过逻辑 |
| 任务互斥 | 单测覆盖：占用时 `tryAcquire` 失败、排队/超时/`cancelAll`、autoEat busy 时跳过、进食后释放锁 |
| 寻路排队 | 实机暴露两个模块同时 `goto` 会互相取消（`The goal was changed before it could be completed!`），已改为每个连接一个寻路队列；单测覆盖串行执行、超时后继续排队、`stop()`/`close()` 取消排队请求 |
| 背包白名单清理 | 2026-11-15 实机（mc.ws01.ltd，`home1`）：白名单 35 种（autoEat 32 种食物 + treeFarm 3 项），前两次检查与 treeFarm 周期重叠、未执行丢弃（60s 重试），之后成功走到垃圾箱 `(-122025, 64, 82298)`，把 `stick×11、lead×2` 共 13 个非白名单物品全部存入，耗时 20s；同一次连接里 treeFarm 正常砍 2 棵/13 原木、补种 2、存箱 13 |
| 真实进食 | 饱食度 `16 -> 20`，熟牛肉 `18 -> 17`，服务端回了 `entity_status 9` 确认包，进食后 5 秒仍在线 |
| 掉线重连 | `--simulate-drop` 连续 5 次强制断线全部自动恢复；服务端认证服务抽风（`authservers_down`）时也能自动重连 |
| 令牌失效 | 缓存令牌 403 → 刷新 403 → 自动密码登录，恢复在线 |
| 离线登录 | 本地 vanilla 1.21.4（`online-mode=false`）实测：成功 spawn、单次在线 20s、连续 2 次强制断线后自动重连均正常；未生成 `data/session.json` |
| 微软设备码 | 真实请求 Microsoft 设备码成功，日志输出 `https://www.microsoft.com/link` 和 8 位代码 |
| 微软 session 注入 | 用伪造的微软 session 连接本地 1.21.4 服务端：成功 spawn 并在线 8s，未触发第二次微软登录 |
| 微软正版登录 | 真实微软账号在 online-mode=true 正版服（Fabric，26.3 + ViaVersion，以 1.21.4 客户端连接）完成设备码授权并成功 spawn，单次在线 20s；重连复用缓存令牌，服务器一次瞬时 `unverified_username` 踢出后自动重连成功 |
| 交互式控制台 | PTY 实测：启动提示符正常；`help` / `status` / `say` / `reconnect` / `debug` / `exit` 均生效；`reconnect` 跳过退避并恢复在线；`--no-console` 正确退回普通日志 |
| 背包查看 | 本地离线服实测 `inv` 输出正常；显示全部 46 格（含空槽）并按终端宽度分列，80 列终端下约 10–14 行；中文名覆盖 1.21.4 的 1385 个物品 |
| 邮件告警 | 本地假 SMTP 实测：`--test-email`、启动/错误/退出通知均能送达；同一连接错误在 6 小时去重窗口内只发一封；单测覆盖模板、限流、重试、离线/恢复判断 |
| 回归测试 | `npm test` 全部通过；`npm run check` 通过 |
| 26.3 测试服 | 本地 Paper **26.3** + ViaVersion/ViaBackwards，1.21.4 客户端成功 spawn（服务端 Paper）；`tools/movement-live-test.js` 走 4 格通过；建筑防误砍通过：树 A 旁 3 格墙体完好，树 B 旁 1 格触发 `nearby-logs` 跳过，树和墙都保留 |
| 26.3 一小时白桦 | 2026-11-06 本地 Paper 26.3 + ViaVersion/ViaBackwards（1.21.4 客户端）实测：119 次采样，箱子 `0 -> 26`、3 次增长，树苗最低 58、没有为 0；累计砍 30 原木、补种 6 棵、存箱 26。按“箱子增长 + 树苗不为 0”判定 `success:true`；但约 22 分钟后 4 个点全部进入跳过/冷却，最后 35 分钟箱子不再增长，属于“达标但卡住”的长跑，卡点仍需继续修 |
| 26.3 一小时白桦（修复后） | 2026-11-06 第二轮 1 小时：120 次采样，箱子 `0 -> 138`、14 次增长，树苗最低 59、没有为 0；累计砍 141 原木、补种 25 棵、存箱 138；26.3 上自动垫高 8 次，`no-leaves` 卡点 0 次，只剩 2 次普通不可达。`success:true`，后半段仍在持续增长 |
| 26.3 卡点恢复（修复后） | 2026-11-06 用一小时测试结束时留下的部分残树重跑 5 分钟：4 个点全部重新进入处理，不再出现 30 分钟 `no-leaves` 锁定；白桦 A/B/C 的悬空原木被回收/补种，B/C 在 26.3 上使用自动垫高成功，D 剩 1 个悬空原木转入 2 分钟短冷却 |
| 7 格白桦 + 自动垫脚 | 本地 1.21.4：不能直接砍时保留底部 1 节，先砍上面；7/7 原木全部砍完、补种 1 棵；自动垫脚逻辑可用。测试场景里旁边有白桦建筑挡住去路，存箱未完全验证 |

## 常见问题

**为什么角色一动不动？**
移动能力现在是基础能力，但**没有任务调用时不会主动移动**：物理开启，所有控制键保持松开，角色仍站在原地。启用 `treeFarm` 后它会走到树点/箱子；如果希望强制原地，用 `node index.js --block-movement`，或把 `movementGuard/config.toml` 的 `mode` 设为 `"block"`（此时移动服务会直接禁用）。

**如何配置自动砍树？**
1. 在 `data/config/treeFarm/config.toml` 里把 `enabled` 设为 `true`；
2. 在 `treeFarm/trees/` 下新建一个 `*.toml` 填树点（**泥土那一格**的 xyz，文件名就是标签），在 `treeFarm/chests/` 下新建 `*.toml` 填箱子坐标；
3. 先保持 `dryRun = true`，运行 `node index.js --check` 确认配置，再 `node index.js --duration=120` 观察一轮扫描日志；
4. 坐标和树种都确认后改 `dryRun = false`。详细字段见上文「treeFarm（默认关闭）」和 `config.example/treeFarm/`。

注意：v1 只支持 1x1 小树；深色橡木/红树需要 2x2 布局，会跳过。树点之间要留出树冠空间，室内树场还要有足够光照，否则树苗不会生长。

**移动能力安全吗？**
寻路默认 `canDig = false`、`allowParkour = false`、不搭方块，并避开岩浆/火/仙人掌等危险方块；但仍然可能遇到掉落、卡住、领地保护或服务端反作弊问题。第一次在真实服务器使用时，建议先用 `tools/movement-live-test.js` 在安全区域走 4 格，再启用 `treeFarm` 的 `dryRun`。

**运行起来后怎么输入命令？**
用 `./run.sh` 在真实终端里前台运行，底部会出现 `mc-bot>` 提示符，输入 `help` 查看命令。`./start.sh` 是后台模式，没有交互终端；需要看日志用 `tail -f data/logs/afk.log`。如果前台运行但不想看到提示符，加 `--no-console`。

**如何临时关闭某个功能？**
把对应模块 `config.toml` 里的 `enabled` 改成 `false`，例如：

```toml
# data/config/autoEat/config.toml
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
`autoEat` 不会主动去捡地上的食物（`treeFarm` 只捡原木/树苗，`farm` 只捡自己收的作物/种子，不会把作物当食物）。如果配置了 `food-points/`，背包食物低于 `minFoodCount` 时会自动去食物点位取；如果没配或者食物点位也空了，饱食度低时日志会每 10 分钟写一条 `饱食度偏低，但背包里没有可安全食用的食物` 的错误。也可以直接往背包里放食物，程序会自动切手。

**会不会被判定为多开 / 顶号？**
同一个账号同时只应该有一个实例。程序用 `data/instance.lock` 防止本机重复启动；如果确认没有实例在跑但提示已存在，删掉该文件即可。

**密码明文放在 data/config/ 安全吗？**
整个 `data/` 都在 `.gitignore` 中，仓库里只提交不含密码的 `config.example/` 模板目录；账号密码只写在 `data/config/config.toml`。首次部署先 `mkdir -p data && cp -r config.example data/config` 再填账号密码，并建议执行 `chmod -R go-rwx data/config`。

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
