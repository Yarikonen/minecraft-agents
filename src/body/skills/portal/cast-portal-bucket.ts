// cast_portal_bucket: cast a Nether portal frame out of water and lava buckets (no diamonds needed)
// at a flat spot nearby and light it. The cast follows the action plan in cast-order.ts; the bucket
// mechanics were proved live by sim/checks/bucket-cast-check.ts. Reuses the frame geometry, site
// selection and lighting of the obsidian build, and the same portal memory.
import {
  failed,
  succeeded,
  type FailureCode,
  type Missing,
  type SkillResult,
} from '../../../contracts/index.js'

import { errorMessage, type Position } from '../../../runtime/index.js'
import { countItems, toPosition, type BodyContext } from '../../context.js'
import { digAt } from '../mining/dig.js'
import { awaitAbortable } from '../prototype/abortable.js'
import {
  breakMold,
  pillarForStance,
  placeMold,
  pourLavaSource,
  scoopWaterNear,
  solidifyCell,
  STEP_OK,
  stepMiss,
  type StepOutcome,
} from './cast-actions.js'
import { castActions, clearOfLava, groundStand, openingCells, type CastAction } from './cast-order.js'
import { frameCells, ignitionBlock, interiorCells, type PortalSite } from './layout.js'
import type { PortalMemory } from './links.js'
import { findPortalSite } from './site.js'
import {
  blockName,
  dimensionOf,
  equipNamed,
  nearestPortalBlock,
  probeOf,
  toVec,
  waitUntil,
  walkToCell,
} from './world.js'

const LIGHTER = 'flint_and_steel'
const REUSE_RADIUS_BLOCKS = 12
const LIGHT_WAIT_MS = 4_000
const LIGHT_ATTEMPTS = 2
const LIGHT_CURSOR = { x: 0.5, y: 1, z: 0.5 } as const
/** How far the cast looks for lava when choosing a site with a clearance ring. */
const LAVA_SEE_BLOCKS = 32
/** The frame keeps this much ground between itself and the nearest lava pool. */
const LAVA_CLEARANCE_BLOCKS = 9
const SITE_RADIUS_BLOCKS = 12
/** The executor's deadline for one cast: ten pours and waterings with pool trips in between. */
export const CAST_ESTIMATE_SECONDS = 480

export interface CastPortalOut {
  /** Opening block (lowest, first of the portal blocks) the portal can be entered at. */
  readonly portal: Position
  readonly lit: true
  /** True when a lit portal already stood nearby and nothing was cast. */
  readonly reused: boolean
}

export type PortalBuildContext = BodyContext & { readonly memory: PortalMemory }

interface Problem {
  readonly code: FailureCode
  readonly detail: string
}

const AIR = /^(air|cave_air|void_air)$/

/** What the cast still needs from the inventory: water, a lighter and a bucket to fill with lava. */
export function missingForBucketCast(ctx: BodyContext): readonly Missing[] {
  const carriers = countItems(ctx.bot, /^(lava_bucket|bucket)$/)
  return [
    ...(countItems(ctx.bot, /^water_bucket$/) < 1 ? [{ need: 'water_bucket', count: 1 }] : []),
    ...(countItems(ctx.bot, /^flint_and_steel$/) < 1 ? [{ need: LIGHTER, count: 1 }] : []),
    ...(carriers < 1 ? [{ need: 'bucket', count: 1 }] : []),
  ]
}

function frameIsComplete(ctx: BodyContext, site: PortalSite): boolean {
  return frameCells(site).every((cell) => blockName(ctx, cell) === 'obsidian')
}

function openingIsClear(ctx: BodyContext, site: PortalSite): boolean {
  return openingCells(site).every((cell) => AIR.test(blockName(ctx, cell) ?? ''))
}

function portalIsLit(ctx: BodyContext, site: PortalSite): boolean {
  return interiorCells(site).every((cell) => blockName(ctx, cell) === 'nether_portal')
}

/** Lights the frame with the flint and steel, the same way the obsidian build does. */
async function lightFrame(ctx: BodyContext, site: PortalSite): Promise<boolean> {
  if (!(await equipNamed(ctx, LIGHTER))) return false
  const base = ctx.bot.blockAt(toVec(ignitionBlock(site)))
  if (!base) return false
  for (let attempt = 0; attempt < LIGHT_ATTEMPTS && !ctx.signal?.aborted; attempt++) {
    const cursor = toVec(LIGHT_CURSOR)
    await awaitAbortable(() => ctx.bot.activateBlock(base, toVec({ x: 0, y: 1, z: 0 }), cursor), ctx.signal)
    if (await waitUntil(ctx, () => portalIsLit(ctx, site), LIGHT_WAIT_MS)) return true
  }
  return false
}

async function runAction(ctx: BodyContext, action: CastAction): Promise<StepOutcome> {
  switch (action.kind) {
    case 'dig':
      return digMold(ctx, action)
    case 'pour':
      return pourLavaSource(ctx, action.target, action.aim, action.stand)
    case 'solidify':
      return solidifyCell(ctx, action.target, action.click, action.stand)
    case 'scoop':
      return scoopWaterNear(ctx, action.near, action.stand)
    case 'place':
      return placeMold(ctx, action.cell, action.stand)
    case 'pillar':
      return pillarForStance(ctx)
    case 'break':
      return breakMold(ctx, action.cell)
  }
}

async function digMold(ctx: BodyContext, action: Extract<CastAction, { kind: 'dig' }>): Promise<StepOutcome> {
  if (AIR.test(blockName(ctx, action.cell) ?? '')) return STEP_OK
  return (await digAt(ctx, action.cell))
    ? STEP_OK
    : stepMiss('INTERNAL', `the trench cell ${action.cell.x} ${action.cell.y} ${action.cell.z} resisted`)
}

/** The nearest lava the body can see, as plain positions for the site clearance check. */
function lavaNear(ctx: BodyContext): readonly Position[] {
  return ctx.bot
    .findBlocks({ matching: (block) => block.name === 'lava', maxDistance: LAVA_SEE_BLOCKS, count: 32 })
    .map((point) => ({ x: point.x, y: point.y, z: point.z }))
}

/**
 * The site the cast builds on: like the obsidian build's choice, but with a clearance ring around
 * lava - the solidifying water spreads a few blocks and must never reach the pool the cast fills
 * from. Falls back to any fitting spot when the clearance rules everything out.
 */
function findCastSite(ctx: PortalBuildContext): PortalSite | null {
  const center = toPosition(ctx.bot.entity.position)
  const probe = probeOf(ctx)
  const lava = lavaNear(ctx)
  return (
    findPortalSite(probe, center, SITE_RADIUS_BLOCKS, (candidate) =>
      clearOfLava(candidate, lava, LAVA_CLEARANCE_BLOCKS),
    ) ?? findPortalSite(probe, center, SITE_RADIUS_BLOCKS)
  )
}

async function runCast(ctx: PortalBuildContext, site: PortalSite): Promise<Problem | null> {
  const actions = castActions(site)
  const first = actions.find((action) => 'stand' in action)
  const firstStand = first?.stand
  if (!firstStand) return { code: 'INTERNAL', detail: 'The cast plan is empty' }
  if (!(await walkToCell(ctx, firstStand, 'walk to the portal site'))) {
    return { code: 'NO_PATH', detail: 'Could not walk to the site' }
  }
  for (const [index, action] of actions.entries()) {
    if (ctx.signal?.aborted) return { code: 'CANCELLED', detail: 'cast_portal_bucket cancelled' }
    ctx.reportProgress?.({ castStep: index, of: actions.length, action: action.kind })
    const outcome = await runAction(ctx, action)
    if (!outcome.ok) {
      return { code: outcome.code, detail: `${action.kind}: ${outcome.detail}` }
    }
  }
  // The lighting click reaches the ground row only from ground level, not from the stands.
  if (!(await walkToCell(ctx, groundStand(site), 'return to the ground'))) {
    return { code: 'NO_PATH', detail: 'Could not return to the ground after the cast' }
  }
  if (!frameIsComplete(ctx, site))
    return { code: 'INTERNAL', detail: 'The frame did not solidify completely' }
  if (!openingIsClear(ctx, site)) return { code: 'INTERNAL', detail: 'The opening did not clear' }
  return (await lightFrame(ctx, site)) ? null : { code: 'INTERNAL', detail: 'The frame did not light' }
}

/** Casts and lights a Nether portal near the bot, or reuses a lit one that already stands close. */
export async function castPortalBucket(ctx: PortalBuildContext): Promise<SkillResult<CastPortalOut>> {
  const started = ctx.clock.now()
  const took = () => ctx.clock.now() - started
  if (ctx.signal?.aborted) return failed('CANCELLED', 'cast_portal_bucket cancelled', 0)
  const dimension = dimensionOf(ctx)
  if (dimension === 'the_end') return failed('NO_PATH', 'A Nether portal cannot be lit in the End', took())
  const existing = nearestPortalBlock(ctx, REUSE_RADIUS_BLOCKS)
  if (existing && blockName(ctx, existing) === 'nether_portal') {
    ctx.memory.remember({ dimension, position: existing })
    return succeeded({ portal: existing, lit: true, reused: true }, took())
  }
  const missing = missingForBucketCast(ctx)
  if (missing.length > 0) {
    return failed('NO_MATERIAL', `Missing: ${missing.map((m) => `${m.count} ${m.need}`).join(', ')}`, took())
  }
  const site = findCastSite(ctx)
  if (!site) return failed('NO_PATH', 'No flat, dry, open spot for a portal nearby', took())
  try {
    const failure = await runCast(ctx, site)
    if (failure) return failed(failure.code, failure.detail, took())
  } catch (err) {
    if (ctx.signal?.aborted) return failed('CANCELLED', 'cast_portal_bucket cancelled', took())
    return failed('INTERNAL', `cast_portal_bucket failed: ${errorMessage(err)}`, took())
  }
  const portal = interiorCells(site)[0] ?? ignitionBlock(site)
  ctx.memory.remember({ dimension, position: portal })
  ctx.reportProgress?.({ portalBuilt: portal, dimension, origin: site.origin, axis: site.axis, cast: true })
  return succeeded({ portal, lit: true, reused: false }, took())
}
