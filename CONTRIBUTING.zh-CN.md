# 参与 Kettu Migrate 贡献

[English](./CONTRIBUTING.md)

感谢你帮助打磨 Kettu Migrate。

## 如何参与

本仓库欢迎社区提交 Pull Request、Bug 反馈与外部工具格式适配改进。**所有 Pull Request 均须经过维护者（`@Amigoer`）Code Review 批准且通过检查后才能合并。**

- **Bug 反馈与功能建议**：欢迎用任意语言提交 [Issue](https://github.com/KettuAI/migrate/issues)。
- **安全漏洞**：请通过 GitHub Security Advisories 私下报告，切勿在公开 Issue 或 PR 中披露。
- **社区行为准则**：请遵守 [KettuAI 行为准则](https://github.com/KettuAI/.github/blob/main/CODE_OF_CONDUCT.md)。

### 哪些 PR 受欢迎

- **Bug 修复、外部存储格式适配修复与文档改进**：欢迎直接提 PR（如有对应 Issue 请关联）。
- **新增外部工具适配器、修改通用导入契约或新增依赖**：**请先在 Issue 中讨论确认**，获得维护者确认后再开始开发。

### Pull Request 提交流程

1. Fork 本仓库，并从 **`dev`** 分支切出开发分支（切勿基于 `main`）。
2. 保持改动聚焦于单个问题。
3. 提交 PR 前在本地运行检查：

   ```bash
   npm run typecheck
   npm run build
   npm test
   ```
4. 将 Pull Request 的目标分支设为 **`dev`**（不要向 `main` 提 PR；`main` 仅用于 `dev → main` 发版晋升）。PR 标题请使用英文 Conventional Commits 1.0.0（例如 `fix: handle legacy sqlite schema`）。
5. **签署 CLA**：首次提交 PR 时，机器人会在 PR 下贴出 [KettuAI 贡献者许可协议（CLA）](https://github.com/KettuAI/.github/blob/main/CLA.md) 链接，按评论指引回复确认语即可完成电子签署。
6. **维护者审核合并**：外部 Fork 的 CI 需维护者批准后运行；所有 PR 均须通过必需检查并获得 `@Amigoer` 的 Approve 后才会以 Squash Merge 合入 `dev`。

### 强制安全与构建底线

- **零运行时依赖**：构建产物 `dist/kettu-migrate.mjs` 只允许导入 Node.js 内置模块（`node:*`）。
- **严格只读**：适配器绝不写入或独占锁住源应用目录，也不启动子进程执行外部命令。
- **零凭据**：绝不导出 Token、Cookie、API Key、密码或隔离鉴权目录；自由文本（如 Bot 记忆）中检测到疑似密钥时必须跳过并在 `skipped` 中说明。

### 许可证与依赖

- **开源协议与 CLA**：本仓库采用 [MIT](./LICENSE) 许可，并适用 [KettuAI CLA](https://github.com/KettuAI/.github/blob/main/CLA.md)。
- **第三方依赖**：未经维护者在 Issue 中同意，禁止新增依赖；仅接受 MIT / Apache-2.0 / BSD / ISC 等宽松商业友好协议。
