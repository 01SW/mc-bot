# 末地挂机守护进程（End_Shulker）

> 本仓库是 **mc-bot** 的基础版本：当前只包含末地挂机（保持在线 / 自动进食 / 掉线重连）功能，后续在此基础上扩展。

一个只做一件事的挂机程序：**让账号一直在线**。

- 外置登录（Yggdrasil / Authlib-Injector / Drasl）→ 令牌自动校验、失效自动刷新、刷新失败自动用密码重新登录
- 掉线 / 被踢 / 卡死 → 自动重连（指数退避，最长 2 分钟一次）
- 饱食度定时检测，低于阈值自动吃背包里的食物
- **角色全程原地不动**：关闭物理模拟、不发送移动包，不会在末地掉进虚空，也不会因为移动消耗饱食度
- 死亡自动重生，保持在线
- 日志落盘 + 自动轮转

## 目录结构

```
config.json        配置（账号、密码、服务器、阈值；本地文件，已被 gitignore）
config.example.json 配置模板（不含账号密码，可安全提交）
index.js           主程序：令牌管理 + 重连调度 + 退出信号
lib/auth.js        外置登录客户端（validate / refresh / authenticate）与令牌缓存
lib/bot.js         单次连接的生命周期、tick_end 兼容修复、看门狗、踢出原因分类
lib/food.js        饱食度判断与自动进食
lib/logger.js      带时间戳和轮转的文件日志
test/              单元测试
tools/status-ping.js  查询服务器版本 / 在线人数（不登录）
run.sh             前台运行脚本（./run.sh，Ctrl+C 退出）
start.sh / stop.sh 后台启停
data/session.json  令牌缓存（自动生成，0600 权限）
logs/afk.log       运行日志（自动轮转，最多 5 份）
```

## 快速开始

```bash
cd /home/ws01/source/ws01.ltd/mc-bot

cp config.example.json config.json   # 首次：填写账号/密码（已有 config.json 可跳过）

npm install              # 已安装可跳过
npm test                 # 可选：跑单元测试
./run.sh                 # 前台阻塞运行：日志同时打屏 + 写入 logs/afk.log，Ctrl+C 退出
./run.sh --verbose       # 同上，但会多打印每 30 秒一次的饱食度检查等细节
```

`./run.sh` 就是前台模式（推荐测试阶段用）：进程会一直占着终端，**日志既显示在终端也照常写入 `logs/afk.log`**；按 `Ctrl+C` 会走优雅退出（先断开游戏连接、释放锁，再退出），不需要 `kill`。它只是帮你检查依赖后 `exec node index.js "$@"`，所以你传的参数（`--verbose`、`--once`、`--duration=60` 等）都会原样传给程序。

后台常驻（关闭 SSH 也不会退出，长期挂机时用）：

```bash
./start.sh           # 启动
./stop.sh            # 停止
tail -f logs/afk.log # 看日志
```

## 配置说明（config.json）

| 字段 | 说明 | 默认 |
| --- | --- | --- |
| `server.host` / `server.port` | 游戏服务器地址 | `mc.ws01.ltd:25565` |
| `server.version` | 客户端协议版本，见下方常见问题 | `1.21.4` |
| `auth.authServer` | 外置认证地址 | `https://login.ws01.cc/auth` |
| `auth.sessionServer` | 会话校验地址 | `https://login.ws01.cc/session` |
| `auth.username` / `auth.password` | 账号密码 | `End_Shulker` / 已填 |
| `afk.eatThreshold` | 饱食度低于等于该值时进食（1-20） | `16` |
| `afk.checkIntervalMs` | 饱食度检测间隔 | `30000`（30 秒） |
| `afk.eatTimeoutMs` | 单次进食等待服务器确认的超时 | `12000` |
| `afk.foodPriority` | 可选：自定义食物优先顺序 | 内置列表（熟肉 > 面包 > 苹果…） |
| `afk.foodDenylist` | 可选：禁止自动食用的物品 | 内置黑名单，见下 |
| `reconnect.*` | 重连退避、超时、看门狗参数 | 见文件 |
| `log.chat` | 是否把聊天/系统消息写进日志 | `true` |

**永远不会自动食用**：金苹果、附魔金苹果（珍贵且饱食度满也能吃，容易被白白消耗）、紫颂果（会把角色随机传送，末地挂机可能直接进虚空）、河豚/蜘蛛眼/毒土豆/腐肉/可疑的炖菜/不祥之瓶（负面效果）。

## 工作原理（为什么它能一直挂着）

1. **原地站立**
   `physicsEnabled: false`，mineflayer 不做本地物理模拟，角色不会自己走动或下落；程序也不按任何移动键。

2. **修复 26.3 服务端的“移动包”踢出**
   该服是 26.3 + ViaVersion，而 mineflayer 最高只到 26.1。26.3 服务端要求客户端每个物理刻发送 `client_tick_end`，否则第二个位置包就会被
   `multiplayer.disconnect.invalid_player_movement` 踢掉。本程序在每次发送 `position` / `position_look` / `look` 后补发 `tick_end`
   （对应 mineflayer issue [#4189](https://github.com/PrismarineJS/mineflayer/issues/4189) 的解决方案），实测连续在线稳定。
   如果哪天服务端连这个也不认，程序判定踢出原因是移动包后会自动切换成**完全屏蔽移动包**模式重连，仍然保持在线。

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

4. **重连与看门狗**
   - 登录超时 60s、进服超时 90s、连续 120s 收不到任何数据包（保活包每 ~15s 一次）→ 主动断开重连；
   - 退避 2s → 4s → 8s …… 最长 120s，带 ±20% 抖动；稳定在线 2 分钟后重试计数清零；
   - 踢出原因会分类（令牌 / 重复登录 / 移动包 / 封禁），重复登录会等 30s 再连。

5. **进食**
   每 30 秒检查 `bot.food`，`<= eatThreshold` 时从背包挑一种安全的食物：切到手上 → `use_item` → 吃满 → 换回原来的手持物品。整个过程中角色不移动、不跳、不回头看。
   如果服务端没有回进食确认包，会再用“饱食度是否真的上升”兜底判断，避免误报失败。

## 自测与调试

```bash
node index.js --once                  # 只连一次（约 20 秒）后退出，验证账号/服务器/协议
node index.js --duration=60           # 只跑 60 秒
node index.js --simulate-drop=15      # 进服 15 秒后强制断线，验证自动重连
node index.js --verbose               # 更详细的日志（每 30s 饱食度检查、令牌前缀、玩家上下线等）
node index.js --version=26.1          # 临时换协议版本
node index.js --block-movement        # 屏蔽所有移动包（兼容性兜底）
node tools/status-ping.js             # 看服务器版本/在线人数，不需要登录
node tools/eat-live-test.js           # 真实进食自检（需要当前饱食度 < 20，会真的吃掉一个食物）
```

单测：`npm test`

## 实测记录

| 项目 | 结果 |
| --- | --- |
| 原地不动 | 20 秒内所有出站 `position` 包坐标完全一致，位移 `0.0000`，无 `player_input`/`entity_action`/`swing_arm` 等动作包 |
| 连续在线 | 6 分钟单次连接稳定，心跳日志正常；90s / 110s / 120s 多次复测无踢出 |
| 真实进食 | 饱食度 `16 -> 20`，熟牛肉 `18 -> 17`，服务端回了 `entity_status 9` 确认包，进食后 5 秒仍在线 |
| 掉线重连 | `--simulate-drop` 连续 5 次强制断线全部自动恢复；服务端认证服务抽风（`authservers_down`）时也能自动重连 |
| 令牌失效 | 缓存令牌 403 → 刷新 403 → 自动密码登录，恢复在线 |
| 单元测试 | `npm test` 18 项全部通过（含“饱食度掉到阈值自动进食”的监控触发测试） |

## 常见问题

**为什么角色一动不动？**
这是刻意的。末地脚下就是虚空，任何移动都可能掉下去，而且走动会消耗饱食度、加速饥饿。挂机的目的只是“在线”，不需要动。

**为什么每次重连日志里都在用账号密码登录？**
因为该服的 accessToken 是**单次**的：角色一进服，这枚令牌就被服务端作废，重连时 `validate`/`refresh` 必然返回 403，只能用密码重新登录。程序已经识别这种情况，会跳过注定失败的两步直接登录，并保证两次密码登录至少间隔 10 秒。挂机本身很少掉线，所以实际登录次数很少。

**协议版本选哪个？**
服务端 26.3 + ViaVersion，任何被支持的老版本都能进。默认 `1.21.4`（协议 769，服务器状态里报告的也是 769）。如果哪天登录报版本不兼容，改成 `26.1`（mineflayer 支持的最新版本）即可，两者都实测可稳定在线。

**`multiplayer.disconnect.invalid_player_movement` 是什么？**
26.3 服务端要求每个移动包后跟 `client_tick_end`，mineflayer 没发。程序已经自动补发；即使补发失效，也会自动切换到屏蔽移动包模式，不会再因此掉线。

**日志里偶尔出现 `multiplayer.disconnect.authservers_down` 怎么办？**
那是服务端自己连不上认证服务器（不是你的账号或令牌问题）。程序会等待 15 秒再重连，通常一次就恢复；如果持续出现，说明认证服在维护，挂着等它恢复即可。

**背包里没食物了怎么办？**
程序不会自己跑去捡东西（那需要移动）。饱食度低于阈值又找不到食物时，日志会每 10 分钟写一条 `饱食度偏低，但背包里没有可安全食用的食物` 的错误。请上线补货，或者把食物放进背包（放在快捷栏或背包里都行，程序会自动切手）。

**会不会被判定为多开 / 顶号？**
同一个账号同时只应该有一个实例。程序用 `data/instance.lock` 防止本机重复启动；如果确认没有实例在跑但提示已存在，删掉该文件即可。

**密码明文放在 config.json 安全吗？**
文件权限已设为 `600`，并且 `config.json` 已在 `.gitignore` 中；仓库里只提交了不含密码的 `config.example.json`。首次部署先 `cp config.example.json config.json` 再填账号密码。

**日志太大？**
`logs/afk.log` 超过 10MB 自动轮转，保留 5 份；`logs/console.log` 是 `start.sh` 捕获的控制台输出，可定期清理。

## 用 systemd 常驻（可选，比 start.sh 更稳）

```ini
# /etc/systemd/system/end-shulker-afk.service
[Unit]
Description=End_Shulker AFK bot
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
sudo systemctl enable --now end-shulker-afk
journalctl -u end-shulker-afk -f
```
