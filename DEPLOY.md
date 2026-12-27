# 本机部署说明（dsh-connect-workbuddy fork）

本仓是 [dingminhua/dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy) 的 fork，
只服务本机（dev，192.168.188.108）。上游包发布到 npm，**本仓的任何改动都不回流上游**。

## 分支

| 分支 | 基线 | 用途 |
|---|---|---|
| `main` | 上游 v5.43.6 | 跟随上游，只用于看上游做了什么 |
| `fix/model-scoped-rate-limit` | 上游 v5.40.3 | **本机在跑的版本**（与部署产物同基线） |

本机部署的是 v5.40.3 基线 + 本仓的修复，不是上游最新。两者差异见下文。

## 本机部署位置

| 位置 | 内容 |
|---|---|
| `~/DSH/plugins/dsh-connect-workbuddy/` | 部署产物（`lib/` 是构建输出，无 `src/`） |
| `~/.dsh/profiles/web/node_modules/dsh-connect-workbuddy` | 符号链接 → 上面那个目录 |
| `~/.dsh/profiles/headless/node_modules/dsh-connect-workbuddy` | headless profile 的**独立副本**（升级时两处都要更新） |

## 本机两处定制补丁

上游 npm 5.40.3 与本机部署版 `lib/index.js` 的全部差异只有两处：

1. **`gateway_auth` 参与换号** —— 上游把它列为不换号类别（issue #316：边缘 401 与账号无关，轮换只白烧请求）。本机的 APISIX/openresty 边缘经常只对 chat 路由回 401、同一凭据在计费路由是 200，账号池是唯一出路。
2. **probe 路由匿名开放** —— 与 `usage` 路由同理由（issue #294）：宿主进程内 `fetch` 不带浏览器 cookie，`required` 会 401。骨架的 `requireLoopback()` 仍生效，远端调用者照样被拒。

这两处**不进源码**，因为上游源码里有与它们直接冲突的契约测试（`tests/web-status.spec.ts` 钉死「除 usage 与 account-credits 外的路由一律 `required`」）。它们由 `scripts/local-patches.mjs` 在**构建之后**显式执行：

```bash
pnpm run build && node scripts/local-patches.mjs
node scripts/local-patches.mjs --check   # 只校验，退出码非 0 = 未生效
```

## 部署流程

```bash
cd ~/31-Projects/dsh-connect-workbuddy
git pull
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run test          # 与基线对比，新增失败必须为 0
pnpm run build
node scripts/local-patches.mjs

# 备份（部署前必做）
TS=$(date +%Y%m%d-%H%M%S)
BK=~/.dsh/ops-backup/wb-deploy-$TS
mkdir -p "$BK"
cp -a ~/DSH/plugins/dsh-connect-workbuddy "$BK/plugin-deploy"
cp -a ~/.dsh/profiles/headless/node_modules/dsh-connect-workbuddy "$BK/plugin-headless"
cp -a ~/.dsh/.workbuddy-pool.cn.json "$BK/" || true
cp -a ~/.dsh/profiles/web/cordis.patch.yml "$BK/"

# 部署（两处都要）
DEPLOY=~/DSH/plugins/dsh-connect-workbuddy
cp -a lib/index.js lib/index.d.ts lib/client.js lib/bin.js lib/bin.d.ts lib/host-heartbeat-*.js "$DEPLOY/lib/"
cp -a cordis.patch.yml "$DEPLOY/cordis.patch.yml"
cp -a lib/index.js lib/index.d.ts lib/client.js lib/bin.js lib/bin.d.ts lib/host-heartbeat-*.js \
  ~/.dsh/profiles/headless/node_modules/dsh-connect-workbuddy/lib/

# 验证：部署版两处补丁都在，且与构建产物逐字节一致
diff -q lib/index.js "$DEPLOY/lib/index.js"
node scripts/local-patches.mjs --check
```

**重启 DSH 才生效**（插件在进程内加载，`lib/` 变更不会被 watcher 捡起）。

## 本仓的修复：上游限流按「账号 × 模型」记

### 问题

上游的频率限制（6004）是**账号 × 模型**维度的条件，不是账号维度。2026-12-27 实测 11 个国内版账号 × 3 个模型（逐字节相同、只改 `model` 的请求）：

| 账号 | hy4flash-free | deepseek-v4.1-flash | glm-5.3-flash |
|---|---|---|---|
| acct-A | 429/6004（20:10:55 重置）| 429/6004（**22:18:06** 重置）| 200 |
| acct-B | 429/6004 | 200 | 200 |
| 其余 9 个 | 200 | 200 | 200 |

同一账号两个不同的重置时刻 = 上游在按模型计数；上游报文自己也写着「您也可以切换其他模型继续使用」。

而插件的探针存储是**每账号一条**，排除逻辑也按账号整体判定，于是：某号在 `hy4flash-free` 上被限流 → 整个账号被排除 → 换号后另一个也在该模型上被限流的号再被排除 → 11 个号轮完 → 池空 → 「池中已无可用账号（11 个账号被限流）」。而这 11 个号在 `glm-5.3-flash` 上 11/11 全通。

### 修复

- `src/account-pool.ts`：`exclusionOf` 增加 `modelId` 参数，模型作用域的结果（`rate-limited` / `model-busy`）在模型不符时不再排除；新增 `isModelScopedOutcome` / `isAccountScopedExclusion`。
- `src/account-pool.ts`：`rankPool` / `pickAccount` 透传模型。
- `src/account-pool-store.ts`：探针按模型分桶（`modelProbes`），账号槽保留账号级结论；模型作用域的测量写进自己的模型桶，不会被别的模型的测量覆盖；旧文件在读取时迁移。
- `src/shim.ts`：请求体在选号**之前**读取，`prepareAccount` / `failoverAccount` 带上请求实际使用的模型。
- `src/index.ts` / `src/web-status.ts` / `src/client/account-state.ts`：选号、换号、卡片投影、缺口说明都按当前模型判定。
- 缺口文案改为「池中已无可用账号（当前模型 X）（N 个账号被限流），但另有 M 个账号在其它模型上可用，可切换模型继续」。

### 测试

- `tests/issue6004-model-scoped-rate-limit.spec.ts`（13 例）：排除规则的模型维度。
- `tests/issue6004-probe-store-buckets.spec.ts`（8 例）：存储分桶与旧文件迁移。
- 变异验证：去掉模型维度判定 → 5 例红；去掉分桶写入 → 3 例红。

**基线注意**：本仓在 v5.40.3 基线上有 **62 个测试文件失败**（上游自身的问题，与本修复无关）。判断回归要看**差集**：

```bash
npx vitest run 2>&1 | grep -oE "FAIL  tests/.*\.spec\.tsx?" | sort -u > /tmp/after.txt
comm -13 <(LC_ALL=C sort /tmp/baseline-fail.txt) <(LC_ALL=C sort /tmp/after.txt)   # 必须为空
```

基线清单存档在 `/tmp/baseline-fail.txt`（会话内），或用下面重新生成：

```bash
git stash push -u && npx vitest run 2>&1 | grep -oE "FAIL  tests/.*\.spec\.tsx?" | sort -u > /tmp/baseline-fail.txt && git stash pop
```
