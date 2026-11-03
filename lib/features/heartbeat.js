'use strict'

// 功能模块：在线状态心跳（heartbeat）。
// 定期把生命 / 饱食度 / 位置 / 内存写进日志，方便长期挂机时排查。

const { formatPosition } = require('../util/format')

module.exports = {
  name: 'heartbeat',
  scope: 'connection',
  description: '定期打印在线状态（生命、饱食度、位置、内存）',

  defaults: {
    enabled: true,
    intervalMs: 5 * 60 * 1000
  },

  validate (feature) {
    const problems = []
    if (!(Number(feature.intervalMs) >= 1000)) problems.push('intervalMs 必须 >= 1000')
    return problems
  },

  create ({ bot, logger, featureConfig, control }) {
    let timer = null

    return {
      start () {
        control.onSpawn(() => {
          timer = setInterval(() => {
            if (!control.isActive()) return
            const uptimeSeconds = Math.round((Date.now() - control.startedAt) / 1000)
            logger.info(`在线状态：生命 ${bot.health}，饱食度 ${bot.food}，位置 (${formatPosition(bot.entity && bot.entity.position)})，` +
              `本次连接 ${uptimeSeconds}s，进程内存 ${Math.round(process.memoryUsage().rss / 1048576)}MB`)
          }, featureConfig.intervalMs)
          control.addCleanup(() => {
            if (timer) { clearInterval(timer); timer = null }
          })
        })
      },
      stop () {
        if (timer) { clearInterval(timer); timer = null }
      }
    }
  }
}
