'use strict'

// 命令行参数解析与终端展示（帮助、模块列表、配置自检）。
// 不建立连接、不写日志文件，方便在开发/部署前快速确认配置。

const { listFeatures } = require('./features')
const { getAuthMode, supportedAuthModes } = require('./auth')

function parseSeconds (value, flag) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) throw usageError(`${flag} 需要一个正数（秒），收到: ${value}`)
  return Math.round(number * 1000)
}

function usageError (message) {
  const err = new Error(message)
  err.userFacing = true
  return err
}

function parseArgs (argv) {
  const args = {
    verbose: false,
    once: false,
    blockMovement: false,
    check: false,
    listFeatures: false,
    testEmail: false,
    durationMs: 0,
    simulateDropMs: 0,
    version: null,
    config: null,
    noConsole: false,
    help: false
  }
  for (const arg of argv.slice(2)) {
    if (arg === '-v' || arg === '--verbose') args.verbose = true
    else if (arg === '--once') args.once = true
    else if (arg === '--check') args.check = true
    else if (arg === '--list-features') args.listFeatures = true
    else if (arg === '--test-email') args.testEmail = true
    else if (arg === '--no-console') args.noConsole = true
    else if (arg.startsWith('--duration=')) args.durationMs = parseSeconds(arg.slice('--duration='.length), '--duration')
    else if (arg.startsWith('--simulate-drop=')) args.simulateDropMs = parseSeconds(arg.slice('--simulate-drop='.length), '--simulate-drop')
    else if (arg.startsWith('--version=')) args.version = arg.slice('--version='.length)
    else if (arg.startsWith('--config=')) args.config = arg.slice('--config='.length)
    else if (arg === '--block-movement') args.blockMovement = true
    else if (arg === '--help' || arg === '-h') args.help = true
    else throw usageError(`未知参数: ${arg}（用 --help 查看用法）`)
  }
  return args
}

function printHelp () {
  console.log(`mc-bot —— Minecraft 基地自动化机器人

用法: node index.js [选项]

  -v, --verbose              输出调试日志
      --once                 只连接一次（约 20 秒）后退出（验证配置用）
      --duration=秒          运行指定秒数后退出（测试用）
      --simulate-drop=秒     进服后指定秒数强制断开，验证自动重连
      --block-movement       本次运行屏蔽所有移动包（兼容性兜底）
      --version=版本         临时覆盖协议版本，如 1.21.4 / 26.1
      --config=目录          使用指定的配置目录（默认 data/config）
      --no-console           关闭交互式命令行，只输出普通日志（后台/脚本模式）
      --check                校验配置并列出模块状态，然后退出（不连接）
      --list-features        列出所有功能模块及启用状态，然后退出
      --test-email           按 alert/ 配置发送一封测试邮件，然后退出
  -h, --help                 显示本帮助

交互控制台：在真实终端中默认启用，输入 help 查看命令；Ctrl+C 两次退出。
配置是一个目录：基础参数在 data/config/config.toml，模块在 data/config/<模块名>/，详见 README。
`)
}

function featureEnabled (config, name) {
  const featureConfig = config.features && config.features[name]
  return Boolean(featureConfig && featureConfig.enabled)
}

function scopeLabel (scope) {
  return scope === 'session' ? '会话级' : '连接级'
}

function printFeatureList (config) {
  const rows = listFeatures().map((feature) => ({
    name: feature.name,
    scope: scopeLabel(feature.scope),
    enabled: featureEnabled(config, feature.name),
    description: feature.description || ''
  }))
  const width = Math.max(...rows.map((row) => row.name.length))
  console.log('功能模块：')
  for (const row of rows) {
    console.log(`  ${row.name.padEnd(width)}  ${row.enabled ? '启用' : '关闭'}  [${row.scope}]  ${row.description}`)
  }
}

function printConfigCheck (config, args) {
  const authMode = getAuthMode(config.auth.mode)
  console.log('配置检查：')
  console.log(`  服务器      ${config.server.host}:${config.server.port} (${config.server.version})`)
  console.log(`  配置目录    ${config.dir}（${config.files.length} 个 TOML）`)
  if (args && args.verbose) {
    for (const file of config.files) console.log(`              ${file}`)
  }
  console.log(`  账号        ${config.auth.username || '(未填写)'}`)
  console.log(`  登录方式    ${authMode ? authMode.label : config.auth.mode}${authMode && !authMode.supported ? '（未实现）' : ''}`)
  console.log(`  日志        ${config.log.dir}/${config.log.file}`)
  const alert = config.alert || {}
  if (alert.enabled) {
    console.log(`  邮件告警    启用  SMTP ${alert.email.host}:${alert.email.port}  收件人 ${alert.email.to.join(', ')}`)
  } else {
    console.log('  邮件告警    关闭（alert/config.toml 里 enabled = false）')
  }
  if (args && args.blockMovement) console.log('  CLI 覆盖    屏蔽所有移动包（--block-movement）')
  console.log('')
  printFeatureList(config)
  for (const warning of config.warnings) console.log(`\n[警告] ${warning}`)
  console.log('\n配置检查通过（未建立连接）。')
}

module.exports = {
  parseArgs,
  printHelp,
  printFeatureList,
  printConfigCheck
}
