/**
 * 热路径必须按「当前请求的模型」读取探针（issue 6004 的续修）。
 *
 * 背景：模型桶（modelProbes）上线后，选号/换号/缺口说明/服务账号判定这几个
 * 热路径调用 `localPoolMembers(region)` 时还漏传了 `modelId`，于是读到的
 * 是账号槽视图（readPoolProbes），而不是按模型分桶的视图
 * （readPoolProbesForModel）。结果：账号槽里一条过期的账号级失败把模型桶里
 * 新鲜的 6004 限流记录盖住，已经被限流的账号又被选回来，用户看到的就是
 * 「同一账号被限流，已改用池中另一个账号回答」反复出现。
 *
 * 这些是热路径，没有真实上游也能在源码级钉住：改回不带 modelId 的调用
 * 这条测试就会变红。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')

function functionBody(name: string): string {
  const declarations = [`const ${name} =`, `async function ${name}(`]
  const found = declarations.map(declaration => index.indexOf(declaration)).filter(at => at >= 0)
  expect(found.length, `${name} moved — update this guard`).toBeGreaterThan(0)
  const at = found[0] as number
  const rest = index.slice(at)
  const end = rest.indexOf('\n  }')
  expect(end).toBeGreaterThan(-1)
  return rest.slice(0, end)
}

describe('选号热路径按模型读取探针（6004 续修）', () => {
  it('applyPoolSelection 用当前模型的成员视图', () => {
    const body = functionBody('applyPoolSelection')
    expect(body).toContain('localPoolMembers(region, modelId)')
  })

  it('failoverAccountFor 用当前模型的成员视图', () => {
    const body = functionBody('failoverAccountFor')
    expect(body).toContain('localPoolMembers(region, modelId)')
  })

  it('explainPoolShortfall 用当前模型的成员视图', () => {
    const body = functionBody('explainPoolShortfall')
    expect(body).toContain('localPoolMembers(region, modelId)')
  })

  it('servingAccountIsExcluded 用当前模型的成员视图', () => {
    const body = functionBody('servingAccountIsExcluded')
    expect(body).toContain('localPoolMembers(region, modelId)')
  })

  it('refreshDepletedPoolCredits 用当前模型的成员视图', () => {
    const body = functionBody('refreshDepletedPoolCredits')
    expect(body).toContain('localPoolMembers(region, modelId)')
  })

  it('所有 applyPoolSelection 调用都带上模型（不允许裸调）', () => {
    // 媒体取凭据、卡片当前账号、签到后的重选同样要按目标模型选号；
    // 裸调会让账号槽视图把限流账号再选回来。
    expect(index).not.toMatch(/applyPoolSelection\(region\)/)
  })
})
