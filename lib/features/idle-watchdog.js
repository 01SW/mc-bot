'use strict'

// 功能模块：空闲看门狗（idleWatchdog）。
// 长时间收不到任何入站数据包（假死连接）时主动断开，交给重连逻辑处理。
// 超时阈值复用 reconnect.idleWatchdogMs。

module.exports = {
  name: 'idleWatchdog',
  scope: 'connection',
  description: '连接假死（长时间无数据包）时主动断开重连',

  defaults: {
    enabled: true,
    intervalMs: 10000
  },

  validate (feature) {
    const problems = []
    if (!(Number(feature.intervalMs) >= 1000)) problems.push('intervalMs 必须 >= 1000')
    return problems
  },

  create ({ logger, config, featureConfig, control }) {
    const idleTimeoutMs = Number(config.reconnect.idleWatchdogMs)
    let timer = null

    return {
      start () {
        timer = setInterval(() => {
          if (!control.isActive()) return
          const idleMs = Date.now() - control.lastPacketAt()
          if (idleMs > idleTimeoutMs) {
            const seconds = Math.round(idleMs / 1000)
            logger.warn(`${seconds}s 未收到任何数据包，判定连接假死，主动断开`)
            control.disconnect('idle-timeout', `${seconds}s 未收到任何数据包`)
          }
        }, featureConfig.intervalMs)
        control.addCleanup(() => {
          if (timer) { clearInterval(timer); timer = null }
        })
      },
      stop () {
        if (timer) { clearInterval(timer); timer = null }
      }
    }
  }
}
