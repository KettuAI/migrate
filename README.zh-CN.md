# Kettu Migrate

[English](./README.md)

面向 [Kettu](https://kettu.sh) 的按需、只读、纯脚本迁移器，用于将外部编码工作台中的项目、Worktree、历史会话与 Bot 迁入 Kettu。

## 为什么做成独立包？

外部工具迁移属于典型的一次性操作。将第三方解析器独立在 Kettu 主安装包之外，既不会给日常用户增加体积与维护负担，也能在外部工具存储结构变化时独立快速更新。

- **零运行时依赖**：构建为单一跨平台纯 ESM 文件（`dist/kettu-migrate.mjs`，约 65 KB），仅使用 Node.js 内置模块（含 `node:sqlite`）。
- **严格只读与零凭据**：绝不修改源工具目录，不执行任何外部命令，自动跳过账号凭据、OAuth/API Token、独立鉴权目录以及疑似含密钥的记忆条目。
- **不会悄悄丢东西**：原始记录还在的会话可以接着聊，其余的带上文字内容；带不过来的会逐项列出原因。
- **通用导入契约（`schemaVersion: 1`）**：输出结构化 JSON 迁移计划交由 Kettu 审阅后幂等落库，也可导出为便携标准目录离线导入。

## 支持来源

| 来源 | 项目与 Worktree | 历史会话 | Bot 与记忆 | 仓库初始化脚本 |
| --- | --- | --- | --- | --- |
| **Orca** | 当前 Profile 的 `profile-state.db`、`~/orca/workspaces/` | `agent-session-domain.db`（旧版为 `agent-session-journal.db`）与原生 CLI 关联 | `~/.orca/bots/*`（`SOUL.md` → `ROLE.md`、`MEMORY.md`、`memory/*.md`、Skills、默认暂停的定时规则） | `orca.yaml`、`.worktreeinclude`（默认不勾选） |
| **T3 Code** | `statev2.sqlite` / `state.sqlite`、`~/.t3/worktrees/` | `orchestration_v2_projection_*` / `projection_thread*` 与原生 CLI 关联 | — | `t3.json`（默认不勾选） |
| **Paseo** | `~/.paseo/projects/projects.json`、`workspaces.v2.json` | `~/.paseo/agents/<group>/*.json` 或 `paseo.db`，以及原生 CLI 关联 | — | — |

## 使用方式

需要 Node.js 24+（或支持 `node:sqlite` 的 Node.js 22.5+）。

```bash
# 检测本机存在的外部工作台目录
node dist/kettu-migrate.mjs detect --json

# 执行只读扫描并输出 MigrationPlanV1 JSON
node dist/kettu-migrate.mjs scan --source orca --json
node dist/kettu-migrate.mjs scan --source t3 --json
node dist/kettu-migrate.mjs scan --source paseo --json
node dist/kettu-migrate.mjs scan --source all --json

# 导出标准迁移目录（可离线导入 Kettu）
node dist/kettu-migrate.mjs export --source orca --out ./kettu-migration-bundle
```

## 本地开发

```bash
npm install
npm run typecheck
npm run build
npm test
```

## 发布

用户开始迁移时，Kettu 会下载这里最新的版本，所以这里的修复不用等 Kettu 发新版。只有当 `manifest.json` 带有 Kettu 内置密钥的有效签名（`manifest.json.sig`，Ed25519），且脚本与清单一致时，Kettu 才会运行它。

1. 在 `dev` 上修改 `package.json` 的 `version`，再把 `dev` 晋升到 `main`。
2. 在 `main` 的那个提交上推送标签 `v<version>`，Release 工作流会测试、签名并发布。

每个版本都要兼容已经发出去的 Kettu：`manifest.json` 和迁移计划保持 `schemaVersion: 1`。不兼容的改动要换一个清单文件名。

## 参与贡献

请阅读 [CONTRIBUTING.zh-CN.md](./CONTRIBUTING.zh-CN.md)。所有 PR 均须基于并合入 `dev` 分支，并签署 [KettuAI CLA](https://github.com/KettuAI/.github/blob/main/CLA.md)。

## 开源协议

[MIT](./LICENSE)
