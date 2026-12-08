// S9b spike: proves on a real vanilla server how Mineflayer buckets place and scoop fluids
// (lava pour, water onto and above a lava source, scooping back), which bucket-cast portal
// casting is built on. Starts its own server on private ports from the local world template.
// Usage: npx tsx sim/checks/bucket-cast-check.ts   (needs server/server.jar and world-backup/)
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Vec3 } from 'vec3'
import { errorMessage, systemClock, withTimeout } from '../../src/runtime/index.js'
import { loadConfig, readProcessEnv } from '../../src/config/index.js'
import { connectRcon, type RconClient } from '../../src/gm/index.js'
import { createRunLog } from '../../src/telemetry/index.js'
import { createBotBody } from '../../src/body/index.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const GAME_PORT = 25585
const RCON_PORT = 25586
const RUN_FOLDER = path.join(ROOT, 'runs', 'checks', 'bucket-cast')
const HEAP = '-Xmx2G'
const READY_LINE = /Done \(/
const POLL_MS = 200
const SERVER_START_TIMEOUT_MS = 150_000
const BLOCK_SYNC_MS = 10_000
const SETTLE_MS = 1_000
const LOOK_SETTLE_MS = 150
const TOP_Y = 200
const CX = -620
const CZ = -620
const PROBE_TIMEOUT_MS = 8_000
const UP = new Vec3(0, 1, 0)

type CheckBot = ReturnType<typeof createBotBody>['bot']
type Probe = { readonly name: string; readonly ok: boolean; readonly facts: Record<string, unknown> }
type WalkFn = (pos: Vec3) => Promise<boolean>

const sleep = (ms: number) => systemClock.sleep(ms)
const hole = (x: number, z: number): Vec3 => new Vec3(x, TOP_Y, z)
const blockName = (bot: CheckBot, spot: Vec3): string => bot.blockAt(spot)?.name ?? 'unloaded'
const holds = (bot: CheckBot, name: string): string => (bot.heldItem?.name === name ? 'held' : 'not-held')

/** Copies the clean world template and writes eula and server properties with the check's ports. */
async function prepareFolder(rconPassword: string): Promise<void> {
  await fsp.rm(RUN_FOLDER, { recursive: true, force: true })
  await fsp.cp(path.join(ROOT, 'world-backup'), path.join(RUN_FOLDER, 'world'), { recursive: true })
  await fsp.writeFile(path.join(RUN_FOLDER, 'eula.txt'), 'eula=true\n')
  const template = await fsp.readFile(path.join(ROOT, 'server', 'server.properties'), 'utf8')
  const overrides: Record<string, string> = {
    'server-port': String(GAME_PORT),
    'enable-rcon': 'true',
    'rcon.port': String(RCON_PORT),
    'rcon.password': rconPassword,
    difficulty: 'normal',
    'spawn-protection': '0',
    'view-distance': '6',
    'simulation-distance': '6',
    'level-name': 'world',
  }
  const lines = template
    .split(/\r?\n/)
    .filter((line) => !Object.keys(overrides).some((key) => line.startsWith(`${key}=`)))
  await fsp.writeFile(
    path.join(RUN_FOLDER, 'server.properties'),
    [...lines, ...Object.entries(overrides).map(([key, value]) => `${key}=${value}`)].join('\n'),
  )
}

/** Starts the vanilla jar, waits for the ready line and connects RCON. */
async function startServer(rconPassword: string): Promise<{ rcon: RconClient; stop: () => Promise<void> }> {
  const logFile = path.join(RUN_FOLDER, 'server.log')
  const logFd = fs.openSync(logFile, 'a')
  const child: ChildProcess = spawn(
    'java',
    [HEAP, '-jar', path.join(ROOT, 'server', 'server.jar'), 'nogui'],
    { cwd: RUN_FOLDER, stdio: ['pipe', logFd, logFd] },
  )
  fs.closeSync(logFd)
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => {
      resolve()
    })
  })
  const readLog = () => fsp.readFile(logFile, 'utf8').catch(() => '')
  const deadline = systemClock.now() + SERVER_START_TIMEOUT_MS
  let ready = false
  while (systemClock.now() < deadline && !ready) {
    const log = await readLog()
    if (/Failed to bind|Address already in use/i.test(log)) throw new Error('server port already in use')
    if (READY_LINE.test(log)) ready = true
    else if (child.exitCode !== null) throw new Error(`server exited early (see ${logFile})`)
    else await sleep(POLL_MS)
  }
  if (!ready) {
    child.kill('SIGKILL')
    throw new Error('server did not become ready in time')
  }
  const rcon = await withTimeout(
    connectRcon({ host: '127.0.0.1', port: RCON_PORT, password: rconPassword }),
    20_000,
    'RCON connect',
  )
  return {
    rcon,
    stop: async () => {
      await rcon.send('stop').catch(() => undefined)
      await Promise.race([exited, sleep(10_000)])
      if (child.exitCode === null) child.kill('SIGKILL')
      await rcon.end().catch(() => undefined)
    },
  }
}

/** Builds a two-layer sky platform, stands the bot on it and gives it fire resistance as a guard. */
async function setUpArea(rcon: RconClient, bot: CheckBot): Promise<void> {
  await rcon.send(`fill ${CX - 6} ${TOP_Y - 1} ${CZ - 6} ${CX + 6} ${TOP_Y} ${CZ + 6} stone`)
  await rcon.send(`fill ${CX - 6} ${TOP_Y + 1} ${CZ - 6} ${CX + 6} ${TOP_Y + 8} ${CZ + 6} air`)
  await rcon.send('clear Caster')
  await rcon.send(`tp Caster ${CX} ${TOP_Y + 1} ${CZ}`)
  await rcon.send('effect give Caster minecraft:fire_resistance 600 0 true')
  await waitUntilSeen(bot, new Vec3(CX, TOP_Y, CZ), 'stone')
}

/** Waits until the bot's world view shows the named block, or gives up after BLOCK_SYNC_MS. */
async function waitUntilSeen(bot: CheckBot, spot: Vec3, name: string): Promise<void> {
  for (let waited = 0; waited <= BLOCK_SYNC_MS; waited += POLL_MS) {
    if (blockName(bot, spot) === name) return
    await sleep(POLL_MS)
  }
  throw new Error(`the bot never saw ${name} at ${spot.toString()}`)
}

/** Carves the holes, gives the items and reports whether the bot sees every hole as air. */
async function prepare(
  rcon: RconClient,
  bot: CheckBot,
  holes: readonly Vec3[],
  items: readonly string[],
): Promise<boolean> {
  await rcon.send('clear Caster')
  await rcon.send(`fill ${CX - 6} ${TOP_Y + 1} ${CZ - 6} ${CX + 6} ${TOP_Y + 8} ${CZ + 6} air`)
  for (const spot of holes) await rcon.send(`setblock ${spot.x} ${spot.y} ${spot.z} air`)
  for (const name of items) await rcon.send(`give Caster minecraft:${name} 1`)
  await sleep(400)
  return holes.every((spot) => blockName(bot, spot) === 'air')
}

/** Puts the named item in the hand; false when the bot does not carry it. */
async function hold(bot: CheckBot, name: string): Promise<boolean> {
  const found = bot.inventory.items().find((candidate) => candidate.name === name)
  if (!found) return false
  await withTimeout(bot.equip(found, 'hand'), 5_000, `equip ${name}`)
  await sleep(200)
  return bot.heldItem?.name === name
}

/** Places the held item against the face of the reference block; returns the error text or null. */
async function placeAgainst(bot: CheckBot, ref: Vec3, face: Vec3): Promise<string | null> {
  const block = bot.blockAt(ref)
  if (!block) return 'reference block not loaded'
  try {
    await withTimeout(bot.placeBlock(block, face), PROBE_TIMEOUT_MS, 'bucket place')
    return null
  } catch (err) {
    return errorMessage(err)
  }
}

/** Turns the head towards a point and lets the look settle before a use packet goes out. */
async function aimAt(bot: CheckBot, point: Vec3): Promise<void> {
  await withTimeout(bot.lookAt(point, true), 3_000, 'aim at bucket target')
  await sleep(LOOK_SETTLE_MS)
}

/** Uses the held item (the in-air use packet; the server ray-traces the look). */
async function useHeldItem(bot: CheckBot, point: Vec3): Promise<void> {
  await aimAt(bot, point)
  bot.activateItem()
  await sleep(SETTLE_MS)
}

/** Lists every cell of `names` within `radius` of `centre`, as `name@dx,dy,dz`. */
function scanFor(bot: CheckBot, names: readonly string[], centre: Vec3, radius: number): string[] {
  const found: string[] = []
  for (const [dx, dy, dz] of scanOffsets(radius)) {
    const name = blockName(bot, centre.offset(dx, dy, dz))
    if (names.includes(name)) found.push(`${name}@${dx},${dy},${dz}`)
  }
  return found
}

/** The offsets of the scan box: dx and dz over the radius, dy over the three cell levels. */
function scanOffsets(radius: number): readonly [number, number, number][] {
  const offsets: [number, number, number][] = []
  for (let dx = -radius; dx <= radius; dx++)
    for (let dy = -1; dy <= 1; dy++) for (let dz = -radius; dz <= radius; dz++) offsets.push([dx, dy, dz])
  return offsets
}

/** Pours a lava source into `spot` with the use packet and reports the cell and the held bucket. */
async function pourLavaByUse(
  bot: CheckBot,
  spot: Vec3,
  aim: Vec3 = spot.offset(0.5, 0.5, 0.5),
): Promise<{ cell: string; bucket: string }> {
  await hold(bot, 'lava_bucket')
  await useHeldItem(bot, aim)
  return { cell: blockName(bot, spot), bucket: holds(bot, 'bucket') }
}

/** P1: a lava bucket used while looking into a hole leaves a lava source and an empty bucket. */
async function probeLavaPourUse(rcon: RconClient, bot: CheckBot): Promise<Probe> {
  const spot = hole(CX - 2, CZ)
  const clean = await prepare(rcon, bot, [spot], ['lava_bucket'])
  const pour = await pourLavaByUse(bot, spot)
  return {
    name: 'lava-pour-useitem',
    ok: clean && pour.cell === 'lava' && pour.bucket === 'held',
    facts: { clean, ...pour },
  }
}

/** P2: documents the negative: placeBlock with a bucket is refused by the server. */
async function probeLavaPourPlaceBlock(rcon: RconClient, bot: CheckBot): Promise<Probe> {
  const spot = hole(CX + 2, CZ)
  const clean = await prepare(rcon, bot, [spot], ['lava_bucket'])
  await hold(bot, 'lava_bucket')
  const error = await placeAgainst(bot, spot.offset(0, -1, 0), UP)
  await sleep(SETTLE_MS)
  return {
    name: 'lava-pour-placeblock',
    ok: clean && error !== null && blockName(bot, spot) !== 'lava',
    facts: { clean, error: error ?? 'no error', cell: blockName(bot, spot), bucket: holds(bot, 'bucket') },
  }
}

/** P3: water placed in a hole, then scooped with an empty bucket aimed at it. */
async function probeScoopWater(rcon: RconClient, bot: CheckBot): Promise<Probe> {
  const spot = hole(CX, CZ - 2)
  const clean = await prepare(rcon, bot, [spot], ['water_bucket', 'bucket'])
  await hold(bot, 'water_bucket')
  await useHeldItem(bot, spot.offset(0.5, 0.5, 0.5))
  const placedCell = blockName(bot, spot)
  await hold(bot, 'bucket')
  await useHeldItem(bot, spot.offset(0.5, 0.5, 0.5))
  return {
    name: 'scoop-water-useitem',
    ok:
      clean &&
      placedCell === 'water' &&
      blockName(bot, spot) === 'air' &&
      holds(bot, 'water_bucket') === 'held',
    facts: {
      clean,
      placedCell,
      cellAfterScoop: blockName(bot, spot),
      bucket: holds(bot, 'water_bucket'),
      spills: scanFor(bot, ['water'], spot, 4),
    },
  }
}

/** P4: a lava source poured and scooped again with an empty bucket aimed at it. */
async function probeScoopLava(rcon: RconClient, bot: CheckBot): Promise<Probe> {
  const spot = hole(CX, CZ + 2)
  const clean = await prepare(rcon, bot, [spot], ['lava_bucket', 'bucket'])
  await pourLavaByUse(bot, spot)
  await hold(bot, 'bucket')
  await useHeldItem(bot, spot.offset(0.5, 0.5, 0.5))
  return {
    name: 'scoop-lava-useitem',
    ok: clean && blockName(bot, spot) === 'air' && holds(bot, 'lava_bucket') === 'held',
    facts: {
      clean,
      cellAfterScoop: blockName(bot, spot),
      bucket: holds(bot, 'lava_bucket'),
      spills: scanFor(bot, ['lava'], spot, 4),
    },
  }
}

/** P5: a water bucket used while aiming straight at the lava cell: what does the cell become? */
async function probeWaterOntoLava(rcon: RconClient, bot: CheckBot): Promise<Probe> {
  const spot = hole(CX - 2, CZ - 2)
  const clean = await prepare(rcon, bot, [spot], ['lava_bucket', 'water_bucket'])
  await pourLavaByUse(bot, spot)
  await hold(bot, 'water_bucket')
  await useHeldItem(bot, spot.offset(0.5, 0.5, 0.5))
  const cell = blockName(bot, spot)
  return {
    name: 'water-onto-lava-useitem',
    // Documented negative: aiming INTO the lava cell replaces the source with water (the lava is
    // lost); the cast must water from a neighbouring rim instead, which P6 proves.
    ok: clean && cell === 'water',
    facts: {
      clean,
      cell,
      aboveCell: blockName(bot, spot.offset(0, 1, 0)),
      bucket: holds(bot, 'bucket'),
      spills: scanFor(bot, ['water', 'lava'], spot, 4),
    },
  }
}

/** P6: a water bucket aimed at the rim next to the hole: does water pour on top and convert? */
async function probeWaterAboveLava(rcon: RconClient, bot: CheckBot): Promise<Probe> {
  const spot = hole(CX + 2, CZ - 2)
  const rim = spot.offset(0, 0, -1)
  const clean = await prepare(rcon, bot, [spot], ['lava_bucket', 'water_bucket', 'bucket'])
  await pourLavaByUse(bot, spot)
  await hold(bot, 'water_bucket')
  await useHeldItem(bot, rim.offset(0.5, 1, 0.5))
  const cell = blockName(bot, spot)
  const facts = {
    clean,
    cell,
    aboveCell: blockName(bot, spot.offset(0, 1, 0)),
    rimUpCell: blockName(bot, rim.offset(0, 1, 0)),
    bucket: holds(bot, 'bucket'),
    spills: scanFor(bot, ['water', 'lava'], spot, 4),
  }
  if (cell !== 'obsidian') return { name: 'water-above-lava-useitem', ok: false, facts }
  await hold(bot, 'bucket')
  const leftInRim = blockName(bot, rim.offset(0, 1, 0))
  const leftAbove = blockName(bot, spot.offset(0, 1, 0))
  if (leftInRim === 'water') await useHeldItem(bot, rim.offset(0.5, 1.5, 0.5))
  else if (leftAbove === 'water') await useHeldItem(bot, spot.offset(0.5, 1.5, 0.5))
  await sleep(SETTLE_MS)
  return {
    name: 'water-above-lava-useitem',
    ok: clean,
    facts: {
      ...facts,
      afterScoopRim: blockName(bot, rim.offset(0, 1, 0)),
      afterScoopAbove: blockName(bot, spot.offset(0, 1, 0)),
      bucket: holds(bot, 'water_bucket'),
    },
  }
}

/** P7: water aimed at one of two adjacent lava sources: can one pour convert both? */
async function probeOneWaterTwoSources(rcon: RconClient, bot: CheckBot): Promise<Probe> {
  const first = hole(CX - 2, CZ + 2)
  const second = hole(CX - 1, CZ + 2)
  const clean = await prepare(rcon, bot, [first, second], ['lava_bucket', 'lava_bucket', 'water_bucket'])
  await pourLavaByUse(bot, first)
  await pourLavaByUse(bot, second)
  await hold(bot, 'water_bucket')
  await useHeldItem(bot, first.offset(0.5, 0.5, 0.5))
  await sleep(SETTLE_MS)
  const facts = {
    clean,
    firstCell: blockName(bot, first),
    secondCell: blockName(bot, second),
    aboveFirst: blockName(bot, first.offset(0, 1, 0)),
    bucket: holds(bot, 'bucket'),
    spills: scanFor(bot, ['water', 'lava'], first, 4),
  }
  return {
    name: 'one-water-two-sources',
    // Documented negative and positive in one: the aimed-at cell is destroyed (water replaces the
    // source), while the adjacent source the water flows onto converts to obsidian - the cast uses
    // the second half.
    ok: clean && facts.firstCell === 'water' && facts.secondCell === 'obsidian',
    facts,
  }
}

/** P8: the fill idiom under test: an empty bucket used on the fluid block itself fills the bucket. */
async function probeActivateBlockFill(rcon: RconClient, bot: CheckBot): Promise<Probe> {
  const spot = hole(CX + 1, CZ - 2)
  const clean = await prepare(rcon, bot, [spot], ['lava_bucket', 'bucket'])
  await pourLavaByUse(bot, spot)
  const pourCell = blockName(bot, spot)
  await hold(bot, 'bucket')
  const block = bot.blockAt(spot)
  let activateError: string | null = block ? null : 'fluid block not loaded'
  if (block) {
    try {
      await bot.activateBlock(block)
    } catch (err) {
      activateError = errorMessage(err)
    }
  }
  await sleep(SETTLE_MS)
  return {
    name: 'fill-activate-block',
    // Documented negative: using the bucket ON the fluid block does nothing; the fill walks and
    // scoops through the in-air use packet instead.
    ok: clean && pourCell === 'lava' && activateError === null && blockName(bot, spot) === 'lava',
    facts: {
      clean,
      pourCell,
      activateError,
      cellAfter: blockName(bot, spot),
      bucket: holds(bot, 'lava_bucket'),
    },
  }
}

/** The aim variants the pour sweep compares, as offsets inside the target cell. */
const AIM_VARIANTS: readonly [string, Vec3][] = Object.freeze([
  ['centre', new Vec3(0.5, 0.5, 0.5)],
  ['low', new Vec3(0.5, 0.15, 0.5)],
  ['high', new Vec3(0.5, 0.85, 0.5)],
])

/** The kinds of pour the sweep covers: target cell below, at, or above the bot's feet level. */
type SweepKind = 'ground' | 'feet-level' | 'elevated'

/** The check's bot and its RCON line, passed around the sweep together. */
interface SweepKit {
  readonly rcon: RconClient
  readonly bot: CheckBot
}

/** One pour attempt of the sweep: a fresh cell, the bot standing one south of it, one aim variant. */
async function sweepPour(
  kit: SweepKit,
  kind: SweepKind,
  spot: Vec3,
  variant: readonly [string, Vec3],
): Promise<Probe> {
  const [name, offset] = variant
  const { rcon, bot } = kit
  const clean = await prepare(rcon, bot, kind === 'ground' ? [spot] : [], [])
  if (kind === 'elevated') await rcon.send(`setblock ${spot.x} ${spot.y} ${spot.z} stone`)
  await rcon.send('give Caster minecraft:lava_bucket 1')
  const feetY = kind === 'elevated' ? spot.y + 1 : spot.y
  await rcon.send(`tp Caster ${spot.x} ${feetY} ${spot.z + 1}`)
  await sleep(SETTLE_MS)
  const target = kind === 'elevated' ? spot.offset(0, 1, 0) : spot
  const pour = await pourLavaByUse(bot, target, target.plus(offset))
  return {
    name: `sweep-${kind}-${name}`,
    ok: clean && pour.cell === 'lava' && pour.bucket === 'held',
    facts: { clean, ...pour, nearBot: scanFor(bot, ['lava'], target, 3) },
  }
}

/** Runs one sweep over the aim variants for one pour kind, one fresh cell per variant. */
async function pourSweep(kit: SweepKit, kind: SweepKind, cells: readonly Vec3[]): Promise<Probe[]> {
  const results: Probe[] = []
  for (const [index, variant] of AIM_VARIANTS.entries()) {
    const cell = cells[index]
    if (!cell) continue
    results.push(await sweepPour(kit, kind, cell, variant))
  }
  return results
}

/**
 * P9: runs the cast's own pour - walk to the stand beside the hole, equip, aim at the floor-plane
 * centre, use - exactly as cast_portal_bucket does on a site.
 */
async function probeSkillPourLive(rcon: RconClient, bot: CheckBot, walk: WalkFn): Promise<Probe> {
  const spot = hole(CX + 1, CZ - 2)
  const clean = await prepare(rcon, bot, [spot], ['lava_bucket'])
  await rcon.send(`tp Caster ${CX} ${TOP_Y + 1} ${CZ}`)
  await sleep(SETTLE_MS)
  const stand = spot.offset(0, 1, 1)
  const walked = await walk(stand)
  await hold(bot, 'lava_bucket')
  await useHeldItem(bot, spot.offset(0.5, 0, 0.5))
  return {
    name: 'skill-pour-live',
    ok: clean && walked && blockName(bot, spot) === 'lava',
    facts: {
      clean,
      walked,
      cell: blockName(bot, spot),
      bot: bot.entity.position.floored().toString(),
      nearby: scanFor(bot, ['lava'], spot, 3),
    },
  }
}

/**
 * P10: the cast pour on natural grass away from the platform: walks to the stand beside a carved
 * hole, reads the applied rotation back from the server, pours, reports where the lava landed.
 */
async function probeSkillPourNatural(rcon: RconClient, bot: CheckBot, walk: WalkFn): Promise<Probe> {
  const home = { x: CX - 20, z: CZ + 4 }
  await rcon.send(`tp Caster ${home.x} 75 ${home.z}`)
  await sleep(SETTLE_MS)
  const feet = bot.entity.position.floored()
  const target = feet.offset(1, -1, 0)
  const stand = feet.offset(1, 0, 0)
  await rcon.send(`setblock ${target.x} ${target.y} ${target.z} air`)
  await rcon.send('give Caster minecraft:lava_bucket 1')
  await sleep(SETTLE_MS)
  const aim = new Vec3(target.x + 0.5, target.y, target.z + 0.5)
  const walked = await walk(stand)
  const found = bot.inventory.items().find((item) => item.name === 'lava_bucket')
  if (found) await withTimeout(bot.equip(found, 'hand'), 5_000, 'equip lava bucket')
  await withTimeout(bot.lookAt(aim, true), 3_000, 'aim at natural pour')
  await sleep(LOOK_SETTLE_MS)
  const rotation = await rcon.send(`data get entity Caster Rotation`)
  bot.activateItem()
  await sleep(SETTLE_MS)
  return {
    name: 'skill-pour-natural',
    ok: walked && blockName(bot, target) === 'lava',
    facts: {
      walked,
      feet: feet.toString(),
      target: blockName(bot, target),
      held: holds(bot, 'bucket'),
      rotation: rotation.slice(0, 80),
      nearby: scanFor(bot, ['lava'], new Vec3(target.x, target.y, target.z), 3),
    },
  }
}

/**
 * P11: the fill cycle twice in a row from a fixture pool (a 3x3 lava patch flush with the ground,
 * like the scenario's): fill, spend the bucket into a hole, fill again. The second fill is where the
 * first scenario runs lost the lava.
 */
async function probeFillCycle(rcon: RconClient, bot: CheckBot, walk: WalkFn): Promise<Probe> {
  const home = { x: CX - 20, z: CZ + 12 }
  await rcon.send(`tp Caster ${home.x} 75 ${home.z}`)
  await sleep(SETTLE_MS)
  const feet = bot.entity.position.floored()
  const pool = feet.offset(6, -1, 2)
  const spend = feet.offset(-2, -1, 0)
  await rcon.send(`fill ${pool.x - 1} ${pool.y} ${pool.z - 1} ${pool.x + 1} ${pool.y} ${pool.z + 1} lava`)
  await rcon.send(`setblock ${spend.x} ${spend.y} ${spend.z} air`)
  await rcon.send('clear Caster')
  await rcon.send('give Caster minecraft:bucket 2')
  await sleep(SETTLE_MS)
  const kit = { rcon, bot, walk }
  const first = await fillTry(kit, pool, feet)
  const firstBucket = holds(bot, 'lava_bucket')
  await walk(spend.offset(0, 1, 0))
  const spent = await pourSpendForProbe(bot, spend)
  const second = await fillTry(kit, pool, feet)
  return {
    name: 'fill-cycle',
    ok: first && second && spent,
    facts: {
      first,
      firstBucket,
      spent,
      second,
      poolCell: blockName(bot, pool),
      bot: bot.entity.position.floored().toString(),
    },
  }
}

/** The bot, its walk and its RCON line, passed around the fill probes together. */
interface FillKit {
  readonly rcon: RconClient
  readonly bot: CheckBot
  readonly walk: WalkFn
}

/** Two candidate stances beside the pool; the first fill that lands wins. */
async function fillTry(kit: FillKit, pool: Vec3, feet: Vec3): Promise<boolean> {
  for (const [dx, dz] of [
    [1, 1],
    [-1, -1],
  ] as const) {
    if (await fillFromSource(kit, pool, feet.offset(dx, 1, dz))) return true
  }
  return false
}

/** The cast's own fill: walk to a stance beside the source, equip, aim at its centre, use. */
async function fillFromSource(kit: FillKit, source: Vec3, stance: Vec3): Promise<boolean> {
  const { bot, walk } = kit
  if (!(await walk(stance))) return false
  const bucket = bot.inventory.items().find((item) => item.name === 'bucket')
  if (!bucket) return false
  await withTimeout(bot.equip(bucket, 'hand'), 5_000, 'equip bucket')
  await useHeldItem(bot, source.offset(0.5, 0.5, 0.5))
  return holds(bot, 'lava_bucket') === 'held'
}

/** Spends the held lava bucket into `spend` with one centre-aimed use (the cast's own pour). */
async function pourSpendForProbe(bot: CheckBot, spend: Vec3): Promise<boolean> {
  const lava = bot.inventory.items().find((item) => item.name === 'lava_bucket')
  if (!lava) return false
  await withTimeout(bot.equip(lava, 'hand'), 5_000, 'equip lava bucket')
  await useHeldItem(bot, spend.offset(0.5, 0.5, 0.5))
  return blockName(bot, spend) === 'lava'
}

/** One probe call the check makes against the connected bot. */
type ProbeRun = (rcon: RconClient, bot: CheckBot, walk: WalkFn) => Promise<Probe>

const MECHANIC_PROBES: readonly ProbeRun[] = [
  probeSkillPourLive,
  probeLavaPourUse,
  probeLavaPourPlaceBlock,
  probeScoopWater,
  probeScoopLava,
  probeWaterOntoLava,
  probeWaterAboveLava,
  probeOneWaterTwoSources,
  probeActivateBlockFill,
  probeSkillPourNatural,
  probeFillCycle,
]

/** The three sweep cells for one kind, laid out apart from each other. */
function sweepCells(offsets: readonly (readonly [number, number])[]): readonly Vec3[] {
  return offsets.map(([x, z]) => hole(x, z))
}

/** Runs the mechanics probes and the three aim sweeps; the bot is left connected. */
async function runProbes(
  rcon: RconClient,
  handle: ReturnType<typeof createBotBody>,
  walk: WalkFn,
): Promise<Probe[]> {
  const bot = handle.bot
  const probes: Probe[] = []
  await setUpArea(rcon, bot)
  for (const run of MECHANIC_PROBES) probes.push(await run(rcon, bot, walk))
  const groundCells = sweepCells([
    [CX + 1, CZ - 2],
    [CX + 2, CZ - 2],
    [CX, CZ - 2],
  ])
  const feetCells = sweepCells([
    [CX - 2, CZ],
    [CX + 2, CZ],
    [CX, CZ + 2],
  ]).map((cell) => cell.offset(0, 1, 0))
  const elevatedCells = sweepCells([
    [CX - 2, CZ],
    [CX + 2, CZ],
    [CX, CZ + 2],
  ])
  for (const [kind, cells] of [
    ['ground', groundCells],
    ['feet-level', feetCells],
    ['elevated', elevatedCells],
  ] as const) {
    probes.push(...(await pourSweep({ rcon, bot }, kind, cells)))
  }
  console.log(`health after probes: ${bot.health}`)
  bot.quit()
  return probes
}

async function main(): Promise<void> {
  const config = loadConfig(readProcessEnv())
  if (!config.rcon) throw new Error('RCON_PASSWORD is not set; the check needs RCON replies')
  await prepareFolder(config.rcon.password)
  const { rcon, stop } = await startServer(config.rcon.password)
  const probes: Probe[] = []
  try {
    const handle = createBotBody('Caster', {
      server: { host: '127.0.0.1', port: GAME_PORT, version: config.mc.version },
      record: createRunLog({ logDir: config.logDir, clock: systemClock }).record,
      clock: systemClock,
    })
    await handle.ready
    const walk = (pos: Vec3): Promise<boolean> =>
      handle.body.goNear({ x: pos.x, y: pos.y, z: pos.z }, 0, 20_000)
    probes.push(...(await runProbes(rcon, handle, walk)))
  } finally {
    await stop()
  }
  for (const probe of probes)
    console.log(`RESULT ${probe.name} ${JSON.stringify(probe.facts)} ok=${probe.ok}`)
  const mechanics = probes.filter((probe) => !probe.name.startsWith('sweep-'))
  const gated = mechanics.filter((probe) => probe.name !== 'skill-pour-natural')
  const eachKindWorks = ['ground', 'feet-level', 'elevated'].every((kind) =>
    probes.some((probe) => probe.name.startsWith(`sweep-${kind}-`) && probe.ok),
  )
  const ok = gated.every((probe) => probe.ok) && eachKindWorks
  console.log(`RESULT bucket-cast-check ok=${ok} probes=${probes.length} (mechanics ${mechanics.length})`)
  if (!ok) process.exitCode = 1
}

main().catch((err: unknown) => {
  console.error(`bucket-cast-check: ${errorMessage(err)}`)
  process.exit(1)
})
