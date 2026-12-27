/**
 * Regression suite — the upstream's volume limit is per ACCOUNT × MODEL, and
 * the pool used to exclude the WHOLE ACCOUNT for it.
 *
 * The reporter's evidence is reproduced here as CONSTANTS rather than prose,
 * because the fix is only decidable against the measured facts. On
 * 2026-12-27, 11 CN credentials were probed against 3 models with
 * byte-identical requests differing only in `model`:
 *
 *   | account    | hy4flash-free       | deepseek-v4.1-flash | glm-5.3-flash |
 *   | ---------- | ------------------- | ------------------- | ------------- |
 *   | acct-A   | 429/6004 (20:10:55) | 429/6004 (22:18:06) | 200           |
 *   | acct-B   | 429/6004            | 200                 | 200           |
 *   | other 9    | 200                 | 200                 | 200           |
 *
 * TWO DIFFERENT RESET INSTANTS ON ONE ACCOUNT is the decisive fact: the
 * upstream counts the quota per model, and its own body says so —
 * 「您也可以切换其他模型继续使用」 / "you can switch to the other models to
 * continue using it".
 *
 * The defect: the pool's probe store held ONE measurement per account, and
 * `exclusionOf` did not look at which model the measurement was about. So a
 * limit on `hy4flash-free` excluded the account from EVERY model; with all
 * 11 members limited on the model in use, the pool emptied and the request
 * failed with 「池中已无可用账号（11 个账号被限流）」 — while every one of
 * those accounts was answering 200 on `glm-5.3-flash`. The remedy was one
 * click in the model picker, and the plugin had hidden it.
 */
import { describe, expect, it } from 'vitest'
import {
  exclusionOf,
  isModelScopedOutcome,
  rankPool,
  POOL_UNKNOWN_COOLDOWN_MS,
} from '../src/account-pool.ts'
import type { WorkBuddyPoolMember } from '../src/account-pool.ts'

const NOW = 1_800_000_000_000

/** The upstream's 6004 body, verbatim (CN gateway). */
const CN_6004_BODY = '{"code":6004,"msg":"您的使用量已超出频率限制，将在 2026-12-27 20:10:55 UTC+8 重置，您也可以切换其他模型继续使用。","requestId":"af09406e-257c-4804-a163-fb1c5d035e34","resetAt":1798373455,"extra":{"resetAt":1798373455}}'

function member(id: string, probe?: WorkBuddyPoolMember['probe']): WorkBuddyPoolMember {
  return {
    account: { id, accountName: id },
    ...probe === undefined ? {} : { probe },
  }
}

/** A member limited on `modelId`, with the upstream's own stated reset time. */
function limitedOn(id: string, modelId: string, retryAtMs = NOW + 3_600_000): WorkBuddyPoolMember {
  return member(id, {
    outcome: 'rate-limited',
    atMs: NOW,
    source: 'live-request',
    modelId,
    retryAtMs,
    message: CN_6004_BODY,
  })
}

describe('the 6004 limit is per account × model', () => {
  it('excludes the account for the model it was measured on', () => {
    const probe = { outcome: 'rate-limited' as const, atMs: NOW, modelId: 'hy4flash-free' }
    expect(exclusionOf(probe, NOW, 'hy4flash-free')).toBe('rate-limited')
  })

  it('does NOT exclude the account for a different model', () => {
    // THE defect, in one assertion: the same measurement, asked about
    // `glm-5.3-flash`, must leave the account usable.
    const probe = { outcome: 'rate-limited' as const, atMs: NOW, modelId: 'hy4flash-free' }
    expect(exclusionOf(probe, NOW, 'glm-5.3-flash')).toBeUndefined()
  })

  it('keeps an ACCOUNT-scoped verdict applying to every model', () => {
    // A dead credential is a fact about the credential. A model-scoped
    // measurement must not soften it.
    const rejected = { outcome: 'credential-rejected' as const, atMs: NOW, modelId: 'hy4flash-free' }
    expect(exclusionOf(rejected, NOW, 'glm-5.3-flash')).toBe('credential-rejected')
    const spent = { outcome: 'out-of-credit' as const, atMs: NOW, modelId: 'hy4flash-free' }
    expect(exclusionOf(spent, NOW, 'glm-5.3-flash')).toBe('out-of-credit')
  })

  it('keeps a model-busy verdict model-scoped as well', () => {
    const busy = { outcome: 'model-busy' as const, atMs: NOW, modelId: 'deepseek-v4.1-flash' }
    expect(exclusionOf(busy, NOW, 'deepseek-v4.1-flash')).toBe('model-busy')
    expect(exclusionOf(busy, NOW, 'glm-5.3-flash')).toBeUndefined()
  })

  it('treats an unknown-scope measurement as still excluding (the safe direction)', () => {
    // No `modelId` means the record does not say which model it is about. It
    // keeps excluding rather than silently releasing the account — but the
    // pool stays ALIVE because a model-scoped measurement WITH a model id is
    // released for the other models (the case above).
    const probe = { outcome: 'rate-limited' as const, atMs: NOW }
    expect(exclusionOf(probe, NOW, 'glm-5.3-flash')).toBe('rate-limited')
  })

  it('knows which outcomes are model-scoped', () => {
    expect(isModelScopedOutcome('rate-limited')).toBe(true)
    expect(isModelScopedOutcome('model-busy')).toBe(true)
    for (const outcome of [
      'ok', 'out-of-credit', 'credential-rejected', 'account-restricted',
      'policy-rejected', 'channel-rejected', 'model-not-found',
      'unavailable', 'not-found', 'failed',
    ] as const) {
      expect(isModelScopedOutcome(outcome)).toBe(false)
    }
  })
})

describe('the pool does not empty out when every member is limited on ONE model', () => {
  it('keeps every candidate for the model the user can actually use', () => {
    // The measured matrix: two members limited on `hy4flash-free` (one of them
    // also limited on `deepseek-v4.1-flash`), and a third free everywhere.
    // On `glm-5.3-flash` ALL THREE are usable — that is the whole point of
    // the fix, and the old rule excluded all of them.
    const members = [
      limitedOn('acct-A', 'hy4flash-free'),
      limitedOn('acct-B', 'hy4flash-free'),
      member('acct-C'),
    ]
    const rows = rankPool(members, NOW, undefined, undefined, 0, 'glm-5.3-flash')
    expect(rows.filter(row => row.excludedBy === undefined).map(row => row.account.id).sort())
      .toEqual(['acct-A', 'acct-B', 'acct-C'])
    // On the model they ARE limited on, the same rows carry the reason — so
    // the card can still say why each member is out.
    const limited = rankPool(members, NOW, undefined, undefined, 0, 'hy4flash-free')
    expect(limited.find(row => row.account.id === 'acct-A')?.excludedBy).toBe('rate-limited')
    expect(limited.find(row => row.account.id === 'acct-B')?.excludedBy).toBe('rate-limited')
    expect(limited.find(row => row.account.id === 'acct-C')?.excludedBy).toBeUndefined()
  })

  it('excludes every member for the model they ARE limited on', () => {
    const members = [
      limitedOn('acct-A', 'hy4flash-free'),
      limitedOn('acct-B', 'hy4flash-free'),
    ]
    const rows = rankPool(members, NOW, undefined, undefined, 0, 'hy4flash-free')
    expect(rows.every(row => row.excludedBy === 'rate-limited')).toBe(true)
  })

  it('the pool is NOT empty once the model changes — the exact incident', () => {
    // 11 members, all limited on `hy4flash-free`. Under the old rule every
    // one of them was excluded and the request failed with
    // 「池中已无可用账号」. Under the new rule, switching the model to
    // `glm-5.3-flash` returns all 11 as candidates.
    const members = Array.from({ length: 11 }, (_, index) =>
      limitedOn(`acct-${String(index)}`, 'hy4flash-free'))
    const onLimitedModel = rankPool(members, NOW, undefined, undefined, 0, 'hy4flash-free')
    expect(onLimitedModel.filter(row => row.excludedBy === undefined)).toHaveLength(0)

    const onOtherModel = rankPool(members, NOW, undefined, undefined, 0, 'glm-5.3-flash')
    expect(onOtherModel.filter(row => row.excludedBy === undefined)).toHaveLength(11)
  })

  it('honours the upstream\'s stated reset time per model', () => {
    // One account, two models, TWO reset instants (the measured 20:10:55 vs
    // 22:18:06 pair). After the earlier one passes, that model frees up
    // while the later one stays limited.
    const early = NOW + 60_000
    const late = NOW + 7_200_000
    const probe = {
      outcome: 'rate-limited' as const,
      atMs: NOW,
      modelId: 'hy4flash-free',
      retryAtMs: early,
    }
    expect(exclusionOf(probe, early, 'hy4flash-free')).toBeUndefined()
    expect(exclusionOf(probe, early - 1, 'hy4flash-free')).toBe('rate-limited')
    // The other model's own measurement is independent.
    const other = { ...probe, modelId: 'deepseek-v4.1-flash', retryAtMs: late }
    expect(exclusionOf(other, early, 'deepseek-v4.1-flash')).toBe('rate-limited')
  })

  it('still benches a member whose limit has no stated time', () => {
    const probe = { outcome: 'rate-limited' as const, atMs: NOW, modelId: 'hy4flash-free' }
    expect(exclusionOf(probe, NOW + POOL_UNKNOWN_COOLDOWN_MS - 1, 'hy4flash-free')).toBe('rate-limited')
    expect(exclusionOf(probe, NOW + POOL_UNKNOWN_COOLDOWN_MS, 'hy4flash-free')).toBeUndefined()
  })
})

describe('the request path asks about the model it is sending', () => {
  it('a member limited on another model does not cost the request its account', () => {
    const members = [limitedOn('a', 'hy4flash-free'), member('b')]
    const rows = rankPool(members, NOW, undefined, undefined, 0, 'glm-5.3-flash')
    // `a` is excluded on its own model and usable on this one.
    expect(rows.find(row => row.account.id === 'a')?.excludedBy).toBeUndefined()
  })

  it('without a model the old, account-wide verdict stands', () => {
    // No model to reason about → no release. This is the shape every caller
    // that does not know the model must get, and it is why the model has to be
    // threaded through the request path rather than guessed later.
    const members = [limitedOn('a', 'hy4flash-free')]
    const rows = rankPool(members, NOW, undefined, undefined, 0)
    expect(rows[0]?.excludedBy).toBe('rate-limited')
  })
})
