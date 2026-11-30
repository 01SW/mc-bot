'use strict'

// 邮件告警中心。
//
// 负责：
//   * 接收来自主循环/功能模块/日志的告警事件；
//   * 渲染成可读的中文邮件（含运行状态和最近日志）；
//   * 同类告警去重、每小时限流、失败重试、异步队列；
//   * 进程退出前尽量把队列里的邮件发完。
//
// SMTP 细节在 ./email.js；离线判断在 ./offline-monitor.js。
// 告警发送过程本身只写 silent 日志，不会再次触发告警（避免递归）。

const os = require('os')
const { formatTime } = require('../logger')
const { formatDuration } = require('../util/format')
const { createEmailTransport } = require('./email')

const LEVELS = { info: 10, warn: 20, error: 30, critical: 40 }
const LEVEL_LABELS = { info: '提示', warn: '警告', error: '错误', critical: '严重' }
const MAX_QUEUE = 50
const MAX_BODY_CHARS = 16000
const HOURLY_WINDOW_MS = 3600000
const LOG_DEDUPE_MS = 6 * 3600000
const RETRY_DELAY_MS = 2000

let LOCAL_TIME_ZONE = ''
try {
  LOCAL_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || ''
} catch { /* 极老环境没有 Intl */ }

function sleep (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 把数字/空白归一化，便于把“坐标不同但同一类错误”合并成同一条告警。 */
function normalizeKey (text) {
  return String(text || '')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300)
}

function truncate (text, max = MAX_BODY_CHARS) {
  const value = String(text == null ? '' : text)
  return value.length > max ? `${value.slice(0, max)}\n...(内容过长已截断)` : value
}

function escapeHtml (text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function normalizeDetails (details) {
  if (details == null) return []
  const list = Array.isArray(details) ? details : [details]
  const lines = []
  for (const entry of list) {
    if (entry == null) continue
    if (typeof entry === 'string') {
      const text = entry.trim()
      if (text) lines.push(truncate(text, 4000))
      continue
    }
    if (entry instanceof Error) {
      lines.push(truncate(entry.stack || entry.message, 4000))
      continue
    }
    if (typeof entry === 'object') {
      try {
        lines.push(truncate(JSON.stringify(entry), 4000))
      } catch {
        lines.push(String(entry))
      }
      continue
    }
    lines.push(String(entry))
  }
  return lines
}

function formatContext (context = {}) {
  const lines = []
  if (context.account || context.server) {
    lines.push(`账号：${context.account || '(未知)'}    服务器：${context.server || '(未知)'}`)
  }
  if (context.online === true) {
    lines.push(`连接：在线${context.stable ? '（已稳定）' : '（刚连上，尚未确认稳定）'}`)
  } else {
    lines.push('连接：未连接')
  }
  if (context.connectionUptimeMs > 0) lines.push(`本次连接：${formatDuration(context.connectionUptimeMs)}`)
  if (context.position) lines.push(`位置：${context.position}`)
  if (context.health != null || context.food != null) {
    lines.push(`生命 / 饱食度：${context.health ?? '?'} / ${context.food ?? '?'}`)
  }
  if (context.dimension) lines.push(`维度：${context.dimension}`)
  if (context.reconnectAttempt) lines.push(`连续重连次数：${context.reconnectAttempt}`)
  if (context.enabledFeatures && context.enabledFeatures.length) {
    lines.push(`已启用模块：${context.enabledFeatures.join(', ')}`)
  }

  const offline = context.offline
  if (offline && offline.alertCount > 0) {
    lines.push(`离线提醒：已离线 ${formatDuration(offline.elapsedMs)}，这是第 ${offline.alertCount} 次提醒`)
  }

  const last = context.lastDisconnect
  if (last) {
    const when = last.at ? `（${formatTime(new Date(last.at))}）` : ''
    let text = `最近断开：${last.kind || '未知'}${last.detail ? ` - ${last.detail}` : ''}${when}`
    if (last.kickText) text += `；踢出原因：${last.kickText}`
    if (last.lastError) text += `；最后错误：${last.lastError}`
    lines.push(text)
  }
  return lines
}

class AlertService {
  constructor ({ config, logger, transport = null, now = Date.now, hostname = os.hostname(), retryDelayMs = RETRY_DELAY_MS } = {}) {
    this.config = config || {}
    this.logger = logger || null
    this.now = now
    this.hostname = hostname
    this.retryDelayMs = Number.isFinite(retryDelayMs) && retryDelayMs >= 0 ? retryDelayMs : RETRY_DELAY_MS
    this.alertConfig = this.config.alert || {}
    this.emailConfig = this.alertConfig.email || {}
    this.enabled = Boolean(this.alertConfig.enabled)
    this.initError = ''
    this.transport = null
    if (this.enabled) {
      if (transport) {
        this.transport = transport
      } else {
        try {
          this.transport = createEmailTransport(this.emailConfig)
        } catch (err) {
          // 缺少依赖/传输器创建失败时不让整个机器人启动失败；保留错误供 status 查看。
          this.enabled = false
          this.initError = err && err.message ? err.message : String(err)
          this._log('error', `[告警邮件] 初始化失败，本次运行不会发送告警邮件：${this.initError}`)
        }
      }
    }
    this.contextProvider = null
    this.queue = []
    this.pumping = false
    this.accepting = true
    this.closed = false
    this.drainWaiters = []
    this.dedupe = new Map()
    this.hourly = []
    this.sent = 0
    this.failed = 0
    this.suppressed = 0
    this.rateSuppressed = 0
    this.lastError = ''
    this.lastRateLogAt = 0
    this.seq = 0
  }

  /** 由主循环注入：每次发信时读取当前 bot/连接状态。 */
  setContextProvider (provider) {
    this.contextProvider = typeof provider === 'function' ? provider : null
  }

  /**
   * 入队一条告警。
   * @returns {boolean} 是否成功入队（去重/限流/禁用/队列满时返回 false）
   */
  notify (event, options = {}) {
    if (!this.enabled || this.closed || !this.accepting) return false
    const level = LEVELS[options.level] ? options.level : 'error'
    const title = String(options.title || event || '告警').replace(/[\r\n]+/g, ' ').trim() || '告警'
    const message = options.message != null ? String(options.message) : title
    const key = options.dedupeKey || `${event}:${normalizeKey(title)}`
    const dedupeMs = options.dedupeMs != null
      ? Math.max(0, Number(options.dedupeMs) || 0)
      : Math.max(0, Number(this.alertConfig.dedupeMs) || 0)
    const at = this.now()

    const previous = this.dedupe.get(key)
    if (dedupeMs > 0 && previous && at - previous.last < dedupeMs) {
      previous.suppressed += 1
      this.suppressed += 1
      return false
    }
    const suppressed = previous ? previous.suppressed : 0

    if (!this._rateAvailable(at)) {
      this.rateSuppressed += 1
      return false
    }

    const job = {
      id: ++this.seq,
      event: event || 'alert',
      level,
      title,
      message,
      details: normalizeDetails(options.details),
      context: this._context(),
      suppressed,
      at,
      recentLogs: this._recentLogs()
    }
    if (!this._enqueue(job)) return false

    this.dedupe.set(key, { last: at, suppressed: 0 })
    this._pruneDedupe(at, dedupeMs)
    const maxPerHour = Number(this.alertConfig.maxPerHour) || 0
    if (maxPerHour > 0) this.hourly.push(at)
    return true
  }

  /** 日志器 alertSink 回调：把 error/warn 日志转成告警事件。 */
  onLog (record) {
    if (!this.enabled || !record || !record.message) return false
    if (record.meta && record.meta.silent) return false
    if (/^\[告警邮件\]/.test(record.message)) return false
    if (record.level !== 'warn' && record.level !== 'error') return false

    const feature = record.meta && record.meta.feature
    const level = record.level === 'warn' ? 'warn' : 'error'
    const event = (record.meta && record.meta.event) || (feature ? 'feature-error' : 'runtime-error')
    const title = feature ? `功能模块 ${feature} 出现异常` : '机器人运行出现错误'
    const details = []
    if (feature) details.push(`模块：${feature}`)
    details.push(`日志：${record.message}`)

    // 日志类错误往往会在故障期间反复出现；默认至少 6 小时才重复提醒一次，
    // 避免密码错误/网络断开时一夜收到几十封。显式事件（死亡/低血量/离线）不受影响。
    const configuredDedupe = Math.max(0, Number(this.alertConfig.dedupeMs) || 0)
    return this.notify(event, {
      level,
      title: record.level === 'warn' && !feature ? '机器人运行出现警告' : title,
      message: record.message,
      details,
      dedupeKey: `${feature || 'runtime'}:${event}:${normalizeKey(record.message)}`,
      dedupeMs: configuredDedupe > 0 ? Math.max(configuredDedupe, LOG_DEDUPE_MS) : 0
    })
  }

  _rateAvailable (at) {
    const max = Number(this.alertConfig.maxPerHour) || 0
    if (max <= 0) return true
    this.hourly = this.hourly.filter((time) => at - time < HOURLY_WINDOW_MS)
    if (this.hourly.length < max) return true
    if (at - this.lastRateLogAt > 600000) {
      this.lastRateLogAt = at
      this._log('warn', `[告警邮件] 已达到每小时上限 ${max} 封，后续告警暂不发送`)
    }
    return false
  }

  _pruneDedupe (at, dedupeMs) {
    if (this.dedupe.size <= 500) return
    const keepMs = Math.max(dedupeMs, HOURLY_WINDOW_MS)
    for (const [key, value] of this.dedupe) {
      if (at - value.last > keepMs) this.dedupe.delete(key)
    }
  }

  _enqueue (job) {
    if (this.closed || !this.accepting) return false
    if (this.queue.length >= MAX_QUEUE) {
      this.suppressed += 1
      this._log('warn', `[告警邮件] 待发送队列已满（${MAX_QUEUE}），丢弃：${job.title}`)
      return false
    }
    this.queue.push(job)
    this._pump()
    return true
  }

  async _pump () {
    if (this.pumping) return
    this.pumping = true
    try {
      while (this.queue.length) {
        const job = this.queue.shift()
        try {
          await this._deliver(job)
        } catch (err) {
          this.failed++
          this.lastError = err && err.message ? err.message : String(err)
          this._log('warn', `[告警邮件] 处理告警 #${job.id} 失败：${this.lastError}`)
        }
      }
    } finally {
      this.pumping = false
      const waiters = this.drainWaiters.splice(0)
      for (const finish of waiters) {
        try { finish() } catch { /* 忽略 */ }
      }
    }
  }

  async _deliver (job) {
    const mail = this._render(job)
    let lastError = null
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this._send(mail)
        this.sent++
        this._log('info', `[告警邮件] 已发送 #${job.id}：${job.title}`)
        return true
      } catch (err) {
        lastError = err
        if (attempt === 0) await sleep(this.retryDelayMs)
      }
    }
    this.failed++
    this.lastError = lastError && lastError.message ? lastError.message : String(lastError)
    this._log('warn', `[告警邮件] 发送失败 #${job.id}（${job.title}）：${this.lastError}`)
    return false
  }

  _send (mail) {
    const timeoutMs = Math.max(5000, Number(this.emailConfig.timeoutMs) || 20000) + 5000
    return new Promise((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        reject(new Error(`SMTP 发送超时（${timeoutMs}ms）`))
      }, timeoutMs)
      Promise.resolve()
        .then(() => this.transport.send(mail))
        .then(
          (value) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve(value)
          },
          (err) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            reject(err)
          }
        )
    })
  }

  _render (job) {
    const text = this._body(job)
    return {
      subject: this._subject(job),
      text,
      html: `<pre style="font-family:Consolas,'Courier New',monospace;font-size:13px;line-height:1.5;white-space:pre-wrap;word-break:break-word">${escapeHtml(text)}</pre>`
    }
  }

  _subject (job) {
    const prefix = String(this.emailConfig.subjectPrefix || '[mc-bot]')
    const label = LEVEL_LABELS[job.level] || '告警'
    const context = job.context || {}
    const who = context.account
      ? ` - ${context.account}${context.server ? ` @ ${context.server}` : ''}`
      : ''
    return truncate(`${prefix}[${label}] ${job.title}${who}`, 200).replace(/[\r\n]+/g, ' ')
  }

  _body (job) {
    const lines = [
      'mc-bot 告警邮件',
      '================',
      `告警编号：#${String(job.id).padStart(6, '0')}`,
      `时间：${formatTime(new Date(job.at))}${LOCAL_TIME_ZONE ? `（${LOCAL_TIME_ZONE}）` : ''}`,
      `级别：${LEVEL_LABELS[job.level] || '告警'}（${String(job.level).toUpperCase()}）`,
      `事件：${job.event}`,
      `主机：${this.hostname}（pid ${process.pid}）`,
      ''
    ]
    lines.push('运行状态', '--------', ...formatContext(job.context))

    if (job.message && job.message !== job.title) {
      lines.push('', '摘要', '----', truncate(job.message, 4000))
    }
    if (job.details.length) {
      lines.push('', '详情', '----', ...job.details.map((line) => `- ${line}`))
    }
    if (job.suppressed > 0) {
      lines.push('', `说明：同类告警在去重窗口内另有 ${job.suppressed} 次没有单独发送。`)
    }
    if (job.recentLogs) {
      lines.push('', `最近日志（最多 ${this._recentLogCount()} 行）`, '--------------------', job.recentLogs)
    }
    lines.push('', '--', '本邮件由 mc-bot 自动发送，请勿直接回复。')
    return truncate(lines.join('\n'))
  }

  async sendTest () {
    if (this.initError) {
      return { ok: false, error: `邮件告警初始化失败：${this.initError}` }
    }
    if (!this.enabled) {
      return { ok: false, error: '邮件告警未启用（alert/config.toml 的 enabled = false）' }
    }
    if (this.closed || !this.accepting) {
      return { ok: false, error: '告警服务正在关闭' }
    }
    if (!this.transport) {
      return { ok: false, error: '没有可用的 SMTP 传输器' }
    }
    const job = {
      id: ++this.seq,
      event: 'test-email',
      level: 'info',
      title: '测试邮件',
      message: '这是一封 mc-bot 测试邮件。收到它说明 SMTP 配置可用，之后的告警会发送到这个邮箱。',
      details: [
        `SMTP：${this.emailConfig.host}:${this.emailConfig.port}（${this.emailConfig.secure ? '隐式 TLS' : this.emailConfig.requireTLS !== false ? 'STARTTLS' : '明文'}）`,
        `收件人：${(this.emailConfig.to || []).join(', ')}`
      ],
      context: this._context(),
      suppressed: 0,
      at: this.now(),
      recentLogs: this._recentLogs()
    }
    try {
      await this._send(this._render(job))
      this.sent++
      this._log('info', `[告警邮件] 测试邮件已发送到 ${(this.emailConfig.to || []).join(', ')}`)
      return { ok: true }
    } catch (err) {
      this.failed++
      this.lastError = err && err.message ? err.message : String(err)
      this._log('warn', `[告警邮件] 测试邮件发送失败：${this.lastError}`)
      return { ok: false, error: this.lastError }
    }
  }

  /** 等待队列清空；超时返回 false。 */
  async flush (timeoutMs = 5000) {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0)
    while (this.pumping || this.queue.length) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return false
      await new Promise((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(finish, remaining)
        this.drainWaiters.push(finish)
      })
    }
    return true
  }

  /** 停止接收新告警，尽量发完队列后关闭 SMTP。 */
  async close (timeoutMs = 5000) {
    if (this.closed) return true
    this.accepting = false
    const drained = await this.flush(timeoutMs)
    this.closed = true
    try {
      if (this.transport && typeof this.transport.close === 'function') await this.transport.close()
    } catch { /* 关闭失败不影响退出 */ }
    return drained
  }

  status () {
    const at = this.now()
    const offline = this.alertConfig.offlineAlertMs != null
      ? { offlineAlertMs: Number(this.alertConfig.offlineAlertMs) || 0, offlineRepeatMs: Number(this.alertConfig.offlineRepeatMs) || 0 }
      : null
    return {
      enabled: this.enabled,
      initError: this.initError,
      host: this.emailConfig.host || '',
      port: this.emailConfig.port || 0,
      secure: this.emailConfig.secure === true,
      requireTLS: this.emailConfig.requireTLS !== false,
      recipients: Array.isArray(this.emailConfig.to) ? this.emailConfig.to.slice() : [],
      minLevel: this.alertConfig.minLevel || 'error',
      pending: this.queue.length,
      sending: this.pumping,
      sent: this.sent,
      failed: this.failed,
      suppressed: this.suppressed,
      rateSuppressed: this.rateSuppressed,
      lastError: this.lastError,
      offline,
      heartbeatHours: Number(this.alertConfig.heartbeatHours) || 0,
      at
    }
  }

  _recentLogCount () {
    const count = Number(this.alertConfig.includeRecentLogs)
    return Number.isFinite(count) && count > 0 ? Math.min(count, 200) : 0
  }

  _recentLogs () {
    const count = this._recentLogCount()
    if (!count || !this.logger || typeof this.logger.recentLines !== 'function') return ''
    try {
      return this.logger.recentLines(count).join('\n')
    } catch {
      return ''
    }
  }

  _context () {
    if (typeof this.contextProvider !== 'function') return {}
    try {
      return this.contextProvider() || {}
    } catch {
      return {}
    }
  }

  _log (level, message) {
    if (!this.logger || typeof this.logger[level] !== 'function') return
    try {
      this.logger[level](message, { silent: true })
    } catch { /* 日志失败不影响告警 */ }
  }
}

function createAlertService (options) {
  return new AlertService(options)
}

module.exports = {
  AlertService,
  createAlertService,
  normalizeKey,
  LEVELS,
  LEVEL_LABELS
}
