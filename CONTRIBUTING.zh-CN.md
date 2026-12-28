# 参与 Kettu Migrate 贡献

[English](./CONTRIBUTING.md)

感谢你帮助打磨 Kettu Migrate。

## 如何参与

本仓库欢迎社区提交 Pull Request、Bug 反馈与外部工具格式适配改进。**所有 Pull Request 均须经过维护者（`@Amigoer`）Code Review 批准且通过检查后才能合并。**

- **Bug 反馈与功能建议**：欢迎用任意语言提交 [Issue](https://github.com/KettuAI/migrate/issues)。
- **安全漏洞**：请通过 GitHub Security Advisories 私下报告，切勿在公开 Issue 或 PR 中披露。
- **社区行为准则**：请遵守 [KettuAI 行为准则](https://github.com/KettuAI/.github/blob/main/CODE_OF_CONDUCT.md)。

### 哪些 PR 受欢迎

- **小修复（改动不超过 50 行）与文档改进**：欢迎直接提 PR（如有对应 Issue 请关联）。
- **更大的改动，以及任何新功能、UI 改动、架构调整或新依赖**：**请先开 Issue 或加入已有 Issue**，等它带上 `ready`、`good first issue` 或 `help wanted` 标签后再写代码。没有关联已批准 Issue 的 PR 通不过检查，未经讨论的重构可能会被关闭。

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
5. **签署 CLA**：PR 的每位作者都必须先签署 [KettuAI 贡献者许可协议（CLA）](https://github.com/KettuAI/.github/blob/main/CLA.md) 才能合并。阅读后，在你的 PR 下评论这句完整的英文即可：`I have read the CLA Document and I hereby sign the CLA`。每个仓库签一次，协议更新版本后需要重签。
6. **维护者审核合并**：外部 Fork 的 CI 需维护者批准后运行；所有 PR 均须通过必需检查并获得 `@Amigoer` 的 Approve 后才会以 Squash Merge 合入 `dev`。

### PR 如何评审

1. **自动检查**：CLA、目标分支与标题、PR 描述、关联的 Issue，以及 CI。来自 Fork 的运行需要维护者先放行。
2. **初审**：自动评审会在 PR 下留言，请逐条修改或回复；它不决定 PR 能否合并。
3. **批准**：需要维护者（`@Amigoer`）的一个批准。欢迎其他社区成员参与评审，意见会作为参考，但不计入批准。涉及工作流、依赖、签名与更新、权限、远程访问和许可证的改动，始终由维护者批准。

CLA 已签署、检查全部通过、评审对话全部解决并获得批准后，PR 才会合并。

- **每人在本仓库最多同时开放 5 个 PR**，请先完成或关闭已有的再提新的。
- **评审意见 14 天没有回应**，PR 会被关闭；准备好继续时可以重新打开。
- **成为评审者**：合并约 10 个高质量 PR 后，可能会受邀协助分拣 Issue 和参与评审；长期可靠的成员可能获得批准权限。

### 强制安全与构建底线

- **零运行时依赖**：构建产物 `dist/kettu-migrate.mjs` 只允许导入 Node.js 内置模块（`node:*`）。
- **严格只读**：适配器绝不写入或独占锁住源应用目录，也不启动子进程执行外部命令。
- **零凭据**：绝不导出 Token、Cookie、API Key、密码或隔离鉴权目录；自由文本（如 Bot 记忆）中检测到疑似密钥时必须跳过并在 `skipped` 中说明。

### 许可证与依赖

- **开源协议与 CLA**：本仓库采用 [MIT](./LICENSE) 许可，并适用 [KettuAI CLA](https://github.com/KettuAI/.github/blob/main/CLA.md)。
- **第三方依赖**：未经维护者在 Issue 中同意，禁止新增依赖；仅接受 MIT / Apache-2.0 / BSD / ISC 等宽松商业友好协议。
