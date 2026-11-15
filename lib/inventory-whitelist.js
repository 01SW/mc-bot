'use strict'

// 连接级“背包白名单”注册表。
//
// 背景：背包清理模块（inventoryCleanup）按白名单模式工作，但白名单内容
// 不应该写死在清理模块里，而应该由真正需要这些物品的模块提供：
//   * autoEat   注册所有可安全食用的食物；
//   * treeFarm  注册 treeTypes 对应的原木/树苗，以及 stepBlock 垫脚方块；
//   * 以后新增的生产模块在 create() 里注册自己需要的物品即可。
//
// 约定：
//   * 每个连接一个实例，由连接层创建后通过 create({ whitelist }) 传给模块；
//   * 同一个 id 重复注册会覆盖旧来源，register() 返回注销函数；
//   * items() 延迟求值：雨林/物品表来自 bot.registry，注册时可能还没加载，
//     真正查询（清理模块每轮开始时）才读取；
//   * 注册表只汇总物品名，不关心堆叠数/NBT，也不直接操作背包；
//   * 单个来源抛错不会影响其他来源，错误记录在 snapshot().errors 里。

class InventoryWhitelist {
  constructor () {
    this.sources = new Map()
  }

  /**
   * 注册一个白名单来源。
   * @param {string} id 来源名（通常就是模块名），用于日志和覆盖注册
   * @param {{description?:string, items:() => Iterable<string>}} source
   * @returns {Function} 注销函数
   */
  register (id, source) {
    if (typeof id !== 'string' || !id) {
      throw new Error('白名单来源 id 必须是非空字符串')
    }
    if (!source || typeof source !== 'object') {
      throw new Error(`白名单来源 ${id} 必须是对象`)
    }
    if (typeof source.items !== 'function') {
      throw new Error(`白名单来源 ${id} 必须提供 items() 函数`)
    }
    this.sources.set(id, {
      id,
      description: typeof source.description === 'string' ? source.description : '',
      items: source.items
    })
    return () => this.unregister(id)
  }

  unregister (id) {
    this.sources.delete(id)
  }

  clear () {
    this.sources.clear()
  }

  /** 已注册来源的元信息（不会触发 items()）。 */
  list () {
    return [...this.sources.values()].map(({ id, description }) => ({ id, description }))
  }

  /**
   * 汇总所有来源，得到当前白名单快照。
   * @returns {{names:Set<string>, sources:Array<{id:string,description:string,count:number,error?:string}>, errors:Array<{id:string,message:string}>}}
   */
  snapshot () {
    const names = new Set()
    const sources = []
    const errors = []
    for (const source of this.sources.values()) {
      let items
      try {
        items = source.items()
      } catch (err) {
        const message = err && err.message ? err.message : String(err)
        errors.push({ id: source.id, message })
        sources.push({ id: source.id, description: source.description, count: 0, error: message })
        continue
      }
      const seen = new Set()
      for (const name of items || []) {
        if (typeof name !== 'string' || !name) continue
        names.add(name)
        seen.add(name)
      }
      sources.push({ id: source.id, description: source.description, count: seen.size })
    }
    return { names, sources, errors }
  }
}

function createInventoryWhitelist () {
  return new InventoryWhitelist()
}

module.exports = { InventoryWhitelist, createInventoryWhitelist }
