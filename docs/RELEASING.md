# 发布到 npm

四个公开包**独立维护版本**。一次发版可以只更新其中一个包。发布顺序为 `@fokink/mud-core`、`@fokink/mud-connector-ws`、`@fokink/mud-storage-sqlite`、`@fokink/mud-storage-postgres`，保证先发 core 再发依赖方。仓库根包和 `@fokink/mud-test-support` 均为私有包（`private: true`），不发布到 npm。

发布物是 TypeScript 源码，不构建，只支持 Bun >= 1.4.5。Node.js 和 npm 只用于发布。`npm publish` 不会改写 `workspace:^`，而 `bun publish` 不支持 npm 的 OIDC 认证。因此 CI 先用 `bun pm pack` 将工作区依赖改写为 semver 范围，再用 `npm publish` 上传生成的 tarball。

## 首次发布（bootstrap）

npm 不支持为尚未创建的包预设 Trusted Publisher。首版由具有 `@fokink` 发布权限的维护者在本机按依赖顺序发布，发布前不要创建 release tag。

1. 按[贡献指南](CONTRIBUTING.md#开发环境)准备 Bun 和 PostgreSQL 测试库。在已审核的首版提交上确认四个公开包的初始版本都是 `0.1.0`，`repository.url` 指向 `fokink/mud`，在仓库根目录运行 `sh scripts/ci.sh` 并确认门禁通过。
2. 确认 npm registry 是 `https://registry.npmjs.org`，运行 `npm login` 登录并按提示完成双因素认证。依次对 `core`、`connector-ws`、`storage-sqlite`、`storage-postgres` 执行以下命令；这些命令会**实际公开发布**四个包：

   ```sh
   (
     set -eu
     out=$(mktemp -d)
     trap 'rm -rf "$out"' EXIT
     for pkg in core connector-ws storage-sqlite storage-postgres; do
       mkdir "$out/$pkg"
       (cd "packages/$pkg" && bun pm pack --destination "$out/$pkg")
       npm publish "$out/$pkg"/*.tgz --access public
     done
   )
   ```

3. 完成[发布验证](#发布验证)。在 [npmjs.com](https://www.npmjs.com/) 的**每个包**中打开 **Settings → Trusted publishing → GitHub Actions**，按以下内容配置 [Trusted Publisher](https://docs.npmjs.com/trusted-publishers)：
   - **Organization or user**：`fokink`
   - **Repository**：`mud`
   - **Workflow filename**：`publish.yml`（只填文件名）
   - **Environment**：留空，工作流不使用 GitHub Environment
   - **Allowed actions**：勾选 `npm publish`，仅允许 `npm stage publish` 不够
4. 每个新配置都必须在创建后 **48 小时内**成功通过 OIDC 发布一次，否则需删除过期配置并重建。建议在下一次版本发布时验证每个包的 OIDC 授权；验证成功后，可将该包的 **Settings → Publishing access** 设为 **Require two-factor authentication and disallow tokens**。

首版 `0.1.0` 由维护者在本机手动发布，当时未创建 release tag，也没有自动创建 GitHub Release。维护者需另行获授权并确认对应 tag 已指向首版提交，再按包手动补建 GitHub Release：

- `@fokink/mud-core`：`gh release create "<tag>" --generate-notes --verify-tag --latest=true`。
- 其他公开包：`gh release create "<tag>" --generate-notes --verify-tag --latest=false`。

## 每次发版

1. 只更新有改动的公开包。用 [`scripts/bump-version.sh`](../scripts/bump-version.sh) 修改版本；它支持 `patch`、`minor`、`major` 或严格的显式版本 `X.Y.Z`（可带 prerelease，例如 `0.2.0-rc.1`），不支持 `prerelease` 关键字，支持短名 `mud-core` 和全名 `@fokink/mud-core`：

   ```sh
   sh scripts/bump-version.sh mud-core patch
   sh scripts/bump-version.sh mud-core minor mud-storage-sqlite 0.2.0
   ```

   脚本只修改对应 `packages/<包>/package.json` 的 `version`，不会自动调整依赖范围，然后运行 `bun install` 刷新 `bun.lock`。它不会自动 commit、tag 或 push；成功后会打印建议的 Conventional Commit 和按依赖顺序执行的 tag/push 命令。若 core 有不兼容变更，需同步适配、验证并提升依赖方版本，重新打包发布以更新范围；已发布的 tarball 不会自动改变。

2. 检查脚本输出和下游依赖范围，通过[本地门禁](CONTRIBUTING.md#本地门禁)后，将清单和锁文件一起提交，例如 `chore(release): @fokink/mud-core@0.2.0`，按正常 PR 流程合并。
3. 仅维护者可以在**已审核并合入 `main` 的提交**上创建并推送 release tag。tag 使用 npm 风格的全包名和版本，不带 `v` 前缀，例如：

   ```sh
   git tag '@fokink/mud-core@0.2.0'
   git push origin '@fokink/mud-core@0.2.0'
   ```

   多包发版时只为实际更新的包打 tag，并按 `core`、`connector-ws`、`storage-sqlite`、`storage-postgres` 的依赖顺序逐个创建和推送。建议等前一个包的发布工作流开始运行后再推送下一个 tag；若下一个包依赖前一个包的新版本，则等前一个包发布成功后再推送。禁止移动、删除后重建或重指已经使用过的 tag；同名同版本不能覆盖或重发，内容有误时只提升受影响包的版本。

4. 每个符合 `@fokink/*@*` 的 release tag 都会触发[发布工作流](../.github/workflows/publish.yml)。工作流先在 `test` job 安装依赖并运行含 PostgreSQL 的完整门禁，再由 `publish` job 校验 tag、清单和 `origin/main` 可达性，查询该包的精确版本，仅在版本不存在时打包并发布。发布组使用 `queue: max` 串行排队，最多允许 100 个 pending；队列满时，后续触发可能被取消，需等队列消化后重新触发。GitHub Actions 的并发队列按开始等待时间而非触发时间先进先出（FIFO），几乎同时触发的运行可能互换顺序。npm 经 OIDC 换取短期令牌；不要配置 `NPM_TOKEN` 或 `NODE_AUTH_TOKEN`。从公开仓库以 OIDC 发布公开包时，npm 自动生成 provenance。
5. 无论推送 release tag 还是手动选择 tag 运行，只有该 tag 所指提交的工作流包含 `release` job，才会在 `publish` 成功后自动处理 GitHub Release。即使 npm 上已有该版本、`publish` 输出 `Skip`，`release` 仍会按 tag 查询 Release。新版工作流按 [Latest 约定](#github-release-的-latest-约定) 更新或创建 Release，创建时由 GitHub 自动生成发布说明（release notes）。查询、同步或创建失败会使工作流失败；排除故障后可重跑，无需重发 npm 包。
6. 发布完成后按[发布验证](#发布验证)冒烟。任一步失败都会中止，已发布的包不会自动撤回；如包内容有误，只能提升版本并重新发布，不能重发同名同版本。

### GitHub Release 的 Latest 约定

`@fokink/mud-core@*` 对应的 GitHub Release 显式设为 Latest（API 字段 `make_latest=true`）；其余公开包 `@fokink/mud-connector-ws@*`、`@fokink/mud-storage-sqlite@*` 和 `@fokink/mud-storage-postgres@*` 显式设为非 Latest（`make_latest=false`）。因此，其他包即使发布得更晚，也不会取代 core 成为 Latest。

只有 tag 所指提交的 `publish.yml` 包含这套 Latest 逻辑时，该约定才会生效。新规则不会追溯旧 Release 或旧 tag。重跑旧 tag 仍使用原工作流，旧版工作流创建的 Release 不会被自动修正。

`release` job 按 tag 查询 Release。查询成功且返回 HTTP 200 时，重跑或手动补建不会直接跳过，而是通过 PATCH 同步 `make_latest`。只有查询失败且明确返回 HTTP 404 时，工作流才会创建 Release 并显式传入 `--latest`。其他查询结果（包括意外的 2xx 响应）均会使工作流失败。

### 手动运行工作流

在 GitHub Actions 的 **Publish → Run workflow** 中，选择一个完整的 release tag（例如 `@fokink/mud-core@0.2.0`）作为 **Use workflow from** 的引用。手动运行与 tag 触发执行相同的校验。在 `main` 或其他非 release tag 引用上运行时，即使 `test` 通过，也会在 `publish` 的 tag 校验阶段失败，不能绕过包名、版本或 `main` 可达性检查。

### 发布授权边界

工作流顶层和 `test` job 只有 `contents: read`。`publish` job 依赖测试通过，除 `contents: read` 外仅有 npm Trusted Publisher 所需的 OIDC 发布权限（`id-token: write`）。不要把 npm token 放入仓库、环境或工作流变量。仅在 `publish` 成功后运行的 `release` job 只有 `contents: write`，使用 GitHub 自带的 `github.token` 创建 GitHub Release，无需额外密钥。release tag 由维护者创建，必须指向已审核合入 `main` 的提交，且不得移动或重指已用 tag。

## 发布验证

在本次发布提交的仓库根目录运行以下命令。它读取四个包各自的版本，在仓库外的空目录用 Bun 安装并导入，避免工作区链接掩盖缺包或入口错误。核对 `npm view` 输出中的版本和 core 依赖范围，确保没有 `workspace:` 引用；未重发的依赖方应保留原范围。

```sh
(
  set -eu
  smoke=$(mktemp -d)
  trap 'rm -rf "$smoke"' EXIT
  printf '{"private":true}\n' > "$smoke/package.json"
  for pkg in core connector-ws storage-sqlite storage-postgres; do
    name="@fokink/mud-$pkg"
    version=$(bun -p "require('./packages/$pkg/package.json').version")
    npm view "$name@$version" version dependencies
    (
      cd "$smoke"
      bun add --exact "$name@$version"
      bun -e "await import('$name')"
    )
  done
)
```

如涉及 IPC 协议变更，Portal、Server 和自定义 IPC 对端必须配套升级，不能跨协议热切换。退回时使用上一套完整版本；涉及存档还须单独验证迁移、备份和恢复。具体停服与恢复顺序见[发布与退回](INTEGRATION.md#发布与退回)。
