'use strict'

// 邮件发送层：只负责把渲染好的邮件交给 SMTP，不关心告警策略。
//
// 使用 nodemailer（支持 465 隐式 TLS、587 STARTTLS、登录认证），
// 通过 createEmailTransport 注入 nodemailer 模块，方便单元测试。

/**
 * 创建 SMTP 传输器。
 *
 * @param {object} emailConfig config.alert.email
 * @param {{nodemailerModule?:object}} [options] 测试时可注入假的 nodemailer
 * @returns {{send:Function, close:Function}}
 */
function createEmailTransport (emailConfig = {}, options = {}) {
  let nodemailerModule = options.nodemailerModule
  if (!nodemailerModule) {
    try {
      nodemailerModule = require('nodemailer')
    } catch {
      throw new Error('缺少 nodemailer 依赖，请先在项目目录执行 npm install')
    }
  }
  const timeoutMs = Number(emailConfig.timeoutMs) > 0 ? Number(emailConfig.timeoutMs) : 20000
  const from = String(emailConfig.from || emailConfig.user || '').trim()

  const transportOptions = {
    host: emailConfig.host,
    port: emailConfig.port,
    secure: emailConfig.secure === true,
    // secure=false（587/25）时默认强制 STARTTLS，避免账号密码明文过网；
    // 只有明确配置 requireTLS=false 的内网明文 SMTP 才允许降级。
    requireTLS: emailConfig.requireTLS !== false,
    // 连接、握手、空闲都设上限，避免 SMTP 不通时告警线程一直卡住
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
    tls: {
      rejectUnauthorized: emailConfig.tlsRejectUnauthorized !== false
    },
    // 告警邮件只发纯文本/HTML，禁止 nodemailer 读取本地文件或 URL
    disableFileAccess: true,
    disableUrlAccess: true
  }

  if (emailConfig.user) {
    transportOptions.auth = {
      user: emailConfig.user,
      pass: emailConfig.password || ''
    }
  }

  const transporter = nodemailerModule.createTransport(transportOptions)

  return {
    async send (mail) {
      return transporter.sendMail({
        from,
        to: emailConfig.to,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
        headers: {
          'X-MC-Bot-Alert': '1'
        }
      })
    },
    async close () {
      if (typeof transporter.close === 'function') transporter.close()
    }
  }
}

module.exports = { createEmailTransport }
