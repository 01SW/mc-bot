'use strict'

// 功能模块：移动包守卫（movementGuard）。
//
//   mode = 'auto'     （默认）补发 tick_end，兼容 26.3 服务端
//   mode = 'tick-end' 同上，但明确不升级为屏蔽模式
//   mode = 'block'    完全屏蔽移动包（兜底）
//
// 连接层判定“因移动包被踢”后会以 options.blockMovement=true 连接下一次，
// 因此这里只需要在建立连接时按最终模式安装补丁。

const { installTickEndFix, installMovementBlocker } = require('../protocol/movement')

module.exports = {
  name: 'movementGuard',
  scope: 'connection',
  description: '移动包兼容修复（补发 tick_end / 屏蔽移动包）',

  defaults: {
    enabled: true,
    mode: 'auto'
  },

  validate (feature) {
    const modes = ['auto', 'tick-end', 'block']
    if (!modes.includes(feature.mode)) {
      return [`mode 必须是 ${modes.join(' / ')} 之一，收到 ${JSON.stringify(feature.mode)}`]
    }
    return []
  },

  create ({ bot, logger, featureConfig, options }) {
    const mode = options.blockMovement ? 'block' : featureConfig.mode

    return {
      start () {
        if (mode === 'block') {
          logger.warn('本次连接屏蔽所有移动包（position / look / flying），角色完全静止')
          installMovementBlocker(bot)
        } else {
          installTickEndFix(bot, logger)
        }
      }
    }
  }
}
