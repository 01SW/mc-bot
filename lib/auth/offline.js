'use strict'

// 离线账户登录（roadmap，尚未实现）。
//
// 离线模式不需要认证服务器：mineflayer 用 auth: 'offline' + 任意用户名即可进服。
// 接入时在这里返回统一 session 结构：
//   { auth: 'offline', username, source: 'offline' }
// 然后只需把 AUTH_MODES.offline.supported 改成 true。

const { AuthError } = require('./errors')

class OfflineAuth {
  constructor (config, logger) {
    this.config = config
    this.logger = logger
  }

  async ensureSession () {
    throw new AuthError('离线账户登录尚未实现（计划中）；当前请使用 auth.mode = "yggdrasil"', { kind: 'config' })
  }
}

module.exports = { OfflineAuth }
