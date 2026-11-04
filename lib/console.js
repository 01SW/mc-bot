'use strict'

// 交互式终端控制台。
//
// 目标：日志正常向上滚动，底部始终保留可输入的命令行，类似 Linux shell。
// 只在 stdin/stdout 都是 TTY 时启用；后台/管道/systemd 模式会自动退回普通日志。
//
// 实现方式是最小化的 readline + ANSI 重绘，不依赖第三方 TUI 库：
//   1. 新日志到达时，先擦掉当前输入行（含折行），打印日志；
//   2. 再用 readline 的 prompt(true) 把输入行和光标位置恢复；
//   3. 终端宽度、中文宽字符、折行由 readline 自己计算。

const fs = require('fs')
const path = require('path')
const readline = require('readline')
const util = require('util')

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[90m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m'
}

const LEVEL_STYLE = {
  debug: ANSI.dim,
  info: '',
  warn: ANSI.yellow,
  error: ANSI.red
}

// 聊天内容可能来自服务端/其他玩家，先去掉 ANSI/OSC 控制序列，防止终端被注入。
const OSC_PATTERN = /\x1b\][^\x07]*(?:\x07|\x1b\\)/g
const CSI_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]/g
const ESC_PATTERN = /\x1b[@-_]/g
const CONTROL_PATTERN = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g

function sanitizeText (text) {
  return String(text)
    .replace(OSC_PATTERN, '')
    .replace(CSI_PATTERN, '')
    .replace(ESC_PATTERN, '')
    .replace(/\r/g, '')
    .replace(CONTROL_PATTERN, '')
}

function colorEnabled (output = process.stdout) {
  if (process.env.NO_COLOR) return false
  if (process.env.FORCE_COLOR === '0') return false
  if (process.env.TERM === 'dumb') return false
  return Boolean(output.isTTY)
}

function isInteractiveTTY (input = process.stdin, output = process.stdout) {
  return Boolean(input.isTTY && output.isTTY && process.env.TERM !== 'dumb')
}

class ConsoleUI {
  constructor ({
    input = process.stdin,
    output = process.stdout,
    prompt = 'mc-bot> ',
    colors = colorEnabled(output),
    historyFile = null,
    onCommand = null,
    onExit = null,
    onDetach = null
  } = {}) {
    this.input = input
    this.output = output
    this.promptPlain = prompt
    this.prompt = colors ? `${ANSI.cyan}${prompt}${ANSI.reset}` : prompt
    this.colors = colors
    this.historyFile = historyFile
    this.onCommand = onCommand
    this.onExit = onExit
    this.onDetach = onDetach
    this.rl = null
    this.started = false
    this.closed = false
    this.consoleHooked = false
    this.originalConsole = null
    this.pending = []
    this.flushScheduled = false
    this.lastCtrlC = 0
    this.exitRequested = false
    this.commandNames = []
  }

  setCommandHandler (fn) {
    this.onCommand = fn
  }

  setCommandNames (names) {
    this.commandNames = Array.isArray(names) ? names.slice() : []
  }

  start () {
    if (this.started) return false
    if (!this.input.isTTY || !this.output.isTTY) {
      throw new Error('交互控制台需要 TTY 环境')
    }

    this.started = true
    this._hookConsole()

    const completer = (line) => this._complete(line)
    this.rl = readline.createInterface({
      input: this.input,
      output: this.output,
      terminal: true,
      historySize: 200,
      removeHistoryDuplicates: true,
      completer
    })
    this.rl.setPrompt(this.prompt)
    const history = this._loadHistory()
    if (history.length) this.rl.history = history

    this.rl.on('line', (line) => this._handleLine(line))
    this.rl.on('SIGINT', () => this._handleSigint())
    this.rl.on('close', () => this._handleClose())

    this.output.write('\n' + this._style('交互控制台已启用：输入 help 查看命令，exit 退出；Ctrl+C 两次退出', 'dim') + '\n')
    this.rl.prompt()
    return true
  }

  stop () {
    if (!this.started || this.closed) return
    this.closed = true
    this.pending.length = 0
    this._saveHistory()
    this._restoreConsole()

    const rl = this.rl
    this.rl = null
    if (rl) {
      const prevRows = rl.prevRows || 0
      if (prevRows > 0) readline.moveCursor(this.output, 0, -prevRows)
      readline.cursorTo(this.output, 0)
      readline.clearScreenDown(this.output)
      try { rl.close() } catch { /* 已关闭 */ }
    }
    if (this.colors) this.output.write(ANSI.reset)
    this.output.write('\n')
  }

  writeLog (level, line) {
    this._queue(String(line), level)
  }

  writeLine (text, level = 'info') {
    this._queue(String(text), level)
  }

  clear () {
    this.pending.length = 0
    if (!this.rl || this.closed) {
      this.output.write('\x1b[2J\x1b[H')
      return
    }
    this.output.write('\x1b[2J\x1b[H')
    this.rl.prevRows = 0
    this.rl.prompt(true)
  }

  _style (text, level) {
    if (!this.colors) return text
    const prefix = LEVEL_STYLE[level] || ''
    return prefix ? `${prefix}${text}${ANSI.reset}` : text
  }

  _queue (text, level) {
    const lines = sanitizeText(text).split('\n')
    for (const line of lines) {
      this.pending.push(this._style(line, level))
    }
    if (!this.started || this.closed || !this.rl) {
      this.output.write(this.pending.splice(0).join('\n') + '\n')
      return
    }
    this._scheduleFlush()
  }

  _scheduleFlush () {
    if (this.flushScheduled) return
    this.flushScheduled = true
    setImmediate(() => {
      this.flushScheduled = false
      this._flush()
    })
  }

  _flush () {
    if (!this.pending.length) return
    const lines = this.pending.splice(0)
    if (!this.rl || this.closed) {
      this.output.write(lines.join('\n') + '\n')
      return
    }

    const rl = this.rl
    const prevRows = rl.prevRows || 0
    if (prevRows > 0) readline.moveCursor(this.output, 0, -prevRows)
    readline.cursorTo(this.output, 0)
    readline.clearScreenDown(this.output)
    this.output.write(lines.join('\n') + '\n')
    rl.prevRows = 0
    rl.prompt(true)
  }

  _handleLine (line) {
    if (this.closed || !this.rl) return
    this.rl.prevRows = 0
    const text = line.trim()
    if (!text) {
      this.rl.prompt()
      return
    }

    try {
      const result = this.onCommand ? this.onCommand(text) : undefined
      if (result && typeof result.then === 'function') {
        result.catch((err) => this.writeLine(`命令执行失败：${err && err.message ? err.message : err}`, 'error'))
      }
    } catch (err) {
      this.writeLine(`命令执行失败：${err && err.message ? err.message : err}`, 'error')
    }

    if (!this.closed && this.rl) this.rl.prompt()
  }

  _handleSigint () {
    if (this.closed || !this.rl) return
    if (this.rl.line) {
      // 和 shell 的 Ctrl+C 一样：先清空当前输入，不退出程序
      this.rl.write(null, { ctrl: true, name: 'u' })
      this.lastCtrlC = 0
      return
    }

    const now = Date.now()
    if (now - this.lastCtrlC < 1500) {
      this.exitRequested = true
      this.writeLine('正在退出...', 'warn')
      if (typeof this.onExit === 'function') this.onExit()
      return
    }

    this.lastCtrlC = now
    this.writeLine('再按一次 Ctrl+C 退出（或输入 exit）', 'warn')
  }

  _handleClose () {
    if (this.closed) return
    const detach = this.onDetach
    this.output.write('\n' + this._style('控制台输入已关闭（EOF），机器人继续运行；后续日志直接输出。', 'warn') + '\n')
    this.stop()
    if (typeof detach === 'function') detach()
  }

  _hookConsole () {
    if (this.consoleHooked) return
    this.consoleHooked = true
    this.originalConsole = {}
    for (const name of ['log', 'info', 'warn', 'error', 'debug']) {
      this.originalConsole[name] = console[name]
      console[name] = (...args) => {
        const level = name === 'warn' ? 'warn' : name === 'error' ? 'error' : name === 'debug' ? 'debug' : 'info'
        this.writeLog(level, util.format(...args))
      }
    }
  }

  _restoreConsole () {
    if (!this.consoleHooked || !this.originalConsole) return
    for (const name of Object.keys(this.originalConsole)) {
      console[name] = this.originalConsole[name]
    }
    this.consoleHooked = false
  }

  _loadHistory () {
    if (!this.historyFile) return []
    try {
      return fs.readFileSync(this.historyFile, 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(-200)
    } catch {
      return []
    }
  }

  _saveHistory () {
    if (!this.historyFile || !this.rl) return
    const history = Array.isArray(this.rl.history) ? this.rl.history : []
    const lines = history.map((line) => String(line).trim()).filter(Boolean).slice(-200)
    try {
      fs.mkdirSync(path.dirname(this.historyFile), { recursive: true })
      fs.writeFileSync(this.historyFile, lines.join('\n') + (lines.length ? '\n' : ''), { mode: 0o600 })
      fs.chmodSync(this.historyFile, 0o600)
    } catch { /* 历史记录写入失败不影响运行 */ }
  }

  _complete (line) {
    const text = String(line || '').trim()
    if (!text || text.includes(' ')) return [[], line]
    const hits = this.commandNames.filter((name) => name.startsWith(text))
    return [hits.length ? hits : this.commandNames, line]
  }
}

module.exports = {
  ConsoleUI,
  isInteractiveTTY,
  colorEnabled,
  sanitizeText,
  ANSI
}
