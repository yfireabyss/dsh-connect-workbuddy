/**
 * The account pool's RUNTIME store: measured facts, on disk, outside settings.
 *
 * 参考：本仓库 `src/auth.ts` 的插件自有文件约定（`$DSH_HOME` 下的
 *   `.workbuddy-auth.<region>.json`，`withFileLock` + `writeFileAtomic`，
 *   `mode: 0o600`）。本模块沿用同一套写入方式与同一份隐私标准。
 * 改动：存的是**观测结果**而非凭据 —— 因此文件里不含任何 token，
 *   并且它与用户设置**分开落盘**，原因见下。
 *
 * 为什么这些事实不放 settings（`regions[region].pool`）：
 *
 *   卡片对用户偏好用的是「草稿 → 保存 → 丢弃草稿」模式：保存成功会丢弃草稿。
 *   如果探测结果也住在那个槽里，用户手工点一次「保存」就会用**几分钟前的草稿**
 *   覆盖掉定时器刚写进去的结果 —— 那等于把测量结果回退，测试白做。
 *   观测数据由插件高频写入、且不是用户偏好，所以它必须落在自己的文件里。
 *
 * 本模块的读写**从不抛异常给调用方**：池是增强功能，一个损坏的观测文件绝不能让
 * 卡片或 host 启动失败 —— 最坏情况是「回到未测试」，而不是整个插件不可用。
 *
 * @module dsh-connect-workbuddy/account-pool-store
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
// Host-first with a local fallback; see `src/host-peers.ts` and issue #47.
import { resolveDshHome, withFileLock, writeFileAtomic } from './host-peers.ts'
import { parseUpstreamResetAt } from './probe.ts'
import { exclusionOf, isAccountScopedExclusion, isModelScopedOutcome } from './account-pool.ts'
import type { WorkBuddyPoolCredits, WorkBuddyPoolProbe, WorkBuddyPoolProbeSource } from './account-pool.ts'
import type { WorkBuddyRegion } from './upstream.ts'

/** On-disk format version; readers reject anything else. */
const STORE_FORMAT_VERSION = 1

/** Filename prefix for one region's measured pool facts. */
const POOL_STORE_PREFIX = '.workbuddy-pool'

/**
 * The document actually written to disk.
 *
 * `probes` holds ONE measurement per account — the ACCOUNT-SCOPED one. A
 * MODEL-SCOPED measurement (the upstream's 6004 volume limit, 14003 busy
 * model) lives in `modelProbes`, keyed by account AND by model.
 *
 * WHY THE SPLIT. The upstream's volume limit is an ACCOUNT × MODEL
 * condition, not an account condition. Measured on 2026-12-27 across 11
 * credentials × 3 models with byte-identical requests differing only in
 * `model`:
 *
 *   account 0864d428: hy4flash-free → 429/6004 (resets 20:10:55)
 *                     deepseek-v4.1-flash → 429/6004 (resets 22:18:06)
 *                     glm-5.3-flash → 200
 *   account bf4ee2ec: hy4flash-free → 429/6004
 *                     deepseek-v4.1-flash → 200
 *                     glm-5.3-flash → 200
 *   the other 9:      200 on all three models
 *
 * TWO DIFFERENT RESET INSTANTS on one account is the upstream counting per
 * model, and its own body says so: 「您也可以切换其他模型继续使用」.
 *
 * With ONE slot per account, a limit measured on `hy4flash-free` displaced
 * whatever was known about `glm-5.3-flash`, and the pool then excluded the
 * account from EVERY model — which is how all 11 members ended up excluded at
 * once and the request failed with 「池中已无可用账号」 while every one of
 * them was answering 200 on the model the user could have switched to.
 *
 * The split keeps both facts: the account-scope slot says "this credential
 * is dead / out of credit", and the per-model slot says "this account cannot
 * serve THIS model right now, and may serve the others".
 */
interface PoolDocument {
  version: typeof STORE_FORMAT_VERSION
  /** Account id → its most recent ACCOUNT-SCOPED measurement. */
  probes: Record<string, WorkBuddyPoolProbe>
  /**
   * Account id → model id → that model's measurement for this account.
   *
   * Only MODEL-SCOPED outcomes live here (`rate-limited`, `model-busy`), and
   * only when the measurement names the model it was taken on.
   */
  modelProbes?: Record<string, Record<string, WorkBuddyPoolProbe>>
  /** Account id → last shared balance reading (#411). */
  credits?: Record<string, StoredPoolCredits>
  /** Last shared serving-account decision (#411). */
  rotation?: StoredPoolRotation
}

interface StoredPoolCredits {
  atMs: number
  credits: WorkBuddyPoolCredits
}

interface StoredPoolRotation {
  accountId: string
  atMs: number
}

/** Whether a parsed value looks like a stored balance reading. */
function isCredits(value: unknown): value is WorkBuddyPoolCredits {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  if (typeof candidate['total'] !== 'number' || !Number.isFinite(candidate['total'])) return false
  if (typeof candidate['expiringSoon'] !== 'number' || !Number.isFinite(candidate['expiringSoon'])) return false
  for (const key of ['nearestExpiryMs', 'resettingSoon', 'nearestResetMs']) {
    const field = candidate[key]
    if (field !== undefined && (typeof field !== 'number' || !Number.isFinite(field))) return false
  }
  const packages = candidate['packages']
  return packages === undefined || (Array.isArray(packages) && packages.every(pkg => {
    if (typeof pkg !== 'object' || pkg === null || Array.isArray(pkg)) return false
    const row = pkg as Record<string, unknown>
    return typeof row['monthly'] === 'boolean'
      && typeof row['remain'] === 'number'
      && Number.isFinite(row['remain'])
      && (row['refreshAtMs'] === undefined || (typeof row['refreshAtMs'] === 'number' && Number.isFinite(row['refreshAtMs'])))
  }))
}

/** Whether a parsed value looks like a stored balance reading. */
function isStoredCredits(value: unknown): value is StoredPoolCredits {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  return typeof candidate['atMs'] === 'number'
    && Number.isFinite(candidate['atMs'])
    && candidate['atMs'] > 0
    && isCredits(candidate['credits'])
}

/** Whether a parsed value looks like a stored serving-account decision. */
function isStoredRotation(value: unknown): value is StoredPoolRotation {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  return typeof candidate['accountId'] === 'string'
    && typeof candidate['atMs'] === 'number'
    && Number.isFinite(candidate['atMs'])
    && candidate['atMs'] > 0
}

/** Whether a parsed value looks like a stored probe. */
function isProbe(value: unknown): value is WorkBuddyPoolProbe {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return typeof candidate['outcome'] === 'string'
    && typeof candidate['atMs'] === 'number'
    && (candidate['retryAtMs'] === undefined || typeof candidate['retryAtMs'] === 'number')
    && (candidate['message'] === undefined || typeof candidate['message'] === 'string')
    // The display name a measurement observed (issue #60). Accepted only as a
    // string: it is the one field here that reaches the card as a LABEL, so a
    // non-string (a number id, an object) must not survive into the UI as
    // `[object Object]`.
    && (candidate['accountName'] === undefined || typeof candidate['accountName'] === 'string')
    // WHICH MODEL the measurement was taken on (issue #61). Validated as a
    // string for the same reason as `accountName`: it reaches the card as a
    // label, so a non-string must not survive into the UI. Its READ-BACK was
    // missing, which turned every subsequent write into an erasure — see the
    // note at the field in `readPoolProbes`.
    && (candidate['modelId'] === undefined || typeof candidate['modelId'] === 'string')
    // A source this build does not recognise is DROPPED, not rejected: refusing
    // the whole record would silently discard a real measurement written by a
    // newer build, whereas dropping only the label leaves the measurement
    // intact and reads as its documented "unknown".
    && (candidate['source'] === undefined || typeof candidate['source'] === 'string')
}

/**
 * One region's path for measured pool facts.
 *
 * Region-keyed for the same reason the credential copies are: the two regions
 * are parallel stacks and must never overwrite each other's measurements.
 */
export function workbuddyPoolStorePath(region: WorkBuddyRegion): string {
  return join(resolveDshHome(), `${POOL_STORE_PREFIX}.${region}.json`)
}

/**
 * The recovery time a stored record implies — declared, or recoverable from its
 * own body.
 *
 * The field itself wins when present: it is what the writer computed with the
 * full input set (`Retry-After` header, quota-refresh point, body), and
 * re-deriving it could only lose information.
 *
 * The fallback exists because a record can state a time in its `message` and
 * still have no `retryAtMs`. That is not a hypothetical — it is what the English
 * `6004` body produced, since the parser that ran at write time matched only the
 * Chinese 「… 重置」 sentence:
 *
 *   `{"code":6004,"msg":"usage exceeds frequency limit, but don't worry, your
 *     usage will reset at 2026-10-16 11:34:04 UTC+8, …"}`
 *
 * leaving a record that names the exact minute it will serve again while
 * `retryDue` falls back to {@link POOL_UNKNOWN_COOLDOWN_MS}. The row then told the
 * user 「上游未给出何时恢复」 about a body that had just said when, and the pool
 * put the account back ~18 hours early to rediscover the same limit.
 *
 * Read-time healing is the only place this can be repaired for EXISTING records:
 * every consumer receives probes through {@link readPoolProbes} —
 * `accountExclusions` (the composer panel), `poolMembersOf` /
 * `localPoolMembers` (the card AND failover routing), `memberNames` — so healing
 * here fixes all of them at once. Re-deriving at each consumer instead would be
 * three copies of one rule, and the next consumer added would silently miss it.
 *
 * Not a permanent second derivation: `writePoolProbes` reads through this
 * function before it writes, so the very next write persists the healed value.
 *
 * Scoped to the two outcomes whose vocabulary HAS a stated time, matching
 * {@link WorkBuddyPoolProbe.retryAtMs}. Widening it would let an incidental
 * sentence in an `ok` body attach a countdown to a healthy account —
 * `AccountPool.tsx` prints any present `retryAtMs` beside the outcome, so that
 * would render a waiting time on an account that is not waiting for anything.
 */
function retryAtMsOf(probe: WorkBuddyPoolProbe): number | undefined {
  // A success NEVER carries a cooldown, whatever the stored record says.
  //
  // Records written before this rule existed can hold `outcome: 'ok'` together
  // with a `retryAtMs` eight days out: the value is the account's monthly quota
  // reset, read off a `Retry-After` header on a 200 response. That is the record
  // behind “测试的是免费模型，为什么要 8 天后才能用？” — the card rendered
  // “✓ 可用 · 11/01 00:00 之后可再用 · 约 8 天后” on a model that answered.
  //
  // Healing HERE is what retires those records: every consumer reads probes
  // through {@link readPoolProbes}, and the next `writePoolProbes` persists the
  // healed shape, so a file written by an older build repairs itself.
  if (probe.outcome === 'ok') return undefined
  if (probe.retryAtMs !== undefined) return probe.retryAtMs
  if (probe.outcome !== 'rate-limited' && probe.outcome !== 'out-of-credit') return undefined
  if (probe.message === undefined) return undefined
  return parseUpstreamResetAt(probe.message)
}

/**
 * Read one region's measured facts.
 *
 * Contains NO credentials. The one free-text field is `message`, and it is
 * REDACTED BY THE WRITER before it ever reaches this file (`probe.ts`'s
 * `redactUpstreamText`), so a token-shaped string cannot survive into storage.
 * Because of that the file is not written with the credential store's stricter
 * secrecy requirements, though it still uses the same atomic-write helpers.
 *
 * Returns an empty map for a missing, unreadable, malformed, or
 * version-mismatched file: all four mean "nothing measured yet", which is a
 * valid state the pool renders as "untested".
 */
async function readPoolDocument(region: WorkBuddyRegion): Promise<PoolDocument | undefined> {
  let raw: string
  try {
    raw = await readFile(workbuddyPoolStorePath(region), 'utf8')
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const document = parsed as Partial<PoolDocument>
  if (document.version !== STORE_FORMAT_VERSION) return undefined
  if (typeof document.probes !== 'object' || document.probes === null || Array.isArray(document.probes)) return undefined
  const credits: Record<string, StoredPoolCredits> = {}
  if (typeof document.credits === 'object' && document.credits !== null && !Array.isArray(document.credits)) {
    for (const [accountId, reading] of Object.entries(document.credits)) {
      if (accountId !== '' && isStoredCredits(reading)) credits[accountId] = reading
    }
  }
  const modelProbes = readModelProbes(document.modelProbes)
  // LEGACY FILES CARRY MODEL-SCOPED OUTCOMES IN THE ACCOUNT SLOT. A file
  // written before the split has one measurement per account, and a 6004
  // measurement — a MODEL-scoped fact — was written there too. It is COPIED
  // into its model bucket HERE, at read time, so the old file says what it
  // actually means: "this account is out for THAT model, and may serve the
  // others".
  //
  // The account-slot copy is KEPT, not moved: that slot is the account's
  // latest measurement (what the card shows), and a reader that asks about a
  // model with no bucket entry still needs it. What keeps it from excluding
  // the account everywhere is the model check inside `exclusionOf`, which
  // ignores a model-scoped measurement that names ANOTHER model.
  //
  // Without this copy a pool whose members were all limited on one model
  // would exclude every one of them on every model — the exact failure this
  // split exists to fix.
  const probes = { ...document.probes }
  for (const [accountId, probe] of Object.entries(probes)) {
    if (!isProbe(probe)) continue
    if (!isModelScopedOutcome(probe.outcome)) continue
    if (probe.modelId === undefined || probe.modelId === '') continue
    const bucket = modelProbes[accountId] ?? {}
    if (bucket[probe.modelId] === undefined) bucket[probe.modelId] = probe
    modelProbes[accountId] = bucket
  }
  return {
    version: STORE_FORMAT_VERSION,
    probes,
    ...Object.keys(modelProbes).length === 0 ? {} : { modelProbes },
    ...Object.keys(credits).length === 0 ? {} : { credits },
    ...isStoredRotation(document.rotation) ? { rotation: document.rotation } : {},
  }
}

/**
 * Read the per-model buckets, keeping only entries that look like probes.
 *
 * A malformed bucket is DROPPED rather than rejecting the whole document:
 * one bad entry must not cost the user every measurement they have.
 */
function readModelProbes(
  raw: unknown,
): Record<string, Record<string, WorkBuddyPoolProbe>> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const out: Record<string, Record<string, WorkBuddyPoolProbe>> = {}
  for (const [accountId, bucket] of Object.entries(raw as Record<string, unknown>)) {
    if (accountId === '' || typeof bucket !== 'object' || bucket === null || Array.isArray(bucket)) continue
    const kept: Record<string, WorkBuddyPoolProbe> = {}
    for (const [modelId, probe] of Object.entries(bucket as Record<string, unknown>)) {
      if (modelId === '' || !isProbe(probe)) continue
      kept[modelId] = probe
    }
    if (Object.keys(kept).length > 0) out[accountId] = kept
  }
  return out
}

/** Read one region's measured facts, including shared balance/rotation state. */
export async function readPoolProbes(
  region: WorkBuddyRegion,
): Promise<Record<string, WorkBuddyPoolProbe>> {
  const document = await readPoolDocument(region)
  if (document === undefined) return {}
  const probes: Record<string, WorkBuddyPoolProbe> = {}
  for (const [accountId, probe] of Object.entries(document.probes)) {
    if (accountId === '' || !isProbe(probe)) continue
    const retryAtMs = retryAtMsOf(probe)
    probes[accountId] = {
      outcome: probe.outcome,
      atMs: probe.atMs,
      ...knownProbeSource(probe.source) === undefined ? {} : { source: knownProbeSource(probe.source)! },
      ...retryAtMs === undefined ? {} : { retryAtMs },
      ...probe.message === undefined ? {} : { message: probe.message },
      ...probe.accountName === undefined ? {} : { accountName: probe.accountName },
      // `modelId` MUST be read back, and its absence here was a data-CORRUPTION
      // bug rather than a missing display field: `writePoolProbes` reads the
      // document, merges, and writes the whole thing, so a field dropped on READ
      // is erased on the NEXT WRITE — and on every write after that. The card
      // then rendered "未记录模型" for measurements that HAD recorded one, and
      // the pool's own reading of an `ok` as an account-level fact lost the
      // scope caveat this field exists to carry (issue #61).
      ...probe.modelId === undefined ? {} : { modelId: probe.modelId },
    }
  }
  return probes
}

/**
 * The measurements that apply to ONE model, per account.
 *
 * This is the view the ROUTING uses: the account's own verdict (a dead
 * credential, an exhausted balance) applies to every model, while a rate
 * limit applies only to the model it was measured on.
 *
 * The merge rule, in one line: an ACCOUNT-scoped exclusion wins, because it
 * is true for every model; otherwise the model-scoped measurement for THIS
 * model wins; otherwise the account's own record is what is known.
 *
 * A model-scoped measurement whose `modelId` names ANOTHER model is not part
 * of this view at all — that is the whole point of the split, and it is what
 * lets an account limited on `hy4flash-free` serve `glm-5.3-flash`.
 */
export async function readPoolProbesForModel(
  region: WorkBuddyRegion,
  modelId: string,
): Promise<Record<string, WorkBuddyPoolProbe>> {
  const document = await readPoolDocument(region)
  if (document === undefined) return {}
  const out: Record<string, WorkBuddyPoolProbe> = {}
  for (const [accountId, probe] of Object.entries(document.probes)) {
    if (accountId === '' || !isProbe(probe)) continue
    // A model-scoped measurement that names ANOTHER model says nothing about
    // this one, and this view is "what is known about THIS model". The
    // account's own slot keeps that measurement (it is the account's latest
    // measurement, which the card shows), but it is not part of this model's
    // picture.
    //
    // The bucket below may still supply a measurement FOR THIS model, and the
    // two loops are ordered so that it wins over nothing — an account limited
    // on `hy4flash-free` and free on `glm-5.3-flash` is simply absent from
    // the `glm-5.3-flash` view, which is the honest answer.
    if (isModelScopedOutcome(probe.outcome)
      && probe.modelId !== undefined && probe.modelId !== '' && probe.modelId !== modelId) {
      continue
    }
    const retryAtMs = retryAtMsOf(probe)
    out[accountId] = {
      outcome: probe.outcome,
      atMs: probe.atMs,
      ...knownProbeSource(probe.source) === undefined ? {} : { source: knownProbeSource(probe.source)! },
      ...retryAtMs === undefined ? {} : { retryAtMs },
      ...probe.message === undefined ? {} : { message: probe.message },
      ...probe.accountName === undefined ? {} : { accountName: probe.accountName },
      ...probe.modelId === undefined ? {} : { modelId: probe.modelId },
    }
  }
  for (const [accountId, bucket] of Object.entries(document.modelProbes ?? {})) {
    const probe = bucket[modelId]
    if (probe === undefined) continue
    const existing = out[accountId]
    // An ACCOUNT-scoped exclusion wins: a dead credential or an exhausted
    // balance is true for every model, and a model-scoped measurement must
    // not soften it.
    //
    // BUT ONLY WHILE IT STILL EXCLUDES. A transient account-level outcome
    // (`unavailable` / `failed`) stops excluding once its short retry window
    // passes (`retryDue`). Reading it as an eternal veto let an EXPIRED old
    // `unavailable` hide a FRESH per-model `rate-limited` and put the limited
    // account straight back on the hot path — the same account, limited again
    // and again. The account-scoped outcome must therefore still be an active
    // exclusion at the moment this view is built, or the model bucket wins.
    if (existing !== undefined
      && isAccountScopedExclusion(existing.outcome)
      && exclusionOf(existing, Date.now(), modelId) !== undefined) continue
    const retryAtMs = retryAtMsOf(probe)
    out[accountId] = {
      outcome: probe.outcome,
      atMs: probe.atMs,
      ...knownProbeSource(probe.source) === undefined ? {} : { source: knownProbeSource(probe.source)! },
      ...retryAtMs === undefined ? {} : { retryAtMs },
      ...probe.message === undefined ? {} : { message: probe.message },
      ...probe.accountName === undefined ? {} : { accountName: probe.accountName },
      ...probe.modelId === undefined ? {} : { modelId: probe.modelId },
    }
  }
  return out
}

/** Read the shared balance snapshot written by any process (#411). */
export async function readPoolCredits(
  region: WorkBuddyRegion,
): Promise<Readonly<Record<string, StoredPoolCredits>>> {
  return (await readPoolDocument(region))?.credits ?? {}
}

/** Read the last shared serving-account decision (#411). */
export async function readPoolRotation(
  region: WorkBuddyRegion,
): Promise<StoredPoolRotation | undefined> {
  return (await readPoolDocument(region))?.rotation
}

/**
 * A stored source string reduced to a source this build understands.
 *
 * `isProbe` accepts any string so a newer build's label cannot destroy the
 * measurement it describes; this narrows it at the point of use. An unknown
 * value becomes `undefined`, which the card renders as "unknown" — the honest
 * answer, rather than mislabelling it as one of the two kinds we do know.
 */
function knownProbeSource(value: unknown): WorkBuddyPoolProbeSource | undefined {
  return value === 'test-batch' || value === 'live-request' ? value : undefined
}

/**
 * Merge ONE new measurement over the record already stored for that account.
 *
 * A plain `{ ...existing, ...update }` is wrong here, and the damage is silent.
 * The two writers describe the same account at different moments and carry
 * different fields:
 *
 *   - `test-batch` measures the TARGET MODEL deliberately, and it is the writer
 *     that can attach the monthly refresh point (`retryAtMs` with
 *     `retrySource: 'quota-refresh'`) — recorded as upstream evidence about the
 *     PACKAGE's cycle, not as the moment the account becomes usable again.
 *   - `live-request` reports what a real chat request just hit. It often carries
 *     no `retryAtMs` at all (a transport blip names no time), and a spread would
 *     therefore DELETE that recorded point.
 *
 * Measured consequence of the spread, on a real `14018` account: the probe
 * recorded "quota refreshes 2026-11-01", the next live failure rewrote the
 * record without that field, and the card then said the upstream gave no time at
 * all — while the correct value was in the file one write earlier.
 *
 * NOTE that recovery no longer follows from this field: credit exhaustion is
 * cleared by a later positive balance read, not by the timestamp passing (see
 * `reconcilePoolCredits` and `exclusionOf`). The point is inherited because it is
 * upstream evidence worth keeping, and losing it would silently downgrade a
 * recorded fact to "the upstream said nothing".
 *
 * So `retryAtMs` is INHERITED when the update does not state one, and every
 * other field is the update's (the newer measurement owns `outcome`, `atMs`,
 * `source` and `message`). Inheriting is only about the one field whose absence
 * is not a statement: an update that DOES carry a time still overrides, which is
 * what lets a fresh, shorter cooldown supersede a stale longer one.
 *
 * Pure and exported so the rule is unit-testable without a filesystem — this is
 * exactly the kind of "two writers, one slot" rule that this project has been
 * bitten by before.
 */
export function mergePoolProbe(
  existing: WorkBuddyPoolProbe | undefined,
  update: WorkBuddyPoolProbe,
): WorkBuddyPoolProbe {
  if (existing === undefined) return update
  // The display name is INHERITED when the update does not carry one, for the
  // same reason `retryAtMs` is: its absence is not a statement. A writer that
  // could not see the account (a live failure on a credential the store can no
  // longer name) must not erase the name an earlier measurement DID see — that
  // name is the only thing that can identify a member whose sign-in has gone,
  // which is exactly the record #60 needs kept.
  const merged = update.accountName === undefined && existing.accountName !== undefined
    ? { ...update, accountName: existing.accountName }
    : update
  // A SUCCESS owns no cooldown, so an older record's `retryAtMs` must not be
  // inherited onto it — and any time the update itself carries is dropped too.
  // Without this, one `ok` measurement rewritten after a stale record would keep
  // resurrecting the eight-day “之后可再用” that the read-time heal above just
  // removed. The strip is unconditional because the invariant is absolute: a
  // success is not waiting for anything.
  if (update.outcome === 'ok') {
    const { retryAtMs: _dropped, ...rest } = merged
    return rest
  }
  // ISSUE #339: a genuine transport failure is an `unavailable` row carrying an
  // explicit short `retryAtMs` (60s). Because a timed update replaces the whole
  // record, writing it over a CONCLUSIVE earlier verdict would throw away what
  // that verdict knew: `out-of-credit` carries the upstream's monthly reset
  // time, and `credential-rejected`/`account-restricted` mean "re-auth, waiting
  // won't help". A momentary network blip during a manual "test" must not
  // downgrade those to a 60s `unavailable` and put a spent/dead account back into
  // rotation (#337's live path guards the same hazard at its write site).
  const conclusive = existing.outcome === 'out-of-credit'
    || existing.outcome === 'credential-rejected'
    || existing.outcome === 'account-restricted'
  if (conclusive && update.outcome === 'unavailable' && update.retryAtMs !== undefined) return existing
  if (update.retryAtMs !== undefined) return merged
  // A stored time that has already PASSED is not worth inheriting: carrying it
  // forward would date the record to a moment in the past and make the row read
  // as "back after <a time that is already gone>".
  if (existing.retryAtMs === undefined || existing.retryAtMs <= update.atMs) return merged
  return { ...merged, retryAtMs: existing.retryAtMs }
}

/**
 * Merge ONE measurement into the ACCOUNT slot — the account's latest
 * measurement, with the account-level truth preserved.
 *
 * The plain {@link mergePoolProbe} would let a model-scoped measurement
 * overwrite an account-scoped verdict: a rate limit on `hy4flash-free` would
 * then read as "this account is merely limited" and hide a dead credential.
 * So an account-scoped verdict is KEPT, and a model-scoped measurement only
 * lands in the slot when the slot holds no such verdict.
 *
 * The measurement still lands in its MODEL BUCKET (see
 * {@link writePoolProbes}), so nothing is lost — the two slots answer
 * different questions.
 */
export function mergeAccountSlot(
  existing: WorkBuddyPoolProbe | undefined,
  update: WorkBuddyPoolProbe,
): WorkBuddyPoolProbe {
  if (existing === undefined) return update
  if (isAccountScopedExclusion(existing.outcome) && !isAccountScopedExclusion(update.outcome)) {
    return existing
  }
  return mergePoolProbe(existing, update)
}

/**
 * Merge measurements into one region's store and write it atomically.
 *
 * A MERGE rather than a replace, because batches measure one account at a time
 * and a partial failure must not erase what earlier runs learned. An account
 * absent from `updates` keeps its previous measurement, and an account present
 * in both is combined by {@link mergePoolProbe} rather than overwritten.
 *
 * Never throws: a failed write loses only the newest measurements, and the
 * caller's results are still returned to the user. Surfacing a disk error here
 * would fail an operation that actually succeeded.
 */
export async function writePoolProbes(
  region: WorkBuddyRegion,
  updates: Readonly<Record<string, WorkBuddyPoolProbe>>,
): Promise<void> {
  if (Object.keys(updates).length === 0) return
  const path = workbuddyPoolStorePath(region)
  try {
    await withFileLock(path, async () => {
      const stored = await readPoolDocument(region)
      const existing = await readPoolProbes(region)
      const merged: Record<string, WorkBuddyPoolProbe> = { ...existing }
      // The per-model buckets, merged independently of the account slot.
      const modelProbes: Record<string, Record<string, WorkBuddyPoolProbe>> = {}
      for (const [accountId, bucket] of Object.entries(stored?.modelProbes ?? {})) {
        modelProbes[accountId] = { ...bucket }
      }
      for (const [accountId, update] of Object.entries(updates)) {
        // WHERE A MEASUREMENT BELONGS. A MODEL-SCOPED outcome with a known
        // model goes into that model's bucket; everything else — and every
        // measurement whose model is unknown — stays in the account slot.
        //
        // The split matters because the two facts must not overwrite each
        // other: a 6004 on `hy4flash-free` says nothing about
        // `glm-5.3-flash`, and in ONE slot the newer measurement always
        // erased the older one.
        // THE MODEL BUCKET, for every measurement that names a model. A
        // bucket entry is the per-model FACT: it survives a later measurement
        // on another model, which is what lets the pool know that account A
        // is out for `hy4flash-free` while still being fine for
        // `glm-5.3-flash`.
        if (update.modelId !== undefined && update.modelId !== '') {
          const bucket = modelProbes[accountId] ?? {}
          bucket[update.modelId] = mergePoolProbe(bucket[update.modelId], update)
          modelProbes[accountId] = bucket
        }
        // THE ACCOUNT SLOT, for the account-level truth. A model-scoped
        // measurement lands here too — it is the account's LATEST
        // measurement, which is what the card shows — but it never OVERRIDES
        // an account-scoped verdict, because that verdict is true for every
        // model and this one is true for one.
        merged[accountId] = mergeAccountSlot(existing[accountId], update)
      }
      const document: PoolDocument = {
        ...stored,
        version: STORE_FORMAT_VERSION,
        probes: merged,
        ...Object.keys(modelProbes).length === 0 ? {} : { modelProbes },
      }
      await writeFileAtomic(path, `${JSON.stringify(document, null, 2)}\n`, {
        mode: 0o600,
        dirMode: 0o700,
      })
    })
  } catch {
    // Deliberately swallowed; see the function note. The pool degrades to
    // "measured a moment ago, but not remembered", never to a failed action.
  }
}

/**
 * Merge shared balance readings into one region's store (#411).
 *
 * A reading older than the one already on disk is ignored, so a slow request
 * from one process cannot roll back a newer balance another process just wrote.
 * Never throws: a failed shared write only loses cross-process acceleration.
 */
export async function writePoolCredits(
  region: WorkBuddyRegion,
  readings: readonly { accountId: string, atMs: number, credits: WorkBuddyPoolCredits }[],
): Promise<void> {
  if (readings.length === 0) return
  const path = workbuddyPoolStorePath(region)
  try {
    await withFileLock(path, async () => {
      const stored = await readPoolDocument(region)
      const credits: Record<string, StoredPoolCredits> = { ...stored?.credits }
      for (const reading of readings) {
        if (reading.accountId === '' || !Number.isFinite(reading.atMs) || reading.atMs <= 0 || !isCredits(reading.credits)) continue
        const existing = credits[reading.accountId]
        if (existing !== undefined && existing.atMs >= reading.atMs) continue
        credits[reading.accountId] = { atMs: reading.atMs, credits: reading.credits }
      }
      const document: PoolDocument = {
        ...stored,
        version: STORE_FORMAT_VERSION,
        probes: stored?.probes ?? {},
        credits,
      }
      await writeFileAtomic(path, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
    })
  } catch {
    // Shared state is an acceleration, never a reason to fail a request.
  }
}

/**
 * Record the last serving-account decision for other processes (#411).
 * Empty `accountId` clears the slot. Older writes never replace newer ones.
 */
export async function writePoolRotation(
  region: WorkBuddyRegion,
  accountId: string,
  atMs: number,
): Promise<void> {
  if (!Number.isFinite(atMs) || atMs <= 0) return
  const path = workbuddyPoolStorePath(region)
  try {
    await withFileLock(path, async () => {
      const stored = await readPoolDocument(region)
      if (stored?.rotation !== undefined && stored.rotation.atMs > atMs) return
      const document: PoolDocument = {
        ...stored,
        version: STORE_FORMAT_VERSION,
        probes: stored?.probes ?? {},
        rotation: { accountId, atMs },
      }
      await writeFileAtomic(path, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
    })
  } catch {
    // A missing shared rotation only loses stickiness, never correctness.
  }
}

/**
 * 只有失败记录写入之后发起的余额查询，才能解除积分耗尽状态与 credential-rejected
 * （#305：一次**实时** fetchCredits 拿到正余额，证明这把 token 被上游接受，
 * 直接证伪之前的「token 被拒」结论；而网关 HTML 401 可能只是某条路由被拒）。
 * 持锁重读可避免较早的查询结果覆盖并发请求刚记录的新失败；其他异常保持原样。
 * 删除失败记录只表示余额恢复/凭据可用，不会伪造一次成功的模型测试。
 * 恢复后界面会显示“未测试”：这里删除的是最近失败记录，存储结构没有保留此前
 * 成功测试的历史，余额到账也不能证明某个模型可用；再次测试才会产生新的结论。
 */
export async function reconcilePoolCredits(
  region: WorkBuddyRegion,
  readings: readonly { accountId: string, startedAtMs: number, total: number }[],
): Promise<Readonly<Record<string, WorkBuddyPoolProbe>>> {
  const path = workbuddyPoolStorePath(region)
  try {
    return await withFileLock(path, async () => {
      const stored = await readPoolDocument(region)
      const probes = await readPoolProbes(region)
      let changed = false
      for (const reading of readings) {
        const probe = probes[reading.accountId]
        // ISSUE #305: a positive balance proves the token was ACCEPTED by the
        // upstream on this very request, which disproves a previous
        // `credential-rejected` verdict just as it disproves `out-of-credit`.
        // The probe's own timestamp guard still applies: a rejection recorded
        // AFTER this reading is not cleared by an older balance.
        if (probe?.outcome !== 'out-of-credit' && probe?.outcome !== 'credential-rejected') continue
        if (probe.atMs >= reading.startedAtMs) continue
        if (!Number.isFinite(reading.total) || reading.total <= 0) continue
        delete probes[reading.accountId]
        changed = true
      }
      if (changed) {
        const document: PoolDocument = { ...stored, version: STORE_FORMAT_VERSION, probes }
        await writeFileAtomic(path, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      }
      return probes
    })
  } catch {
    // 写入失败时保留磁盘中的状态，不将未保存的恢复结果用于选号。
    return readPoolProbes(region)
  }
}
