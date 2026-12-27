/**
 * The probe store, bucketed by MODEL for model-scoped outcomes.
 *
 * The upstream's volume limit (6004) is an ACCOUNT × MODEL condition — see
 * `issue6004-model-scoped-rate-limit.spec.ts` for the measured matrix. The
 * store used to hold ONE measurement per account, so a limit measured on one
 * model displaced whatever was known about another, and the pool then
 * excluded the account from every model.
 *
 * These tests pin the three things the split has to get right:
 *
 *   1. a model-scoped measurement lands in its model's bucket, not in the
 *      account slot;
 *   2. the account slot still holds the account-scoped verdict, and that
 *      verdict applies to every model;
 *   3. a file written BEFORE the split (one slot, model-scoped outcome inside
 *      it) is read as what it means — a limit on THAT model.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  readPoolProbes,
  readPoolProbesForModel,
  workbuddyPoolStorePath,
  writePoolProbes,
} from '../src/account-pool-store.ts'

let home: string
let previousHome: string | undefined

beforeEach(async () => {
  previousHome = process.env.DSH_HOME
  home = await mkdtemp(join(tmpdir(), 'wb-pool-store-'))
  process.env.DSH_HOME = home
})

afterEach(async () => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

const CN_6004_BODY = '{"code":6004,"msg":"您的使用量已超出频率限制，将在 2026-12-27 20:10:55 UTC+8 重置，您也可以切换其他模型继续使用。"}'

describe('the probe store buckets model-scoped outcomes by model', () => {
  it('puts a rate limit into its model\'s bucket', async () => {
    await writePoolProbes('cn', {
      acctA: {
        outcome: 'rate-limited',
        atMs: 1_000,
        source: 'live-request',
        modelId: 'hy4flash-free',
        retryAtMs: 2_000,
        message: CN_6004_BODY,
      },
    })
    const document = JSON.parse(await readFile(workbuddyPoolStorePath('cn'), 'utf8'))
    // The bucket is the PER-MODEL FACT — the thing that survives a later
    // measurement on another model.
    expect(document.modelProbes['acctA']['hy4flash-free'].outcome).toBe('rate-limited')
    expect(document.modelProbes['acctA']['hy4flash-free'].retryAtMs).toBe(2_000)
    // The account slot keeps the account's LATEST measurement (what the card
    // shows), including its model — so the card can say WHICH model.
    expect(document.probes['acctA'].modelId).toBe('hy4flash-free')
  })

  it('reads the limit back for the model it was measured on, and not for the others', async () => {
    await writePoolProbes('cn', {
      acctA: {
        outcome: 'rate-limited',
        atMs: 1_000,
        source: 'live-request',
        modelId: 'hy4flash-free',
        retryAtMs: 2_000,
        message: CN_6004_BODY,
      },
    })
    expect((await readPoolProbesForModel('cn', 'hy4flash-free'))['acctA']?.outcome).toBe('rate-limited')
    // The whole point: on another model the account is NOT limited.
    expect((await readPoolProbesForModel('cn', 'glm-5.3-flash'))['acctA']).toBeUndefined()
  })

  it('keeps an account-scoped verdict applying to every model', async () => {
    await writePoolProbes('cn', {
      acctA: { outcome: 'credential-rejected', atMs: 1_000 },
      acctB: { outcome: 'out-of-credit', atMs: 1_000 },
    })
    for (const model of ['hy4flash-free', 'glm-5.3-flash']) {
      const probes = await readPoolProbesForModel('cn', model)
      expect(probes['acctA']?.outcome).toBe('credential-rejected')
      expect(probes['acctB']?.outcome).toBe('out-of-credit')
    }
  })

  it('does not let a model-scoped limit soften an account-scoped verdict', async () => {
    await writePoolProbes('cn', { acctA: { outcome: 'credential-rejected', atMs: 1_000 } })
    await writePoolProbes('cn', {
      acctA: {
        outcome: 'rate-limited',
        atMs: 2_000,
        source: 'live-request',
        modelId: 'hy4flash-free',
        retryAtMs: 3_000,
      },
    })
    // The account is dead; a rate limit on one model must not present it as
    // merely model-limited.
    expect((await readPoolProbesForModel('cn', 'hy4flash-free'))['acctA']?.outcome)
      .toBe('credential-rejected')
  })

  it('keeps two models\' limits apart on one account', async () => {
    // The measured pair: one account, two models, TWO reset instants.
    await writePoolProbes('cn', {
      acctA: {
        outcome: 'rate-limited',
        atMs: 1_000,
        source: 'live-request',
        modelId: 'hy4flash-free',
        retryAtMs: 2_000,
        message: CN_6004_BODY,
      },
    })
    await writePoolProbes('cn', {
      acctA: {
        outcome: 'rate-limited',
        atMs: 1_100,
        source: 'live-request',
        modelId: 'deepseek-v4.1-flash',
        retryAtMs: 9_000,
        message: CN_6004_BODY,
      },
    })
    expect((await readPoolProbesForModel('cn', 'hy4flash-free'))['acctA']?.retryAtMs).toBe(2_000)
    expect((await readPoolProbesForModel('cn', 'deepseek-v4.1-flash'))['acctA']?.retryAtMs).toBe(9_000)
    // A third model was never measured, so nothing is known about it.
    expect((await readPoolProbesForModel('cn', 'glm-5.3-flash'))['acctA']).toBeUndefined()
  })

  it('reads a file written BEFORE the split as a limit on THAT model', async () => {
    // The migration: a version-1 file holds one slot per account, and the
    // 6004 measurement sat in it. Read as an account-wide verdict it would
    // exclude the account from every model — the defect itself.
    await writeFile(workbuddyPoolStorePath('cn'), JSON.stringify({
      version: 1,
      probes: {
        acctA: {
          outcome: 'rate-limited',
          atMs: 1_000,
          source: 'live-request',
          modelId: 'hy4flash-free',
          retryAtMs: 2_000,
          message: CN_6004_BODY,
        },
      },
    }))
    expect((await readPoolProbesForModel('cn', 'hy4flash-free'))['acctA']?.outcome).toBe('rate-limited')
    expect((await readPoolProbesForModel('cn', 'glm-5.3-flash'))['acctA']).toBeUndefined()
  })

  it('persists the migrated bucket on the next write', async () => {
    await writeFile(workbuddyPoolStorePath('cn'), JSON.stringify({
      version: 1,
      probes: {
        acctA: {
          outcome: 'rate-limited',
          atMs: 1_000,
          source: 'live-request',
          modelId: 'hy4flash-free',
          retryAtMs: 2_000,
        },
      },
    }))
    await writePoolProbes('cn', { acctB: { outcome: 'ok', atMs: 3_000 } })
    const document = JSON.parse(await readFile(workbuddyPoolStorePath('cn'), 'utf8'))
    // The legacy record was COPIED into its model bucket, so the limit on
    // `hy4flash-free` survives — and the account's latest measurement is still
    // there for the card.
    expect(document.modelProbes['acctA']['hy4flash-free'].outcome).toBe('rate-limited')
    expect(document.probes['acctA'].modelId).toBe('hy4flash-free')
  })

  it('keeps the account-scoped slot untouched by a model-scoped write', async () => {
    await writePoolProbes('cn', { acctA: { outcome: 'out-of-credit', atMs: 1_000 } })
    await writePoolProbes('cn', {
      acctA: {
        outcome: 'rate-limited',
        atMs: 2_000,
        source: 'live-request',
        modelId: 'hy4flash-free',
        retryAtMs: 3_000,
      },
    })
    const accountProbes = await readPoolProbes('cn')
    expect(accountProbes['acctA']?.outcome).toBe('out-of-credit')
  })

  it('lets a fresh model bucket win over an EXPIRED transient account-level failure (the loop bug)', async () => {
    // 账号槽里留有一条早已过期的账号级失败（transport unavailable，1 分钟前
    // 就已到期），而模型桶里是刚刚测到的 6004。旧的合并规则只按 outcome
    // 名字判断「账号级结论优先」，于是过期的 unavailable 永远压住新的
    // rate-limited —— 选号时该账号又被选中、又撞 6004，用户就看到同一个
    // 账号反复被限流。账号级结论只有在【此刻仍然排除】时才算数。
    const now = Date.now()
    await writeFile(workbuddyPoolStorePath('cn'), JSON.stringify({
      version: 1,
      probes: {
        acctA: {
          outcome: 'unavailable',
          atMs: now - 10 * 60_000,
          source: 'live-request',
          retryAtMs: now - 9 * 60_000,
          modelId: 'deepseek-v4.1-flash',
          message: 'transport error: fetch failed',
        },
      },
      modelProbes: {
        acctA: {
          'deepseek-v4.1-flash': {
            outcome: 'rate-limited',
            atMs: now - 1_000,
            source: 'live-request',
            modelId: 'deepseek-v4.1-flash',
            retryAtMs: now + 6 * 3_600_000,
            message: CN_6004_BODY,
          },
        },
      },
    }))
    const probe = (await readPoolProbesForModel('cn', 'deepseek-v4.1-flash'))['acctA']
    expect(probe?.outcome).toBe('rate-limited')
    expect(probe?.retryAtMs).toBe(now + 6 * 3_600_000)
  })

  it('still lets an ACTIVE account-level exclusion win over a model bucket', async () => {
    const now = Date.now()
    await writeFile(workbuddyPoolStorePath('cn'), JSON.stringify({
      version: 1,
      probes: {
        acctA: {
          outcome: 'unavailable',
          atMs: now,
          source: 'live-request',
          retryAtMs: now + 60_000,
          modelId: 'deepseek-v4.1-flash',
        },
      },
      modelProbes: {
        acctA: {
          'deepseek-v4.1-flash': {
            outcome: 'rate-limited',
            atMs: now,
            source: 'live-request',
            modelId: 'deepseek-v4.1-flash',
            retryAtMs: now + 3_600_000,
            message: CN_6004_BODY,
          },
        },
      },
    }))
    expect((await readPoolProbesForModel('cn', 'deepseek-v4.1-flash'))['acctA']?.outcome).toBe('unavailable')
  })
})
