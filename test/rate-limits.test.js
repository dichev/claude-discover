// src/main/services/RateLimits.js: the 5h/7d plan usage, cached over AgentRunner.usage()
import { describe, it, expect, vi } from 'vitest'
import { RateLimits } from '../src/main/services/RateLimits.js'

const runner = usage => ({ usage: vi.fn(usage) })

describe('RateLimits', () => {
  it('maps the 5h/7d windows', async () => {
    const limits = await new RateLimits(runner(async () => ({ rate_limits: {
      five_hour: { utilization: 5, resets_at: '2026-10-05T23:29:59.722733+00:00' },
      seven_day: { utilization: 26, resets_at: '2026-10-07T19:59:59+00:00' },
    } }))).get()
    expect(limits).toMatchObject({
      fiveHour: { utilization: 5, resetsAt: Date.parse('2026-10-05T23:30:00Z') },
      sevenDay: { utilization: 26, resetsAt: Date.parse('2026-10-07T20:00:00Z') },
    })
  })

  it('keeps the one-decimal percent only when it rounds up to the whole one, below the limit', async () => {
    const precise = async (utilization, decimal) => {
      const window = { utilization, utilization_precise: decimal, resets_at: null }
      return (await new RateLimits(runner(async () => ({ rate_limits: { five_hour: window } }))).get()).fiveHour.precise
    }
    expect(await precise(43, 42.7)).toBe(42.7)
    expect(await precise(42, 42.7)).toBeNull()
    expect(await precise(100, 99.6)).toBeNull()
    expect(await precise(42, undefined)).toBeNull()
  })

  it("names the model a share of the week is for only when there's one of each", async () => {
    const fable   = { display_name: 'Fable', utilization: 49, resets_at: null }
    const share   = { limit_index: 1, used_percent_of_weekly: 25, allowance_percent_of_weekly: 50 }
    const usage   = scoped => runner(async () => ({ rate_limits: { model_scoped: scoped, weekly_scoped_shares: [share] } }))
    const shareOf = async scoped => (await new RateLimits(usage(scoped)).get()).share
    expect(await shareOf([fable])).toEqual({ name: 'Fable', used: 25, allowance: 50 })
    expect(await shareOf([fable, { ...fable, display_name: 'Other' }])).toBeNull()
  })

  it("names the plan by the account's subscription, as /usage reports Ultra as max", async () => {
    const usage = async account => (await new RateLimits(runner(async () => ({ subscription_type: 'max', account, rate_limits: {} }))).get()).plan
    expect(await usage({ subscriptionType: 'Claude Ultra' })).toBe('Ultra')
    expect(await usage(undefined)).toBe('max')
  })

  it('asks once per refresh, shared by concurrent callers and cached after', async () => {
    const r = runner(async () => ({ rate_limits: { five_hour: { utilization: 1, resets_at: null } } }))
    const rl = new RateLimits(r)
    const [a, b] = await Promise.all([rl.get(), rl.get()])
    expect(await rl.get()).toBe(a)
    expect(b).toBe(a)
    expect(r.usage).toHaveBeenCalledTimes(1)
  })

  it("takes another's /usage answer instead of starting its own", async () => {
    const r = runner(async () => ({ rate_limits: {} }))
    const rl = new RateLimits(r)
    rl.use(Promise.resolve({ rate_limits: { seven_day: { utilization: 26, resets_at: null } } }))
    expect((await rl.get()).sevenDay.utilization).toBe(26)
    expect(r.usage).not.toHaveBeenCalled()
  })

  it('is null without plan limits', async () => {
    expect(await new RateLimits(runner(async () => ({ rate_limits_available: false, rate_limits: null }))).get()).toBeNull()
  })

  it("says why when a plan's limits failed to fetch, or the experimental call fails", async () => {
    expect(await new RateLimits(runner(async () => ({ rate_limits_available: true, rate_limits: null }))).get())
      .toEqual({ error: "claude.ai's usage endpoint didn't answer" })
    expect(await new RateLimits(runner(async () => { throw new Error('unknown control request') })).get()).toEqual({ error: 'unknown control request' })
  })

  it('asks again right after a failed fetch, also on an idle tick', async () => {
    const r = runner(async () => ({ rate_limits_available: true, rate_limits: null }))
    const rl = new RateLimits(r)
    await rl.get()
    r.usage.mockImplementation(async () => ({ rate_limits: { seven_day: { utilization: 2, resets_at: null } } }))
    expect((await rl.get({ ifActive: true })).sevenDay.utilization).toBe(2)
    await rl.get({ ifActive: true })
    expect(r.usage).toHaveBeenCalledTimes(2)
  })
})
