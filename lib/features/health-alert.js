'use strict'

// 功能模块：生命值提醒（healthAlert）。
// 生命值低于阈值时提醒一次，方便上线排查（是否被攻击/掉进伤害源）。

module.exports = {
  name: 'healthAlert',
  scope: 'connection',
  description: '生命值过低时写一条告警日志',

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

  create ({ bot, logger, featureConfig, control }) {
    let warned = false

    const onHealth = () => {
      if (!control.isActive() || typeof bot.health !== 'number') return
      if (bot.health <= featureConfig.threshold && !warned) {
        warned = true
        logger.warn(`生命值偏低（${bot.health}），角色可能正在被攻击`)
      }
      if (bot.health > featureConfig.threshold + 4) warned = false
    }

    return {
      start () { bot.on('health', onHealth) },
      stop () { try { bot.removeListener('health', onHealth) } catch { /* 连接已关闭 */ } }
    }
  }
}
