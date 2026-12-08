import { describe, expect, it } from 'vitest'
import type { SkillHooks } from '../../../contracts/index.js'
import type { BodyContext } from '../../context.js'
import { createSkillRegistry } from '../../skill-registry.js'
import { missingForObsidianPortal } from './build-portal-obsidian.js'
import { castPortalBucket, missingForBucketCast } from './cast-portal-bucket.js'
import { registerPortalSkills } from './index.js'
import { createPortalMemory } from './links.js'
import { usePortal } from './use-portal.js'

type Stack = { readonly name: string; readonly count: number }

/** A context with only what the preconditions and the persona check read. */
function fakeContext(items: readonly Stack[], extra: Partial<BodyContext> = {}): BodyContext {
  const bot = { inventory: { items: () => items }, game: { dimension: 'minecraft:overworld' } }
  return { bot, clock: { now: () => 0, sleep: () => Promise.resolve() }, ...extra } as unknown as BodyContext
}

describe('registerPortalSkills', () => {
  const registry = createSkillRegistry<BodyContext>()
  const skills = registerPortalSkills(registry)

  it('registers the obsidian build, the bucket cast and use_portal without arguments', () => {
    expect(registry.get('build_portal_obsidian')?.name).toBe('build_portal_obsidian')
    expect(registry.get('cast_portal_bucket')?.name).toBe('cast_portal_bucket')
    expect(registry.get('use_portal')?.name).toBe('use_portal')
    expect(skills.buildPortalObsidian.prepare({}).success).toBe(true)
    expect(skills.castPortalBucket.prepare({}).success).toBe(true)
    expect(skills.castPortalBucket.prepare({ extra: 1 }).success).toBe(false)
    expect(skills.usePortal.prepare({}).success).toBe(true)
    expect(skills.usePortal.prepare({ extra: 1 }).success).toBe(false)
  })

  it('refuses to register the same names twice on one registry', () => {
    expect(() => registerPortalSkills(registry)).toThrow(/Duplicate skill/)
  })
})

describe('cast_portal_bucket preconditions', () => {
  it('names the water, the lighter and a bucket the lava can be carried in', () => {
    expect(missingForBucketCast(fakeContext([]))).toEqual([
      { need: 'water_bucket', count: 1 },
      { need: 'flint_and_steel', count: 1 },
      { need: 'bucket', count: 1 },
    ])
    const withWaterOnly = missingForBucketCast(fakeContext([{ name: 'water_bucket', count: 1 }]))
    expect(withWaterOnly).toEqual([
      { need: 'flint_and_steel', count: 1 },
      { need: 'bucket', count: 1 },
    ])
  })

  it('accepts the scenario kit: water bucket, two empty buckets and a lighter', () => {
    const kit = [
      { name: 'water_bucket', count: 1 },
      { name: 'bucket', count: 2 },
      { name: 'flint_and_steel', count: 1 },
      { name: 'iron_pickaxe', count: 1 },
    ]
    expect(missingForBucketCast(fakeContext(kit))).toEqual([])
  })

  it('counts an already-filled lava bucket as a carrier', () => {
    const kit = [
      { name: 'lava_bucket', count: 1 },
      { name: 'water_bucket', count: 1 },
      { name: 'flint_and_steel', count: 1 },
    ]
    expect(missingForBucketCast(fakeContext(kit))).toEqual([])
  })
})

describe('cast_portal_bucket cancellation', () => {
  it('is cancelled at once when the signal is already aborted', async () => {
    const ctx = {
      ...fakeContext([{ name: 'water_bucket', count: 1 }], { signal: AbortSignal.abort() }),
      memory: createPortalMemory(),
    }
    expect(await castPortalBucket(ctx)).toMatchObject({ ok: false, code: 'CANCELLED' })
  })
})

describe('build_portal_obsidian preconditions', () => {
  it('names what is missing, with counts', () => {
    const none = missingForObsidianPortal(fakeContext([]))
    expect(none).toEqual([
      { need: 'obsidian', count: 10 },
      { need: 'flint_and_steel', count: 1 },
    ])
    const some = missingForObsidianPortal(fakeContext([{ name: 'obsidian', count: 7 }]))
    expect(some).toContainEqual({ need: 'obsidian', count: 3 })
  })

  it('has nothing missing with ten obsidian and a lighter', () => {
    const items = [
      { name: 'obsidian', count: 6 },
      { name: 'obsidian', count: 6 },
      { name: 'flint_and_steel', count: 1 },
    ]
    expect(missingForObsidianPortal(fakeContext(items))).toEqual([])
  })
})

describe('use_portal persona hook', () => {
  const nyctophobe: SkillHooks = {
    beforeSkill: () => ({ allow: true }),
    avoids: (kind) => kind === 'nether',
  }

  it('refuses to enter the Nether for a worker that avoids it', async () => {
    const ctx = { ...fakeContext([], { hooks: nyctophobe }), memory: createPortalMemory() }
    const result = await usePortal(ctx)
    expect(result).toMatchObject({ ok: false, code: 'REFUSED' })
  })

  it('is cancelled at once when the signal is already aborted', async () => {
    const ctx = { ...fakeContext([], { signal: AbortSignal.abort() }), memory: createPortalMemory() }
    expect(await usePortal(ctx)).toMatchObject({ ok: false, code: 'CANCELLED' })
  })
})
