'use strict'

// 移动包相关协议补丁（26.3 服务端的兼容修复）。
//
//   1. 26.3 服务端要求每个“移动包”之后跟一个 tick_end（见 mineflayer issue #4189），
//      否则第二个位置包就会被踢（multiplayer.disconnect.invalid_player_movement）。
//   2. 兼容兜底：完全屏蔽移动包，角色完全静止。

const MOVEMENT_PACKETS = new Set(['position', 'position_look', 'look', 'flying'])

/** 在每次发送移动包后补发 tick_end；协议不支持时自动关闭该修复。 */
function installTickEndFix (bot, logger) {
  const client = bot._client
  const origWrite = client.write.bind(client)
  let supported = true
  client.write = function (name, packet) {
    const result = origWrite(name, packet)
    if (supported && MOVEMENT_PACKETS.has(name)) {
      try {
        origWrite('tick_end', {})
      } catch (err) {
        supported = false
        logger.warn(`当前协议不支持 tick_end，已关闭该兼容修复：${err.message}`)
      }
    }
    return result
  }
}

/** 屏蔽所有移动包（position / position_look / look / flying）。 */
function installMovementBlocker (bot) {
  const client = bot._client
  const origWrite = client.write.bind(client)
  client.write = function (name, packet) {
    if (MOVEMENT_PACKETS.has(name)) return undefined
    return origWrite(name, packet)
  }
}

module.exports = { MOVEMENT_PACKETS, installTickEndFix, installMovementBlocker }
