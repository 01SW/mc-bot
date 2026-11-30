'use strict'

// 配置点位的来源文件标记。
//
// 新配置把“可任意多’的点位拆成一人文件：<模块>/<点位目录>/*.toml。
// lib/config.js 读取这些文件时会给每个表打上不可枚举的 Symbol 标记，
// 这样校验报错、日志都能直接指出是哪个文件有问题，同时标记不会：
//   * 出现在 JSON.stringify / TOML 序列化结果里；
//   * 影响 assert.deepStrictEqual（只比较可枚举属性）。

const SOURCE = Symbol.for('mc-bot.configSource')

/**
 * 记录一个点位表来自哪个配置文件。
 * @param {object} entry 解析后的 TOML 表
 * @param {string} source 相对配置目录的路径，例如 farm/farms/西边小麦田.toml
 */
function markSource (entry, source) {
  if (!entry || typeof entry !== 'object') return entry
  Object.defineProperty(entry, SOURCE, {
    value: source,
    enumerable: false,
    configurable: true,
    writable: true
  })
  return entry
}

/** 读取点位来源文件；没有标记（例如内置默认值、单测直接构造）时返回 undefined。 */
function sourceOf (entry) {
  if (!entry || typeof entry !== 'object') return undefined
  return entry[SOURCE]
}

module.exports = { markSource, sourceOf }
