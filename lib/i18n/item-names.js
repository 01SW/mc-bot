'use strict'

// 物品中文名。映射由 Minecraft 1.21.4 官方 zh_cn 语言文件生成，
// 只保留 minecraft-data 1.21.4 里存在的物品注册名。
// 新版本/模组物品没有收录时会回退到 mineflayer 的英文 displayName。

const zhNames = require('./zh-cn-items.json')

function itemDisplayName (item) {
  if (!item) return '（空）'
  const name = String(item.name || '').replace(/^minecraft:/, '')
  return zhNames[name] || item.displayName || name || '（未知物品）'
}

module.exports = { itemDisplayName, zhNames }
