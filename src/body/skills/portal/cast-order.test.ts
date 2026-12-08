import { describe, expect, it } from 'vitest'
import {
  castActions,
  clickAimOf,
  mouldCells,
  openingCells,
  pourAimOf,
  standTop,
  type CastAction,
} from './cast-order.js'
import { cellAt, frameCells, pitCells, samePosition, type PortalSite } from './layout.js'

const SITES: readonly PortalSite[] = [
  { origin: { x: 10, y: 64, z: 20 }, axis: 'x', side: 1 },
  { origin: { x: 10, y: 64, z: 20 }, axis: 'x', side: -1 },
  { origin: { x: -3, y: 70, z: 5 }, axis: 'z', side: 1 },
  { origin: { x: -3, y: 70, z: 5 }, axis: 'z', side: -1 },
]

const key = (p: { readonly x: number; readonly y: number; readonly z: number }) => `${p.x},${p.y},${p.z}`
const ofKind = <K extends CastAction['kind']>(actions: readonly CastAction[], kind: K) =>
  actions.filter((a): a is Extract<CastAction, { kind: K }> => a.kind === kind)

describe.each(SITES)('bucket cast plan %j', (site) => {
  it('pours and waters each of the ten frame cells exactly once', () => {
    const actions = castActions(site)
    const targets = ofKind(actions, 'pour').map((a) => a.target)
    expect(targets).toHaveLength(frameCells(site).length)
    expect(new Set(targets.map(key))).toHaveLength(frameCells(site).length)
    for (const frame of frameCells(site)) {
      expect(targets.some((t) => samePosition(t, frame))).toBe(true)
    }
    expect(ofKind(actions, 'solidify')).toHaveLength(10)
    expect(ofKind(actions, 'scoop')).toHaveLength(10)
  })

  it('digs exactly the two trench cells', () => {
    const cells = ofKind(castActions(site), 'dig').map((a) => key(a.cell))
    expect(cells.sort()).toEqual(pitCells(site).map(key).sort())
  })

  it('works from the walkway right in front of the plane, never inside the frame', () => {
    for (const action of castActions(site)) {
      if (action.kind === 'break') continue
      const stand = 'stand' in action ? action.stand : null
      expect(stand, `${action.kind} needs a stand`).not.toBeNull()
      if (!stand) continue
      expect(stand.y).toBeGreaterThanOrEqual(site.origin.y + 1)
      const depth = site.axis === 'x' ? stand.z - site.origin.z : stand.x - site.origin.x
      expect(Math.abs(depth)).toBe(1)
    }
  })

  it('keeps every pour floor and watering rim solid by the time it is used', () => {
    const solid = new Set<string>()
    for (let i = 0; i < 4; i++) {
      solid.add(key(cellAt(site, i, 0)))
      solid.add(key(cellAt(site, i, -1)))
    }
    for (const i of [1, 2]) {
      for (const distance of [1, 2]) solid.add(key(cellAt(site, i, 0, distance * site.side)))
    }
    for (const action of castActions(site)) {
      const stand = 'stand' in action ? action.stand : null
      expect(stand === null || !solid.has(key(stand)), `stand free for ${action.kind}`).toBe(true)
      if (action.kind === 'dig' || action.kind === 'break') {
        solid.delete(key(action.cell))
      } else if (action.kind === 'place') {
        expect(solid.has(key(action.cell)), `mould ${key(action.cell)} free`).toBe(false)
        solid.add(key(action.cell))
      } else if (action.kind === 'pour') {
        const below = { ...action.target, y: action.target.y - 1 }
        expect(solid.has(key(below)), `pour floor ${key(below)}`).toBe(true)
        expect(solid.has(key(action.target)), `pour target ${key(action.target)} free`).toBe(false)
        solid.add(key(action.target))
      } else if (action.kind === 'solidify') {
        expect(solid.has(key(action.click)), `watering rim ${key(action.click)}`).toBe(true)
        solid.add(key(action.target))
      }
    }
  })

  it('scoops each watering right after it, at the cell above the rim', () => {
    const actions = castActions(site)
    for (let index = 0; index < actions.length; index++) {
      const action = actions[index]
      if (!action || action.kind !== 'solidify') continue
      const next = actions[index + 1]
      expect(next !== undefined && next.kind === 'scoop', `scoop follows solidify ${index}`).toBe(true)
      if (!next || next.kind !== 'scoop') continue
      expect(key(next.near)).toBe(key({ ...action.click, y: action.click.y + 1 }))
    }
  })

  it('breaks the mould and its own pillar at the end and never pours afterwards', () => {
    const actions = castActions(site)
    const breaks = ofKind(actions, 'break').map((a) => a.cell)
    const expected = [
      ...mouldCells(site),
      cellAt(site, 2, 2, 1 * site.side),
      cellAt(site, 2, 1, 1 * site.side),
    ]
    expect(breaks.map(key).sort()).toEqual(expected.map(key).sort())
    const firstBreak = actions.findIndex((a) => a.kind === 'break')
    expect(actions.slice(firstBreak).some((a) => a.kind === 'pour')).toBe(false)
  })

  it('pillars twice, once before each column-top pour', () => {
    const actions = castActions(site)
    const pillars = ofKind(actions, 'pillar')
    expect(pillars).toHaveLength(2)
    const pour03 = actions.find(
      (a) => a.kind === 'pour' && 'target' in a && samePosition(a.target, cellAt(site, 0, 3)),
    )
    const pour33 = actions.find(
      (a) => a.kind === 'pour' && 'target' in a && samePosition(a.target, cellAt(site, 3, 3)),
    )
    expect(pour03 && actions.indexOf(pour03)).toBeGreaterThan(actions.indexOf(pillars[0] as CastAction))
    expect(pour33 && actions.indexOf(pour33)).toBeGreaterThan(actions.indexOf(pillars[1] as CastAction))
  })

  it('aims every pour at the floor-plane centre of the target cell', () => {
    expect(pourAimOf(cellAt(site, 1, 2))).toEqual({
      x: cellAt(site, 1, 2).x + 0.5,
      y: cellAt(site, 1, 2).y,
      z: cellAt(site, 1, 2).z + 0.5,
    })
    expect(clickAimOf(cellAt(site, 1, 1))).toEqual({
      x: cellAt(site, 1, 1).x + 0.5,
      y: cellAt(site, 1, 1).y + 1,
      z: cellAt(site, 1, 1).z + 0.5,
    })
    for (const action of ofKind(castActions(site), 'pour')) {
      expect(action.aim.y).toBe(action.target.y)
      expect(action.aim.x - action.target.x).toBeCloseTo(0.5, 10)
      expect(action.aim.z - action.target.z).toBeCloseTo(0.5, 10)
    }
  })

  it('sits the mould inside the opening and the stands outside the frame', () => {
    const frame = frameCells(site).map(key)
    for (const mould of mouldCells(site)) {
      expect(frame).not.toContain(key(mould))
      expect(openingCells(site).some((c) => samePosition(c, mould))).toBe(true)
    }
    expect(openingCells(site)).toHaveLength(6)
    expect(openingCells(site).some((c) => frameCells(site).some((f) => samePosition(c, f)))).toBe(false)
    expect(frame).not.toContain(key(standTop(site)))
  })
})
