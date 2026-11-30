# AGENTS.md

本文件是对在本仓库中工作的 AI 编码助手（Agent）的约束。所有操作——包括子代理、脚本、后台任务、自动化流程——都必须遵守；若与用户当次指令冲突，以更严格者为准。

## 强制规定：未经允许，不得提交或推送代码

### 1. 默认禁止写入 Git 历史

未经用户**明确允许**，禁止执行任何会改变 Git 历史或远端状态的操作，包括但不限于：

- `git commit`（含 `--amend`、`--no-verify`、`-a` 等任何形式）
- `git push`（含强制推送、推送标签、推送任意分支）
- `git tag`、`git merge`、`git rebase`、`git cherry-pick`、`git revert`、`git reset`（会移动提交历史的用法）
- 等价的间接操作：`gh pr create` / `gh pr merge`、调用部署或发布脚本、触发会提交代码的 CI/自动化流程

### 2. 每次授权都是一次性的

- 一次允许**只对当次明确指定的那一次操作**有效（当次 commit、当次 push、当次指定分支）。
- 授权**不延续、不继承、不可类推**：本次允许不等于下次允许，提交的允许不等于推送的允许，分支 A 的允许不等于分支 B 的允许。
- 该次操作执行完毕后授权立即失效；后续任何提交或推送，都必须重新取得用户明确允许。

### 3. 允许的默认行为

- 可以读取 Git 状态：`git status`、`git diff`、`git log`、`git show` 等只读命令。
- 可以修改工作区文件、运行测试与检查（`npm test`、`npm run check`）。
- 完成修改后，应把改动摘要和建议的提交信息呈现给用户，**然后停下等待授权**，不得自行提交或推送。

### 4. 不得绕过

- 不得把提交/推送委托给子代理、后台任务、脚本、定时任务或任何其他工具来规避本条限制；子代理与派生任务同样受本条约束，且不得自行解读为已获授权。

### 5. 含糊即未授权

- 用户的指令若未明确指出"提交"/"push"/"推送到某分支"等具体动作（例如只说"处理一下""弄好""继续"），一律视为**未授权**，此时只能改代码和汇报，不得提交或推送。

## 项目速览

- 项目：Minecraft 基地自动化机器人（Node.js + mineflayer）。入口 `index.js`，主循环在 `lib/app.js`，单次连接在 `lib/connection.js`。
- 功能模块都在 `lib/features/`，由 `data/config/<模块名>/config.toml` 的 `enabled` 启停；新增模块的步骤见 README「模块化架构」，配置默认值与校验由 `lib/features/index.js` 自动汇总。
- 验证命令：`node index.js --check`、`node index.js --list-features`（都不连接服务器）、`npm test`、`npm run check`。
- 项目处于重新开发阶段：**不保留向后兼容**。旧配置字段（如 `afk.*`、`log.chat`）、旧路径（根目录 `config.json`、`logs/`、单文件 `data/config.toml`）都不再支持，改动以当前代码与 README 为准。
- 运行时数据统一放在 `data/`：`data/config/`（配置目录：基础参数在 `data/config/config.toml`，每个模块在自己的文件夹里，支持多点位的模块按“每个点位一个文件”拆到子目录）、`data/session.json`（令牌）、`data/logs/`（日志）、`data/instance.lock`；整个 `data/` 已被 gitignore，不提交。仓库只跟踪不含凭据的 `config.example/` 模板目录，不得把真实账号密码写入可提交文件。
- 配置格式为 TOML（使用 `@iarna/toml` 解析），新增配置项时同步更新 `config.example/<模块名>/config.toml` 中的注释说明；新增点位类型要在模块里声明 `collections`。
