// The bucket actions of the cast, run against the real server: fill a lava bucket at the pool, pour
// it into a frame cell, water the cell from a rim and scoop the water back. Every wait is bounded and
// honours the context's AbortSignal. The mechanics are the ones proved live by
// sim/checks/bucket-cast-check.ts: buckets pour and scoop through the in-air use packet with the
// head turned to the target (placeBlock is refused by the server, and using a bucket on a fluid
// block does nothing).
import { Vec3 } from 'vec3'
import type { FailureCode } from '../../../contracts/index.js'
import { withTimeout, type Position } from '../../../runtime/index.js'
import { LOOK_TIMEOUT_MS, countItems, noteBodyIssue, type BodyContext } from '../../context.js'
import { digAt, walkTo, withDryMovements } from '../mining/dig.js'
import { pillarUp } from '../navigation/pillar-up.js'
import { placeAt } from '../prototype/building.js'
import { awaitAbortable } from '../prototype/abortable.js'
import { clickAimOf } from './cast-order.js'
import { blockName, equipNamed, waitUntil, walkToCell } from './world.js'

const AIM_SETTLE_MS = 150
const POUR_WAIT_MS = 2_000
const SOLIDIFY_WAIT_MS = 3_000
const SCOOP_WAIT_MS = 2_000
const PILLAR_BLOCKS = 2
const FLOW_DRAIN_MS = 600
const CHUNK_WAIT_MS = 1_200
const FILL_SEARCH_BLOCKS = 32
const FILL_SEARCH_COUNT = 8
const FILL_ATTEMPTS = 3
const SCOOP_RADIUS_BLOCKS = 8
const SCOOP_COUNT = 8
const POUR_ATTEMPTS = 2
const WATER_ATTEMPTS = 2
const SCOOP_ATTEMPTS = 2
const MOLD_BLOCKS =
  /^(cobblestone|cobbled_deepslate|dirt|coarse_dirt|stone|andesite|diorite|granite|.*_planks)$/

const LAVA_BUCKET = 'lava_bucket'
const WATER_BUCKET = 'water_bucket'
const EMPTY_BUCKET = 'bucket'

/** One cast step's outcome: a typed failure instead of a thrown error, per the skill contract. */
export type StepOutcome =
  { readonly ok: true } | { readonly ok: false; readonly code: FailureCode; readonly detail: string }

export const STEP_OK: StepOutcome = { ok: true }
export const stepMiss = (code: FailureCode, detail: string): StepOutcome => ({ ok: false, code, detail })

const countOf = (ctx: BodyContext, name: string): number => countItems(ctx.bot, new RegExp(`^${name}$`))

/** Turns the head to a point and lets the look settle, so the use packet goes where intended. */
async function aimAt(ctx: BodyContext, point: Position): Promise<void> {
  // The pathfinder sneaks along ledges and can leave the flag on; a sneaking bot's eyes sit 0.35
  // lower, and the use ray then grazes the near rim instead of the cell (seen in the first runs).
  ctx.bot.setControlState('sneak', false)
  await awaitAbortable(
    () =>
      withTimeout(
        ctx.bot.lookAt(new Vec3(point.x, point.y, point.z), true),
        LOOK_TIMEOUT_MS,
        'aim at cast point',
      ),
    ctx.signal,
  )
  await ctx.clock.sleep(AIM_SETTLE_MS)
}

/** Uses the held item (the in-air use packet): the server ray-traces the look and applies the bucket. */
function useHeldItem(ctx: BodyContext): void {
  ctx.bot.activateItem()
}

/**
 * A stance cell beside the pool: two blocks away, flat ground under the feet, air at and above the
 * feet - so the scoop ray from the eyes to the pool centre stays clear on uneven ground.
 */
function scoopStance(ctx: BodyContext, pool: Vec3): Position | null {
  // The corner of the pool on the bot's side: the walk there never has to skirt the pond.
  const bot = ctx.bot.entity.position.floored()
  const sx = Math.sign(bot.x - pool.x) || 1
  const sz = Math.sign(bot.z - pool.z) || 1
  const feet = pool.offset(sx, 1, sz)
  const floor = pool.offset(sx, 0, sz)
  const under = ctx.bot.blockAt(floor)
  const at = ctx.bot.blockAt(feet)
  const above = ctx.bot.blockAt(feet.offset(0, 1, 0))
  // Plants count as walkable; only solid blocks (or unloaded chunks) disqualify a stance.
  if (
    under?.boundingBox === 'block' &&
    (at === null || at.boundingBox === 'empty') &&
    (above === null || above.boundingBox === 'empty')
  )
    return feet
  // The corner is blocked (a slope or a wall); fall back to the walkway two blocks away.
  for (const [dx, dz] of [
    [2 * sx, 0],
    [0, 2 * sz],
  ] as const) {
    const fallback = pool.offset(dx, 1, dz)
    const floor2 = pool.offset(dx, 0, dz)
    const under2 = ctx.bot.blockAt(floor2)
    if (under2?.boundingBox === 'block') return fallback
  }
  return null
}

/** Fills the empty bucket with lava from the nearest source, walking to the pool. */
async function fillLavaBucket(ctx: BodyContext): Promise<boolean> {
  if (countOf(ctx, LAVA_BUCKET) > 0) return true
  if (countOf(ctx, EMPTY_BUCKET) === 0) {
    noteBodyIssue(ctx, 'cast.fill', 'no empty bucket to fill')
    return false
  }
  for (let attempt = 0; attempt < FILL_ATTEMPTS && !ctx.signal?.aborted; attempt++) {
    const sources = ctx.bot.findBlocks({
      matching: (block) => block.name === 'lava',
      maxDistance: FILL_SEARCH_BLOCKS,
      count: FILL_SEARCH_COUNT,
    })
    if (sources.length === 0) {
      // Right after a spawn or teleport the client's chunk map fills in over a moment.
      noteBodyIssue(
        ctx,
        'cast.fill',
        `attempt ${attempt + 1}: no lava block seen within ${FILL_SEARCH_BLOCKS}`,
      )
      await ctx.clock.sleep(CHUNK_WAIT_MS)
      continue
    }
    let filled = false
    for (const source of sources) {
      const stance = scoopStance(ctx, source)
      if (!stance) continue
      if (!(await withDryMovements(ctx, () => walkTo(ctx, stance, 'walk to the lava pool')))) continue
      if (!(await equipNamed(ctx, EMPTY_BUCKET))) return false
      await aimAt(ctx, source.offset(0.5, 0.5, 0.5))
      useHeldItem(ctx)
      await ctx.clock.sleep(SCOOP_WAIT_MS)
      if (countOf(ctx, LAVA_BUCKET) > 0) {
        filled = true
        break
      }
    }
    if (filled) return true
    noteBodyIssue(ctx, 'cast.fill', `attempt ${attempt + 1}: no reachable source filled the bucket`)
  }
  return false
}

/** Pours a lava source into `target`, aiming at the plan's `aim` point; ok when the cell holds lava. */
export async function pourLavaSource(
  ctx: BodyContext,
  target: Position,
  aim: Position,
  stand: Position,
): Promise<StepOutcome> {
  for (let attempt = 0; attempt < POUR_ATTEMPTS && !ctx.signal?.aborted; attempt++) {
    if (!(await fillLavaBucket(ctx))) {
      noteBodyIssue(
        ctx,
        'cast.fill',
        `the pool trip failed near ${ctx.bot.entity.position.floored().toString()} (see earlier cast.fill notes)`,
      )
      return stepMiss('NO_MATERIAL', 'no lava to pour')
    }
    if (!(await walkToCell(ctx, stand, 'walk to the pour spot'))) {
      return stepMiss('NO_PATH', 'could not walk to the pour spot')
    }
    if (!(await equipNamed(ctx, LAVA_BUCKET))) return stepMiss('NO_TOOL', 'no lava bucket to equip')
    await aimAt(ctx, aim)
    useHeldItem(ctx)
    if (await waitUntil(ctx, () => blockName(ctx, target) === 'lava', POUR_WAIT_MS)) return STEP_OK
    noteBodyIssue(
      ctx,
      'cast.pour',
      `attempt ${attempt + 1}: bot ${ctx.bot.entity.position.floored().toString()} height ${ctx.bot.entity.height.toFixed(2)} held ${ctx.bot.heldItem?.name ?? 'nothing'} aimed ${aim.x} ${aim.y} ${aim.z} target ${blockName(ctx, target)} nearby ${nearbyLava(ctx, target)}`,
    )
  }
  return stepMiss('DANGER', 'the lava did not land in the frame')
}

/** Where lava ended up around a missed pour, as `name@dx,dy,dz` relative to the target. */
function nearbyLava(ctx: BodyContext, target: Position): string {
  const found: string[] = []
  for (const [dx, dy, dz] of scanBox()) {
    const at = { x: target.x + dx, y: target.y + dy, z: target.z + dz }
    const name = blockName(ctx, at)
    if (name === 'lava') found.push(`${dx},${dy},${dz}`)
  }
  return found.length > 0 ? `lava@${found.join('; ')}` : 'none'
}

/** The offsets of a small box around a position: 3 to the sides, 1 down, 2 up. */
function scanBox(): readonly [number, number, number][] {
  const offsets: [number, number, number][] = []
  for (let dx = -3; dx <= 3; dx++)
    for (let dy = -1; dy <= 2; dy++) for (let dz = -3; dz <= 3; dz++) offsets.push([dx, dy, dz])
  return offsets
}

/** Scoops the nearest water source back into the empty bucket; true with a full water bucket. */
export async function scoopWaterNear(
  ctx: BodyContext,
  near: Position,
  stand: Position,
): Promise<StepOutcome> {
  if (countOf(ctx, WATER_BUCKET) > 0) return STEP_OK
  if (countOf(ctx, EMPTY_BUCKET) === 0) return stepMiss('NO_MATERIAL', 'no empty bucket to scoop with')
  for (let attempt = 0; attempt < SCOOP_ATTEMPTS && !ctx.signal?.aborted; attempt++) {
    const spills = ctx.bot
      .findBlocks({
        matching: (block) => block.name === 'water',
        maxDistance: SCOOP_RADIUS_BLOCKS,
        count: SCOOP_COUNT,
      })
      .sort(
        (a, b) =>
          a.distanceTo(new Vec3(near.x, near.y, near.z)) - b.distanceTo(new Vec3(near.x, near.y, near.z)),
      )
    const source = spills[0]
    if (!source) return stepMiss('NO_MATERIAL', 'the poured water was not found to scoop back')
    if (!(await walkToCell(ctx, stand, 'walk to the water'))) {
      return stepMiss('NO_PATH', 'could not walk to the water')
    }
    if (!(await equipNamed(ctx, EMPTY_BUCKET))) return stepMiss('NO_TOOL', 'no empty bucket to equip')
    await aimAt(ctx, source.offset(0.5, 0.5, 0.5))
    useHeldItem(ctx)
    await ctx.clock.sleep(SCOOP_WAIT_MS)
    if (countOf(ctx, WATER_BUCKET) > 0) {
      // The spilled flow drains for a moment after the source is gone; walking through it trips the
      // mining walk's liquid watch and aborts the next pool trip.
      await ctx.clock.sleep(FLOW_DRAIN_MS)
      return STEP_OK
    }
  }
  return stepMiss('NO_MATERIAL', 'the water could not be scooped back')
}

/** Waters `target` from the rim block `click`, solidifying the lava source into obsidian. */
export async function solidifyCell(
  ctx: BodyContext,
  target: Position,
  click: Position,
  stand: Position,
): Promise<StepOutcome> {
  if (blockName(ctx, target) === 'obsidian') return STEP_OK
  for (let attempt = 0; attempt < WATER_ATTEMPTS && !ctx.signal?.aborted; attempt++) {
    if (!(await walkToCell(ctx, stand, 'walk to the watering spot'))) {
      return stepMiss('NO_PATH', 'could not walk to the watering spot')
    }
    if (countOf(ctx, WATER_BUCKET) === 0) {
      const scooped = await scoopWaterNear(ctx, target, stand)
      if (!scooped.ok) return scooped
    }
    if (!(await equipNamed(ctx, WATER_BUCKET))) return stepMiss('NO_TOOL', 'no water bucket to equip')
    await aimAt(ctx, clickAimOf(click))
    useHeldItem(ctx)
    if (await waitUntil(ctx, () => blockName(ctx, target) === 'obsidian', SOLIDIFY_WAIT_MS)) return STEP_OK
  }
  return stepMiss('DANGER', 'the lava did not solidify')
}

/** Places one mould block at `cell` from the inventory (the walk there is part of placeAt). */
export async function placeMold(ctx: BodyContext, cell: Position, stand: Position): Promise<StepOutcome> {
  if (!(await walkToCell(ctx, stand, 'walk to the mould spot'))) {
    return stepMiss('NO_PATH', 'could not walk to the mould spot')
  }
  return (await placeAt(ctx, cell, MOLD_BLOCKS))
    ? STEP_OK
    : stepMiss('INTERNAL', `no mould block at ${cell.x} ${cell.y} ${cell.z}`)
}

/** Breaks a mould block with the best tool carried. */
export async function breakMold(ctx: BodyContext, cell: Position): Promise<StepOutcome> {
  return (await digAt(ctx, cell))
    ? STEP_OK
    : stepMiss('INTERNAL', `mould block at ${cell.x} ${cell.y} ${cell.z} resisted`)
}

/** Pillars the bot two blocks up at the stand (the jump-place idiom of pillar_up). */
export async function pillarForStance(ctx: BodyContext): Promise<StepOutcome> {
  const result = await pillarUp(ctx, PILLAR_BLOCKS)
  return result.ok ? STEP_OK : stepMiss(result.code, `the high stance could not be reached: ${result.detail}`)
}
