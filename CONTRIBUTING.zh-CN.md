# 参与 Kettu Migrate 贡献

[English](./CONTRIBUTING.md)

感谢你帮助打磨 Kettu Migrate。

## 如何参与

本仓库欢迎社区提交 Pull Request、Bug 反馈与外部工具格式适配改进。合并条件见 [PR 如何评审](#pr-如何评审)。

- **Bug 反馈与功能建议**：欢迎用任意语言提交 [Issue](https://github.com/KettuAI/migrate/issues)。
- **安全漏洞**：请通过 GitHub Security Advisories 私下报告，切勿在公开 Issue 或 PR 中披露。
- **社区行为准则**：请遵守 [KettuAI 行为准则](https://github.com/KettuAI/.github/blob/main/CODE_OF_CONDUCT.md)。

### 哪些 PR 受欢迎

- **小修复（非测试代码改动不超过 100 行）与文档改进**：欢迎直接提 PR（如有对应 Issue 请关联）。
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
6. **评审与合并**：来自 Fork 的 CI 需要维护者先放行。按[下文](#pr-如何评审)评审通过后，以 Squash Merge 合入 `dev`；之后推送的新提交会重新评审。

### PR 如何评审

1. **自动检查**：CLA、目标分支与标题、PR 描述、关联的 Issue，以及 CI。
2. **两份评审都同意**：每份评审都会通读整个改动，只有一个人批准不能合并。目前两份都由项目的自动评审完成，社区评审者加入后逐步由他们接手。请逐条修改或回复评审意见。
3. **由谁决定合并**：
   - **涉及工作流、依赖、签名与更新、权限、远程访问和许可证的改动**：还需要维护者（`@Amigoer`）批准。
   - **其他改动**，例如 Bug 修复或已批准的功能：两份评审都同意且 CI 通过后即可合并。

CLA 已签署、检查全部通过、评审对话全部解决后，PR 才会合并。PR 只合入 `dev`；合入 `main` 和发版只由维护者操作。

- **每人在本仓库最多同时开放 5 个 PR**，请先完成或关闭已有的再提新的。
- **评审意见 14 天没有回应**，PR 会被关闭；准备好继续时可以重新打开。
- **成为评审者**：合并约 10 个高质量 PR 后，维护者可能会邀请你。评审者的批准算作两份评审中的一份（自己的 PR 除外）；推送新提交后需要重新批准。

### 强制安全与构建底线

- **零运行时依赖**：构建产物 `dist/kettu-migrate.mjs` 只允许导入 Node.js 内置模块（`node:*`）。
- **严格只读**：适配器绝不写入或独占锁住源应用目录，也不启动子进程执行外部命令。
- **零凭据**：绝不导出 Token、Cookie、API Key、密码或隔离鉴权目录；自由文本（如 Bot 记忆）中检测到疑似密钥时必须跳过并在 `skipped` 中说明。

### 许可证与依赖

- **开源协议与 CLA**：本仓库采用 [MIT](./LICENSE) 许可，并适用 [KettuAI CLA](https://github.com/KettuAI/.github/blob/main/CLA.md)。
- **第三方依赖**：未经维护者在 Issue 中同意，禁止新增依赖；仅接受 MIT / Apache-2.0 / BSD / ISC 等宽松商业友好协议。
