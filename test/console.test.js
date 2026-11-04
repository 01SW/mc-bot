'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const toml = require('@iarna/toml')

const { Logger } = require('../lib/logger')
const { createConsoleCommands } = require('../lib/console-commands')
const { sanitizeText, ConsoleUI } = require('../lib/console')
const { formatDuration } = require('../lib/util/format')
const { loadConfig } = require('../lib/config')
const { parseArgs } = require('../lib/cli')

function makeConfig () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-bot-console-'))
  const file = path.join(dir, 'config.toml')
  fs.writeFileSync(file, toml.stringify({
    auth: { mode: 'offline', username: 'Tester' }
  }))
  const config = loadConfig(file)
  return { config, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

function fakeUi () {
  const lines = []
  return {
    lines,
    cleared: false,
    writeLine (text, level = 'info') { lines.push({ text, level }) },
    clear () { this.cleared = true },
    text () { return lines.map((line) => line.text).join('\n') }
  }
}

test('formatDuration 输出易读时长', () => {
  assert.strictEqual(formatDuration(0), '0s')
  assert.strictEqual(formatDuration(59_999), '59s')
  assert.strictEqual(formatDuration(61_000), '1m 01s')
  assert.strictEqual(formatDuration(3_661_000), '1h 01m 01s')
  assert.strictEqual(formatDuration(-1), '(未知)')
})

test('sanitizeText 去掉终端控制序列但保留中文和换行', () => {
  const input = '\x1b[31m红色\x1b[0m \x1b]0;title\x07正常\r\n第二行\x07'
  assert.strictEqual(sanitizeText(input), '红色 正常\n第二行')
})

test('Logger 可以把控制台输出交给交互终端，并支持切换日志级别', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-bot-log-'))
  const logger = new Logger({ dir, file: 'test.log' })
  const captured = []
  logger.setConsoleSink((level, line) => captured.push({ level, line }))

  logger.debug('hidden')
  logger.warn('注意')
  logger.setLevel('debug')
  logger.debug('可见')
  logger.setLevel('info')

  assert.deepStrictEqual(captured.map((entry) => entry.level), ['warn', 'debug'])
  assert.match(captured[0].line, /\[WARN\] 注意/)
  assert.match(captured[1].line, /\[DEBUG\] 可见/)
  assert.strictEqual(logger.levelName, 'info')

  const file = fs.readFileSync(path.join(dir, 'test.log'), 'utf8')
  assert.match(file, /\[WARN\] 注意/)
  assert.match(file, /\[DEBUG\] 可见/)

  logger.clearConsoleSink()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('交互控制台命令：help/status/players/say/功能命令', () => {
  const { config, cleanup } = makeConfig()
  const ui = fakeUi()
  const calls = { chat: [], whisper: [], respawn: 0, stop: null, reconnect: [] }
  const bot = {
    username: 'Tester',
    entity: { position: { x: 1, y: 64, z: -2 } },
    health: 20,
    food: 18,
    quickBarSlot: 0,
    inventory: { slots: new Array(46).fill(null) },
    players: { Tester: { username: 'Tester' }, Alex: { username: 'Alex' } },
    chat (text) { calls.chat.push(text) },
    whisper (user, text) { calls.whisper.push([user, text]) },
    respawn () { calls.respawn++ }
  }
  let level = 'info'
  const logger = {
    get levelName () { return level },
    setLevel (next) { level = next; return true }
  }
  const runtime = {
    getBot: () => bot,
    getSession: () => ({ username: 'Tester', source: 'offline' }),
    getConnectionStartedAt: () => Date.now() - 5000,
    requestStop: (reason) => { calls.stop = reason },
    requestReconnect: (options) => { calls.reconnect.push(options); return true }
  }
  const commands = createConsoleCommands({ config, logger, ui, runtime })

  commands.execute('help')
  commands.execute('status')
  commands.execute('players')
  commands.execute('inv')
  commands.execute('say 你好 world')
  commands.execute('whisper Alex 悄悄话')
  commands.execute('respawn')
  commands.execute('reconnect')
  commands.execute('relogin')
  commands.execute('debug on')
  commands.execute('debug off')
  commands.execute('version')
  commands.execute('nope')
  commands.execute('exit')

  const text = ui.text()
  assert.match(text, /可用命令/)
  assert.match(text, /运行状态：/)
  assert.match(text, /位置：1\.0, 64\.0, -2\.0/)
  assert.match(text, /玩家（2）：Alex, Tester/)
  assert.match(text, /背包（已用 0\/46 格/)
  assert.match(text, /5 （空）/)
  assert.deepStrictEqual(calls.chat, ['你好 world'])
  assert.deepStrictEqual(calls.whisper, [['Alex', '悄悄话']])
  assert.strictEqual(calls.respawn, 1)
  assert.deepStrictEqual(calls.reconnect, [{ refreshAuth: false }, { refreshAuth: true }])
  assert.match(text, /调试日志已开启/)
  assert.match(text, /调试日志已关闭/)
  assert.match(text, /mc-bot 1\.0\.0/)
  assert.match(text, /未知命令：nope/)
  assert.strictEqual(calls.stop, '控制台 exit 命令')

  cleanup()
})

test('没有连接时命令会给出提示而不是抛异常', () => {
  const { config, cleanup } = makeConfig()
  const ui = fakeUi()
  const runtime = {
    getBot: () => null,
    getSession: () => null,
    getConnectionStartedAt: () => 0,
    requestStop: () => {},
    requestReconnect: () => true
  }
  const commands = createConsoleCommands({
    config,
    logger: { levelName: 'info', setLevel: () => true },
    ui,
    runtime
  })

  commands.execute('say hello')
  commands.execute('players')
  commands.execute('inv')
  commands.execute('respawn')
  assert.match(ui.text(), /当前没有活动连接/)
  assert.match(ui.text(), /当前没有活动连接。/) // players 用另一条提示
  cleanup()
})

test('ConsoleUI 命令补全只补全第一个单词', () => {
  const ui = new ConsoleUI({ input: process.stdin, output: process.stdout, colors: false })
  ui.setCommandNames(['help', 'status', 'say', 'exit'])
  assert.deepStrictEqual(ui._complete('st'), [['status'], 'st'])
  assert.deepStrictEqual(ui._complete('s'), [['status', 'say'], 's'])
  assert.deepStrictEqual(ui._complete('say hello'), [[], 'say hello'])
})

test('--no-console 可以关闭交互控制台', () => {
  assert.strictEqual(parseArgs(['node', 'index.js']).noConsole, false)
  assert.strictEqual(parseArgs(['node', 'index.js', '--no-console']).noConsole, true)
})
