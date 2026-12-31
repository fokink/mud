# 发布到 npm

四个公开包**独立维护版本**。一次发版可以只更新其中一个包。发布顺序为 `@fokink/mud-core`、`@fokink/mud-connector-ws`、`@fokink/mud-storage-sqlite`、`@fokink/mud-storage-postgres`，保证先发 core 再发依赖方。仓库根包和 `mud-framework-test-support` 保持私有。

发布物是 TypeScript 源码，不构建，只支持 Bun 消费。Node.js 和 npm 只用于发布。`npm publish` 不会改写 `workspace:^`，而 `bun publish` 不支持 npm 的 OIDC 认证。因此本地和 CI 都先用 `bun pm pack` 将工作区依赖改写为 semver 范围，再用 `npm publish` 上传生成的 tarball。

## 首次发布与授权

npm 不支持为尚未创建的包预设 Trusted Publisher。首版由具有 `@fokink` 发布权限的维护者在本机发布，不要先推送触发工作流的标签。

1. 按[贡献指南](CONTRIBUTING.md#开发环境)准备 Bun 和 PostgreSQL 测试库。在已审核的首版提交上确认四个包的初始版本都是 `0.1.0`，`repository.url` 指向 `fokink/mud`，在仓库根目录运行 `sh scripts/ci.sh` 并确认门禁通过。
2. 确认 npm registry 是 `https://registry.npmjs.org`，运行 `npm login` 登录并按提示完成双因素认证。以下命令会**实际公开发布**四个包；若中途失败，用 `npm view` 核对后，只对尚未发布的包继续执行。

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

3. 完成[发布验证](#发布验证)。在 [npmjs.com](https://www.npmjs.com/) 的**每个包**中打开 **Settings → Trusted publishing → GitHub Actions**，按以下内容配置 [Trusted Publisher](https://docs.npmjs.com/trusted-publishers/)：
   - **Organization or user**：`fokink`
   - **Repository**：`mud`
   - **Workflow filename**：`publish.yml`（只填文件名）
   - **Environment**：留空，工作流不使用 GitHub Environment
   - **Allowed actions**：勾选 `npm publish`，仅允许 `npm stage publish` 不够
4. 每个新配置都必须在创建后 **48 小时内**成功通过 OIDC 发布一次，否则需删除过期配置并重建。建议等该包下一版（如 `0.1.1`）准备好再配置。重跑已发布的 `0.1.0` 或只发布其他包都不能验证该包的授权。验证成功后，可将该包的 **Settings → Publishing access** 设为 **Require two-factor authentication and disallow tokens**。

若希望 `0.1.0` 就由 OIDC 发布，首次手动发布时改用 `0.1.0-rc.1`，刷新锁文件并给上面的 `npm publish` 加 `--tag next`。然后配置四个包的 Trusted Publisher，在 48 小时内用工作流发布四个正式版 `0.1.0`。

## 每次发版

1. 只更新有改动的 `packages/<包>/package.json` 中的 `version`，未改动包保留原版本。检查下游依赖范围：三个依赖方在源码中使用 `workspace:^`，打包时按当时的 core 版本生成范围。例如 core 为 `0.1.0` 时生成 `^0.1.0`，兼容 `0.1.1`，不兼容 `0.2.0`。若 core 有不兼容变更，需同步适配、验证并提升依赖方版本，重新打包发布以更新范围；已发布的 tarball 不会自动改变。
2. 在仓库根目录运行 `bun install` 刷新 `bun.lock`，通过[本地门禁](CONTRIBUTING.md#本地门禁)后，将清单和锁文件一起提交，例如 `chore(release): 发布 v2026.12.31.1`，按正常 PR 流程合并。
3. 在已合并的发布提交上打一个以 `v` 开头的**批次标签**并推送，例如 `git tag v2026.12.31.1`、`git push origin v2026.12.31.1`。每批使用新标签，标签不决定包版本，无需逐包打标签。也可在 GitHub Actions 的 **Publish → Run workflow**（`workflow_dispatch`）选择经过审核的发布引用手动触发；这也会实际发包。
4. [发布工作流](../.github/workflows/publish.yml) 在 GitHub 托管的 `ubuntu-latest` 上使用仓库指定的 Bun、Node.js 24 和固定版本的 npm（OIDC 要求 npm ≥ 11.5.1）。安装锁定依赖并通过含 PostgreSQL 测试的完整门禁后，依次查询各包自己的 `name@version`，跳过已存在的版本，只打包和发布新版本。工作流不根据 Git 差异判断改动，漏升版本就会跳过。npm 经 OIDC 换取短期令牌；不要配置 `NPM_TOKEN` 或 `NODE_AUTH_TOKEN`。从公开仓库以 OIDC 发布公开包时，npm 自动生成 provenance。
5. 任一步失败都会中止，已发布的包不会自动撤回。排除故障后，在同一提交上重跑即可补发。**同名同版本不能覆盖或重发**；若已发布内容有误，修复后只提升受影响包的版本。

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
