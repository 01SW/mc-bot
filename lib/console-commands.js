'use strict'

// 交互控制台的命令实现。与终端渲染解耦，方便单测。
//
// runtime 由 lib/app.js 提供：
//   getBot()                 当前 mineflayer bot（可能为 null）
//   getSession()             最近一次登录得到的统一 session
//   getConnectionStartedAt() 当前连接开始时间（毫秒时间戳，0 表示未连接）
//   requestStop(reason)      请求优雅退出
//   requestReconnect(opts)   请求立即重连；opts.refreshAuth=true 时强制刷新登录

const { listFeatures } = require('./features')
const { getAuthMode } = require('./auth')
const { formatPosition, formatDuration } = require('./util/format')
const { formatInventory } = require('./inventory-view')

function scopeLabel (scope) {
  return scope === 'session' ? '会话级' : '连接级'
}

function createConsoleCommands ({ config, logger, ui, runtime }) {
  const entries = []
  const byName = new Map()

  function register (entry) {
    entries.push(entry)
    for (const name of [entry.name, ...(entry.aliases || [])]) {
      byName.set(name.toLowerCase(), entry)
    }
  }

  function requireBot () {
    const bot = runtime.getBot()
    if (!bot) {
      ui.writeLine('当前没有活动连接（正在登录或等待重连）。', 'warn')
      return null
    }
    if (!bot.entity) {
      ui.writeLine('已建立连接，但还没有进入服务器；请稍后再试。', 'warn')
      return null
    }
    return bot
  }

  register({
    name: 'help',
    aliases: ['?', 'h'],
    usage: 'help [命令]',
    description: '显示命令列表或某个命令的用法',
    run (args) {
      if (args) {
        const entry = byName.get(args.split(/\s+/)[0].toLowerCase())
        if (!entry) {
          ui.writeLine(`没有这个命令：${args}`, 'warn')
          return
        }
        ui.writeLine(`${entry.usage}`)
        ui.writeLine(`  ${entry.description}`)
        if (entry.aliases && entry.aliases.length) {
          ui.writeLine(`  别名：${entry.aliases.join(', ')}`)
        }
        return
      }

      const width = Math.max(...entries.map((entry) => entry.usage.length))
      ui.writeLine('可用命令（Tab 可补全）：')
      for (const entry of entries) {
        ui.writeLine(`  ${entry.usage.padEnd(width)}  ${entry.description}`)
      }
      ui.writeLine('')
      ui.writeLine('提示：Ctrl+C 第一次清空输入，连按两次退出；也可以直接用 exit。')
    }
  })

  register({
    name: 'status',
    aliases: ['st'],
    usage: 'status',
    description: '查看登录方式、连接、位置、生命和饱食度',
    run () {
      const auth = getAuthMode(config.auth.mode)
      const bot = runtime.getBot()
      const session = runtime.getSession()
      ui.writeLine('运行状态：')
      ui.writeLine(`  登录方式：${auth ? auth.label : config.auth.mode}`)
      ui.writeLine(`  服务器：${config.server.host}:${config.server.port}（客户端 ${config.server.version}）`)
      ui.writeLine(`  自动重连：${config.features.autoReconnect.enabled ? '启用' : '关闭'}`)
      ui.writeLine(`  日志级别：${logger.levelName}`)
      if (!bot) {
        ui.writeLine('  连接：未连接（登录中或等待重连）', 'warn')
        return
      }
      ui.writeLine(`  连接：${bot.entity ? '在线' : '已连接，等待进入服务器'}`)
      ui.writeLine(`  角色：${bot.username || (session && session.username) || '(未知)'}`)
      if (session && session.source) ui.writeLine(`  会话来源：${session.source}`)
      if (bot.entity) {
        ui.writeLine(`  位置：${formatPosition(bot.entity.position)}`)
        ui.writeLine(`  生命 / 饱食度：${bot.health ?? '?'} / ${bot.food ?? '?'}`)
        ui.writeLine(`  可见玩家：${Object.keys(bot.players || {}).length}`)
      }
      const startedAt = runtime.getConnectionStartedAt()
      if (startedAt) ui.writeLine(`  本次连接：${formatDuration(Date.now() - startedAt)}`)
    }
  })

  register({
    name: 'players',
    aliases: ['who'],
    usage: 'players',
    description: '列出当前可见的玩家',
    run () {
      const bot = runtime.getBot()
      if (!bot) {
        ui.writeLine('当前没有活动连接。', 'warn')
        return
      }
      const names = Object.keys(bot.players || {}).sort()
      if (!names.length) {
        ui.writeLine('当前没有可见玩家。')
        return
      }
      ui.writeLine(`玩家（${names.length}）：${names.join(', ')}`)
    }
  })

  register({
    name: 'inv',
    aliases: ['inventory', 'bag'],
    usage: 'inv',
    description: '查看背包（显示全部 46 格，按终端宽度分列）',
    run () {
      const bot = runtime.getBot()
      if (!bot) {
        ui.writeLine('当前没有活动连接。', 'warn')
        return
      }
      const columns = ui.output && Number(ui.output.columns) > 0 ? ui.output.columns : 80
      for (const line of formatInventory(bot, { columns })) {
        ui.writeLine(line)
      }
    }
  })

  register({
    name: 'say',
    usage: 'say <文本>',
    description: '发送聊天消息；以 / 开头会作为命令发送',
    run (args) {
      const text = args.trim()
      if (!text) {
        ui.writeLine('用法：say <文本>', 'warn')
        return
      }
      const bot = requireBot()
      if (!bot) return
      bot.chat(text)
      ui.writeLine(`已发送：${text}`)
    }
  })

  register({
    name: 'whisper',
    aliases: ['msg', 'tell'],
    usage: 'whisper <玩家> <文本>',
    description: '向指定玩家发送私聊',
    run (args) {
      const match = args.match(/^(\S+)\s+([\s\S]+)$/)
      if (!match) {
        ui.writeLine('用法：whisper <玩家> <文本>', 'warn')
        return
      }
      const bot = requireBot()
      if (!bot) return
      bot.whisper(match[1], match[2])
      ui.writeLine(`已私聊 ${match[1]}：${match[2]}`)
    }
  })

  register({
    name: 'respawn',
    usage: 'respawn',
    description: '死亡状态下请求重生',
    run () {
      const bot = requireBot()
      if (!bot) return
      bot.respawn()
      ui.writeLine('已发送重生请求。')
    }
  })

  register({
    name: 'reconnect',
    aliases: ['rc'],
    usage: 'reconnect',
    description: '立即断开并重新连接（不强制刷新令牌）',
    run () {
      if (runtime.requestReconnect({ refreshAuth: false })) {
        ui.writeLine('已请求立即重连...')
      } else {
        ui.writeLine('程序正在退出，无法重连。', 'warn')
      }
    }
  })

  register({
    name: 'relogin',
    usage: 'relogin',
    description: '下次连接强制刷新登录令牌，然后重连',
    run () {
      if (runtime.requestReconnect({ refreshAuth: true })) {
        ui.writeLine('已请求重新登录并重连（下次连接会刷新令牌）...')
      } else {
        ui.writeLine('程序正在退出，无法重新登录。', 'warn')
      }
    }
  })

  register({
    name: 'features',
    aliases: ['feature'],
    usage: 'features',
    description: '查看功能模块开关',
    run () {
      ui.writeLine('功能模块：')
      for (const feature of listFeatures()) {
        const featureConfig = config.features[feature.name]
        const enabled = Boolean(featureConfig && featureConfig.enabled)
        ui.writeLine(`  ${enabled ? '启用' : '关闭'}  ${feature.name}  [${scopeLabel(feature.scope)}]  ${feature.description || ''}`)
      }
    }
  })

  register({
    name: 'debug',
    usage: 'debug [on|off]',
    description: '查看或切换调试日志',
    run (args) {
      const value = args.trim().toLowerCase()
      if (!value) {
        ui.writeLine(`调试日志：${logger.levelName === 'debug' ? '开启' : '关闭'}`)
        return
      }
      if (value === 'on') {
        logger.setLevel('debug')
        ui.writeLine('调试日志已开启。')
        return
      }
      if (value === 'off') {
        logger.setLevel('info')
        ui.writeLine('调试日志已关闭。')
        return
      }
      ui.writeLine('用法：debug [on|off]', 'warn')
    }
  })

  register({
    name: 'alert',
    aliases: ['mail', 'email'],
    usage: 'alert [status|test]',
    description: '查看邮件告警状态，或发送一封测试邮件',
    run (args) {
      const value = args.trim().toLowerCase()
      const alerts = runtime.getAlerts ? runtime.getAlerts() : null
      if (!alerts) {
        ui.writeLine('邮件告警未初始化（当前运行模式不支持）。', 'warn')
        return
      }
      if (!value || value === 'status') {
        const status = alerts.status()
        ui.writeLine(`邮件告警：${status.enabled ? '启用' : '关闭（alert/config.toml 的 enabled = false）'}`)
        if (status.initError) ui.writeLine(`  初始化错误：${status.initError}`, 'error')
        if (!status.enabled) return
        ui.writeLine(`  收件人：${status.recipients.join(', ') || '(未配置)'}`)
        ui.writeLine(`  SMTP：${status.host}:${status.port}（${status.secure ? '隐式 TLS' : status.requireTLS ? 'STARTTLS' : '明文'}）`)
        ui.writeLine(`  日志级别：${status.minLevel}；已发送 ${status.sent}，失败 ${status.failed}，去重抑制 ${status.suppressed}，限流抑制 ${status.rateSuppressed}`)
        ui.writeLine(`  待发送队列：${status.pending}${status.sending ? '（正在发送）' : ''}`)
        if (status.offline) {
          const min = Math.round(status.offline.offlineAlertMs / 60000)
          const repeat = status.offline.offlineRepeatMs > 0
            ? `每 ${Math.round(status.offline.offlineRepeatMs / 60000)} 分钟重复`
            : '只提醒一次'
          ui.writeLine(`  离线告警：${status.offline.offlineAlertMs > 0 ? `${min} 分钟未稳定在线后提醒（${repeat}）` : '关闭'}`)
        }
        ui.writeLine(`  定时状态报告：${status.heartbeatHours > 0 ? `每 ${status.heartbeatHours} 小时` : '关闭'}`)
        if (status.lastError) ui.writeLine(`  最近错误：${status.lastError}`, 'warn')
        return
      }
      if (value === 'test') {
        if (!alerts.enabled) {
          ui.writeLine(alerts.initError
            ? `邮件告警初始化失败：${alerts.initError}`
            : '邮件告警未启用：请先在 alert/config.toml 设置 enabled = true，并在 alert/email.toml 填好 SMTP。', 'warn')
          return
        }
        ui.writeLine('正在发送测试邮件...')
        Promise.resolve(runtime.sendTestAlert ? runtime.sendTestAlert() : alerts.sendTest())
          .then((result) => {
            ui.writeLine(result.ok ? '测试邮件已发送，请检查收件箱。' : `测试邮件发送失败：${result.error}`, result.ok ? 'info' : 'error')
          })
          .catch((err) => ui.writeLine(`测试邮件发送失败：${err.message}`, 'error'))
        return
      }
      ui.writeLine('用法：alert [status|test]', 'warn')
    }
  })

  register({
    name: 'clear',
    aliases: ['cls'],
    usage: 'clear',
    description: '清空终端屏幕（保留历史命令）',
    run () {
      ui.clear()
    }
  })

  register({
    name: 'version',
    usage: 'version',
    description: '显示程序与配置版本',
    run () {
      const pkg = require('../package.json')
      ui.writeLine(`mc-bot ${pkg.version}；Minecraft 客户端 ${config.server.version}；Node ${process.version}`)
    }
  })

  register({
    name: 'exit',
    aliases: ['quit', 'q'],
    usage: 'exit',
    description: '断开连接并退出程序',
    run () {
      ui.writeLine('正在退出...', 'warn')
      runtime.requestStop('控制台 exit 命令')
    }
  })

  return {
    names: [...byName.keys()].sort(),
    execute (line) {
      const text = String(line || '').trim()
      if (!text) return
      const space = text.indexOf(' ')
      const name = (space === -1 ? text : text.slice(0, space)).toLowerCase()
      const args = space === -1 ? '' : text.slice(space + 1)
      const entry = byName.get(name)
      if (!entry) {
        ui.writeLine(`未知命令：${name}。输入 help 查看可用命令。`, 'warn')
        return
      }
      try {
        entry.run(args)
      } catch (err) {
        ui.writeLine(`命令执行失败：${err && err.message ? err.message : err}`, 'error')
      }
    }
  }
}

module.exports = { createConsoleCommands }
