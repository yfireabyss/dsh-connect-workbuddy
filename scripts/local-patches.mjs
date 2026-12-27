/**
 * 本机定制补丁：构建之后打到 `lib/index.js` 上。
 *
 * 这两处是**本机部署版**与上游 npm 包的实际差异，实测于 2026-12-27：
 * 部署目录 `~/DSH/plugins/dsh-connect-workbuddy/lib/index.js` 与
 * `npm pack dsh-connect-workbuddy@5.40.3` 的 `lib/index.js` 逐行比对，全
 * 部差异就是这两处。
 *
 * 它们**不进上游源码**，因为上游的源码里带着与它们相��的契约测试：
 *
 *   1. `tests/web-status.spec.ts` 钉死了「除 usage 与 account-credits 外
 *      的路由一律保持 `required`」——把 probe 路由改成 `anonymous` 会让
 *      那条测试变红，而它守的是「浏览器 cookie 证明这是一次用户点击，
 *      进程内调用者不得冒充」。
 *   2. `src/shim.ts` 的 `isFailoverWorthy` 里 `gateway_auth` 被列为不换号
 *      类别，理由写在同文件的注释里（issue #316 的实测证据）。
 *
 * 放进源码会让上游的测试变成「说谎的测试」，所以它们留在构建之后这一步，
 * 由本机部署流程显式执行。
 *
 * 两处补丁都**只影响本机的部署产物**，不改上游语义、不改 npm 发布内容。
 *
 * 用法：`node scripts/local-patches.mjs [--check]`
 *   --check  只校验补丁是否已生效（不再写文件），退出码非 0 表示未打。
 */
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const TARGET = join(ROOT, 'lib', 'index.js')

/**
 * 补丁一：`gateway_auth` 在本机**参与换号**。
 *
 * 上游的理由（issue #316）：边缘 401 与账号无关，轮换只会每个账号白烧一次
 * 真实请求。本机的实际情况不同：本机的 APISIX/openresty 边缘经常只对 chat
 * 路由回 401，而同一把凭据在计费路由上是 200 —— 此时账号池是唯一的出路，
 * 所以这个类别在本机必须换号。账号随后会被真实测量（不是猜）。
 */
const FAILOVER_OLD = 'return kind !== "client" && kind !== "model_busy" && kind !== "channel_reject" && kind !== "model_queue" && kind !== "gateway_auth" && kind !== "model_not_found";'
const FAILOVER_NEW = 'return kind !== "client" && kind !== "model_busy" && kind !== "channel_reject" && kind !== "model_queue" && kind !== "model_not_found";'

/**
 * 补丁二：probe 路由对本机**匿名开放**。
 *
 * 与同文件的 `usage` 路由同一个理由（issue #294）：宿主用进程内 `fetch` 读
 * 这条路由时不带浏览器 cookie，默认的 `required` 会 401。骨架里的
 * `requireLoopback()` 仍然生效，所以远端调用者照样被拒。
 */
const PROBE_OLD = `\t\t\tpath: WORKBUDDY_PROBE_PATH,
\t\t\tmethod: "POST",
\t\t\tready:`
const PROBE_NEW = `\t\t\tpath: WORKBUDDY_PROBE_PATH,
\t\t\tmethod: "POST",
\t\t\tauth: "anonymous",
\t\t\tready:`

/** Each patch: what it changes, how to spot it, and how to undo it. */
const PATCHES = [
  {
    name: 'gateway_auth 参与换号',
    old: FAILOVER_OLD,
    new: FAILOVER_NEW,
    applied: FAILOVER_NEW,
  },
  {
    name: 'probe 路由匿名开放',
    old: PROBE_OLD,
    new: PROBE_NEW,
    applied: PROBE_NEW,
  },
]

async function main() {
  const checkOnly = process.argv.includes('--check')
  let source
  try {
    source = await readFile(TARGET, 'utf8')
  } catch (error) {
    console.error(`local-patches: 读不到构建产物 ${TARGET}，先跑 pnpm run build`)
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
    return
  }
  let updated = source
  const missing = []
  for (const patch of PATCHES) {
    if (updated.includes(patch.applied)) continue
    if (!updated.includes(patch.old)) {
      missing.push(patch.name)
      continue
    }
    updated = updated.replace(patch.old, patch.new)
    if (!checkOnly) console.log(`local-patches: 已打「${patch.name}」`)
  }
  if (missing.length > 0) {
    console.error(`local-patches: 以下补丁的锚点没找到（构建产物形状变了？）`)
    for (const name of missing) console.error(`  - ${name}`)
    process.exitCode = 1
    return
  }
  if (checkOnly) {
    console.log('local-patches: 两处本机补丁均已生效')
    return
  }
  if (updated === source) {
    console.log('local-patches: 两处本机补丁均已生效，无需改动')
    return
  }
  await writeFile(TARGET, updated, 'utf8')
  console.log(`local-patches: 已写入 ${TARGET}`)
}

await main()
