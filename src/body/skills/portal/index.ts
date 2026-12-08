// Portal skills (S9): build_portal_obsidian, cast_portal_bucket and use_portal, with a per-body memory
// of which portal leads where. Registration adds only these names; the body core owns the registry and
// the executor.
import { z } from 'zod'
import type { BodyContext } from '../../context.js'
import type { SkillRegistry } from '../../skill-registry.js'
import { buildPortalObsidian, missingForObsidianPortal } from './build-portal-obsidian.js'
import { CAST_ESTIMATE_SECONDS, castPortalBucket, missingForBucketCast } from './cast-portal-bucket.js'
import { createPortalMemory } from './links.js'
import { usePortal } from './use-portal.js'

const BUILD_ESTIMATE_SECONDS = 150
const USE_ESTIMATE_SECONDS = 120

const NoArgs = z.strictObject({})

/** Registers the portal skills on the body's skill registry. */
export function registerPortalSkills(registry: SkillRegistry<BodyContext>) {
  const memory = createPortalMemory()
  return {
    buildPortalObsidian: registry.register({
      name: 'build_portal_obsidian',
      description: 'Build a Nether portal frame from 10 obsidian at a flat spot nearby and light it',
      args: NoArgs,
      preconditions: (ctx) => missingForObsidianPortal(ctx),
      estimate: () => ({ seconds: BUILD_ESTIMATE_SECONDS }),
      run: (ctx, _args, signal) => buildPortalObsidian({ ...ctx, signal, memory }),
    }),
    castPortalBucket: registry.register({
      name: 'cast_portal_bucket',
      description:
        'Cast a Nether portal frame out of water and lava buckets at a flat spot nearby and light it',
      args: NoArgs,
      preconditions: (ctx) => missingForBucketCast(ctx),
      estimate: () => ({ seconds: CAST_ESTIMATE_SECONDS }),
      run: (ctx, _args, signal) => castPortalBucket({ ...ctx, signal, memory }),
    }),
    usePortal: registry.register({
      name: 'use_portal',
      description: 'Walk into the nearest lit portal and cross to the other dimension',
      args: NoArgs,
      preconditions: () => [],
      estimate: () => ({ seconds: USE_ESTIMATE_SECONDS }),
      run: (ctx, _args, signal) => usePortal({ ...ctx, signal, memory }),
    }),
    memory,
  }
}
