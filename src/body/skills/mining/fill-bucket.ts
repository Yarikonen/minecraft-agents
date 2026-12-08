// fill_bucket: find a water or lava source, walk within reach, use an empty bucket on it and check
// that the filled bucket arrived in the inventory. Needed for portal casting and lava safety.
import { failed, succeeded, type SkillResult } from '../../../contracts/index.js'
import { withTimeout } from '../../../runtime/index.js'
import { countItems, type BodyContext } from '../../context.js'
import { awaitAbortable } from '../prototype/abortable.js'
import { walkNear } from './dig.js'

const SEARCH_RADIUS = 32
const SEARCH_COUNT = 16
const FILL_WAIT_MS = 500
const EQUIP_TIMEOUT_MS = 5_000
const LOOK_TIMEOUT_MS = 3_000

export type Liquid = 'water' | 'lava'

export interface FillBucketOut {
  readonly filled: number
}

function filledPattern(liquid: Liquid): RegExp {
  return new RegExp(`^${liquid}_bucket$`)
}

/** Fills one empty bucket from the nearest source of `liquid`. */
export async function fillBucket(ctx: BodyContext, liquid: Liquid): Promise<SkillResult<FillBucketOut>> {
  const started = ctx.clock.now()
  const took = () => ctx.clock.now() - started
  if (ctx.signal?.aborted) return failed('CANCELLED', 'fill_bucket cancelled', 0)
  const filled = countItems(ctx.bot, filledPattern(liquid))
  if (filled > 0) return succeeded({ filled }, took())
  const empty = ctx.bot.inventory.items().find((item) => item.name === 'bucket')
  if (!empty) return failed('NO_MATERIAL', 'Need an empty bucket', took())

  const sources = ctx.bot.findBlocks({
    matching: (block) => block.name === liquid,
    maxDistance: SEARCH_RADIUS,
    count: SEARCH_COUNT,
  })
  const here = ctx.bot.entity.position
  const target = sources.sort((left, right) => left.distanceTo(here) - right.distanceTo(here))[0]
  if (!target) return failed('TARGET_GONE', `No ${liquid} source within ${SEARCH_RADIUS} blocks`, took())
  const block = ctx.bot.blockAt(target)
  if (!block) return failed('TARGET_GONE', `${liquid} source disappeared`, took())

  try {
    await awaitAbortable(
      () => withTimeout(ctx.bot.equip(empty, 'hand'), EQUIP_TIMEOUT_MS, 'equip bucket'),
      ctx.signal,
    )
    await walkNear(ctx, { x: target.x, y: target.y, z: target.z }, 3, `walk to ${liquid}`)
    // A bucket fills through the in-air use packet: the server ray-traces the look onto the source.
    // Using the bucket ON the fluid block does nothing, and placeBlock with a bucket is refused by
    // the server (both proved by sim/checks/bucket-cast-check.ts).
    await awaitAbortable(
      () =>
        withTimeout(
          ctx.bot.lookAt(block.position.offset(0.5, 0.5, 0.5), true),
          LOOK_TIMEOUT_MS,
          'look at source',
        ),
      ctx.signal,
    )
    ctx.bot.activateItem()
    await ctx.clock.sleep(FILL_WAIT_MS)
  } catch (err) {
    if (ctx.signal?.aborted) return failed('CANCELLED', 'fill_bucket cancelled', took())
    return failed('INTERNAL', `Could not use the bucket: ${String(err)}`, took())
  }
  const after = countItems(ctx.bot, filledPattern(liquid))
  if (after === 0) return failed('TARGET_GONE', `Bucket did not fill from ${liquid}`, took())
  return succeeded({ filled: after }, took())
}
