'use strict'

// 功能模块：死亡自动重生（deathRespawn）。
// 意外死亡后自动重生，继续恢复在线；关闭后角色会停在死亡界面。
// 死亡告警由连接层负责（lib/connection.js），即使本模块关闭也能收到邮件。

module.exports = {
  name: 'deathRespawn',
  scope: 'connection',
  description: '角色死亡后自动重生，保持在线',

  defaults: {
    enabled: true,
    delayMs: 1500
  },

  validate (feature) {
    const problems = []
    if (!(Number(feature.delayMs) >= 0)) problems.push('delayMs 必须是 >= 0 的毫秒数')
    return problems
  },

  create ({ bot, logger, featureConfig, control }) {
    let cancel = null

    return {
      start () {
        bot.on('death', () => {
          const seconds = (Number(featureConfig.delayMs) / 1000).toFixed(1)
          logger.warn(`角色死亡，${seconds}s 后自动重生（保持在线）`, { silent: true })

          if (cancel) cancel()
          cancel = control.later(featureConfig.delayMs, () => {
            cancel = null
            if (!control.isActive()) return
            try {
              bot.respawn()
            } catch (err) {
              logger.error(`重生失败：${err.message}`)
            }
          })
        })
      },
      stop () {
        if (cancel) { cancel(); cancel = null }
      }
    }
  }
}
