// Choosing where a portal frame goes: a flat, dry, open patch near the builder. Pure over a block probe so
// it can be tested on small fake worlds.
import type { Position } from '../../../runtime/index.js'
import { clearCells, groundCells, hazardBox, type Axis, type PortalSite, type Side } from './layout.js'

/** The name of the block at a position, or null when its chunk is not loaded. */
export type BlockProbe = (position: Position) => string | null

const AIR = /^(air|cave_air|void_air)$/
/** Plants the builder cuts away before placing; they never block a site. */
const CLEARABLE =
  /^(short_grass|grass|tall_grass|fern|large_fern|dead_bush|snow|dandelion|poppy|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|allium|blue_orchid|.*_tulip|lilac|rose_bush|peony|sweet_berry_bush)$/
const HAZARD = /(water|lava|fire|magma|cactus|powder_snow|campfire|portal|bubble_column|kelp|seagrass)/
/** Natural ground the builder can dig with any tool it carries. */
const GROUND =
  /^(grass_block|dirt|coarse_dirt|podzol|rooted_dirt|mycelium|sand|red_sand|gravel|clay|mud|moss_block|stone|andesite|diorite|granite|deepslate|tuff|sandstone|red_sandstone|terracotta|netherrack|blackstone|basalt)$/

const SEARCH_RADIUS_BLOCKS = 12
const GROUND_SCAN_UP = 2
const GROUND_SCAN_DOWN = 3
const AXES: readonly Axis[] = ['x', 'z']
const SIDES: readonly Side[] = [1, -1]

function isOpenBlock(name: string | null): boolean {
  return name !== null && (AIR.test(name) || CLEARABLE.test(name))
}

export function isClearable(name: string | null): boolean {
  return name !== null && CLEARABLE.test(name)
}

function isSolid(name: string | null): boolean {
  return name !== null && !AIR.test(name) && !CLEARABLE.test(name) && !HAZARD.test(name)
}

/** Whether a frame at `site` fits: solid ground, free air, no liquid or fire around. */
export function siteFits(probe: BlockProbe, site: PortalSite): boolean {
  if (!groundCells(site).every((cell) => isSolid(probe(cell)))) return false
  const pit = groundCells(site).slice(0, 4)
  if (!pit.every((cell) => GROUND.test(probe(cell) ?? ''))) return false
  if (!clearCells(site).every((cell) => isOpenBlock(probe(cell)))) return false
  return hazardBox(site).every((cell) => !HAZARD.test(probe(cell) ?? ''))
}

/** The highest ground block near `aroundY` in a column, or null when the column has none. */
function groundLevel(probe: BlockProbe, x: number, z: number, aroundY: number): number | null {
  for (let y = aroundY + GROUND_SCAN_UP; y >= aroundY - GROUND_SCAN_DOWN; y--) {
    const here = probe({ x, y, z })
    const above = probe({ x, y: y + 1, z })
    if (isSolid(here) && isOpenBlock(above)) return y
  }
  return null
}

interface Candidate {
  readonly x: number
  readonly z: number
  readonly distance: number
}

function candidatesAround(center: Position, radius: number): readonly Candidate[] {
  const list: Candidate[] = []
  for (let dx = -radius; dx <= radius; dx++)
    for (let dz = -radius; dz <= radius; dz++)
      list.push({ x: Math.floor(center.x) + dx, z: Math.floor(center.z) + dz, distance: Math.hypot(dx, dz) })
  return list.sort((a, b) => a.distance - b.distance)
}

function orientationAt(
  probe: BlockProbe,
  origin: Position,
  accepts?: (site: PortalSite) => boolean,
): PortalSite | null {
  for (const axis of AXES)
    for (const side of SIDES) {
      const site: PortalSite = { origin, axis, side }
      if (siteFits(probe, site) && (accepts === undefined || accepts(site))) return site
    }
  return null
}

/**
 * The nearest site that fits within `radius` blocks of `center` (the builder's feet), or null. An
 * `accepts` predicate (for example the bucket cast's lava clearance) narrows the choice further.
 */
export function findPortalSite(
  probe: BlockProbe,
  center: Position,
  radius = SEARCH_RADIUS_BLOCKS,
  accepts?: (site: PortalSite) => boolean,
): PortalSite | null {
  const feetY = Math.floor(center.y)
  for (const { x, z } of candidatesAround(center, radius)) {
    const ground = groundLevel(probe, x, z, feetY - 1)
    const site = ground === null ? null : orientationAt(probe, { x, y: ground, z }, accepts)
    if (site) return site
  }
  return null
}
