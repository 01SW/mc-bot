'use strict'

// 离线/恢复监控。
//
// 目标不是“每次掉线都发邮件”，而是：
//   * 连续连不上、被服务端拒绝、或频繁掉线始终没有稳定在线时，超过阈值才提醒；
//   * 恢复稳定在线后发一封恢复通知；
//   * 提醒可以按 repeatMs 重复（例如每 24 小时一次）。
//
// “稳定在线”沿用 reconnect.stableResetMs：连接持续在线超过该时长后，
// 才把离线计时清零。这样短暂 spawn 后立刻掉线的“抖动”也会继续累计离线时间。

class OfflineMonitor {
  constructor ({
    offlineAlertMs = 600000,
    repeatMs = 0,
    stableMs = 120000,
    now = Date.now,
    onOffline = null,
    onRecovered = null
  } = {}) {
    this.offlineAlertMs = Math.max(0, Number(offlineAlertMs) || 0)
    this.repeatMs = Math.max(0, Number(repeatMs) || 0)
    this.stableMs = Math.max(0, Number(stableMs) || 0)
    this.now = now
    this.onOffline = typeof onOffline === 'function' ? onOffline : () => {}
    this.onRecovered = typeof onRecovered === 'function' ? onRecovered : () => {}

    this.startedAt = this.now()
    this.online = false
    this.stable = false
    this.onlineSince = 0
    this.offlineSince = this.startedAt
    this.lastAlertAt = 0
    this.alertCount = 0
    this.stopped = false
    this.lastOffline = { kind: 'startup', detail: '进程启动，尚未成功进入服务器', at: this.startedAt }
    this.onlineInfo = null
  }

  /** 每次 spawn 时调用。 */
  markOnline (info = {}) {
    if (this.stopped) return
    const at = this.now()
    this.online = true
    this.onlineSince = at
    this.stable = false
    this.onlineInfo = Object.assign({ at }, info)
  }

  /** 每次连接结束/认证失败时调用。 */
  markOffline (info = {}) {
    if (this.stopped) return
    const at = this.now()
    // 从稳定在线状态掉线，开启一段新的离线计时；否则说明这段时间一直没稳定过，
    // 保留原来的 offlineSince，让抖动也累计进离线时长。
    if (this.stable) {
      this.offlineSince = at
      this.lastAlertAt = 0
      this.alertCount = 0
    }
    this.online = false
    this.stable = false
    this.onlineSince = 0
    this.lastOffline = Object.assign({ at }, info)
  }

  /**
   * 周期调用（建议 30 秒一次）。
   * @param {number} [at] 测试时可注入当前时间
   */
  tick (at = this.now()) {
    if (this.stopped) return
    if (this.stable) return

    // 先判断是否已经稳定在线；避免“刚连上满 stableMs”的那一刻先发一封离线告警。
    if (this.online && at - this.onlineSince >= this.stableMs) {
      this._markStable(at)
      return
    }

    const elapsedMs = Math.max(0, at - this.offlineSince)
    if (this.offlineAlertMs <= 0 || elapsedMs < this.offlineAlertMs) return
    if (this.lastAlertAt > 0) {
      if (this.repeatMs <= 0) return
      if (at - this.lastAlertAt < this.repeatMs) return
    }

    this.lastAlertAt = at
    this.alertCount += 1
    this.onOffline({
      elapsedMs,
      since: this.offlineSince,
      count: this.alertCount,
      online: this.online,
      stable: this.stable,
      info: this.lastOffline
    })
  }

  _markStable (at) {
    const wasAlerted = this.alertCount > 0
    const downtimeMs = wasAlerted ? Math.max(0, this.onlineSince - this.offlineSince) : 0
    this.stable = true
    this.offlineSince = at
    this.lastAlertAt = 0
    this.alertCount = 0
    if (wasAlerted) {
      this.onRecovered({
        downtimeMs,
        onlineSince: this.onlineSince,
        info: this.lastOffline,
        onlineInfo: this.onlineInfo
      })
    }
  }

  stop () {
    this.stopped = true
  }

  status (at = this.now()) {
    const elapsedMs = this.stable ? 0 : Math.max(0, at - this.offlineSince)
    return {
      online: this.online,
      stable: this.stable,
      startedAt: this.startedAt,
      offlineSince: this.offlineSince,
      onlineSince: this.onlineSince,
      elapsedMs,
      alertCount: this.alertCount,
      lastAlertAt: this.lastAlertAt,
      lastOffline: this.lastOffline,
      onlineInfo: this.onlineInfo
    }
  }
}

function createOfflineMonitor (options) {
  return new OfflineMonitor(options)
}

module.exports = { OfflineMonitor, createOfflineMonitor }
