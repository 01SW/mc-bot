'use strict'

// 功能模块：生命值提醒（healthAlert）。
// 生命值低于阈值时提醒一次，方便上线排查（是否被攻击/掉进伤害源）。
// 配置 [alert] 后同时发一封邮件；阈值回升后重新武装，不会持续刷屏。

const { formatPosition } = require('../util/format')

module.exports = {
  name: 'healthAlert',
  scope: 'connection',
  description: '生命值过低时写日志，并发送邮件告警',

  defaults: {
    enabled: true,
    threshold: 10
  },

  validate (feature) {
    const problems = []
    if (!Number.isInteger(feature.threshold) || feature.threshold < 1 || feature.threshold > 20) {
      problems.push(`threshold 应为 1-20 的整数，收到 ${feature.threshold}`)
    }
    return problems
  },

  create ({ bot, logger, featureConfig, control, alerts }) {
    let warned = false

    const onHealth = () => {
      if (!control.isActive() || typeof bot.health !== 'number') return
      // 死亡时生命值也是 0，但死亡由连接层单独告警，避免同一件事发两封邮件
      if (bot.health <= 0) return
      if (bot.health <= featureConfig.threshold && !warned) {
        warned = true
        const position = bot.entity ? formatPosition(bot.entity.position) : '(未知)'
        logger.warn(`生命值偏低（${bot.health}），角色可能正在被攻击`, { silent: true })
        if (alerts) {
          try {
            alerts.notify('low-health', {
              level: 'warn',
              title: '生命值过低',
              message: `生命值已降到 ${bot.health}（告警阈值 ${featureConfig.threshold}），角色可能正在被攻击或处于危险环境。`,
              details: [
                `位置：${position}`,
                `生命 / 饱食度：${bot.health} / ${bot.food ?? '?'}`
              ],
              dedupeKey: 'low-health'
            })
          } catch (err) {
            logger.warn(`低血量告警发送异常：${err.message}`, { silent: true })
          }
        }
      }
      if (bot.health > featureConfig.threshold + 4) warned = false
    }

    return {
      start () { bot.on('health', onHealth) },
      stop () { try { bot.removeListener('health', onHealth) } catch { /* 连接已关闭 */ } }
    }
  }
}
