'use strict'

// 踢出原因分类。放在独立模块里，连接层与重连策略层共用同一套判断。

const AUTH_KICK_PATTERN = /(invalid|expired|bad|unknown)[ _-]?(session|token)|failed to verify username|unverified[_ ]username|invalid token|会话失效|登录失败|验证失败|令牌失效/i
const DUPLICATE_KICK_PATTERN = /already (logged|connected)|duplicate_login|you are already|重复登录|已经在线|已在线/i
const MOVEMENT_KICK_PATTERN = /invalid_player_movement|invalid move player|moved_too_quickly|moved too quickly|ignored movement/i
const DENIED_KICK_PATTERN = /whitelist|banned|not allowed|拒绝|封禁/i
const AUTH_SERVER_DOWN_PATTERN = /authservers_down|authentication servers/i

/**
 * 根据踢出原因判断失败类型，决定是否需要刷新令牌或屏蔽移动包。
 * @returns {'movement'|'auth'|'duplicate'|'denied'|'other'}
 */
function classifyKickReason (text) {
  const value = String(text || '')
  if (MOVEMENT_KICK_PATTERN.test(value)) return 'movement'
  if (AUTH_KICK_PATTERN.test(value)) return 'auth'
  if (DUPLICATE_KICK_PATTERN.test(value)) return 'duplicate'
  if (DENIED_KICK_PATTERN.test(value)) return 'denied'
  return 'other'
}

/** 服务端自己连不上认证服务器（不是账号问题），重连要等久一点。 */
function isAuthServerDown (text) {
  return AUTH_SERVER_DOWN_PATTERN.test(String(text || ''))
}

module.exports = { classifyKickReason, isAuthServerDown }
