'use strict'

// 功能模块：聊天/系统消息记录（chatLog）。
// 关闭后不再把聊天写进日志（但其它日志不受影响）。

module.exports = {
  name: 'chatLog',
  scope: 'connection',
  description: '把聊天与系统消息写进日志',

  defaults: { enabled: true },

  validate () {
    return []
  },

  create ({ bot, logger }) {
    let handler = null

    return {
      start () {
        handler = (jsonMsg) => {
          let text = ''
          try { text = jsonMsg.toString().trim() } catch { return }
          if (text) logger.info(`[聊天/系统] ${text}`)
        }
        bot.on('message', handler)
      },
      stop () {
        if (handler) {
          try { bot.removeListener('message', handler) } catch { /* 连接已关闭 */ }
          handler = null
        }
      }
    }
  }
}
