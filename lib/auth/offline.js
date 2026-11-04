'use strict'

// 离线账户登录（auth.mode = "offline"）。
//
// 离线模式没有认证服务器：mineflayer 用 auth: 'offline' + 任意用户名直接进服，
// 客户端会根据用户名生成离线 UUID（OfflinePlayer:<name>）。
//
// 这里仍然返回统一的 session 结构，连接层不需要区分登录方式：
//   { auth: 'offline', username, source: 'offline' }
// 注意不要带 accessToken / clientToken，否则连接层会误以为需要正版会话。

const { AuthError } = require('./errors')

// Minecraft 协议里用户名最多 16 个字符（Java 版按 UTF-16 计）。
const MAX_USERNAME_LENGTH = 16

/**
 * 读取并校验离线用户名。
 * 不自动 trim：配置里写了空格就明确报错，避免实际登录名和配置看起来不一致。
 * @returns {{ username: string, problems: string[] }}
 */
function readUsername (auth) {
  const authConfig = auth || {}
  const username = typeof authConfig.username === 'string' ? authConfig.username : ''
  const problems = []

  if (!username) {
    problems.push('auth.username 不能为空（离线账户必填）')
  } else if (/[\s\u0000-\u001f\u007f]/.test(username)) {
    problems.push('auth.username 不能包含空白或控制字符')
  } else if (username.length > MAX_USERNAME_LENGTH) {
    problems.push(`auth.username 最多 ${MAX_USERNAME_LENGTH} 个字符（当前 ${username.length} 个）`)
  }

  return { username, problems }
}

class OfflineAuth {
  constructor (config, logger) {
    this.config = config
    this.logger = logger
  }

  /**
   * 离线登录不需要网络请求，也不读写令牌缓存。
   * 参数（forceRefresh / skipCache）保留是为了与其他 provider 接口一致。
   */
  async ensureSession () {
    const { username, problems } = readUsername(this.config.auth)
    if (problems.length) {
      throw new AuthError(problems.join('；'), { kind: 'config' })
    }

    this.logger.info(`使用离线账户登录：${username}（跳过正版会话校验）`)
    return {
      auth: 'offline',
      username,
      source: 'offline'
    }
  }
}

module.exports = { OfflineAuth, readUsername, MAX_USERNAME_LENGTH }
