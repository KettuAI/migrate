# Kettu Migrate

[English](./README.md)

面向 [Kettu](https://kettu.sh) 的按需、只读、纯脚本迁移器，用于将外部编码工作台中的项目、Worktree、历史会话与 Bot 迁入 Kettu。

## 为什么做成独立包？

外部工具迁移属于典型的一次性操作。将第三方解析器独立在 Kettu 主安装包之外，既不会给日常用户增加体积与维护负担，也能在外部工具存储结构变化时独立快速更新。

- **零运行时依赖**：构建为单一跨平台纯 ESM 文件（`dist/kettu-migrate.mjs`，约 30 KB），仅使用 Node.js 内置模块（含 `node:sqlite`）。
- **严格只读与零凭据**：绝不修改源工具目录，不执行任何外部命令，自动跳过账号凭据、OAuth/API Token、独立鉴权目录以及疑似含密钥的记忆条目。
- **通用导入契约（`schemaVersion: 1`）**：输出结构化 JSON 迁移计划交由 Kettu 审阅后幂等落库，也可导出为便携标准目录离线导入。

## 支持来源

| 来源 | 项目与 Worktree | 历史会话 | Bot 与记忆 | 仓库初始化脚本 |
| --- | --- | --- | --- | --- |
| **Orca** | `profile-state.db`、`~/orca/workspaces/` | `agent-session-domain.db`（旧版：`agent-session-journal.db`）与原生 CLI 关联 | `~/.orca/bots/*`（`SOUL.md` → `ROLE.md`、`MEMORY.md`、`memory/*.md`、Skills、默认暂停的定时规则） | `orca.yaml`、`.worktreeinclude`（默认不勾选） |
| **T3 Code** | `statev2.sqlite` / `state.sqlite`、`~/.t3/worktrees/` | `orchestration_v2_projection_threads` 与消息记录 | — | `t3.json`（默认不勾选） |
| **Paseo** | `~/.paseo/projects/projects.json`、`workspaces.json` | `~/.paseo/agents/<group>/*.json` | — | — |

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

## 参与贡献

请阅读 [CONTRIBUTING.zh-CN.md](./CONTRIBUTING.zh-CN.md)。所有 PR 均须基于并合入 `dev` 分支，并签署 [KettuAI CLA](https://github.com/KettuAI/.github/blob/main/CLA.md)。

## 开源协议

[MIT](./LICENSE)
