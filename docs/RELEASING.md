# 发布到 npm

五个公开包**独立维护版本**。一次发版可以只更新其中一个包。发布顺序为 `@fokink/mud-core`、`@fokink/mud-connector-ws`、`@fokink/mud-connector-telnet`、`@fokink/mud-storage-sqlite`、`@fokink/mud-storage-postgres`，保证先发 core 再发依赖方。仓库根包和 `@fokink/mud-test-support` 均为私有包（`private: true`），不发布到 npm。

发布物是 TypeScript 源码，不构建，只支持 Bun >= 1.5.0。`npm publish` 不会改写 `workspace:^`，而 `bun publish` 不支持 npm 的 OIDC 认证。因此 CI 先用 `bun pm pack` 将工作区依赖改写为 semver 范围，再用 `npm publish` 上传生成的 tarball。

## 首次发布（bootstrap）

npm 不支持为尚未创建的包预设 Trusted Publisher。首版由具有 `@fokink` 发布权限的维护者在本机按依赖顺序发布，发布前不要创建 release tag。

1. 按[贡献指南](CONTRIBUTING.md#开发环境)准备 Bun 和 PostgreSQL 测试库。在已审核并合入 `main` 的提交上确认新包的初始版本为 `0.1.0`，`repository.url` 指向 `fokink/mud`，依赖的 core 版本已发布。在仓库根目录运行 `sh scripts/ci.sh` 并确认门禁通过。
2. 确认 npm registry 是 `https://registry.npmjs.org`，运行 `npm login` 登录并按提示完成双因素认证。以下命令会**实际公开发布**选中的包。示例按依赖顺序列出五个包，但只选中 `connector-telnet`。执行前须确认该包尚未在 npm 创建，不要重发已有包：

   ```sh
   (
     set -eu
     out=$(mktemp -d)
     trap 'rm -rf "$out"' EXIT
     for pkg in core connector-ws connector-telnet storage-sqlite storage-postgres; do
       [ "$pkg" = connector-telnet ] || continue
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

本机发布不会自动创建 release tag 或 GitHub Release。确认 npm 上已有新包首版后，由获授权的维护者按[每次发版](#每次发版)的规则为首版提交推送对应 tag（如 `@fokink/mud-connector-telnet@0.1.0`），不用再提升版本。Publish 确认精确版本后会跳过上传，Release 据此生成首版说明。后续发版校验 npm 历史时需要该祖先 tag。

仅在另行获授权、确认 Release 缺失、远端 tag 指向已审核提交且 npm 上已有对应版本后，才手动补建。为每个包准备自己的说明文件；以下稳定版示例直接读取文件，不会自动筛选仓库变更。按 [Latest 约定](#github-release-的-latest-约定) 选择命令：

- `@fokink/mud-core` 最新稳定版：`gh release create "<tag>" --verify-tag --title "<tag>" --notes-file "<本包说明文件>" --latest=true`。
- 旧版 core 或其他公开包：`gh release create "<tag>" --verify-tag --title "<tag>" --notes-file "<本包说明文件>" --latest=false`。

## 每次发版

1. 只更新有改动的公开包。用 [`scripts/bump-version.sh`](../scripts/bump-version.sh) 修改版本。包名可用目录名 `core`、短名 `mud-core` 或全名 `@fokink/mud-core`，其他公开包同理。版本参数支持 `patch`、`minor`、`major` 或严格的显式版本 `X.Y.Z`（可带 prerelease，例如 `0.2.0-rc.1`），不支持 `prerelease` 关键字：

   ```sh
   sh scripts/bump-version.sh mud-core patch
   sh scripts/bump-version.sh mud-core minor mud-storage-sqlite 0.2.0
   ```

   脚本只修改对应 `packages/<包>/package.json` 的 `version`，不会自动调整依赖范围，然后运行 `bun install` 刷新 `bun.lock`。它不会自动 commit、tag 或 push；成功后会打印建议的 Conventional Commit 和按依赖顺序执行的 tag/push 命令。若 core 有不兼容变更，需同步适配、验证并提升依赖方版本，重新打包发布以更新范围；已发布的 tarball 不会自动改变。

   **当前发布链只支持稳定版。** `bump-version.sh` 可以写入预发布版本，但 `npm publish` 未配置预发布 dist-tag（如 `--tag next`），不支持向 npm 发布新的预发布版本。若 Publish 未成功，Release 会在[等待 Publish 成功](#等待-publish-成功)时停止，不会创建或更新 GitHub Release。

   如果该包的精确预发布版本已由维护者手动发布或经外部流程发布到 npm，Publish 核实后会输出 `Skip` 并成功退出。通过其余校验后，Release 才会按 [Latest 约定](#github-release-的-latest-约定)创建或同步 GitHub 预发布。这只是对 npm 已有版本的被动同步，不是发布新预发布版本的途径。

2. 检查脚本输出和下游依赖范围，通过[本地门禁](CONTRIBUTING.md#本地门禁)后，将清单和锁文件一起提交，例如 `chore(release): @fokink/mud-core@0.2.0`，按正常 PR 流程合并。
3. 仅维护者可以在**已审核并合入 `main` 的提交**上创建并推送 release tag。tag 使用 npm 风格的全包名和版本，不带 `v` 前缀，例如：

   ```sh
   git tag '@fokink/mud-core@0.2.0'
   git push origin '@fokink/mud-core@0.2.0'
   ```

   多包发版时只为实际更新的包打 tag，并按 `core`、`connector-ws`、`connector-telnet`、`storage-sqlite`、`storage-postgres` 的依赖顺序逐个创建和推送。一次推送超过三个 tag 不会触发相应的 GitHub Actions 事件。建议等前一个包的 Publish 开始运行后再推送下一个 tag；若下一个包依赖前一个包的新版本，则等前一个包发布成功后再推送。禁止移动、删除后重建或重指已经使用过的 tag；同名同版本不能覆盖或重发，内容有误时只提升受影响包的版本。

4. 在 GitHub Actions 中确认同一次 `@fokink/*@*` tag push 独立触发了[两条工作流](../.github/workflows/)：
   - **Publish**（`publish.yml`）只负责测试和发布到 npm，不写 GitHub Release。`test` job 安装依赖并运行含 PostgreSQL 的完整门禁；`publish` job 校验 tag、清单和 `origin/main` 可达性，查询该包的精确版本，仅在明确不存在时打包并发布（`npm view` 失败且仅返回一份 `error.code` 为 `E404` 的 JSON 错误）。npm 经 OIDC 换取短期令牌；从公开仓库以 OIDC 发布公开包时，npm 自动生成 provenance。
   - **Release**（`release.yml`）只维护该包的 GitHub Release。`prepare` job [等待并核实 Publish 成功](#等待-publish-成功)，按包生成正文，再由 `release` job 写入。无需维护者或 agent 另写发布说明。

   Publish 在 `npm-publish` 组中使用 `queue: max` 串行排队，最多允许 100 个 pending；队列满时，后续触发可能被取消，需等队列消化后[重跑原工作流](#手动运行工作流)。GitHub Actions 的并发队列按开始等待时间而非触发时间先进先出（FIFO），几乎同时触发的运行可能互换顺序。Release 等待时不占用 `npm-publish`；仅写入 job 在独立的 `github-release-write` 并发组中串行执行（`queue: max`，`cancel-in-progress: false`）。

5. 发布完成后按[发布验证](#发布验证)冒烟。Release 失败不会撤回已发布的 npm 包；如包内容有误，只能提升版本并重新发布，不能重发同名同版本。

### 等待 Publish 成功

`prepare` 只处理包 tag 的推送，忽略删除事件。远端 tag（包括附注 tag）最终指向的提交必须与事件 SHA 一致，且能从 `main` 到达。包名必须在五个公开包的白名单中，清单须为非私有且包名、版本与 tag 一致。版本必须符合严格 SemVer，不带 `v` 前缀或构建元数据。

1. 在本仓库 `publish.yml` 的 `push` 运行中，按**完整提交 SHA 和原始完整包 tag**（如 `@fokink/mud-core@0.2.0`，不含 `refs/tags/`）匹配唯一一次运行。同一 SHA 上其他包的成功记录不算。
2. 该运行的当前尝试（`run_attempt`）必须已完成且成功，其中的 `publish` job 也必须成功。跳过整个 job 不算成功；job 确认精确版本已发布并输出 `Skip` 后正常退出则算成功。
3. 再从公共 npm registry 核对成品的包名和精确版本。仅凭 npm 上已有该版本不能判定 Publish 成功，`Skip` 也不能证明已有 tarball 来自本次提交。

运行尚未出现、排队或执行中时，`prepare` 退避轮询。等待 Publish 和核对 npm 共用 90 分钟时限。限流、网络错误和服务端故障只做有限重试。

核实 Publish 成功后，`prepare` 立即查询 npm。只有 registry 返回 404 或有效的包元数据中尚无目标版本时，才等待 2、4、8、16 秒后依次重试，之后每隔 30 秒查询一次。可见性窗口最长 6 分钟，包含请求耗时，且不延长上述 90 分钟时限。若下次查询将达到或超过截止时间，立即停止：可见性窗口不足时报 `npm version not visible`，整体时限不足时报 `prepare deadline`。包名或版本元数据不符、目标版本为占位包等情况直接失败，不等待。

超时、匹配到多次运行、权限或响应异常、运行取消、跳过或失败时停止，不创建或更新 Release。排查时查看日志中的 tag、SHA、失败原因及已匹配的 run 链接和 attempt。

### 按包生成发布说明

- **基线**：从目标提交沿主线找本包最近的已发布 tag，不看仓库 Latest。候选 tag 必须指向目标的严格祖先，版本符合严格 SemVer、低于目标且与当时清单一致，npm 上也必须有该精确版本。未发布的 tag 不截断历史；缺少 GitHub Release 不影响已发版本作为基线。基线有歧义或无法核实时停止。
- **范围**：稳定版回看上一个稳定版，包含期间所有预发布变更；预发布优先回看同一 `X.Y.Z` 的上一个预发布版，否则回看上一稳定版。沿 `first-parent` 从旧到新逐提交检查（不含基线，含目标），首版从根提交算起（含根）。合并提交只与第一父提交比较，不再单列被合入分支的提交。已完全还原的文件或清单字段不计入。
- **归属**：按实际改动而非提交标题的 scope 判断。计入 `packages/<dir>/src/**`、本包 `README.md`、`LICENSE` 和 `package.json` 的公开字段变化（如 `exports`、`engines`、`keywords`）。跨包提交可归属多个包。仅改自身 `version`、格式、开发依赖或测试脚本不列为普通条目。共享文件、根目录文件、私有包、CI、测试、仓库文档、示例、基准和 `bun.lock` 不自动归给五个包。
- **依赖**：比较本包两版 npm 成品元数据，按名称列出 `dependencies`、`optionalDependencies` 和 `peerDependencies` 的增删及范围变化。即使清单仍写 `workspace:^`，成品中的 core 范围也可能从 `^0.1.0` 变为 `^0.1.1`。这不代表用户实际安装的版本一定改变。仅调整依赖范围或仅更新版本时明确说明，不复制上游 PR，也不改写未发版包的说明。
- **标题与分组**：标题为原始完整 tag。提交主题按破坏性变更（`!` 或 `BREAKING CHANGE`）、新功能（`feat`）、修复和性能（`fix`、`perf`）、其他源码、文档和元数据分组，依赖单列。每个提交或 PR 在同一包内只列一次。
- **链接**：主题末尾的 `(#N)` 链接到 PR，否则用短 SHA 链接到提交。同包基线与目标 tag 的 compare 链接标为“仓库完整差异（含其他包）”；首版用本包源码树链接代替 compare，不虚构前一版。

### GitHub Release 的 Latest 约定

GitHub Latest 是整个仓库的标记；npm dist-tag（如 `latest`）指向单个包的版本。修改 GitHub Latest 不会调整 npm dist-tag。

- 只有 `@fokink/mud-core` 的稳定新版显式设为 Latest（`make_latest=true`）。写入前检查已发布的稳定 core Release；已有更高版本时，重跑或补建旧 core 不得提升为 Latest（`make_latest=false`）。无法确认时停止。
- `@fokink/mud-connector-ws`、`@fokink/mud-connector-telnet`、`@fokink/mud-storage-sqlite` 和 `@fokink/mud-storage-postgres` 均显式设为非 Latest（`make_latest=false`）。
- 对于 npm 已有且 Publish 核实后 `Skip` 的预发布版本，所有包（含 core）都按 `prerelease=true`、`make_latest=false` 创建 GitHub Release。已有 Release 必须已标为预发布，才会同步 `make_latest=false`；状态不符时停止，不自动更改发布类型。

### 写入与人工编辑保护

`release` 再次核对远端 tag 与提交 SHA，按完整 tag 查询 GitHub Release：

- **HTTP 404**：仅在明确不存在时用 `--verify-tag`、`--notes-file` 和显式 `--latest` 创建，不追加 GitHub 的仓库级自动说明。首次生成的正文用 `package-notes:v1` 受管标记记录基线、目标 SHA 和正文摘要。创建冲突或结果不明时只重新查询核实，不盲目重建。
- **HTTP 200**：核对 Release 身份和状态，不自动发布草稿，不覆盖正文、标题或附件。默认只 PATCH `make_latest`；受管标记缺失、重复、格式错误、摘要不匹配或正文疑似人工修改时，告警后仍照常同步。重跑时沿用有效受管标记中的基线；若该标记中的 `base` 或 `sha` 与本次计算结果不一致，工作流立即失败，不 PATCH `make_latest`。
- **其他结果**（含意外的 2xx）、无效响应或 PATCH 失败都会使工作流失败。

### 手动运行工作流

[重跑](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)限首次运行后 30 天内，仍使用原提交和引用。按失败位置选择要重跑的工作流：

- **Publish 失败**：排除故障后先重跑原 tag push 的 Publish，成功后再重跑整个 Release。只重跑 Publish 不会再次触发 tag push。
- **只有 Release 失败或等待超时**：确认原 Publish 成功后，只重跑整个 Release，不重发 npm 包。

**Publish → Run workflow** 会新建一次运行，而非重跑。若需手动发布到 npm，在 **Use workflow from** 中选择完整的 release tag。手动运行仍须通过相同校验，不能选 `main` 或其他非 release tag 绕过检查。它不能替代原 `push` 运行，也不会触发 Release 工作流。

旧 tag 所指提交没有新 `release.yml` 时，重跑旧 Publish 也不会启动新工作流。新规则不追溯原有四个包（`core`、`connector-ws`、`storage-sqlite`、`storage-postgres`）的 `0.1.0`、`0.1.1` 既有 Release。`@fokink/mud-connector-telnet@0.1.0` 已使用新流程。无法重跑时不要移动或重建 tag；缺失的 Release 需[另行授权后手动补建](#首次发布bootstrap)。修改已有历史正文须单独审核，不属于日常重跑。

### 发布授权边界

- Publish 顶层和 `test` job 只有 `contents: read`。`publish` job 依赖测试通过，除 `contents: read` 外仅有 npm Trusted Publisher 所需的 `id-token: write`。不要配置 `NPM_TOKEN` 或 `NODE_AUTH_TOKEN`，也不要把 npm token 放入仓库、环境或工作流变量。
- Release 顶层不授予权限。两个 job 都在 `Set up Bun` 步骤用固定到提交 SHA 的 `oven-sh/setup-bun` 安装 [`.bun-version`](../.bun-version) 指定的 Bun，并以 `bun --no-install --no-env-file` 运行脚本，不安装项目依赖或加载 `.env` 文件。
- `prepare` 只有 `contents: read` 和 `actions: read`，用 Bun 运行 [`.github/scripts/release-notes.ts`](../.github/scripts/release-notes.ts)。
- 仅在 `prepare` 成功后运行的 `release` job 只有 `contents: write`，使用 GitHub 自带的 `github.token`，无需额外密钥。它用固定到提交 SHA 的 `actions/checkout` 从事件提交（`ref: ${{ github.sha }}`）仅稀疏检出根目录的 `.bun-version` 和受审的 [`.github/scripts/release-write.ts`](../.github/scripts/release-write.ts)，不保留凭据（`persist-credentials: false`）。写入脚本由 Bun 直接运行，只使用内置模块和 `gh`，不执行 `prepare` 脚本或其他仓库代码。

## 发布验证

在本次发布提交的仓库根目录运行以下命令。它读取五个包各自的版本，在仓库外的空目录用 Bun 安装并导入，避免工作区链接掩盖缺包或入口错误。核对 `npm view` 输出中的版本和 core 依赖范围，确保没有 `workspace:` 引用；未重发的依赖方应保留原范围。

```sh
(
  set -eu
  smoke=$(mktemp -d)
  trap 'rm -rf "$smoke"' EXIT
  printf '{"private":true}\n' > "$smoke/package.json"
  for pkg in core connector-ws connector-telnet storage-sqlite storage-postgres; do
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
