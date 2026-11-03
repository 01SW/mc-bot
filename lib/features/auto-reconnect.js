'use strict'

// 功能模块：自动重连（autoReconnect）。
//
// 这是“会话级”模块：它不在单次连接内工作，而是由主循环在每次连接结束后
// 询问是否重连、等多久。与连接级模块共用同一套 features.<name>.enabled 开关。
//
// 策略：
//   * 指数退避 2s → 4s → 8s …… 最长 120s，带 ±20% 抖动；
//   * 稳定在线 stableResetMs 后重试计数清零；
//   * 重复登录等 duplicateLoginDelayMs；服务端认证服抽风至少等 15s；
//   * 设置了运行时限时，等待不超过剩余时间；
//   * 关闭时连接断开即退出（不再重连）。

const { isAuthServerDown } = require('../kick')

const AUTH_SERVER_DOWN_MIN_DELAY_MS = 15000

/** 指数退避，带 ±20% 抖动，避免服务器重启时所有客户端同时重连。 */
function backoffDelay (reconnect, attempt) {
  const base = reconnect.minDelayMs
  const max = reconnect.maxDelayMs
  const exponent = Math.max(0, Math.min(attempt - 1, 10))
  const raw = Math.min(max, base * 2 ** exponent)
  const jitter = 0.8 + Math.random() * 0.4
  return Math.round(Math.min(max, Math.max(base, raw * jitter)))
}

/**
 * 创建重连控制器（每次进程一个，跨连接保存 attempt）。
 * @returns {{enabled:boolean, attempt:number, onResult:Function}}
 */
function createController ({ config, featureConfig }) {
  const reconnect = config.reconnect
  const enabled = featureConfig.enabled !== false
  let attempt = 0

  return {
    enabled,
    get attempt () { return attempt },

    /**
     * 根据一次连接的结果决定“停还是等多久再连”。
     * @param {object} result connectOnce 的返回值
     * @param {{classification:string, deadline:number}} options
     * @returns {{stop:boolean, attempt:number, delayMs?:number}}
     */
    onResult (result, { classification = 'other', deadline = 0 } = {}) {
      if (result.spawned && result.uptimeMs >= reconnect.stableResetMs) attempt = 0
      if (!enabled) return { stop: true, attempt }

      attempt++
      let delayMs = classification === 'duplicate'
        ? reconnect.duplicateLoginDelayMs
        : backoffDelay(reconnect, attempt)
      if (isAuthServerDown(result.kickText)) delayMs = Math.max(delayMs, AUTH_SERVER_DOWN_MIN_DELAY_MS)
      if (deadline) delayMs = Math.min(delayMs, Math.max(0, deadline - Date.now()))
      return { stop: false, attempt, delayMs }
    }
  }
}

module.exports = {
  name: 'autoReconnect',
  scope: 'session',
  description: '掉线/被踢/超时后自动重连（指数退避，可关闭）',

  defaults: { enabled: true },

  validate () {
    return []
  },

  createController,
  backoffDelay
}
