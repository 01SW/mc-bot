'use strict'

// 登录方式注册表。新增登录方式 = 在 lib/auth/ 里加一个 provider + 在 AUTH_MODES 注册。
// 每种模式提供：
//   label      展示名
//   supported  是否已实现（未实现时配置校验会直接报错，避免运行到一半才失败）
//   Provider   实现 ensureSession() 的类，返回统一的 session 结构
//   validate   该模式必填项校验，返回问题列表
//
// 注意：microsoft 的 session 需要在连接层用自定义 auth 回调注入（lib/connection.js），
// 不能直接把 auth 交给 mineflayer，否则会重复触发设备码/令牌流程。

const { AuthError, maskToken } = require('./errors')
const { YggdrasilAuth } = require('./yggdrasil')
const { OfflineAuth, readUsername: readOfflineUsername } = require('./offline')
const { MicrosoftAuth, readLoginHint: readMicrosoftLoginHint } = require('./microsoft')

const AUTH_MODES = {
  yggdrasil: {
    id: 'yggdrasil',
    label: '外置登录（Yggdrasil / Authlib-Injector / Drasl）',
    supported: true,
    Provider: YggdrasilAuth,
    validate (auth) {
      const problems = []
      if (!auth.authServer) problems.push('auth.authServer 不能为空（外置登录必填）')
      if (!auth.sessionServer) problems.push('auth.sessionServer 不能为空（外置登录必填）')
      if (!auth.username) problems.push('auth.username 不能为空')
      if (!auth.password) problems.push('auth.password 不能为空')
      return problems
    }
  },
  offline: {
    id: 'offline',
    label: '离线账户（offline）',
    supported: true,
    Provider: OfflineAuth,
    validate (auth) {
      return readOfflineUsername(auth).problems
    }
  },
  microsoft: {
    id: 'microsoft',
    label: '微软正版登录（Microsoft / MSA）',
    supported: true,
    Provider: MicrosoftAuth,
    validate (auth) {
      return readMicrosoftLoginHint(auth).problems
    }
  }
}

function getAuthMode (mode) {
  return AUTH_MODES[mode] || null
}

function supportedAuthModes () {
  return Object.values(AUTH_MODES).filter((entry) => entry.supported).map((entry) => entry.id)
}

/**
 * 按 auth.mode 创建认证客户端。
 * 未实现/未知的模式在这里给出明确错误，而不是抛出难懂的底层异常。
 */
function createAuthProvider (config, logger, cacheFile) {
  const entry = getAuthMode(config.auth.mode)
  if (!entry) {
    throw new AuthError(`不支持的登录方式：${config.auth.mode}（可用：${supportedAuthModes().join(', ')}）`, { kind: 'config' })
  }
  if (!entry.supported) {
    throw new AuthError(`${entry.label} 尚未实现（计划中）；可用：${supportedAuthModes().join(', ')}`, { kind: 'config' })
  }
  return new entry.Provider(config, logger, cacheFile)
}

module.exports = {
  AUTH_MODES,
  getAuthMode,
  supportedAuthModes,
  createAuthProvider,
  AuthError,
  maskToken,
  YggdrasilAuth,
  OfflineAuth,
  MicrosoftAuth
}
