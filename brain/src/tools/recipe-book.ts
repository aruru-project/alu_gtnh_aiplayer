// 配方册的本地一条路：找物品、查做法（NEI 的 R）、查用途（NEI 的 U），以及把一条配方变成合成 / 加工任务的参数。
// 数据是本地资料里的物品表和配方册（packdata/），不问服务器；只有“基地里现在做得了哪些”要看一眼附近的机器和工作台。
//
// 同一个物品常有很多条配方：不同的加工方式耗料不同，工具类每种材质各有一条。所以先按配方页（一种加工方式）汇总，
// 算清每个成品耗多少料、要什么电压、附近有没有能做的机器，再让模型按方式、按原料筛选和翻页看具体的。
// 结果是给模型看的：说明用英文，物品名是物品表里的中文名。

import { BridgeError } from '../bridge/protocol.ts'
import type { AttachedBlock, BlockPos, ContainerInfo, FindMatch, InventoryItem, MachineInfo } from '../bridge/protocol.ts'
import { ANY_META, CIRCUIT_ID } from '../packdata/index.ts'
import { VENDING_HANDLER } from '../packdata/recipes.ts'
import type { CarvingBook, FluidInfo, FluidTable, GuideBook, PackData, Recipe, RecipeBook, RecipeHandler, RecipeSlot } from '../packdata/index.ts'
import type { ItemTable, PackItemInfo } from '../packdata/items.ts'
import type { ItemTooltip, TooltipHit, TooltipTable } from '../packdata/tooltips.ts'
import { CHISEL_WAY, chiselData, chiselDetail, chiselMatches, chiselSummary, isChiselWay } from './chisel.ts'
import { formatPos, itemKey, nameOf } from './format.ts'
import { guideNote } from './guide.ts'
import { fail } from './types.ts'
import type { ToolContext, ToolResult } from './types.ts'
import { gtFluidUnitNote } from './unit-notes.ts'

export const RECIPES_PER_PAGE = 10
export const ITEMS_PER_PAGE = 12
/** 汇总里一种方式下最多直接列几条配方；再多的只举例，让它筛。 */
const WAY_RECIPES_SHOWN = 3
const WAYS_SHOWN = 20
const USE_WAYS_SHOWN = 30
// 基地常常比身体一次查询的范围大（仓库在这头，高炉在那头，隔着六七十格）。所以看“基地里有什么”时，
// 以它站的地方为中心、往四个方向各错开一点各查一次，合起来看：下面的 REACH 是这样合起来每个方向看得到多远。
/** 身体的 world.machines 一次最多看 64 格、world.find 一次最多看 48 格。 */
const MACHINES_QUERY_RADIUS = 64
const MACHINES_QUERY_STEP = 48
export const TABLES_RADIUS = 48
const TABLES_QUERY_STEP = 40
export const MACHINES_REACH = MACHINES_QUERY_STEP + MACHINES_QUERY_RADIUS
const TABLES_REACH = TABLES_QUERY_STEP + TABLES_RADIUS
/** 有 3×3 合成格、身体不给 table 时会自己去找的方块（和 mod 的 CraftTask.TABLES 是同一张表）。 */
export const CRAFTING_TABLES = ['minecraft:crafting_table', 'TConstruct:CraftingStation', 'TConstruct:CraftingSlab', 'Natura:Natura.workbench']

// GregTech 的电压等级：每刻耗电不超过这个数的配方，这一级的机器做得了
const TIERS: readonly [string, number][] = [
  ['ULV', 8],
  ['LV', 32],
  ['MV', 128],
  ['HV', 512],
  ['EV', 2048],
  ['IV', 8192],
  ['LuV', 32768],
  ['ZPM', 131072],
  ['UV', 524288],
  ['UHV', 2097152],
  ['UEV', 8388608],
  ['UIV', 33554432],
  ['UMV', 134217728],
  ['UXV', 536870912],
  ['MAX', 2147483647],
]

/** 每刻耗这么多电的配方最低要哪一级的机器。 */
export function tierOf(eut: number): string {
  return (TIERS.find(([, volts]) => eut <= volts) ?? TIERS[TIERS.length - 1]!)[0]
}

function voltsOf(tier: string | undefined): number | undefined {
  return TIERS.find(([name]) => name === tier)?.[1]
}

/** 数量：整数照写，不是整数的留两位小数。 */
export function quantity(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100)
}

function seconds(ticks: number): string {
  return `${quantity(Math.round(ticks / 2) / 10)} s`
}

// ── 名字 ──

export interface Namer {
  /** 中文名；物品表里没有就是 id/meta。 */
  name(id: string, meta: number): string
  /** "钢板 [gregtech:gt.metaitem.01/17305]" */
  label(id: string, meta: number, special?: string): string
  item(id: string, meta: number): PackItemInfo | undefined
  interchangeable(id: string, meta: number): { ore: string; others: PackItemInfo[] } | undefined
}

function idText(id: string, meta: number): string {
  return meta === ANY_META ? `${id} (any meta)` : itemKey({ id, meta })
}

export function namer(items: ItemTable | undefined): Namer {
  const name = (id: string, meta: number): string => items?.get(id, meta)?.name ?? idText(id, meta)
  return {
    name,
    label: (id, meta, special) => {
      const known = special ?? items?.get(id, meta)?.name
      return known ? `${known} [${idText(id, meta)}]` : idText(id, meta)
    },
    item: (id, meta) => items?.get(id, meta),
    interchangeable: (id, meta) => interchangeable(items, id, meta),
  }
}

// GregTech 把登记在同一个“材料件”矿辞名下的物品当成同一种东西（玄钢锭有 EnderIO 的和 GregTech 的两个 id，
// 机器配方写的是其中一个，放哪个都行；高炉出的也是其中一个）。只有这些前缀的矿辞名是这样。
const UNIFIED_ORE = /^(ingot|ingotHot|plate|plateDouble|plateDense|dust|dustSmall|dustTiny|gem|nugget|block|stick|stickLong|bolt|screw|ring|gear|gearGt|gearGtSmall|foil|rotor|spring|springSmall|round|wireFine|lens)[A-Z]/

/** 这个物品的“材料件”矿辞名（有的话）：同名下的别的物品和它可以互换。 */
export function unifiedOre(info: PackItemInfo | undefined): string | undefined {
  return info?.ores?.find((o) => UNIFIED_ORE.test(o))
}

/** 和它可以互换的别的物品（同一个材料件矿辞名下的）。 */
function interchangeable(items: ItemTable | undefined, id: string, meta: number): { ore: string; others: PackItemInfo[] } | undefined {
  const ore = unifiedOre(items?.get(id, meta))
  if (!ore || !items) return undefined
  const others = items.withOre(ore).filter((o) => !(o.id === id && o.meta === meta) && o.meta !== ANY_META)
  return others.length > 0 ? { ore, others } : undefined
}

export const isTool = (slot: RecipeSlot): boolean => slot.kind === 'ore' && slot.ore.startsWith('craftingTool')
/** 编程电路：配方里 n 为 0 的那个物品，meta 是电路号。不是这种格子时返回 undefined。 */
export const circuitOf = (slot: RecipeSlot): number | undefined => (slot.kind === 'item' && slot.id === CIRCUIT_ID && slot.n === 0 ? slot.meta : undefined)

/** 一格原料叫什么。ids：带不带 id（拿去找货、取货要用）。 */
export function slotName(slot: RecipeSlot, nm: Namer, ids: boolean): string {
  if (slot.kind === 'item') return ids ? nm.label(slot.id, slot.meta, slot.name) : (slot.name ?? nm.name(slot.id, slot.meta))
  // 举哪一种当例子：GregTech 自己的那种最常见（列在最前面的常常是别的 mod 里登记了同一个矿辞名的东西）
  const first = slot.any.find(([id]) => id.startsWith('gregtech:')) ?? slot.any[0]
  const example = first ? nm.name(first[0], first[1]) : undefined
  if (slot.kind === 'ore') return `any ${slot.ore}${example ? ` (e.g. ${ids && first ? nm.label(first[0], first[1]) : example})` : ''}`
  const others = slot.any.length + slot.more - 1
  return `${ids && first ? nm.label(first[0], first[1]) : (example ?? 'one of several items')}${others > 0 ? ` or ${others} similar` : ''}`
}

function slotKey(slot: RecipeSlot): string {
  return slot.kind === 'item' ? `${slot.id}/${slot.meta}/${slot.name ?? ''}` : slot.kind === 'ore' ? `ore:${slot.ore}` : `any:${slot.any.map((a) => a.join('/')).join(',')}`
}

/** 同一种原料占了好几格的合成一项（合成台配方里 4 格同样的东西）。 */
export function mergedSlots(slots: readonly RecipeSlot[]): RecipeSlot[] {
  const merged = new Map<string, RecipeSlot>()
  for (const s of slots) {
    const key = `${slotKey(s)}|${s.n === 0 ? 0 : 1}`
    const seen = merged.get(key)
    if (seen) seen.n += s.n
    else merged.set(key, { ...s })
  }
  return [...merged.values()]
}

/** 两条配方是不是一模一样（导出的配方册里同一条常常重复好几遍）。 */
export function signature(r: Recipe): string {
  return JSON.stringify([r.handler.key, r.in.map((s) => [slotKey(s), s.n, s.g ?? -1]), r.out.map((o) => [o.id, o.meta, o.n, o.chance ?? 1]), r.fin.map((f) => [f.f, f.mb]), r.fout.map((f) => [f.f, f.mb]), r.eut ?? 0, r.ticks ?? 0, r.special ?? 0])
}

// ── 身上有多少 ──

export interface Carried {
  /** 这种物品身上有几个（meta 是 ANY_META 时不分 meta）。 */
  of(id: string, meta: number): number
  /** 配方的这一格身上有几个。unified：GregTech 机器的配方，同一个材料件矿辞名下的别的物品也算。 */
  ofSlot(slot: RecipeSlot, unified?: boolean): number
  /** 身上登记在这个矿辞名下的东西，多的在前。 */
  underOre(ore: string): { id: string; meta: number; count: number }[]
}

export function carried(inventory: readonly InventoryItem[], items: ItemTable | undefined): Carried {
  const exact = new Map<string, number>()
  const byId = new Map<string, number>()
  const byOre = new Map<string, { id: string; meta: number; count: number }[]>()
  for (const it of inventory) {
    if (!it || typeof it.id !== 'string') continue
    const n = typeof it.count === 'number' ? it.count : 1
    const meta = it.meta ?? 0
    const key = `${it.id}/${meta}`
    const first = !exact.has(key)
    exact.set(key, (exact.get(key) ?? 0) + n)
    byId.set(it.id, (byId.get(it.id) ?? 0) + n)
    for (const ore of items?.get(it.id, meta)?.ores ?? []) {
      let list = byOre.get(ore)
      if (!list) byOre.set(ore, (list = []))
      const seen = first ? undefined : list.find((x) => x.id === it.id && x.meta === meta)
      if (seen) seen.count += n
      else list.push({ id: it.id, meta, count: n })
    }
  }
  const of = (id: string, meta: number): number => (meta === ANY_META ? (byId.get(id) ?? 0) : (exact.get(`${id}/${meta}`) ?? 0))
  const underOre = (ore: string) => [...(byOre.get(ore) ?? [])].sort((a, b) => b.count - a.count)
  const oreCount = (ore: string): number => (byOre.get(ore) ?? []).reduce((sum, x) => sum + x.count, 0)
  return {
    of,
    underOre,
    ofSlot: (slot, unified = false) => {
      if (slot.kind === 'item') {
        const ore = unified ? unifiedOre(items?.get(slot.id, slot.meta)) : undefined
        return ore ? Math.max(of(slot.id, slot.meta), oreCount(ore)) : of(slot.id, slot.meta)
      }
      const listed = slot.any.reduce((sum, [id, meta]) => sum + of(id, meta), 0)
      // 矿辞名：列出来的只是前 12 种，身上的东西按物品表里它登记的矿辞名再认一遍，取多的
      return slot.kind === 'ore' ? Math.max(listed, oreCount(slot.ore)) : listed
    },
  }
}

// ── 附近有什么机器、工作台 ──

/**
 * 身体读不懂状态的机器：别的 mod 的机器、原版熔炉、不是“加工机器”那一类的 GregTech 方块。
 * 它在世界里是一个容器（world.containers 列得出来），而配方册里有配方页把它（作为物品的 id + meta）列为做这类配方的机器。
 * 身体照玩家的办法用它：把原料点进去，等里面不再变化，把产物格里的东西取回来。
 */
export interface OtherMachine {
  x: number
  y: number
  z: number
  /** 方块 id 和服务器给的英文名。 */
  id: string
  name?: string
  /** 它是配方册里的哪个物品（配方页的 machines 里的那一对）。 */
  item: { id: string; meta: number }
  /** 它能做哪几页的配方（handlers.json 的 key）。 */
  ways: string[]
  attached?: AttachedBlock[]
  dist?: number
}

export interface Surroundings {
  /** 身体读得懂状态的机器（GregTech 的单方块加工机器、多方块主机），由近到远（dist 是到它站的地方的距离）。 */
  machines: MachineInfo[]
  /** 身体读不懂状态、但配方册说能做某类配方的机器。没查过时是 undefined（查一次要把周围的容器扫一遍，见 findOthers）。 */
  others?: OtherMachine[]
  /** 范围里一共多少台（machines 只是每次查询里最近的那些）。 */
  machinesTotal: number
  /** 合成台，由近到远。 */
  tables: FindMatch[]
  /** 没看成（没连上游戏、bot 不在线）时的原因。 */
  error?: string
}

/** 附近的机器和工作台，记一小会儿：连着查几个物品的做法时不用每次都问身体。 */
export class SurroundingsCache {
  private at = 0
  private value: Surroundings | undefined
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(now: () => number, ttlMs = 20_000) {
    this.now = now
    this.ttlMs = ttlMs
  }

  get(): Surroundings | undefined {
    return this.value && this.now() - this.at < this.ttlMs ? this.value : undefined
  }

  set(value: Surroundings): void {
    this.value = value
    this.at = this.now()
  }

  clear(): void {
    this.value = undefined
  }
}

export interface Spot {
  x: number
  y: number
  z: number
  dim?: number
}

/** 它现在站在哪。不在线、没有位置时是 undefined。 */
export async function whereItStands(ctx: ToolContext): Promise<Spot | undefined> {
  const status = await ctx.bridge.botStatus(ctx.botName)
  const at = status.block ?? status.pos
  if (status.online === false || !at) return undefined
  return { x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z), ...(status.dim !== undefined ? { dim: status.dim } : {}) }
}

/** 以 me 为中心、在水平面上排成 n×n 的一格格查询点，相邻两个点隔 step（n 为 2 时是往四个斜方向各错开 step）。 */
export function spread(me: Spot, step: number, n: 2 | 3 = 2): Spot[] {
  const offsets = n === 2 ? [-step, step] : [-step, 0, step]
  return offsets.flatMap((dx) => offsets.map((dz) => ({ ...me, x: me.x + dx, z: me.z + dz })))
}

const distance = (a: Spot, b: { x: number; y: number; z: number }): number => Math.round(Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z) * 10) / 10

/** 它周围（每个方向 TABLES_REACH 格以内）的合成台，由近到远。 */
export async function findTables(ctx: ToolContext, me: Spot, limit = 4): Promise<FindMatch[]> {
  const found = await Promise.all(spread(me, TABLES_QUERY_STEP).map((at) => ctx.bridge.worldFind(at, { blocks: CRAFTING_TABLES, radius: TABLES_RADIUS, limit })))
  const tables = new Map<string, FindMatch>()
  for (const t of found.flatMap((f) => f.matches ?? [])) tables.set(`${t.x},${t.y},${t.z}`, { ...t, dist: distance(me, t) })
  return [...tables.values()].sort((a, b) => (a.dist ?? 0) - (b.dist ?? 0))
}

export async function lookAround(ctx: ToolContext): Promise<Surroundings> {
  const cached = ctx.surroundings?.get()
  if (cached) return cached
  let around: Surroundings
  try {
    const me = await whereItStands(ctx)
    if (!me) return { machines: [], machinesTotal: 0, tables: [], error: `offline: ${ctx.botName} is not in the game world` }
    const [sets, tables] = await Promise.all([
      Promise.all(spread(me, MACHINES_QUERY_STEP).map((at) => ctx.bridge.worldMachines(at, { radius: MACHINES_QUERY_RADIUS, limit: 60 }))),
      findTables(ctx, me),
    ])
    const machines = new Map<string, MachineInfo>()
    let missed = 0
    for (const set of sets) {
      const got = set.machines ?? []
      missed += Math.max(0, (set.total ?? 0) - got.length)
      for (const m of got) machines.set(`${m.x},${m.y},${m.z}`, { ...m, dist: distance(me, m) })
    }
    const sorted = [...machines.values()].sort((a, b) => (a.dist ?? 0) - (b.dist ?? 0))
    around = { machines: sorted, machinesTotal: sorted.length + missed, tables }
    // 没看成的不记：下次再试
    ctx.surroundings?.set(around)
  } catch (e) {
    if (!(e instanceof BridgeError)) throw e
    around = { machines: [], machinesTotal: 0, tables: [], error: `${e.code}: ${e.message}` }
  }
  return around
}

// ── 身体不认识的机器：照配方册认 ──

/** 一个方块 id 下，配方册里列为“机器”的那些物品（meta、英文名）各自能做哪几页配方。 */
type Catalog = Map<string, { meta: number; en?: string; ways: string[] }[]>
const CATALOGS = new WeakMap<RecipeBook, Catalog>()

function catalogOf(book: RecipeBook, items: ItemTable | undefined): Catalog {
  let catalog = CATALOGS.get(book)
  if (catalog) return catalog
  catalog = new Map()
  for (const h of book.handlers) {
    // 合成台那一类不是“机器”；没列机器的页（信息页、图表）也不是
    if (wayKind(h) === 'craft' || wayKind(h) === 'other') continue
    for (const m of h.machines) {
      let list = catalog.get(m.id)
      if (!list) catalog.set(m.id, (list = []))
      let entry = list.find((e) => e.meta === m.meta)
      if (!entry) {
        const en = items?.get(m.id, m.meta)?.en
        list.push((entry = { meta: m.meta, ...(en ? { en } : {}), ways: [] }))
      }
      if (!entry.ways.includes(h.key)) entry.ways.push(h.key)
    }
  }
  CATALOGS.set(book, catalog)
  return catalog
}

/** 烧着的熔炉是另一个方块 id（minecraft:lit_furnace）：当成没烧着的那个。 */
const unlit = (id: string): string => id.replace(/:lit_/, ':')

/**
 * 这个容器是不是配方册里的一台机器。world.containers 只给方块 id 和名字、不给 meta，所以这样认：
 * 这个 id 下只有一种机器的（熔炉），就是它；有好几种的（IC2:blockMachine、gregtech:gt.blockmachines），按名字对。
 */
function asOtherMachine(c: ContainerInfo, catalog: Catalog): OtherMachine | undefined {
  if (typeof c.id !== 'string') return undefined
  const id = unlit(c.id)
  const listed = catalog.get(id)
  if (!listed) return undefined
  const hits = listed.length === 1 ? listed : listed.filter((e) => e.en !== undefined && e.en === c.name)
  if (hits.length === 0) return undefined
  return {
    x: c.x,
    y: c.y,
    z: c.z,
    id,
    ...(c.name ? { name: c.name } : {}),
    item: { id, meta: hits[0]!.meta },
    ways: [...new Set(hits.flatMap((e) => e.ways))],
    ...(c.attached && c.attached.length > 0 ? { attached: c.attached } : {}),
  }
}

/** 一批容器里，身体不认识、配方册认得的机器。known 是身体认识的那些（连同它们的总线和仓），不重复算。 */
export function otherMachines(containers: readonly ContainerInfo[], known: readonly MachineInfo[], book: RecipeBook, items: ItemTable | undefined, from?: Spot): OtherMachine[] {
  const catalog = catalogOf(book, items)
  const taken = new Set<string>()
  for (const m of known) {
    taken.add(`${m.x},${m.y},${m.z}`)
    for (const h of [...(m.inputBuses ?? []), ...(m.outputBuses ?? []), ...(m.inputHatches ?? []), ...(m.outputHatches ?? [])]) taken.add(`${h.x},${h.y},${h.z}`)
  }
  const out: OtherMachine[] = []
  for (const c of containers) {
    if (taken.has(`${c.x},${c.y},${c.z}`) || c.kind === 'drawers' || c.kind === 'drawer_controller' || c.kind === 'deep_storage') continue
    const found = asOtherMachine(c, catalog)
    if (found) out.push(from ? { ...found, dist: distance(from, found) } : found)
  }
  return out.sort((a, b) => (a.dist ?? 0) - (b.dist ?? 0))
}

const CONTAINERS_QUERY_RADIUS = 32
const CONTAINERS_QUERY_STEP = 64
const CONTAINERS_PAGE = 100
/** 把周围的容器扫一遍时最多看这么多个。 */
export const CONTAINERS_SCAN_MAX = 1200

/**
 * 把周围的容器扫一遍（world.containers 一次最多看 32 格：以 me 为中心 3×3 九个点各查一次，每个方向看得到 96 格）。
 * cut：容器太多、没读完。
 */
export async function scanContainers(ctx: ToolContext, me: Spot): Promise<{ containers: ContainerInfo[]; cut: boolean }> {
  const seen = new Map<string, ContainerInfo>()
  let cut = false
  const scanFrom = async (at: Spot): Promise<void> => {
    for (let offset = 0; seen.size < CONTAINERS_SCAN_MAX; ) {
      const res = await ctx.bridge.worldContainers(at, { radius: CONTAINERS_QUERY_RADIUS, offset, limit: CONTAINERS_PAGE })
      const got: ContainerInfo[] = res.containers ?? []
      const total = res.total ?? offset + got.length
      // 相邻两次查询的边上会重：一个容器只算一次
      for (const c of got) if (!seen.has(`${c.x},${c.y},${c.z}`)) seen.set(`${c.x},${c.y},${c.z}`, c)
      if (got.length === 0 || res.offset === undefined || offset + got.length >= total) break
      offset += got.length
      if (seen.size >= CONTAINERS_SCAN_MAX) cut = true
    }
  }
  await Promise.all(spread(me, CONTAINERS_QUERY_STEP, 3).map(scanFrom))
  return { containers: [...seen.values()], cut }
}

/** 周围有哪些身体不认识的机器（查过就记在 around 里；问不到游戏时当没有）。 */
export async function findOthers(ctx: ToolContext, around: Surroundings): Promise<OtherMachine[]> {
  if (around.others) return around.others
  const book = ctx.packdata?.recipes
  if (!book || around.error) return []
  try {
    const me = await whereItStands(ctx)
    if (!me) return []
    const { containers } = await scanContainers(ctx, me)
    around.others = otherMachines(containers, around.machines, book, ctx.packdata?.items, me)
  } catch (e) {
    if (!(e instanceof BridgeError)) throw e
    return []
  }
  return around.others
}

export function otherText(m: OtherMachine): string {
  return `${nameOf(m, { block: true }) ?? 'machine'} at ${formatPos(m)}`
}

/** 烧蒸汽、不烧电：存着多少电、电压够不够都无从说起。身体还没有单独的字段，先按名字认（Steam Macerator、High Pressure Steam Furnace）。 */
export function runsOnSteam(m: MachineInfo): boolean {
  return m.steam === true || /\bSteam\b/.test(m.name ?? '')
}

/** 这台机器的电力身体读不出来：蒸汽机器，或者没有能源仓却已经成型的多方块（蒸汽多方块）。 */
function powerUnread(m: MachineInfo): boolean {
  return runsOnSteam(m) || (m.kind === 'multiblock' && m.formed !== false && (m.inputVoltage ?? 0) === 0)
}

export function runsWay(m: MachineInfo, h: RecipeHandler): boolean {
  return m.recipeKey === h.key || (m.id !== undefined && h.machines.some((x) => x.id === m.id && x.meta === m.meta))
}

export function machineText(m: MachineInfo): string {
  const tier = m.tier ? ` ${m.tier}` : ''
  return `${nameOf(m) ?? 'machine'} at ${formatPos(m)}${tier}${m.active === true ? ', busy right now' : ''}`
}

/** 这台机器现在做不了这条配方的原因；空的就是做得了。 */
function machineProblems(m: MachineInfo, recipe: Recipe | undefined): string[] {
  const problems: string[] = []
  if (m.unreadable === true) return ['its state cannot be read']
  if (m.kind === 'multiblock' && m.formed === false) problems.push(`its structure is not complete${m.idleReason ? ` (${m.idleReason})` : ''}`)
  // 蒸汽机器不烧电：没有“没电”“电压不够”这回事（它有没有蒸汽、压力够不够，身体读不出来，只能试）
  const unread = powerUnread(m)
  if (m.kind !== 'multiblock' && m.storedEU === 0 && !unread) problems.push('NO POWER')
  if (m.switchedOff === true) problems.push('switched off')
  const volts = m.kind === 'multiblock' ? m.inputVoltage : (voltsOf(m.tier) ?? m.inputVoltage)
  if (!unread && recipe?.eut !== undefined && volts !== undefined && recipe.eut > volts) problems.push(`the recipe needs ${tierOf(recipe.eut)}, it is ${m.tier ?? `${volts} V`}`)
  if (recipe?.special !== undefined && m.heat !== undefined && recipe.special > m.heat) problems.push(`the recipe needs ${recipe.special} K, its coils reach ${m.heat} K`)
  return problems
}

/** 有序合成摆不摆得进 2×2（随身的合成格）；无序合成看是不是不超过 4 格。 */
export function fitsPocketGrid(recipe: Recipe): boolean {
  const cells = recipe.in.filter((s) => s.g !== undefined).map((s) => s.g!)
  if (cells.length === 0) return recipe.in.reduce((n, s) => n + Math.max(1, s.n), 0) <= 4
  if (cells.some((g) => g > 8)) return false
  const rows = cells.map((g) => Math.floor(g / 3))
  const columns = cells.map((g) => g % 3)
  return Math.max(...rows) - Math.min(...rows) <= 1 && Math.max(...columns) - Math.min(...columns) <= 1
}

/** 手工合成做得了的配方：合成台类的页，格子在 3×3 以内。 */
export function isHandCraft(recipe: Recipe): boolean {
  return recipe.handler.grid && recipe.in.length > 0 && recipe.in.reduce((n, s) => n + Math.max(1, s.g === undefined ? s.n : 1), 0) <= 9 && recipe.in.every((s) => s.g === undefined || s.g <= 8)
}

/**
 * 这种方式是哪一类：
 *   craft   手工合成；
 *   machine GregTech 的机器配方（身体读得懂这类机器的状态；同一个材料件矿辞名下的东西放哪个都行）；
 *   device  别的机器（原版熔炉、别的 mod 的机器）：配方页列着做它的机器，身体照玩家的办法用——把原料点进去、等、取产物；
 *   other   没有受支持的合成/机器映射的页：不能直接按编号交给合成或加工任务，不判断其他玩家动作是否能完成。
 */
export function wayKind(h: RecipeHandler): 'machine' | 'device' | 'craft' | 'other' {
  if (h.grid) return 'craft'
  if (h.key === VENDING_HANDLER) return 'other' // Exchanging through its own trade interface is not input/wait/output processing.
  if (h.gregtech) return 'machine'
  // 列着合成台的页其实是合成（AE2、ProjectRed 自己的合成页，导出时没标成合成格）：不是“把原料点进去等着”的机器
  return h.machines.length > 0 && !h.machines.some((m) => CRAFTING_TABLES.includes(m.id)) ? 'device' : 'other'
}

/** 用机器做的（不管身体认不认识那种机器）。 */
export const isMachineWay = (h: RecipeHandler): boolean => wayKind(h) === 'machine' || wayKind(h) === 'device'

/** 身体读不懂状态的机器，开工前该知道的一句话。 */
const UNREAD_NOTE = 'its state cannot be read (not a machine the body knows): it is used the way a player would — inputs in, wait, products out; if it needs fuel or anything else the recipe does not list, add that to "inputs"'

interface Availability {
  /** 排序用：0 已通过所列条件，1 手工工具配方/可尝试，2 有机器但现在不行，3 附近没有，4 不能直接按编号合成/加工。 */
  rank: number
  text: string
}

export function availability(h: RecipeHandler, recipes: readonly Recipe[], around: Surroundings): Availability {
  const kind = wayKind(h)
  if (h.key === VENDING_HANDLER) return { rank: 4, text: 'trade through the vending interface, not craft_item/process_items; check the static rules and current player eligibility separately' }
  if (kind === 'other') return { rank: 4, text: 'not directly executable by craft_item or process_items: this page has no supported crafting or machine mapping; it may describe information or a world interaction. Other player actions may apply; their support is not determined here' }
  if (kind === 'craft') {
    const craftable = recipes.filter(isHandCraft)
    if (craftable.length === 0) return { rank: 4, text: 'not supported by craft_item: this page has no readable recipe fitting its crafting grid' }
    // 手工工具配方（锤子敲板那类）：照实说它要工具，用不用由模型定
    const tools = craftable.every((r) => r.in.some(isTool))
    const hand = tools ? 'uses hand tools (may wear out or be consumed)' : ''
    if (craftable.some(fitsPocketGrid)) return { rank: tools ? 1 : 0, text: ['CAN CRAFT NOW in your own 2x2 grid (no table needed)', hand].filter(Boolean).join('; ') }
    if (around.error) return { rank: tools ? 1 : 0, text: ['by hand at a crafting table', hand].filter(Boolean).join('; ') }
    const table = around.tables[0]
    if (!table) return { rank: 3, text: [`needs a crafting table: none within ${TABLES_REACH} blocks`, hand].filter(Boolean).join('; ') }
    // 不给坐标：合成时由 craft_item 找离它那时最近的一个（它查做法和动手合成常常不在同一个地方）
    const far = typeof table.dist === 'number' ? `, the nearest ${Math.max(1, Math.round(table.dist))} block(s) from here` : ''
    return { rank: tools ? 1 : 0, text: [`CAN CRAFT NOW (needs a crafting table${far}; craft_item walks to the nearest one by itself)`, hand].filter(Boolean).join('; ') }
  }
  // 看不了附近有什么机器时：机器做法照样排在手工工具配方前面
  if (around.error) return { rank: 0, text: 'machine recipe' }
  const candidates = around.machines.filter((m) => runsWay(m, h))
  // 身体不认识、配方册认得的机器：可以试
  const untested = (around.others ?? []).filter((o) => o.ways.includes(h.key))
  const tryOn = untested.length > 0 ? `CAN TRY on ${otherText(untested[0]!)}${untested.length > 1 ? ` (and ${untested.length - 1} more)` : ''}: ${UNREAD_NOTE}` : undefined
  if (candidates.length === 0) return tryOn ? { rank: 1, text: tryOn } : { rank: 3, text: `no such machine within ${MACHINES_REACH} blocks` }
  // 拿最省电的那条配方来比：它都做不了，别的更做不了
  const easiest = [...recipes].sort((a, b) => (a.eut ?? 0) - (b.eut ?? 0) || (a.special ?? 0) - (b.special ?? 0))[0]
  const judged = candidates.map((m) => ({ m, problems: machineProblems(m, easiest) }))
  const ready = judged.filter((j) => j.problems.length === 0)
  if (ready.length > 0) {
    const idle = ready.find((j) => j.m.active !== true) ?? ready[0]!
    const steam = powerUnread(idle.m) ? ' (steam-powered: whether it has steam, and whether this recipe is within its pressure, cannot be read — try it)' : ''
    return { rank: 0, text: `CAN RUN NOW on ${machineText(idle.m)}${ready.length > 1 ? ` (and ${ready.length - 1} more)` : ''}${steam}` }
  }
  if (tryOn) return { rank: 1, text: tryOn }
  const best = judged[0]!
  return { rank: 2, text: `machine here but not usable now: ${machineText(best.m)}: ${best.problems.join(', ')}` }
}

/** 这台机器里现在有多少这种流体：多方块看输入仓，单方块看它自己的罐。读不到（身体没报罐）是 undefined。 */
export function fluidInside(m: MachineInfo, fluid: string): number | undefined {
  if (m.kind === 'multiblock') return (m.inputHatches ?? []).filter((h) => h.fluid === fluid).reduce((n, h) => n + (h.amount ?? 0), 0)
  if (m.tanks === undefined) return undefined
  return m.tanks.filter((t) => t.fluid === fluid).reduce((n, t) => n + (t.amount ?? 0), 0)
}

/**
 * 这条配方要的流体，附近做它的机器里现在有没有：多方块看输入仓，单方块看它自己的罐（身体报的 tanks）。
 * 罐里有什么就说什么；身体没报这台机器的罐才说读不到。
 */
function fluidFact(recipe: Recipe, candidates: readonly MachineInfo[]): string {
  if (recipe.fin.length === 0 || candidates.length === 0) return ''
  // 先看多方块，再看报了罐的单方块；都没有就是读不到
  const m = candidates.find((c) => c.kind === 'multiblock') ?? candidates.find((c) => c.tanks !== undefined) ?? candidates[0]!
  const where = m.kind === 'multiblock' ? `the input hatches of the ${nameOf(m) ?? 'machine'} at ${formatPos(m)}` : `the tanks of the ${nameOf(m) ?? 'machine'} at ${formatPos(m)}`
  if (m.kind !== 'multiblock' && m.tanks === undefined) return ` [what ${where} hold cannot be read; inspect_block with "detail" shows everything the machine keeps]`
  const have = recipe.fin.map((f) => `${quantity(fluidInside(m, f.f) ?? 0)} mB ${f.name} (one round takes ${quantity(f.mb)})`)
  return ` [${where} now hold ${have.join(', ')}]`
}

// ── 一条配方写成一行 ──

interface LineOptions {
  /** 查的是哪个物品：给了就在后面算出“每个成品耗多少”。same 是和它可以互换的别的 id，出的是它们也算。 */
  target?: { id: string; meta: number; same?: readonly { id: string; meta: number }[] }
  have?: Carried
}

function outputText(recipe: Recipe, nm: Namer): string {
  const items = recipe.out.map((o) => `${quantity(o.n)}× ${o.name ?? nm.name(o.id, o.meta)}${o.chance !== undefined ? ` (${quantity(o.chance * 100)}% chance)` : ''}`)
  const fluids = recipe.fout.map((f) => `${quantity(f.mb)} mB ${f.name}`)
  return [...items, ...fluids].join(', ') || 'nothing listed'
}

/** 这条配方出几个要查的那个物品（有概率的按期望算）。 */
export function yieldOf(recipe: Recipe, target: { id: string; meta: number; same?: readonly { id: string; meta: number }[] }): number {
  const is = (o: { id: string; meta: number }): boolean => (o.id === target.id && o.meta === target.meta) || (target.same ?? []).some((t) => t.id === o.id && t.meta === o.meta)
  return recipe.out.reduce((n, o) => (is(o) ? n + o.n * (o.chance ?? 1) : n), 0)
}

export function recipeLine(recipe: Recipe, nm: Namer, opts: LineOptions = {}): string {
  const slots = mergedSlots(recipe.in)
  if (recipe.handler.key === VENDING_HANDLER) {
    return `#${recipe.ref}: ${slots.map((s) => `${quantity(s.n)}× ${slotName(s, nm, true)}`).join(' + ') || 'no NEI inputs'} → ${outputText(recipe, nm)} [NEI trade requirements, including any retained items; native trade rules distinguish consumed inputs from nonConsumedItems]`
  }
  const consumed = slots.filter((s) => s.n > 0 && !isTool(s))
  const machine = recipe.handler.gregtech
  const have = (s: RecipeSlot): string => (opts.have ? ` (you carry ${opts.have.ofSlot(s, machine)})` : '')
  // 机器配方里点名的材料件：同一个矿辞名下的别的物品放进去也行，写明，免得它以为非这个 id 不可
  const orAny = (s: RecipeSlot): string => {
    if (!machine || s.kind !== 'item') return ''
    const same = nm.interchangeable(s.id, s.meta)
    return same ? ` (or any ${same.ore})` : ''
  }
  const parts = [...consumed.map((s) => `${quantity(s.n)}× ${slotName(s, nm, true)}${orAny(s)}${have(s)}`), ...recipe.fin.map((f) => `${quantity(f.mb)} mB ${f.name} (fluid)`)]
  const needs: string[] = []
  for (const s of slots) {
    if (circuitOf(s) !== undefined) needs.push(`programmed circuit ${circuitOf(s)}`)
    else if (isTool(s)) needs.push(`tool ${slotName(s, nm, true)}${have(s)} (may wear out or be consumed)`)
    else if (s.n === 0) needs.push(`${slotName(s, nm, true)}${have(s)} (stays in the machine, not used up)`)
  }
  let line = `#${recipe.ref}: ${parts.join(' + ') || 'nothing consumed'}${needs.length > 0 ? `; needs ${needs.join(', ')}` : ''} → ${outputText(recipe, nm)}`
  if (opts.target) {
    const made = yieldOf(recipe, opts.target)
    if (made > 0 && made !== 1) {
      const each = [...consumed.map((s) => `${quantity(s.n / made)} ${slotName(s, nm, false)}`), ...recipe.fin.map((f) => `${quantity(f.mb / made)} mB ${f.name}`)]
      if (each.length > 0) line += ` (per ${nm.name(opts.target.id, opts.target.meta)}: ${each.join(' + ')})`
    }
  }
  const power: string[] = []
  if (recipe.eut !== undefined) power.push(`${tierOf(recipe.eut)} (${recipe.eut} EU/t)`)
  if (recipe.ticks !== undefined) power.push(seconds(recipe.ticks))
  if (recipe.special !== undefined) power.push(/blast/i.test(recipe.handler.key) ? `coil heat ${recipe.special} K` : `special value ${recipe.special}`)
  if (recipe.handler.grid) power.push(isHandCraft(recipe) ? (fitsPocketGrid(recipe) ? 'fits your 2x2 grid' : 'needs a crafting table (3x3)') : 'grid too big for you')
  // 游戏标成“NEI 里显示用的”那些：照常列出来，带一个标记；这是什么意思在结果末尾说一次（FAKE_FACT）
  return `${power.length > 0 ? `${line} — ${power.join(', ')}` : line}${recipe.fake ? ` ${FAKE_TAG}` : ''}`
}

/** 配方行后面的标记，和它是什么意思（GregTech 的 mFakeRecipe：给 NEI 显示用的配方）。 */
export const FAKE_TAG = '[NEI display]'
export const FAKE_FACT = `${FAKE_TAG}: the game marks these recipes as shown in NEI for display — the machine finds what to make its own way, not by matching this exact line (a cutting machine shows one line per coolant). They are what a player sees in NEI for the thing, and process_items can try them like any other.`

// ── 找物品 ──

function requireBook(ctx: ToolContext): { items: ItemTable | undefined; recipes: RecipeBook; packdata: PackData } {
  const packdata = ctx.packdata
  if (!packdata?.recipes) throw new Error('recipe book not loaded')
  return { items: packdata.items, recipes: packdata.recipes, packdata }
}

/** 一种流体给模型看的写法：名字加注册名（查配方时两个都认）。 */
export const fluidLabel = (f: FluidInfo): string => `${f.name} [fluid ${f.fluid}]`

/** 产出（或者用到）这种流体的配方：GregTech 的页写在 fout / fin 里；别的页把流体画成“流体展示”物品，也算上。 */
export function fluidRefs(recipes: RecipeBook, fluids: FluidTable | undefined, fluid: string, which: 'makes' | 'uses'): number[] {
  const display = fluids?.displayItems(fluid) ?? []
  const lists = which === 'makes' ? [recipes.makesFluid(fluid), ...display.map((d) => recipes.makesOf(d.id, d.meta))] : [recipes.usesFluid(fluid), ...display.map((d) => recipes.usesOf(d.id, d.meta))]
  return lists.length === 1 ? [...lists[0]!] : [...new Set(lists.flat())].sort((a, b) => a - b)
}

/** find_item 里一次最多列这么多种流体。 */
const FLUIDS_SHOWN = 8

/** 找物品时顺带找到的流体：流体不是物品，但主人说的、机器里装的常常是它。 */
function fluidLines(fluids: FluidTable, recipes: RecipeBook | undefined, found: readonly FluidInfo[]): string[] {
  const lines = found.slice(0, FLUIDS_SHOWN).map((f) => {
    const facts = recipes ? `: ${fluidRefs(recipes, fluids, f.fluid, 'makes').length} recipe(s) make it; used in ${fluidRefs(recipes, fluids, f.fluid, 'uses').length}` : ''
    return `- ${fluidLabel(f)}${f.en ? ` (${f.en})` : ''}${facts}`
  })
  if (found.length > FLUIDS_SHOWN) lines.push(`- … and ${found.length - FLUIDS_SHOWN} more fluid(s): add a word to narrow it`)
  return lines
}

const FLUID_HOW = 'A fluid is not an item: find_recipes (how it is made) and the library function find_uses (what takes it) are asked with "fluid" instead of "id": its name, or the internal name in the brackets.'

/** find_item 的一页里不超过这么多个物品时，每个带上它的提示文字和“指南里有这一页”；多了就不逐个带，结尾说怎么看某一个的。 */
export const FEW_ITEMS = 5
/** 一页里有两个以上物品时，提示的每个画面最多给这么多行（只有一个物品时全给）。 */
const TIP_LINES_SHOWN = 12

const TIP_SCREENS = [
  ['tip', 'tooltip'],
  ['shift', 'tooltip while Shift is held (it replaces the lines above)'],
  ['ctrl', 'tooltip while Ctrl is held (it replaces the lines above)'],
] as const

/** 提示是谁看到的：一个事实，带了提示的结果末尾说一次。 */
export const TOOLTIP_FACT =
  'A tooltip is what a new player reads hovering over a fresh sample of the item: lines about charge, stored amount, bindings or a tool\'s level are the sample\'s, not those of the one you hold.'

/** 一件物品的提示，写成缩进在它下面的几行：三个画面分开，各标明是哪个；行首的空格原样留着（竖线后面的就是那一行）。 */
function tooltipLines(tooltip: ItemTooltip, item: { id: string; meta: number }, whole: boolean): string[] {
  const out: string[] = []
  for (const [key, label] of TIP_SCREENS) {
    const lines = tooltip[key]
    if (lines === undefined || (key === 'tip' && lines.length === 0)) continue
    const shown = whole ? lines : lines.slice(0, TIP_LINES_SHOWN)
    out.push(`    ${label}:`, ...shown.map((line) => `      | ${line}`))
    if (shown.length < lines.length) out.push(`      | … ${lines.length - shown.length} more line(s): find_item {query: "${item.id}/${item.meta}"} gives all of it`)
  }
  return out
}

/** find_item 用的别的资料：凿子的组、流体表、游戏内指南、物品的提示文字。哪样没有，结果里就没有那一样。 */
export interface ItemExtras {
  carving?: CarvingBook | undefined
  fluids?: FluidTable | undefined
  guide?: GuideBook | undefined
  tooltips?: TooltipTable | undefined
}

/**
 * 找物品。query：名字、id、矿辞名里的词；tip：提示文字里的词（和名字分开找，两样都给就是都要对上）。
 * query 正好是一个物品的 id/meta 时就是那一个物品（别的地方写物品都是这个写法）。
 */
export function findItemLocal(items: ItemTable, recipes: RecipeBook | undefined, input: { query?: string; tip?: string; page?: number; limit?: number }, extras: ItemExtras = {}): ToolResult | string {
  const { carving, fluids, guide, tooltips } = extras
  const query = (input.query ?? '').trim()
  const tip = (input.tip ?? '').trim()
  if (query.length < 1 && tip.length < 1) return fail('Give a word of the name (Chinese, English, an id or an ore-dictionary name) as "query", or words of its tooltip as "tip".')
  if (tip.length > 0 && !tooltips) return fail('This brain has no tooltips of the items: that data (tooltips.jsonl) was not exported for it. "query" searches names.')
  const limit = input.limit ?? ITEMS_PER_PAGE
  const page = Math.max(1, input.page ?? 1)
  const offset = (page - 1) * limit

  let hits: PackItemInfo[]
  let total: number
  /** 按提示找时：每件物品是哪一行对上的。 */
  const matched = new Map<string, TooltipHit>()
  // 物品的 id 里可以有空格、竖线；最后一个斜杠后面是 meta
  const exact = /^(\S.*:.*\S)\/(\d+)$/.exec(query)
  const one = exact ? items.get(exact[1]!, Number(exact[2])) : undefined
  if (tip.length > 0) {
    for (const hit of tooltips!.search(tip)) matched.set(`${hit.id}/${hit.meta}`, hit)
    // 名字也给了：两样都要对上，按名字像不像排；只给了提示：按物品表的顺序
    const named = query.length > 0 ? (one ? [one] : items.search(query, { limit: Number.MAX_SAFE_INTEGER }).hits).filter((i) => matched.has(itemKey(i))) : [...matched.values()].map((h) => items.get(h.id, h.meta) ?? { id: h.id, meta: h.meta, name: itemKey(h) })
    total = named.length
    hits = named.slice(offset, offset + limit)
  } else if (one) {
    total = 1
    hits = page === 1 ? [one] : []
  } else {
    const found = items.search(query, { limit, offset })
    hits = found.hits
    total = found.total
  }

  // 名字对得上的流体（中文名、英文名、内部名都认）：列在第一页的后面。按提示找时不管流体（流体没有提示）
  const liquid = fluids && query.length > 0 && tip.length === 0 ? fluids.search(query) : { exact: [], partial: [] }
  const liquids = [...liquid.exact, ...liquid.partial]
  const fluidPart = fluids && liquids.length > 0 && page === 1 ? [`Fluids matching "${query}" (${liquids.length}):`, ...fluidLines(fluids, recipes, liquids), FLUID_HOW] : []
  const what = tip.length > 0 ? `"${tip}" in ${query.length > 0 ? `its tooltip and "${query}" in its name` : 'its tooltip'}` : `"${query}"`
  if (total === 0) {
    if (fluidPart.length > 0) return { content: [`No item matches "${query}".`, ...fluidPart].join('\n'), keepWhole: true }
    if (tip.length > 0) return `No item has ${what} (every word must be there; a tooltip is the text a player reads hovering over the item, in Chinese here).${query.length > 0 ? ` ${matched.size} item(s) have "${tip}" in their tooltip under any name.` : ''}`
    // 什么都没对上：名字只差一两个字的（记错、打错一个字）列出来
    const near = [...items.closest(query, 5).map((i) => `${i.name} [${itemKey(i)}]`), ...(fluids?.closest(query, 5) ?? []).map(fluidLabel)]
    return `No item or fluid matches "${query}".${near.length > 0 ? ` Names one or two characters away: ${near.join(', ')}.` : ''} Try fewer or other words: part of the Chinese name, of the English name, of the id, or an ore-dictionary name such as plateSteel.`
  }
  if (hits.length === 0) return fail(`${what} matches ${total} item(s): there is no page ${page} (${Math.ceil(total / limit)} page(s)).`)
  // 英文名只在帮得上忙时带：这一页里中文名重了，或者是拿英文搜的
  const names = new Map<string, number>()
  for (const h of hits) names.set(h.name, (names.get(h.name) ?? 0) + 1)
  const asked = query.toLowerCase()
  const english = /[a-z]{2}/i.test(query)
  // 物品少的时候每个带上提示文字和“指南里有这一页”；多了不逐个带，结尾说有几个有、怎么看某一个的
  const few = hits.length <= FEW_ITEMS
  let tipsShown = false
  const lines = hits.flatMap((h) => {
    const en = h.en && (names.get(h.name)! > 1 || (english && h.en.toLowerCase().includes(asked.split(/\s+/)[0]!))) ? ` (${h.en})` : ''
    // NEI 的“流体展示”物品不是能拿在手里的东西：它是配方画面上代表一种流体的那张图。说它是哪种流体，不说“没有配方”
    const pictured = fluids?.ofDisplayItem(h.id, h.meta)
    if (pictured !== undefined) {
      const which = pictured.length > 0 ? `the fluid ${pictured.map(fluidLabel).join(' or ')}` : 'a fluid no recipe in the book handles'
      return [`- ${h.name} [${itemKey(h)}]${en}: not an item you can hold — NEI's picture of ${which}`]
    }
    const facts: string[] = []
    if (recipes) {
      const made = recipes.makesOf(h.id, h.meta).length
      const used = recipes.usesOf(h.id, h.meta, h.ores).length
      facts.push(made > 0 ? `${made} recipe(s) make it` : 'no recipe makes it', used > 0 ? `used in ${used}` : 'used in none')
    }
    if (h.ores && h.ores.length > 0) facts.push(`ore names: ${h.ores.slice(0, 4).join(', ')}${h.ores.length > 4 ? ` +${h.ores.length - 4}` : ''}`)
    // 凿子的组：它是组里的一种时写出来（这种东西配方册里常常查不到做法）
    const groups = (carving?.groupsOf(h.id, h.meta) ?? []).map((m) => `"${m.group.group}"`)
    if (groups.length > 0) facts.push(`chisel group ${groups.join(', ')}`)
    if (h.variants) facts.push(`${h.variants} variants that differ only in their data (same id/meta)`)
    // 游戏内指南里有讲它的页：写出页名和怎么读
    const guidePage = few ? guideNote(guide, h.id, h.meta) : undefined
    if (guidePage !== undefined) facts.push(guidePage)
    const tooltip = tooltips?.get(h.id, h.meta)
    // 物品多、又是按提示找的：只给对上的那一行
    const hit = matched.get(itemKey(h))
    if (!few && hit && hit.line.length > 0) facts.push(`tooltip${hit.screen === 'tip' ? '' : ` while ${hit.screen === 'shift' ? 'Shift' : 'Ctrl'} is held`} has: "${hit.line.trim()}"`)
    const head = `- ${h.name} [${itemKey(h)}]${en}${facts.length > 0 ? `: ${facts.join('; ')}` : ''}`
    if (!few || !tooltip) return [head]
    tipsShown = true
    return [head, ...tooltipLines(tooltip, h, hits.length === 1)]
  })
  const first = offset + 1
  const head =
    total > hits.length
      ? `${what} matches ${total} items; these are ${first}–${first + hits.length - 1}${tip.length > 0 && query.length === 0 ? '' : ', most alike first'} (page ${page} of ${Math.ceil(total / limit)}). Add a word to narrow it, or ask for the next page.`
      : `${what} matches ${total} item(s)${tip.length > 0 && query.length === 0 ? '' : ', most alike first'}.`
  const tail: string[] = []
  if (tipsShown) tail.push(TOOLTIP_FACT)
  const unitNote = hits.map((h) => {
    const tooltip = tooltips?.get(h.id, h.meta)
    return gtFluidUnitNote(h.id, TIP_SCREENS.flatMap(([key]) => tooltip?.[key] ?? []))
  }).find((note) => note !== undefined)
  if (unitNote) tail.push(unitNote)
  if (!few) {
    const inGuide = guide ? hits.filter((h) => guide.about(h.id, h.meta).length > 0).length : 0
    if (inGuide > 0) tail.push(`${inGuide} of these have a page in the in-game guide: read_guide {id, meta} lists the pages about one.`)
    if (tooltips && hits.some((h) => tooltips.get(h.id, h.meta) !== undefined)) tail.push(`Tooltips (what a player reads hovering over an item) are given when ${FEW_ITEMS} or fewer items are listed: find_item {query: "<id/meta>"} is that one item.`)
  }
  // data：这一页的物品，带各自的全部提示（三个画面，不截）
  const data = {
    total,
    page,
    pages: Math.ceil(total / limit),
    ...(unitNote ? { unitNotes: [unitNote] } : {}),
    items: hits.map((h) => {
      const tooltip = tooltips?.get(h.id, h.meta)
      return { id: h.id, meta: h.meta, name: h.name, ...(h.en !== undefined ? { en: h.en } : {}), ...(h.ores && h.ores.length > 0 ? { ores: h.ores } : {}), ...(tooltip ? { tooltip } : {}) }
    }),
  }
  return { content: [head, ...lines, ...fluidPart, ...tail].join('\n'), data, keepWhole: true }
}

// ── 查做法、查用途 ──

interface Way {
  handler: RecipeHandler
  /** 这种方式下的配方（查做法时去掉了一模一样的）。 */
  recipes: Recipe[]
}

interface RecipeQuery {
  machine?: BlockPos
  tier?: string
  id?: string
  meta?: number
  /** 查的是一种流体：它的名字（中文、英文）或者注册名。 */
  fluid?: string
  way?: string
  contains?: string
  /** 只要设这个编程电路号的配方。 */
  circuit?: number
  page?: number
}

/** 问的是哪样东西：一个物品，或者一种流体。 */
type Asked = { kind: 'item'; id: string; meta: number; info?: PackItemInfo; label: string; note: string } | { kind: 'fluid'; fluid: FluidInfo; label: string; note: string }

/** 这条配方设的编程电路号（没有就是 undefined）。 */
function circuitNumber(r: Recipe): number | undefined {
  for (const s of r.in) {
    const c = circuitOf(s)
    if (c !== undefined) return c
  }
  return undefined
}

/** 几种流体列成一句，带各有多少条配方（让它挑）。 */
function fluidChoices(recipes: RecipeBook, fluids: FluidTable, list: readonly FluidInfo[]): string {
  const shown = list.slice(0, 12).map((f) => `${fluidLabel(f)} (${fluidRefs(recipes, fluids, f.fluid, 'makes').length} recipe(s) make it, ${fluidRefs(recipes, fluids, f.fluid, 'uses').length} use it)`)
  return `${shown.join('; ')}${list.length > 12 ? `; and ${list.length - 12} more` : ''}`
}

/**
 * 把 find_recipes / find_uses 的 id 或 fluid 认成一样东西。
 * fluid：注册名正好对上的就是它；否则按名字找，正好一种就用它，好几种时列出来让它挑。
 * id 是 NEI 的“流体展示”物品时，问的其实是那种流体。
 */
function resolveAsked(packdata: PackData, recipes: RecipeBook, input: RecipeQuery, nm: Namer): Asked | ToolResult {
  const id = input.id?.trim() ?? ''
  const text = input.fluid?.trim() ?? ''
  if ((id.length > 0) === (text.length > 0)) return fail('Give exactly one of "id" (an item) or "fluid" (a fluid: its name, or its internal name such as molten.steel).')
  const fluids = packdata.fluids
  const asFluid = (fluid: FluidInfo, note = ''): Asked => ({ kind: 'fluid', fluid, label: fluidLabel(fluid), note })
  if (text.length > 0) {
    if (!fluids) return fail('No fluid is known on this brain: its recipe book lists none.')
    const direct = fluids.get(text)
    if (direct) return asFluid(direct)
    const found = fluids.search(text)
    const pick = found.exact.length > 0 ? found.exact : found.partial
    if (pick.length === 1) return asFluid(pick[0]!)
    if (pick.length > 1) return fail(`${pick.length} fluids ${found.exact.length > 0 ? 'are named' : 'match'} "${text}": ${fluidChoices(recipes, fluids, pick)}. Give the internal name in the brackets as "fluid".`)
    const near = fluids.closest(text)
    return fail(`No fluid matches "${text}".${near.length > 0 ? ` Names one or two characters away: ${near.map(fluidLabel).join(', ')}.` : ''} A fluid is asked for by its Chinese or English name or its internal name; find_item finds fluids too.`)
  }
  const meta = input.meta ?? 0
  const pictured = fluids?.ofDisplayItem(id, meta)
  if (fluids && pictured !== undefined && pictured.length > 0) {
    const picture = nm.label(id, meta)
    if (pictured.length === 1) return asFluid(pictured[0]!, ` (${picture} is NEI's picture of this fluid, not an item you can hold: this is about the fluid itself.)`)
    return fail(`${picture} is NEI's picture of a fluid, not an item you can hold, and ${pictured.length} fluids have that name: ${fluidChoices(recipes, fluids, pictured)}. Ask with "fluid": the internal name in the brackets.`)
  }
  const item = resolveItem(recipes, { id, ...(input.meta !== undefined ? { meta: input.meta } : {}) }, nm, packdata.carving)
  if ('content' in item) return item
  return { kind: 'item', ...item, label: nm.label(item.id, item.meta), note: '' }
}

/** 用模型给的词挑方式：先当页的编号，再当页名，再看编号或页名里含不含。 */
function pickWays<T extends { handler: RecipeHandler }>(ways: readonly T[], asked: string): T[] {
  const text = asked.trim().toLowerCase()
  const exact = ways.filter((w) => w.handler.key.toLowerCase() === text)
  if (exact.length > 0) return exact
  const named = ways.filter((w) => w.handler.name.toLowerCase() === text)
  if (named.length > 0) return named
  return ways.filter((w) => w.handler.key.toLowerCase().includes(text) || w.handler.name.toLowerCase().includes(text))
}

/** 模型该怎么写这种方式：页名；同名的页不止一个时用页的编号。 */
function wayLabel(h: RecipeHandler, all: readonly { handler: RecipeHandler }[]): string {
  return all.filter((w) => w.handler.name === h.name).length > 1 ? h.key : h.name
}

function slotMatches(slot: RecipeSlot, text: string, nm: Namer): boolean {
  const hit = (id: string, meta: number): boolean => {
    const item = nm.item(id, meta)
    return `${id}/${meta}`.toLowerCase().includes(text) || (item !== undefined && (item.name.toLowerCase().includes(text) || (item.en ?? '').toLowerCase().includes(text)))
  }
  if (slot.kind === 'item') return hit(slot.id, slot.meta) || (slot.name ?? '').toLowerCase().includes(text)
  if (slot.kind === 'ore' && slot.ore.toLowerCase().includes(text)) return true
  return slot.any.some(([id, meta]) => hit(id, meta))
}

function resolveItem(recipes: RecipeBook, input: { id: string; meta?: number }, nm: Namer, carving?: CarvingBook): { id: string; meta: number; info?: PackItemInfo } | ToolResult {
  const id = input.id.trim()
  const meta = input.meta ?? 0
  const info = nm.item(id, meta)
  // 物品表、配方册、凿子的组里都没见过这个 id/meta：多半是写错了
  if (!info && recipes.makesOf(id, meta).length === 0 && recipes.usesOf(id, meta).length === 0 && (carving?.groupsOf(id, meta).length ?? 0) === 0) {
    return fail(`No item ${itemKey({ id, meta })} is known. Get the exact id and meta with find_item (many GregTech items share one id and differ only in meta).`)
  }
  return info ? { id, meta, info } : { id, meta }
}

function pageOf<T>(list: readonly T[], page: number | undefined, size: number): { shown: T[]; page: number; pages: number; first: number } | undefined {
  const pages = Math.max(1, Math.ceil(list.length / size))
  const p = Math.max(1, page ?? 1)
  if (p > pages) return undefined
  return { shown: list.slice((p - 1) * size, p * size), page: p, pages, first: (p - 1) * size + 1 }
}

async function carriedNow(ctx: ToolContext, items: ItemTable | undefined): Promise<Carried | undefined> {
  try {
    const status = await ctx.bridge.botStatus(ctx.botName)
    return status.online === false ? undefined : carried(status.inventory ?? [], items)
  } catch (e) {
    if (e instanceof BridgeError) return undefined
    throw e
  }
}

async function overclockNote(ctx: ToolContext, r: Recipe, input: RecipeQuery): Promise<string> {
  if (!input.machine && !input.tier) return ''
  if (!r.handler.key.startsWith('gt.recipe.') || !r.eut || !r.ticks || r.fake) return ' [overclock unavailable: not a GT base recipe with known EU/t and ticks, or an NEI display-only recipe]'
  try {
    const oc = await ctx.bridge.recipeOverclock({ bot: ctx.botName, recipeKey: r.handler.key, eut: r.eut, ticks: r.ticks, ...(input.machine ? { machine: input.machine } : { tier: input.tier! }) })
    if (oc.unavailable) return ` [overclock unavailable: ${oc.unavailable}]`
    if (oc.ticks === undefined || oc.eut === undefined) return ' [overclock unavailable: game returned no calculation]'
    return ` [NEI prediction: ${oc.ticks} ticks (${oc.ticks / 20} s), ${oc.eut} EU/t; ${oc.scope}; source: ${oc.source}]`
  } catch (e) {
    if (e instanceof BridgeError) return ` [overclock unavailable: ${e.message}]`
    throw e
  }
}

export async function findRecipesLocal(ctx: ToolContext, input: RecipeQuery): Promise<ToolResult | string> {
  const result = await findRecipesInBook(ctx, input)
  if (typeof result !== 'string' && result.isError) return result
  const { items, recipes, packdata } = requireBook(ctx)
  const asked = resolveAsked(packdata, recipes, input, namer(items))
  if ('content' in asked || asked.kind !== 'item') return result
  const vending = recipes.makesOf(asked.id, asked.meta).some((ref) => recipes.handlerOfRecipe(ref)?.key === VENDING_HANDLER)
  const way = input.way?.toLowerCase()
  const h = recipes.handler(VENDING_HANDLER)
  if (!vending || (way && h && !h.name.toLowerCase().includes(way) && !h.key.toLowerCase().includes(way))) return result
  return withTradeRules(ctx, result, [{ id: asked.id, meta: asked.meta }])
}

async function withTradeRules(ctx: ToolContext, result: ToolResult | string, products: { id: string; meta: number }[]): Promise<ToolResult> {
  const base = typeof result === 'string' ? { content: result } : result
  const notes: string[] = []
  const rules: unknown[] = []
  const seen = new Set<string>()
  for (const item of products) {
    const key = itemKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    try {
      const response = await ctx.bridge.recipeTradeRules(item)
      rules.push({ item, ...response })
      notes.push(`Server trade rules for ${key}: ${response.unavailable ?? response.scope}. Source: ${response.source}.`, ...response.trades.map((trade) => JSON.stringify(trade)))
    } catch (e) {
      if (!(e instanceof BridgeError)) throw e
      notes.push(`Trade rules for ${key} were not read: ${e.message}. The exported NEI ingredient list alone does not establish unlocks, non-consumed requirements or cooldown.`)
    }
  }
  if (notes.length > 0) notes.unshift('Vending exchanges are not processing recipes: use the machine\'s own trade interface. Static rules below do not mean this player can trade now. cooldownSeconds is real-time seconds; maxTrades -1 means no total trade limit. Currency values are the native currency units (not necessarily a count of high-denomination coins).')
  return { ...base, content: [base.content, ...notes].join('\n'), data: { ...(base.data as Record<string, unknown> | undefined), tradeRules: rules }, keepWhole: true }
}

async function findRecipesInBook(ctx: ToolContext, input: RecipeQuery): Promise<ToolResult | string> {
  const { items, recipes, packdata } = requireBook(ctx)
  const nm = namer(items)
  const asked = resolveAsked(packdata, recipes, input, nm)
  if ('content' in asked) return asked
  const label = asked.label
  // 问的是物品时的那几样；问的是流体时没有凿子、没有“同一种东西的另一个 id”
  const target = asked.kind === 'item' ? asked : { id: '', meta: 0 }
  // 凿子：它是某个组里的一种时，可以从同组的另一种凿出来。这不是配方，配方册里没有，照实另列
  const carve = asked.kind === 'item' ? chiselMatches(packdata.carving, { id: asked.id, meta: asked.meta, ores: asked.info?.ores ?? [] }, 'made') : []
  const carveData = carve.length > 0 ? { data: { item: { id: target.id, meta: target.meta, name: nm.name(target.id, target.meta) }, chisel: chiselData(carve, nm) } } : {}
  if (input.way !== undefined && isChiselWay(input.way) && carve.length > 0) return { content: chiselDetail(carve, target, label, nm), ...carveData, keepWhole: true }
  // 同一个材料件矿辞名下的别的 id 是同一种东西：做它们的配方也算（高炉出的玄钢锭是 EnderIO 的那个 id）
  const same = asked.kind === 'item' ? nm.interchangeable(asked.id, asked.meta) : undefined
  const twins = (same?.others ?? []).filter((o) => recipes.makesOf(o.id, o.meta).length > 0)
  const refs =
    asked.kind === 'fluid'
      ? fluidRefs(recipes, packdata.fluids, asked.fluid.fluid, 'makes')
      : twins.length === 0
        ? recipes.makesOf(target.id, target.meta)
        : [...new Set([...recipes.makesOf(target.id, target.meta), ...twins.flatMap((o) => recipes.makesOf(o.id, o.meta))])].sort((a, b) => a - b)
  if (refs.length === 0) {
    if (carve.length > 0) {
      return { content: [`No recipe in the recipe book makes ${label}. It is made another way:`, ...chiselSummary(carve, target, label, nm, 'made')].join('\n'), ...carveData, keepWhole: true }
    }
    // 只陈述配方册里有没有：它是这个客户端的 NEI 导出来的，不替它担保“这东西做不出来”
    if (asked.kind === 'fluid') return `The recipe book has no recipe that gives ${label}${asked.note} (the recipe book is what this client's NEI shows, exported). The library function find_uses shows what takes it.`
    return `The recipe book has no recipe that makes ${label} (the recipe book is what this client's NEI shows, exported). The library function find_uses shows what it is used for.`
  }
  // 查的是物品时，每条配方后面算“每个成品耗多少”；流体不算（一条配方出好几种流体，按哪种算都不对）
  const wanted = asked.kind === 'item' ? { target: { id: target.id, meta: target.meta, same: twins } } : {}
  const twinNote = `${asked.note}${twins.length > 0 ? ` Recipes that make ${twins.map((o) => nm.label(o.id, o.meta)).join(', ')} are included: under the ore name ${same!.ore} it is the same thing (GregTech machines and "any ${same!.ore}" recipes take either).` : ''}`
  // 按方式分组，去掉一模一样的
  const ways: Way[] = []
  const seen = new Set<string>()
  let duplicates = 0
  for (const ref of refs) {
    const recipe = recipes.get(ref)
    if (!recipe) continue
    const sig = signature(recipe)
    if (seen.has(sig)) {
      duplicates++
      continue
    }
    seen.add(sig)
    let way = ways.find((w) => w.handler === recipe.handler)
    if (!way) ways.push((way = { handler: recipe.handler, recipes: [] }))
    way.recipes.push(recipe)
  }
  const total = ways.reduce((n, w) => n + w.recipes.length, 0)
  const merged = duplicates > 0 ? ` (${duplicates} exact duplicate(s) in the book are merged)` : ''

  const contains = input.contains?.trim().toLowerCase()
  if (input.way !== undefined || contains || input.circuit !== undefined || input.page !== undefined || input.machine || input.tier) {
    // 具体的配方：按方式、按“原料里含某物”、按编程电路号筛，翻页
    let chosen = ways
    if (input.way !== undefined && input.way.trim().length > 0) {
      chosen = pickWays(ways, input.way)
      if (chosen.length === 0) return fail(`${label} is not made by any way matching "${input.way.trim()}". Its ways: ${ways.map((w) => `"${wayLabel(w.handler, ways)}" (${w.recipes.length})`).join(', ')}${carve.length > 0 ? `, "${CHISEL_WAY}" (chisel group)` : ''}.`)
    }
    let list = chosen.flatMap((w) => w.recipes)
    const inWays = list.length
    if (contains) list = list.filter((r) => r.in.some((s) => slotMatches(s, contains, nm)) || r.fin.some((f) => f.name.toLowerCase().includes(contains) || f.f.toLowerCase().includes(contains)))
    if (input.circuit !== undefined) list = list.filter((r) => circuitNumber(r) === input.circuit)
    const scope = `${chosen.length === ways.length ? '' : ` by ${chosen.map((w) => `"${wayLabel(w.handler, ways)}"`).join(', ')}`}${contains ? ` with an ingredient containing "${input.contains!.trim()}"` : ''}${input.circuit !== undefined ? ` with programmed circuit ${input.circuit}` : ''}`
    if (list.length === 0) return `No recipe for ${label}${scope} (${inWays} recipe(s) before the "contains"${input.circuit !== undefined ? ' and "circuit"' : ''} filter; ${total} in all). Try another word: part of an ingredient's Chinese or English name, id or ore name.`
    const paged = pageOf(list, input.page, RECIPES_PER_PAGE)
    if (!paged) return fail(`There is no page ${input.page}: ${list.length} recipe(s)${scope}, ${Math.ceil(list.length / RECIPES_PER_PAGE)} page(s).`)
    const have = await carriedNow(ctx, items)
    const lines = await Promise.all(paged.shown.map(async (r) => `${chosen.length > 1 ? `[${r.handler.name}] ` : ''}${recipeLine(r, nm, { ...wanted, ...(have ? { have } : {}) })}${await overclockNote(ctx, r, input)}`))
    const range = list.length > paged.shown.length ? `recipes ${paged.first}–${paged.first + paged.shown.length - 1} of ${list.length} (page ${paged.page} of ${paged.pages})` : `${list.length} recipe(s)`
    return {
      content: [`${label}${scope}: ${range}${merged}.${twinNote}`, ...lines, ...(paged.shown.some((r) => r.fake) ? [FAKE_FACT] : []), paged.shown.every((r) => r.handler.key === VENDING_HANDLER) ? 'These are vending exchanges, not craft_item/process_items recipes.' : 'Use a recipe by its # number: craft_item (hand crafting) or process_items (machine).'].join('\n'),
      keepWhole: true,
    }
  }

  // 汇总：每种方式几条、每个成品耗多少、附近做不做得了
  const around = await lookAround(ctx)
  // 有别的 mod 的机器、熔炉这类做法时，看看周围有没有这样的机器（身体不认识它们，要把容器扫一遍照配方册认）
  if (ways.some((w) => isMachineWay(w.handler))) await findOthers(ctx, around)
  const judged = ways
    .map((w, order) => ({ ...w, order, avail: availability(w.handler, w.recipes, around) }))
    // 不排“哪种更好”：照配方册里的先后
    .sort((a, b) => a.order - b.order)
  const lines: string[] = [`${label} can be made ${ways.length} way(s), ${total} recipe(s) in all${merged}${carve.length > 0 ? ', and with a chisel (last entry)' : ''}.${twinNote} Listed by way of making, in the recipe book's order; what stands in your base for each way is stated, nothing is ranked or recommended:`]
  if (around.error) lines.push(`(Which machines and crafting tables are around you could not be checked: ${around.error}.)`)
  else if (around.machinesTotal > around.machines.length) lines.push(`(Only ${around.machines.length} of about ${around.machinesTotal} machines within ${MACHINES_REACH} blocks were checked.)`)
  let anyFake = false
  judged.slice(0, WAYS_SHOWN).forEach((w, n) => {
    const count = w.recipes.length
    lines.push(`${n + 1}. ${w.handler.name}${wayLabel(w.handler, ways) === w.handler.name ? '' : ` (way "${w.handler.key}")`} — ${count} recipe(s); ${w.avail.text}`)
    const shown = count <= WAY_RECIPES_SHOWN ? w.recipes : w.recipes.slice(0, 2)
    // 这种方式附近有机器时，逐条看这条配方它做不做得了（同一台高炉，炉温够做这条不够做那条）
    const candidates = wayKind(w.handler) === 'machine' && !around.error ? around.machines.filter((m) => runsWay(m, w.handler)) : []
    for (const r of shown) {
      if (r.fake) anyFake = true
      const blocked = candidates.length > 0 && w.avail.rank === 0 ? candidates.map((m) => machineProblems(m, r)) : []
      const cannot = blocked.length > 0 && blocked.every((p) => p.length > 0) ? ` [NOT on the machine(s) here: ${blocked[0]!.join(', ')}]` : ''
      lines.push(`   ${recipeLine(r, nm, wanted)}${cannot}${fluidFact(r, candidates)}`)
    }
    if (count > shown.length) {
      lines.push(`   … ${count - shown.length} more recipe(s) of this way are not shown (often one per material). See them with way "${wayLabel(w.handler, ways)}", narrowed with "contains" (a word of an ingredient), page by page.`)
    }
  })
  if (judged.length > WAYS_SHOWN) {
    lines.push(`${judged.length - WAYS_SHOWN} more way(s) are not shown: ${judged.slice(WAYS_SHOWN).map((w) => `"${wayLabel(w.handler, ways)}" (${w.recipes.length})`).join(', ')}. Ask for one with "way".`)
  }
  if (carve.length > 0) {
    const [first, ...rest] = chiselSummary(carve, target, label, nm, 'made')
    lines.push(`${Math.min(judged.length, WAYS_SHOWN) + 1}. ${first}`, ...rest)
  }
  if (anyFake) lines.push(FAKE_FACT)
  lines.push(
    '"CAN RUN NOW" states only this: a machine of that kind stands in the base, has power, is not switched off, and its tier (voltage, coil heat) covers the least demanding of those recipes. "CAN TRY" is a machine whose state cannot be read. Neither says anything about the ingredients (find_in_storage) or about which way is better; a fluid a recipe needs is stated in brackets after it, from what the machine\'s tanks or input hatches hold now. For supported crafting or machine recipes, use the # number with craft_item or process_items; other pages may require different player actions.',
  )
  return { content: lines.join('\n'), ...carveData, keepWhole: true }
}

/** 一条配方的数据形式，给程序用（find_uses 的 data.recipes）。count 为 0 的原料是要放进去但不消耗的（编程电路、模具）。 */
export function recipeData(r: Recipe, nm: Namer): Record<string, unknown> {
  const slot = (s: RecipeSlot): Record<string, unknown> => ({
    ...(s.kind === 'item' ? { id: s.id, ...(s.meta === ANY_META ? {} : { meta: s.meta }) } : s.kind === 'ore' ? { ore: s.ore } : { any: s.any.map(([id, meta]) => itemKey({ id, meta })) }),
    name: slotName(s, nm, false),
    count: s.n,
  })
  const fluid = (f: { f: string; name: string; mb: number }): Record<string, unknown> => ({ fluid: f.f, name: f.name, mb: f.mb })
  return {
    recipe: r.ref,
    way: r.handler.name,
    ...(r.handler.key === VENDING_HANDLER ? { inputSemantics: 'NEI requirements, including retained items; see tradeRules inputs/nonConsumedItems for consumption' } : {}),
    in: mergedSlots(r.in).map(slot),
    out: r.out.map((o) => ({ id: o.id, meta: o.meta, name: o.name ?? nm.name(o.id, o.meta), count: o.n, ...(o.chance !== undefined ? { chance: o.chance } : {}) })),
    ...(r.fin.length > 0 ? { fluidsIn: r.fin.map(fluid) } : {}),
    ...(r.fout.length > 0 ? { fluidsOut: r.fout.map(fluid) } : {}),
    ...(r.eut !== undefined ? { eut: r.eut } : {}),
    ...(r.ticks !== undefined ? { ticks: r.ticks } : {}),
    // 游戏标成“NEI 里显示用的”（见 FAKE_FACT）
    ...(r.fake ? { fake: true } : {}),
  }
}

/**
 * 查用途。data（给程序用）：item 是问的那样东西，total 是用到它的配方数；
 * 只给 id/meta 时 ways 是每种方式各有几条（全部方式，不止文字里列出来的那些）；给了 way / contains / page 时 recipes 是这一页的配方。
 */
export async function findUsesLocal(ctx: ToolContext, input: RecipeQuery): Promise<ToolResult | string> {
  const { items, recipes, packdata } = requireBook(ctx)
  const nm = namer(items)
  const asked = resolveAsked(packdata, recipes, input, nm)
  if ('content' in asked || asked.kind !== 'item') return findIngredientUses(ctx, input)
  const performed = recipes.performedBy(asked.id, asked.meta)
  if (performed.length === 0) return findIngredientUses(ctx, input)
  const chosen = input.way ? pickWays(performed, input.way) : performed
  const detail = input.way !== undefined || input.page !== undefined || input.contains !== undefined || input.circuit !== undefined
  if (detail && chosen.length === 0) return findIngredientUses(ctx, input)
  // Preserve the ingredient-use fields; machine/catalyst recipes live in their own additive section.
  const baseResult = await findIngredientUses(ctx, input)
  const base = typeof baseResult === 'string' ? { content: baseResult } : baseResult
  const { isError: ingredientFailed, ...ingredientResult } = base
  const lines = ['As a machine / NEI recipe catalyst (not consumed as an ingredient):']
  const ways = performed.map((w) => ({ way: w.handler.key, name: w.handler.name, recipes: w.refs.length }))
  let shown: Recipe[] = []
  let total = performed.reduce((n, w) => n + w.refs.length, 0)
  let page = 1, pages = 1
  let machineError: string | undefined
  if (detail) {
    const contains = input.contains?.trim().toLowerCase()
    const list = chosen.flatMap((w) => w.refs).filter((ref) => {
      if (!contains && input.circuit === undefined) return true
      const r = recipes.get(ref)
      return r && (input.circuit === undefined || circuitNumber(r) === input.circuit) && (!contains || r.in.some((s) => slotMatches(s, contains, nm)) || r.out.some((o) => slotMatches({ kind: 'item', ...o }, contains, nm)))
    })
    const paged = pageOf(list, input.page, RECIPES_PER_PAGE)
    total = list.length
    if (!paged) {
      machineError = `There is no machine-recipe page ${input.page}: ${total} recipe(s).`
      page = input.page ?? 1
      pages = Math.max(1, Math.ceil(total / RECIPES_PER_PAGE))
      lines.push(machineError)
    } else {
      page = paged.page; pages = paged.pages
      shown = paged.shown.flatMap((ref) => { const r = recipes.get(ref); return r ? [r] : [] })
      lines.push(`${total} recipe(s); page ${page} of ${pages}.`, ...shown.map((r) => `[${r.handler.name}] ${recipeLine(r, nm)}`))
    }
  } else {
    lines.push(...ways.map((w) => `- ${w.name}: ${w.recipes} recipe(s); way "${w.way}".`), 'Give way, contains (product or ingredient), and page to inspect these machine recipes separately from ingredient uses.')
  }
  const machineHasResults = machineError === undefined && total > 0
  let result: ToolResult = {
    ...ingredientResult,
    ...(ingredientFailed && !machineHasResults ? { isError: true } : {}),
    content: [ingredientFailed ? `Ingredient-use section: ${base.content}` : base.content, ...lines].join('\n'),
    data: {
      ...(base.data as Record<string, unknown> | undefined),
      ...(ingredientFailed ? { ingredientError: base.content } : {}),
      performedBy: { total, ways, page, pages, recipes: shown.map((r) => recipeData(r, nm)), ...(machineError ? { error: machineError } : {}) },
    },
    keepWhole: true,
  }
  const products = shown.filter((r) => r.handler.key === VENDING_HANDLER).flatMap((r) => r.out)
  if (products.length > 0) result = await withTradeRules(ctx, result, products)
  return result
}

async function findIngredientUses(ctx: ToolContext, input: RecipeQuery): Promise<ToolResult | string> {
  const { items, recipes, packdata } = requireBook(ctx)
  const nm = namer(items)
  const asked = resolveAsked(packdata, recipes, input, nm)
  if ('content' in asked) return asked
  const label = asked.label
  const target = asked.kind === 'item' ? asked : { id: '', meta: 0 }
  let refs: number[]
  if (asked.kind === 'fluid') {
    refs = fluidRefs(recipes, packdata.fluids, asked.fluid.fluid, 'uses')
  } else {
    // 点名要“同一种东西的另一个 id”的机器配方也算用到它
    const same = nm.interchangeable(asked.id, asked.meta)
    const own = recipes.usesOf(asked.id, asked.meta, asked.info?.ores ?? [])
    refs = same ? [...new Set([...own, ...same.others.flatMap((o) => recipes.usesOf(o.id, o.meta))])].sort((a, b) => a - b) : own
  }
  // data 里问的是哪样东西：物品在 item，流体在 fluid
  const item = asked.kind === 'item' ? { item: { id: asked.id, meta: asked.meta, name: nm.name(asked.id, asked.meta) } } : { fluid: { ...asked.fluid } }
  // 凿子：它在某个组里（或者带着某个组认的矿辞名）时，能凿成那个组里别的方块。不是配方，照实另列
  const carve = asked.kind === 'item' ? chiselMatches(packdata.carving, { id: asked.id, meta: asked.meta, ores: asked.info?.ores ?? [] }, 'uses') : []
  const carveData = carve.length > 0 ? { chisel: chiselData(carve, nm) } : {}
  if (input.way !== undefined && isChiselWay(input.way) && carve.length > 0) return { content: chiselDetail(carve, target, label, nm), data: { ...item, total: refs.length, ...carveData }, keepWhole: true }
  if (refs.length === 0) {
    if (carve.length > 0) return { content: [`Nothing in the recipe book uses ${label} as an ingredient. It has another use:`, ...chiselSummary(carve, target, label, nm, 'uses').map((line) => (line.startsWith(' ') ? line : `- ${line}`))].join('\n'), data: { ...item, total: 0, ways: [], ...carveData }, keepWhole: true }
    return { content: `Nothing in the recipe book uses ${label} as an ingredient.${asked.note}`, data: { ...item, total: 0, ways: [] } }
  }
  // 用到它的配方可以上万条：分组只看每条属于哪一页，不读配方本身
  const groups = new Map<RecipeHandler, number[]>()
  for (const ref of refs) {
    const h = recipes.handlerOfRecipe(ref)
    if (!h) continue
    const list = groups.get(h)
    if (list) list.push(ref)
    else groups.set(h, [ref])
  }
  const ways = [...groups.entries()].map(([handler, list]) => ({ handler, refs: list })).sort((a, b) => b.refs.length - a.refs.length)

  const contains = input.contains?.trim().toLowerCase()
  if (input.way !== undefined || contains || input.circuit !== undefined || input.page !== undefined) {
    let chosen = ways
    if (input.way !== undefined && input.way.trim().length > 0) {
      chosen = pickWays(ways, input.way)
      if (chosen.length === 0) return fail(`${label} is not used by any way matching "${input.way.trim()}". Ways that use it: ${ways.slice(0, 40).map((w) => `"${wayLabel(w.handler, ways)}" (${w.refs.length})`).join(', ')}${ways.length > 40 ? `, and ${ways.length - 40} more` : ''}${carve.length > 0 ? `, "${CHISEL_WAY}" (chisel group)` : ''}.`)
    }
    let list = chosen.flatMap((w) => w.refs)
    const inWays = list.length
    const scope = `${chosen.length === ways.length ? '' : ` by ${chosen.map((w) => `"${wayLabel(w.handler, ways)}"`).join(', ')}`}${contains ? ` whose product or other ingredient contains "${input.contains!.trim()}"` : ''}${input.circuit !== undefined ? ` with programmed circuit ${input.circuit}` : ''}`
    let loaded: Map<number, Recipe> | undefined
    if (contains || input.circuit !== undefined) {
      // 要看内容才筛得了：这一步把候选的都读一遍（上万条也就一两百毫秒）
      loaded = new Map()
      list = list.filter((ref) => {
        const r = recipes.get(ref)
        if (!r) return false
        const hit =
          (!contains ||
            r.out.some((o) => slotMatches({ kind: 'item', id: o.id, meta: o.meta, n: o.n, ...(o.name ? { name: o.name } : {}) }, contains, nm)) ||
            r.in.some((s) => slotMatches(s, contains, nm)) ||
            [...r.fin, ...r.fout].some((f) => f.name.toLowerCase().includes(contains) || f.f.toLowerCase().includes(contains))) &&
          (input.circuit === undefined || circuitNumber(r) === input.circuit)
        if (hit) loaded!.set(ref, r)
        return hit
      })
    }
    if (list.length === 0) return { content: `No recipe uses ${label}${scope} (${inWays} before the "contains"${input.circuit !== undefined ? ' and "circuit"' : ''} filter; ${refs.length} in all).`, data: { ...item, total: 0, page: 1, pages: 1, recipes: [] } }
    const paged = pageOf(list, input.page, RECIPES_PER_PAGE)
    if (!paged) return fail(`There is no page ${input.page}: ${list.length} recipe(s)${scope}, ${Math.ceil(list.length / RECIPES_PER_PAGE)} page(s).`)
    const lines: string[] = []
    const shown: Record<string, unknown>[] = []
    let usesFake = false
    for (const ref of paged.shown) {
      const r = loaded?.get(ref) ?? recipes.get(ref)
      if (!r) continue
      lines.push(`${chosen.length > 1 ? `[${r.handler.name}] ` : ''}${recipeLine(r, nm)}`)
      shown.push(recipeData(r, nm))
      if (r.fake) usesFake = true
    }
    if (usesFake) lines.push(FAKE_FACT)
    const range = list.length > paged.shown.length ? `recipes ${paged.first}–${paged.first + paged.shown.length - 1} of ${list.length} (page ${paged.page} of ${paged.pages})` : `${list.length} recipe(s)`
    return { content: [`Recipes that use ${label}${scope}: ${range}.${asked.note}`, ...lines].join('\n'), data: { ...item, total: list.length, page: paged.page, pages: paged.pages, recipes: shown }, keepWhole: true }
  }

  const lines: string[] = [`${label} is an ingredient of ${refs.length} recipe(s), in ${ways.length} way(s) (the same recipe can be listed more than once in the book):${asked.note}`]
  for (const w of ways.slice(0, USE_WAYS_SHOWN)) {
    // 每种方式举几个产物当例子
    const examples: string[] = []
    for (const ref of w.refs) {
      const r = recipes.get(ref)
      const first = r?.out[0]
      // 只出流体的配方（蒸馏）：拿它出的第一种流体当例子
      const name = first ? (first.name ?? nm.name(first.id, first.meta)) : r?.fout[0]?.name
      if (name && !examples.includes(name)) examples.push(name)
      if (examples.length >= 3) break
    }
    lines.push(`- ${w.handler.name}${wayLabel(w.handler, ways) === w.handler.name ? '' : ` (way "${w.handler.key}")`}: ${w.refs.length} recipe(s)${examples.length > 0 ? `, e.g. makes ${examples.join(', ')}` : ''}`)
  }
  if (ways.length > USE_WAYS_SHOWN) lines.push(`- … and ${ways.length - USE_WAYS_SHOWN} more way(s) with ${ways.slice(USE_WAYS_SHOWN).reduce((n, w) => n + w.refs.length, 0)} recipe(s): ${ways.slice(USE_WAYS_SHOWN).map((w) => `"${wayLabel(w.handler, ways)}"`).join(', ')}`)
  lines.push('See the recipes with "way" (one of the names above), narrowed with "contains" (a word of the product or of another ingredient) and "circuit" (the programmed circuit number), page by page.')
  if (carve.length > 0) lines.push('Besides the recipes:', ...chiselSummary(carve, target, label, nm, 'uses').map((line) => (line.startsWith(' ') ? line : `- ${line}`)))
  return { content: lines.join('\n'), data: { ...item, total: refs.length, ways: ways.map((w) => ({ way: wayLabel(w.handler, ways), name: w.handler.name, recipes: w.refs.length })), ...carveData }, keepWhole: true }
}

// ── 把一条配方变成任务的参数 ──

export type GridCell = null | { id: string; meta?: number } | { ore: string }

function cellOf(slot: RecipeSlot, have: Carried | undefined): GridCell {
  if (slot.kind === 'ore') return { ore: slot.ore }
  if (slot.kind === 'item') return slot.meta === ANY_META ? { id: slot.id } : { id: slot.id, meta: slot.meta }
  // 几种都行又没有矿辞名：身上有哪种用哪种，都没有就写第一种（任务会报缺什么）
  const pick = slot.any.find(([id, meta]) => (have?.of(id, meta) ?? 0) > 0) ?? slot.any[0]!
  return pick[1] === ANY_META ? { id: pick[0] } : { id: pick[0], meta: pick[1] }
}

/** 没有指定位置的原料按这个顺序占格子（NEI 画无序合成也是这个顺序）：前四样正好摆成 2×2，随身的合成格就做得了。 */
const FREE_CELLS = [0, 1, 3, 4, 6, 7, 2, 5, 8]

/**
 * 合成任务的摆法：3×3 的 9 格，一行一行数。配方册里带位置（g）的每格放在它自己的位置；不带位置的（无序合成）依次占空着的格子。
 */
export function craftGrid(recipe: Recipe, have?: Carried): GridCell[] {
  const grid: GridCell[] = Array.from({ length: 9 }, () => null)
  for (const slot of recipe.in) if (slot.g !== undefined && slot.g < 9) grid[slot.g] = cellOf(slot, have)
  let next = 0
  for (const slot of recipe.in) {
    if (slot.g !== undefined) continue
    for (let n = 0; n < Math.max(1, slot.n); n++) {
      while (next < 9 && grid[FREE_CELLS[next]!] !== null) next++
      if (next < 9) grid[FREE_CELLS[next]!] = cellOf(slot, have)
    }
  }
  return grid
}

export interface ProcessPlan {
  /**
   * 要放进机器的东西：消耗的原料乘上轮数，模具模头这类不消耗的各 1 个、带 stays（身体据此知道放下就走的那一批什么时候算做完：
   * 不消耗的留在原料格里不算没做完）。
   */
  inputs: { id: string; meta?: number; count: number; stays?: true }[]
  /**
   * 配方要的编程电路号（不当物品去找，由 circuit 参数设）。GregTech 的配方不要电路的是 0（清掉）：机器上留着的电路会让同一批料
   * 凑成另一条配方（意见簿 f5：组装机留着电路 1，铁杆 + 铁环要做车轮，它拿铁杆按“铁杆 + 电路 1”做了铁栅栏）；没有电路设置的
   * GregTech 机器，身体当 0 已经是这样。别的机器（熔炉、别的 mod 的）没有这个设置，不带。
   */
  circuit?: number
  /** 预期的产物（多方块机器的输出总线不留东西时，身体靠它去箱子里取；GregTech 机器做出来的一样都不是它们时，任务失败）。 */
  expect: { id: string; meta?: number; count: number }[]
  /** 配方要的流体：要么机器已经接好，要么带着装了流体的单元用 fluids 给。 */
  fluids: { f: string; name: string; mb: number }[]
}

/** moldInside：配方要的模具、模头（不消耗的那格）已经在机器里了，不用带、不用放。 */
export function processPlan(recipe: Recipe, rounds: number, have?: Carried, items?: ItemTable, moldInside = false): ProcessPlan {
  const plan: ProcessPlan = { inputs: [], ...(recipe.handler.gregtech ? { circuit: 0 } : {}), expect: [], fluids: recipe.fin.map((f) => ({ f: f.f, name: f.name, mb: f.mb * rounds })) }
  for (const slot of mergedSlots(recipe.in)) {
    const circuit = circuitOf(slot)
    if (circuit !== undefined) {
      plan.circuit = circuit
      continue
    }
    if (slot.n === 0 && moldInside) continue
    // 模具、模头这类不消耗的放 1 个；消耗的乘上轮数
    const count = slot.n === 0 ? 1 : slot.n * rounds
    const stays = slot.n === 0 ? { stays: true as const } : {}
    if (slot.kind === 'item') {
      // 配方点名的那个 id 身上不够、而同一个材料件矿辞名下的另一种够：放那一种（机器当它们是同一种东西）
      const ore = have && slot.meta !== ANY_META && have.of(slot.id, slot.meta) < count ? unifiedOre(items?.get(slot.id, slot.meta)) : undefined
      const twin = ore ? have!.underOre(ore).find((x) => x.count >= count && !(x.id === slot.id && x.meta === slot.meta)) : undefined
      if (twin) plan.inputs.push({ id: twin.id, meta: twin.meta, count, ...stays })
      else plan.inputs.push({ id: slot.id, ...(slot.meta === ANY_META ? {} : { meta: slot.meta }), count, ...stays })
      continue
    }
    // 几种都行的（矿辞名或一组物品）：身上有哪种放哪种，都没有就写列出来的第一种
    const pick = slot.any.find(([id, meta]) => (have?.of(id, meta) ?? 0) > 0) ?? slot.any[0]
    if (pick) plan.inputs.push({ id: pick[0], ...(pick[1] === ANY_META ? {} : { meta: pick[1] }), count, ...stays })
  }
  for (const o of recipe.out) {
    // 有概率才出的不算进“一定要取回来的”
    if (o.chance === undefined) plan.expect.push({ id: o.id, ...(o.meta === ANY_META ? {} : { meta: o.meta }), count: o.n * rounds })
  }
  return plan
}
