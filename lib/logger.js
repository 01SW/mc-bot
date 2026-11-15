'use strict'

// 带时间戳、带文件轮转的日志器。
// 控制台与文件同时输出，文件超过 maxBytes 自动轮转，最多保留 maxFiles 个。
// 额外维护一份最近日志内存缓冲，并提供告警回调（供邮件告警使用）。

const fs = require('fs')
const path = require('path')

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 }

function pad (value, width = 2) {
  return String(value).padStart(width, '0')
}

function formatTime (date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

class Logger {
  constructor ({ dir = 'logs', file = 'afk.log', maxBytes = 10 * 1024 * 1024, maxFiles = 5, level = 'info' } = {}) {
    this.level = LEVELS[level] || LEVELS.info
    this.maxBytes = maxBytes
    this.maxFiles = Math.max(1, maxFiles)
    this.filePath = path.resolve(dir, file)
    this.consoleSink = null
    this.alertSink = null
    this.alertSinkMin = LEVELS.error
    // 最近日志环形缓冲：告警邮件里附带上下文，方便不看日志时定位问题
    this.recent = []
    this.recentMax = 200
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    } catch { /* 目录不可写时只输出到控制台 */ }
  }

  /** 当前日志级别名（交互控制台显示用）。 */
  get levelName () {
    for (const [name, value] of Object.entries(LEVELS)) {
      if (value === this.level) return name
    }
    return 'info'
  }

  /** 交互式终端接管控制台输出；传 null 恢复默认的 console.log/error。 */
  setConsoleSink (sink) {
    this.consoleSink = typeof sink === 'function' ? sink : null
  }

  clearConsoleSink () {
    this.consoleSink = null
  }

  /**
   * 注册告警回调：达到 minLevel 的日志会额外回调一次（不影响正常输出）。
   * 回调异常会被吞掉，避免日志系统把主流程带崩。
   */
  setAlertSink (sink, { minLevel = 'error' } = {}) {
    this.alertSink = typeof sink === 'function' ? sink : null
    this.alertSinkMin = LEVELS[minLevel] || LEVELS.error
  }

  clearAlertSink () {
    this.alertSink = null
  }

  /** 最近 count 行日志（用于告警邮件）；count <= 0 时返回空数组。 */
  recentLines (count = 40) {
    const limit = Number(count)
    if (!Number.isFinite(limit) || limit <= 0) return []
    return this.recent.slice(-Math.min(Math.floor(limit), this.recentMax))
  }

  setLevel (level) {
    const numeric = LEVELS[level]
    if (!numeric) return false
    this.level = numeric
    return true
  }

  _rotate () {
    const base = this.filePath
    // 删掉最旧的一份，其余依次后移，然后把当前文件变成 .1
    try { fs.unlinkSync(`${base}.${this.maxFiles - 1}`) } catch { /* 不存在 */ }
    for (let i = this.maxFiles - 2; i >= 1; i--) {
      try { fs.renameSync(`${base}.${i}`, `${base}.${i + 1}`) } catch { /* 不存在 */ }
    }
    try { fs.renameSync(base, `${base}.1`) } catch { /* 不存在 */ }
  }

  _append (line) {
    try {
      const size = fs.existsSync(this.filePath) ? fs.statSync(this.filePath).size : 0
      if (size >= this.maxBytes) this._rotate()
      fs.appendFileSync(this.filePath, line + '\n')
    } catch { /* 落盘失败不影响挂机 */ }
  }

  _write (level, message, meta = {}) {
    const numeric = LEVELS[level]
    if (numeric < this.level) return
    const text = String(message)
    const line = `[${formatTime()}] [${level.toUpperCase()}] ${text}`
    let printed = false
    if (this.consoleSink) {
      try {
        this.consoleSink(level, line)
        printed = true
      } catch { /* 终端异常时退回普通控制台输出 */ }
    }
    if (!printed) {
      if (level === 'error' || level === 'warn') console.error(line)
      else console.log(line)
    }
    this._append(line)

    this.recent.push(line)
    if (this.recent.length > this.recentMax) this.recent.splice(0, this.recent.length - this.recentMax)

    if (this.alertSink && numeric >= this.alertSinkMin && !(meta && meta.silent)) {
      try {
        this.alertSink({ level, message: text, line, meta: meta || {}, at: Date.now() })
      } catch { /* 告警回调不能影响日志 */ }
    }
  }

  debug (msg, meta) { this._write('debug', msg, meta) }
  info (msg, meta) { this._write('info', msg, meta) }
  warn (msg, meta) { this._write('warn', msg, meta) }
  error (msg, meta) { this._write('error', msg, meta) }
}

module.exports = { Logger, formatTime }
