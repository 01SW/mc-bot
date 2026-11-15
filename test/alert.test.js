'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const net = require('node:net')
const { EventEmitter } = require('node:events')
const toml = require('@iarna/toml')

const { loadConfig } = require('../lib/config')
const { createAlertService } = require('../lib/alerts')
const { createEmailTransport } = require('../lib/alerts/email')
const { OfflineMonitor } = require('../lib/alerts/offline-monitor')
const { Logger } = require('../lib/logger')
const { createConsoleCommands } = require('../lib/console-commands')
const { buildDeathAlert } = require('../lib/connection')
const deathRespawn = require('../lib/features/death-respawn')
const healthAlert = require('../lib/features/health-alert')

function alertConfig (overrides = {}) {
  const base = {
    enabled: true,
    minLevel: 'error',
    dedupeMs: 1000,
    maxPerHour: 0,
    includeRecentLogs: 5,
    startupNotify: false,
    shutdownNotify: false,
    offlineAlertMs: 600000,
    offlineRepeatMs: 0,
    heartbeatHours: 0,
    email: {
      host: 'smtp.example.com',
      port: 465,
      secure: true,
      user: 'bot@example.com',
      password: 'secret',
      from: '',
      to: ['admin@example.com'],
      subjectPrefix: '[mc-bot]',
      timeoutMs: 5000,
      tlsRejectUnauthorized: true
    }
  }
  const merged = Object.assign({}, base, overrides)
  merged.email = Object.assign({}, base.email, overrides.email || {})
  return merged
}

function loadWith (alertOverrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-bot-alert-'))
  const file = path.join(dir, 'config.toml')
  fs.writeFileSync(file, toml.stringify({
    auth: { mode: 'offline', username: 'Tester' },
    alert: alertConfig(alertOverrides)
  }))
  try {
    return loadConfig(file)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function fakeLogger (recent = []) {
  const lines = []
  return {
    lines,
    recentLines (count) { return recent.slice(-count) },
    debug (msg, meta) { lines.push(['debug', msg, meta]) },
    info (msg, meta) { lines.push(['info', msg, meta]) },
    warn (msg, meta) { lines.push(['warn', msg, meta]) },
    error (msg, meta) { lines.push(['error', msg, meta]) }
  }
}

function fakeTransport ({ failures = 0 } = {}) {
  return {
    sent: [],
    attempts: 0,
    async send (mail) {
      this.attempts++
      if (this.attempts <= failures) throw new Error('smtp down')
      this.sent.push(mail)
      return { messageId: 'test' }
    },
    async close () {}
  }
}

function startSmtpServer () {
  return new Promise((resolve, reject) => {
    const messages = []
    const server = net.createServer((socket) => {
      let buffer = ''
      let inData = false
      let data = ''
      socket.setEncoding('utf8')
      socket.on('error', () => {})
      socket.write('220 localhost ESMTP\r\n')
      socket.on('data', (chunk) => {
        buffer += chunk
        while (true) {
          if (inData) {
            const end = buffer.indexOf('\r\n.\r\n')
            if (end === -1) return
            data += buffer.slice(0, end)
            buffer = buffer.slice(end + 5)
            messages.push(data)
            data = ''
            inData = false
            socket.write('250 OK\r\n')
            continue
          }
          const end = buffer.indexOf('\r\n')
          if (end === -1) return
          const line = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          const upper = line.toUpperCase()
          if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
            socket.write('250-localhost\r\n250 SIZE 10485760\r\n')
          } else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO')) {
            socket.write('250 OK\r\n')
          } else if (upper === 'DATA') {
            inData = true
            socket.write('354 End data with <CR><LF>.<CR><LF>\r\n')
          } else if (upper === 'QUIT') {
            socket.write('221 Bye\r\n')
            socket.end()
          } else {
            socket.write('250 OK\r\n')
          }
        }
      })
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, messages })
    })
  })
}

function fakeUi () {
  const lines = []
  return {
    lines,
    writeLine (text, level = 'info') { lines.push({ text, level }) },
    clear () {},
    text () { return lines.map((line) => line.text).join('\n') }
  }
}

function sampleContext () {
  return {
    account: 'Tester',
    server: 'mc.example.com:25565',
    online: true,
    stable: true,
    connectionUptimeMs: 125000,
    position: '1.0, 64.0, -2.0',
    health: 20,
    food: 18,
    reconnectAttempt: 0,
    enabledFeatures: ['autoEat'],
    lastDisconnect: null
  }
}

test('SMTP 传输器：端口/TLS/认证/发件人/收件人参数正确', async () => {
  let options = null
  let mail = null
  const fakeNodemailer = {
    createTransport (opts) {
      options = opts
      return {
        async sendMail (message) { mail = message; return { messageId: 'x' } },
        close () {}
      }
    }
  }
  const transport = createEmailTransport({
    host: 'smtp.example.com',
    port: 587,
    secure: false,
    requireTLS: true,
    user: 'bot@example.com',
    password: 'secret',
    from: '',
    to: ['admin@example.com'],
    timeoutMs: 5000,
    tlsRejectUnauthorized: false
  }, { nodemailerModule: fakeNodemailer })

  assert.strictEqual(options.host, 'smtp.example.com')
  assert.strictEqual(options.port, 587)
  assert.strictEqual(options.secure, false)
  assert.strictEqual(options.requireTLS, true)
  assert.deepStrictEqual(options.auth, { user: 'bot@example.com', pass: 'secret' })
  assert.strictEqual(options.tls.rejectUnauthorized, false)
  assert.strictEqual(options.disableFileAccess, true)
  assert.strictEqual(options.connectionTimeout, 5000)

  await transport.send({ subject: '主题', text: '正文', html: '<b>正文</b>' })
  assert.strictEqual(mail.from, 'bot@example.com')
  assert.deepStrictEqual(mail.to, ['admin@example.com'])
  assert.strictEqual(mail.subject, '主题')
  assert.strictEqual(mail.text, '正文')
})

test('真实 SMTP 会话：测试邮件可以通过 nodemailer 发出', async () => {
  const smtp = await startSmtpServer()
  try {
    const config = loadWith({
      email: {
        host: '127.0.0.1',
        port: smtp.port,
        secure: false,
        requireTLS: false,
        user: '',
        password: '',
        from: 'bot@example.com',
        to: ['admin@example.com'],
        timeoutMs: 5000
      }
    })
    const alerts = createAlertService({ config, logger: fakeLogger() })
    const result = await alerts.sendTest()
    assert.strictEqual(result.ok, true, result.error)
    assert.strictEqual(smtp.messages.length, 1)
    assert.match(smtp.messages[0], /X-MC-Bot-Alert: 1/i)
    assert.match(smtp.messages[0], /Subject:/i)
    await alerts.close(1000)
  } finally {
    await new Promise((resolve) => smtp.server.close(resolve))
  }
})

test('邮件告警配置：默认关闭，启用后 to 支持字符串并自动补 from', () => {
  const disabled = loadWith({ enabled: false, email: { host: '', to: [] } })
  assert.strictEqual(disabled.alert.enabled, false)
  assert.deepStrictEqual(disabled.alert.email.to, [])

  const config = loadWith({ email: { to: 'admin@example.com', from: '' } })
  assert.strictEqual(config.alert.enabled, true)
  assert.deepStrictEqual(config.alert.email.to, ['admin@example.com'])
  assert.strictEqual(config.alert.email.from, 'bot@example.com')
})

test('邮件告警配置：启用时缺少 host/收件人/非法地址都会在 --check 阶段报错', () => {
  assert.throws(() => loadWith({ email: { host: '' } }), /alert\.email\.host/)
  assert.throws(() => loadWith({ email: { to: [] } }), /alert\.email\.to/)
  assert.throws(() => loadWith({ email: { to: ['not-an-email'] } }), /alert\.email\.to/)
  assert.throws(() => loadWith({ email: { port: 70000 } }), /alert\.email\.port/)
  assert.throws(() => loadWith({ email: { requireTLS: 'yes' } }), /alert\.email\.requireTLS/)
  assert.throws(() => loadWith({ minLevel: 'debug' }), /alert\.minLevel/)
})

test('告警中心渲染中文邮件，包含运行状态、详情和最近日志', async () => {
  const config = loadWith()
  const logger = fakeLogger(['[2026-01-01] [WARN] 最近一条日志'])
  const transport = fakeTransport()
  const alerts = createAlertService({ config, logger, transport, now: () => 1700000000000, hostname: 'test-host' })
  alerts.setContextProvider(sampleContext)

  const queued = alerts.notify('bot-death', {
    level: 'error',
    title: '机器人死亡',
    message: '角色在游戏中死亡。',
    details: ['死亡位置：1.0, 64.0, -2.0', '处理：1.5s 后自动重生'],
    dedupeKey: 'bot-death'
  })
  assert.strictEqual(queued, true)
  assert.strictEqual(await alerts.flush(2000), true)

  assert.strictEqual(transport.sent.length, 1)
  const mail = transport.sent[0]
  assert.match(mail.subject, /^\[mc-bot\]\[错误\] 机器人死亡 - Tester @ mc\.example\.com:25565/)
  assert.match(mail.text, /告警编号：#000001/)
  assert.match(mail.text, /主机：test-host/)
  assert.match(mail.text, /账号：Tester/)
  assert.match(mail.text, /位置：1\.0, 64\.0, -2\.0/)
  assert.match(mail.text, /死亡位置：1\.0, 64\.0, -2\.0/)
  assert.match(mail.text, /最近日志/)
  assert.match(mail.text, /最近一条日志/)
  assert.match(mail.html, /<pre/)
  await alerts.close(1000)
})

test('同类告警在去重窗口内只发一封，并在下一封里说明被抑制次数', async () => {
  let now = 0
  const config = loadWith({ dedupeMs: 1000, includeRecentLogs: 0 })
  const transport = fakeTransport()
  const alerts = createAlertService({ config, logger: fakeLogger(), transport, now: () => now })

  alerts.notify('test-event', { title: '同类事件', dedupeKey: 'same' })
  alerts.notify('test-event', { title: '同类事件', dedupeKey: 'same' })
  assert.strictEqual(await alerts.flush(2000), true)
  assert.strictEqual(transport.sent.length, 1)

  now = 2000
  alerts.notify('test-event', { title: '同类事件', dedupeKey: 'same' })
  assert.strictEqual(await alerts.flush(2000), true)
  assert.strictEqual(transport.sent.length, 2)
  assert.match(transport.sent[1].text, /另有 1 次没有单独发送/)
  await alerts.close(1000)
})

test('每小时发送上限会抑制超出部分，避免故障时刷屏', async () => {
  let now = 0
  const config = loadWith({ maxPerHour: 2, dedupeMs: 0, includeRecentLogs: 0 })
  const transport = fakeTransport()
  const alerts = createAlertService({ config, logger: fakeLogger(), transport, now: () => now })

  for (let i = 1; i <= 4; i++) {
    alerts.notify(`event-${i}`, { title: `事件 ${i}` })
  }
  assert.strictEqual(await alerts.flush(2000), true)
  assert.strictEqual(transport.sent.length, 2)
  assert.strictEqual(alerts.status().rateSuppressed, 2)

  now = 3600000
  alerts.notify('event-after-hour', { title: '一小时后的告警' })
  assert.strictEqual(await alerts.flush(2000), true)
  assert.strictEqual(transport.sent.length, 3)
  await alerts.close(1000)
})

test('日志类告警至少 6 小时才重复，避免故障期间刷屏', async () => {
  let now = 0
  const config = loadWith({ dedupeMs: 1000, includeRecentLogs: 0 })
  const transport = fakeTransport()
  const alerts = createAlertService({ config, logger: fakeLogger(), transport, now: () => now })

  const record = { level: 'error', message: '模块执行失败', meta: { feature: 'treeFarm' } }
  alerts.onLog(record)
  assert.strictEqual(await alerts.flush(2000), true)
  assert.strictEqual(transport.sent.length, 1)

  now = 2 * 3600000
  alerts.onLog(record)
  assert.strictEqual(await alerts.flush(2000), true)
  assert.strictEqual(transport.sent.length, 1, '6 小时内同一条日志不重复发')

  now = 6 * 3600000 + 1
  alerts.onLog(record)
  assert.strictEqual(await alerts.flush(2000), true)
  assert.strictEqual(transport.sent.length, 2)
  await alerts.close(1000)
})

test('日志 error 会自动转成告警，带上模块名；silent 日志不会触发', async () => {
  const config = loadWith({ includeRecentLogs: 5 })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-bot-alert-log-'))
  const logger = new Logger({ dir, file: 'test.log' })
  logger.setConsoleSink(() => {})
  const transport = fakeTransport()
  const alerts = createAlertService({ config, logger, transport, now: () => 1700000000000 })
  logger.setAlertSink((record) => alerts.onLog(record), { minLevel: 'error' })

  logger.error('模块执行失败：容器不可用', { feature: 'treeFarm', event: 'feature-error' })
  logger.error('这条不应该触发告警', { silent: true })
  assert.strictEqual(await alerts.flush(2000), true)

  assert.strictEqual(transport.sent.length, 1)
  const mail = transport.sent[0]
  assert.match(mail.subject, /功能模块 treeFarm 出现异常/)
  assert.match(mail.text, /模块：treeFarm/)
  assert.match(mail.text, /容器不可用/)
  assert.ok(logger.recentLines(5).some((line) => line.includes('这条不应该触发告警')))
  await alerts.close(1000)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('测试邮件可以成功发送；发送失败会返回错误而不是抛异常', async () => {
  const config = loadWith()
  const okTransport = fakeTransport()
  const ok = createAlertService({ config, logger: fakeLogger(), transport: okTransport })
  const okResult = await ok.sendTest()
  assert.strictEqual(okResult.ok, true)
  assert.strictEqual(okTransport.sent.length, 1)
  assert.match(okTransport.sent[0].subject, /测试邮件/)
  await ok.close(1000)

  const badTransport = fakeTransport({ failures: 10 })
  const bad = createAlertService({ config, logger: fakeLogger(), transport: badTransport, retryDelayMs: 1 })
  const badResult = await bad.sendTest()
  assert.strictEqual(badResult.ok, false)
  assert.match(badResult.error, /smtp down/)
  await bad.close(1000)
})

test('告警发送失败会重试一次，最终失败只记录错误不影响主流程', async () => {
  const config = loadWith({ includeRecentLogs: 0 })
  const transport = fakeTransport({ failures: 10 })
  const logger = fakeLogger()
  const alerts = createAlertService({ config, logger, transport, retryDelayMs: 1 })

  assert.strictEqual(alerts.notify('test-event', { title: '会失败的邮件' }), true)
  assert.strictEqual(await alerts.flush(2000), true)
  assert.strictEqual(transport.attempts, 2)
  assert.strictEqual(alerts.status().failed, 1)
  assert.match(alerts.status().lastError, /smtp down/)
  assert.ok(logger.lines.some(([level, msg]) => level === 'warn' && /发送失败/.test(msg)))
  await alerts.close(1000)
})

test('离线监控：超过阈值才提醒，稳定在线后发恢复通知并重新计时', () => {
  let now = 0
  const events = []
  const monitor = new OfflineMonitor({
    offlineAlertMs: 100,
    repeatMs: 0,
    stableMs: 50,
    now: () => now,
    onOffline: (state) => events.push({ type: 'offline', state }),
    onRecovered: (state) => events.push({ type: 'recovered', state })
  })

  monitor.tick(99)
  assert.strictEqual(events.length, 0)
  monitor.tick(100)
  assert.strictEqual(events.length, 1)
  assert.strictEqual(events[0].state.count, 1)

  monitor.tick(1000)
  assert.strictEqual(events.length, 1, 'repeatMs=0 时只提醒一次')

  now = 1000
  monitor.markOnline({ position: '1.0, 64.0, 2.0' })
  now = 1050
  monitor.tick()
  assert.strictEqual(events.length, 2)
  assert.strictEqual(events[1].type, 'recovered')
  assert.strictEqual(events[1].state.downtimeMs, 1000)
  assert.strictEqual(monitor.status().stable, true)

  monitor.markOffline({ kind: 'kicked', detail: '测试断开' })
  now = 1149
  monitor.tick()
  assert.strictEqual(events.length, 2, '新一段离线要重新计时')
  now = 1150
  monitor.tick()
  assert.strictEqual(events.length, 3)
  assert.strictEqual(events[2].state.info.kind, 'kicked')
})

test('离线监控：短暂连上但未稳定时仍继续累计，恢复稳定后才解除告警', () => {
  let now = 0
  const events = []
  const monitor = new OfflineMonitor({
    offlineAlertMs: 100,
    stableMs: 50,
    now: () => now,
    onOffline: (state) => events.push({ type: 'offline', state }),
    onRecovered: (state) => events.push({ type: 'recovered', state })
  })

  monitor.tick(100)
  assert.strictEqual(events[0].type, 'offline')

  now = 110
  monitor.markOnline({})
  monitor.tick()
  assert.strictEqual(events.length, 1, '刚连上还不算恢复')

  now = 160
  monitor.tick()
  assert.strictEqual(events[1].type, 'recovered')
  assert.strictEqual(events[1].state.downtimeMs, 110)
})

test('控制台 alert status/test 可以查看状态并发送测试邮件', async () => {
  const config = loadWith()
  const transport = fakeTransport()
  const alerts = createAlertService({ config, logger: fakeLogger(), transport })
  const ui = fakeUi()
  const commands = createConsoleCommands({
    config,
    logger: { levelName: 'info', setLevel: () => true },
    ui,
    runtime: {
      getAlerts: () => alerts,
      sendTestAlert: () => alerts.sendTest()
    }
  })

  commands.execute('alert status')
  assert.match(ui.text(), /邮件告警：启用/)
  assert.match(ui.text(), /收件人：admin@example\.com/)
  assert.match(ui.text(), /SMTP：smtp\.example\.com:465/)

  commands.execute('alert test')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.match(ui.text(), /测试邮件已发送/)
  assert.strictEqual(transport.sent.length, 1)
  await alerts.close(1000)
})

test('连接层的死亡告警内容完整，不依赖 deathRespawn 是否开启', () => {
  const bot = {
    entity: { position: { x: 1, y: 64, z: -2 } },
    game: { dimension: 'minecraft:overworld' },
    health: 0,
    food: 12
  }
  const alert = buildDeathAlert(bot, Date.now() - 5000)
  assert.strictEqual(alert.event, 'bot-death')
  assert.strictEqual(alert.options.level, 'error')
  assert.strictEqual(alert.options.dedupeKey, 'bot-death')
  assert.ok(alert.options.details.some((line) => line.includes('1.0, 64.0, -2.0')))
  assert.ok(alert.options.details.some((line) => line.includes('minecraft:overworld')))
  assert.ok(alert.options.details.some((line) => line.includes('生命 / 饱食度：0 / 12')))
})

test('deathRespawn 模块仍然负责自动重生', () => {
  const bot = new EventEmitter()
  bot.entity = { position: { x: 1, y: 64, z: -2 } }
  bot.game = { dimension: 'minecraft:overworld' }
  bot.health = 0
  bot.food = 12
  let respawned = 0
  bot.respawn = () => { respawned++ }

  const warnings = []
  const control = {
    startedAt: Date.now() - 5000,
    isActive: () => true,
    later: (ms, fn) => { fn(); return () => {} }
  }
  const instance = deathRespawn.create({
    bot,
    logger: { warn: (msg, meta) => warnings.push({ msg, meta }) },
    featureConfig: { delayMs: 0 },
    control
  })
  instance.start()
  bot.emit('death')

  assert.strictEqual(respawned, 1)
  assert.strictEqual(warnings[0].meta.silent, true)
  instance.stop()
})

test('低血量模块只在跨过阈值时发一封，恢复后再次跨过会重新告警', () => {
  const bot = new EventEmitter()
  bot.entity = { position: { x: 1, y: 64, z: -2 } }
  bot.health = 8
  bot.food = 15

  const calls = []
  const control = { isActive: () => true }
  const instance = healthAlert.create({
    bot,
    logger: { warn: () => {} },
    featureConfig: { threshold: 10 },
    control,
    alerts: { notify: (event, options) => calls.push({ event, options }) }
  })
  instance.start()

  bot.emit('health')
  bot.emit('health')
  assert.strictEqual(calls.length, 1)
  assert.strictEqual(calls[0].event, 'low-health')
  assert.strictEqual(calls[0].options.level, 'warn')

  bot.health = 0
  bot.emit('health')
  assert.strictEqual(calls.length, 1, '死亡由死亡告警负责，低血量不重复发')

  bot.health = 20
  bot.emit('health')
  bot.health = 8
  bot.emit('health')
  assert.strictEqual(calls.length, 2)
  instance.stop()
})
