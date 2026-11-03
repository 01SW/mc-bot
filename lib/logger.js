'use strict'

// 带时间戳、带文件轮转的日志器。
// 控制台与文件同时输出，文件超过 maxBytes 自动轮转，最多保留 maxFiles 个。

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
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    } catch { /* 目录不可写时只输出到控制台 */ }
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

  _write (level, message) {
    const numeric = LEVELS[level]
    if (numeric < this.level) return
    const line = `[${formatTime()}] [${level.toUpperCase()}] ${message}`
    if (level === 'error' || level === 'warn') console.error(line)
    else console.log(line)
    this._append(line)
  }

  debug (msg) { this._write('debug', msg) }
  info (msg) { this._write('info', msg) }
  warn (msg) { this._write('warn', msg) }
  error (msg) { this._write('error', msg) }
}

module.exports = { Logger, formatTime }
