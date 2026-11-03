'use strict'

// 微软正版登录（roadmap，尚未实现）。

const { AuthError } = require('./errors')

class MicrosoftAuth {
  constructor (config, logger) {
    this.config = config
    this.logger = logger
  }

  async ensureSession () {
    throw new AuthError('微软正版登录尚未实现（计划中）；当前请使用 auth.mode = "yggdrasil"', { kind: 'config' })
  }
}

module.exports = { MicrosoftAuth }
