// Pure plan of a bucket-cast portal: the exact order of digs, lava pours, waterings, scoops, mould
// blocks and breaks that turns a flat spot into a 4 x 5 obsidian frame with nothing but two buckets.
// Proved live in sim/checks/bucket-cast-check.ts: a bucket pours through the in-air use packet, and
// every pour aims at the target cell's floor-plane centre so the use ray lands inside the cell
// from the stances the plan uses. Water must land on a neighbouring rim and flow onto the lava; aiming into the
// lava cell destroys the source. Pure over the site geometry of layout.ts, so unit-tested offline.
import type { Position } from '../../../runtime/index.js'
import { cellAt, interiorCells, type PortalSite } from './layout.js'

/** One step of the cast; `stand` is the feet cell the bot walks to before doing it. */
export type CastAction =
  | { readonly kind: 'dig'; readonly cell: Position; readonly stand: Position }
  | { readonly kind: 'pour'; readonly target: Position; readonly aim: Position; readonly stand: Position }
  | {
      readonly kind: 'solidify'
      readonly target: Position
      readonly aim: Position
      readonly click: Position
      readonly stand: Position
    }
  | { readonly kind: 'scoop'; readonly near: Position; readonly stand: Position }
  | { readonly kind: 'place'; readonly cell: Position; readonly stand: Position }
  | { readonly kind: 'pillar'; readonly stand: Position }
  | { readonly kind: 'break'; readonly cell: Position }

const TRENCH = [1, 2] as const
const COLUMNS = [0, 3] as const
/** How far in front of the frame plane the bot works from (the site's verified walkway). */
const FRONT = 1
/** Where the point the bot aims at sits, as an offset inside a block. */
const AIM_TOP = 1

/**
 * The point a pour is aimed at: the centre of the target cell's floor plane (the top face of the
 * block under the cell). The use ray then terminates on that face inside the cell's footprint, so
 * the fluid lands in the cell from any stance where the floor is below the eyes - verified live in
 * sim/checks/bucket-cast-check.ts.
 */
export function pourAimOf(cell: Position): Position {
  return { x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 }
}

/** The point a watering click is aimed at: the top face of the rim block the water lands on. */
export function clickAimOf(cell: Position): Position {
  return { x: cell.x + 0.5, y: cell.y + AIM_TOP, z: cell.z + 0.5 }
}

/** The mould blocks the cast places and breaks again: the watering rims and the top-row floors. */
export function mouldCells(site: PortalSite): readonly Position[] {
  return [cellAt(site, 1, 1), cellAt(site, 2, 1), cellAt(site, 1, 3), cellAt(site, 2, 3)]
}

/**
 * The high stance over the left column: the bot pillars two blocks up here (feet three above the
 * origin), pours (0,3) and the top-left cell, then digs its own pillar down.
 */
export function standTop(site: PortalSite): Position {
  return cellAt(site, 1, 3, FRONT * site.side)
}

/** The high stance over the right column, mirroring standTop. */
export function standRightTop(site: PortalSite): Position {
  return cellAt(site, 2, 3, FRONT * site.side)
}

/** The ground cell the right pillar is built from (feet.right's walkway cell). */
export function standRightBase(site: PortalSite): Position {
  return cellAt(site, 2, 1, FRONT * site.side)
}

/** The feet cell the bot returns to for lighting: the ground in front of the right column. */
export function groundStand(site: PortalSite): Position {
  return cellAt(site, 2, 1, 1 * site.side)
}

/** The cells that must be air before the frame is lit: the 2 x 3 opening. */
export const openingCells = interiorCells

/**
 * True when no lava is within `clearance` blocks (horizontal) of the frame plane: the solidifying
 * water spreads a few blocks before it is scooped back, and water reaching a lava pool turns the
 * pool into obsidian (observed live in the first scenario runs).
 */
export function clearOfLava(site: PortalSite, lava: readonly Position[], clearance: number): boolean {
  return lava.every((point) => Math.hypot(point.x - site.origin.x, point.z - site.origin.z) >= clearance)
}

/** The frame column next to `i`: inner (1 or 2) waters a column, outer (0 or 3) waters the top row. */
function innerOf(i: number): number {
  return i === 0 ? 1 : 2
}

function frontFeet(site: PortalSite, i: number, j: number): Position {
  return cellAt(site, i, j, FRONT * site.side)
}

/** The action list being built, with the feet cells and the site it is built from. */
interface CastPlan {
  readonly site: PortalSite
  readonly feet: { readonly left: Position; readonly right: Position; readonly high: Position }
  readonly actions: CastAction[]
}

function pushDig(plan: CastPlan, i: number): void {
  plan.actions.push({
    kind: 'dig',
    cell: cellAt(plan.site, i, 0),
    stand: plan.feet[i <= 1 ? 'left' : 'right'],
  })
}

function pushPour(plan: CastPlan, target: Position, stand: Position): void {
  plan.actions.push({ kind: 'pour', target, aim: pourAimOf(target), stand })
}

function pushWater(plan: CastPlan, target: Position, click: Position, stand: Position): void {
  plan.actions.push({ kind: 'solidify', target, aim: clickAimOf(click), click, stand })
}

function pushScoop(plan: CastPlan, near: Position, stand: Position): void {
  plan.actions.push({ kind: 'scoop', near, stand })
}

function pushPlace(plan: CastPlan, cell: Position, stand: Position): void {
  plan.actions.push({ kind: 'place', cell, stand })
}

/** The trench: two cells dug into the ground, poured and watered from the rim beside them. */
function pushTrench(plan: CastPlan): void {
  const { site, feet } = plan
  const standOf = (i: number) => (i <= 1 ? feet.left : feet.right)
  for (const i of TRENCH) {
    pushDig(plan, i)
    pushPour(plan, cellAt(site, i, 0), standOf(i))
    pushWater(plan, cellAt(site, i, 0), cellAt(site, i - 1, 0), standOf(i))
    pushScoop(plan, cellAt(site, i - 1, 1), standOf(i))
  }
}

/** One column level: pour both column cells and water each from the inner mould column. */
function pushColumnLevel(plan: CastPlan, level: number): void {
  const { site, feet } = plan
  const standOf = (i: number) => (i <= 1 ? feet.left : feet.right)
  for (const i of COLUMNS) {
    pushPour(plan, cellAt(site, i, level), standOf(i))
    pushWater(plan, cellAt(site, i, level), cellAt(site, innerOf(i), level - 1), standOf(i))
    pushScoop(plan, cellAt(site, innerOf(i), level), standOf(i))
  }
}

/** The mould base: the inner watering rims for the second column level, placed from the ground. */
function pushMouldBase(plan: CastPlan): void {
  const { site, feet } = plan
  pushPlace(plan, cellAt(site, 1, 1), feet.left)
  pushPlace(plan, cellAt(site, 2, 1), feet.right)
}

/** The mould floors: carry the top row while it is poured and give the high pours their footing. */
function pushMouldFloors(plan: CastPlan): void {
  const { site, feet } = plan
  pushPlace(plan, cellAt(site, 1, 3), feet.left)
  pushPlace(plan, cellAt(site, 2, 3), feet.right)
}

/** The left pillar phase: pour and water (0,3), then the top-left cell. */
function pushLeftHigh(plan: CastPlan): void {
  const { site, feet } = plan
  plan.actions.push({ kind: 'pillar', stand: frontFeet(site, 1, 1) })
  pushPour(plan, cellAt(site, 0, 3), feet.high)
  pushWater(plan, cellAt(site, 0, 3), cellAt(site, 1, 3), feet.high)
  pushScoop(plan, cellAt(site, 1, 4), feet.high)
  pushPour(plan, cellAt(site, 1, 4), feet.high)
  pushWater(plan, cellAt(site, 1, 4), cellAt(site, 0, 3), feet.high)
  pushScoop(plan, cellAt(site, 0, 4), feet.high)
}

/** The right pillar phase: pour and water (3,3), then the top-right cell. */
function pushRightHigh(plan: CastPlan): void {
  const { site, feet } = plan
  plan.actions.push({ kind: 'pillar', stand: frontFeet(site, 2, 1) })
  pushPour(plan, cellAt(site, 3, 3), feet.high)
  pushWater(plan, cellAt(site, 3, 3), cellAt(site, 2, 3), feet.high)
  pushScoop(plan, cellAt(site, 2, 4), feet.high)
  pushPour(plan, cellAt(site, 2, 4), feet.high)
  pushWater(plan, cellAt(site, 2, 4), cellAt(site, 3, 3), feet.high)
  pushScoop(plan, cellAt(site, 3, 4), feet.high)
}

/** The whole cast as one action list: per frame cell pour and water, mould blocks in between. */
export function castActions(site: PortalSite): readonly CastAction[] {
  const plan: CastPlan = {
    site,
    feet: {
      left: frontFeet(site, 1, 1),
      right: frontFeet(site, 2, 1),
      high: standTop(site),
    },
    actions: [],
  }
  pushTrench(plan)
  pushColumnLevel(plan, 1)
  pushMouldBase(plan)
  pushColumnLevel(plan, 2)
  pushMouldFloors(plan)
  pushLeftHigh(plan)
  pushRightHigh(plan)
  // Descend: dig both pillars under the bot, then the mould, then light from the ground.
  plan.actions.push({ kind: 'break', cell: cellAt(site, 2, 2, FRONT * site.side) })
  plan.actions.push({ kind: 'break', cell: cellAt(site, 2, 1, FRONT * site.side) })
  for (const cell of mouldCells(site)) plan.actions.push({ kind: 'break', cell })
  return plan.actions
}
