'use strict'

// 认证相关错误与令牌脱敏，独立成模块避免 provider 之间循环依赖。

class AuthError extends Error {
  constructor (message, { kind = 'unknown', status = null } = {}) {
    super(message)
    this.name = 'AuthError'
    this.kind = kind // network | config | invalid_credentials | rate_limited | invalid_token | unknown
    this.status = status
  }
}

/** 只输出令牌前缀，避免把完整令牌写进日志。 */
function maskToken (token) {
  if (!token || typeof token !== 'string') return '(none)'
  if (token.length <= 12) return token.slice(0, 3) + '***'
  return `${token.slice(0, 6)}...${token.slice(-4)}`
}

module.exports = { AuthError, maskToken }
