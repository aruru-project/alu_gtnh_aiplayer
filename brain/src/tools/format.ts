// 把协议数据排成给模型看的紧凑文本。agent 的状态快照和工具结果共用。

import type {
  AttachedBlock,
  AutoOutput,
  BlueprintByHand,
  BlueprintCheck,
  BlueprintEntry,
  BlueprintMaterial,
  BlueprintObstacle,
  BotStatus,
  ContainerInfo,
  Cover,
  EntityInfo,
  InventoryItem,
  Item,
  ItemSearchHit,
  MachineHatch,
  MachineInfo,
  MachineRecipe,
  PlayerView,
  Protection,
  QuestDetail,
  QuestHit,
  QuestItem,
  QuestLine,
  RecipeFindResult,
  RecipeIngredient,
  ScanResult,
  ServerInfo,
  StockPlace,
  StockResult,
  Tank,
  TaskInfo,
  Vec3,
  WornItem,
} from '../bridge/protocol.ts'
import { isRecord } from '../util.ts'

/** 超长截断，并说明截掉了多少。 */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n…[truncated: ${text.length - max} more characters]`
}

export function compactJson(value: unknown, max = 400): string {
  let s: string
  try {
    s = JSON.stringify(value) ?? 'null'
  } catch {
    s = String(value)
  }
  return s.length > max ? `${s.slice(0, max)}…` : s
}

export function dimName(dim: number | undefined): string {
  if (dim === undefined) return 'unknown dimension'
  if (dim === 0) return 'overworld (dim 0)'
  if (dim === -1) return 'nether (dim -1)'
  if (dim === 1) return 'the end (dim 1)'
  return `dim ${dim}`
}

export function formatPos(p: { x: number; y: number; z: number } | undefined): string {
  if (!p) return '(?)'
  return `(${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)})`
}

/** 物品的写法：id，meta 不为 0 时写成 id/meta。 */
export function itemKey(item: { id: string; meta?: number }): string {
  return item.meta ? `${item.id}/${item.meta}` : item.id
}

export interface MergedItem {
  fluidContainer?: Tank
  id: string
  meta: number
  count: number
  name?: string
  /** 同种物品里最低的剩余耐久（仅工具）。 */
  minDurability?: number
  damageRanges?: { min: number; max: number; limit: number }[]
}

/** 按物品（id + meta）合并数量。 */
export function mergeItems(items: readonly (Item | InventoryItem)[]): MergedItem[] {
  const map = new Map<string, MergedItem>()
  for (const it of items) {
    if (!it || typeof it.id !== 'string') continue
    const key = itemKey(it) + (it.fluidContainer ? JSON.stringify(it.fluidContainer) : '')
    const count = typeof it.count === 'number' ? it.count : 1
    let m = map.get(key)
    if (!m) {
      m = { id: it.id, meta: it.meta ?? 0, count: 0 }
      if (it.name) m.name = it.name
      if (it.fluidContainer) m.fluidContainer = it.fluidContainer
      map.set(key, m)
    }
    m.count += count
    const durability = (it as InventoryItem).durability
    if (typeof durability === 'number') m.minDurability = Math.min(m.minDurability ?? 1, durability)
    if (typeof it.rawDamage === 'number' && typeof it.maxDamage === 'number') {
      const ranges = m.damageRanges ??= []
      const range = ranges.find((r) => r.limit === it.maxDamage)
      if (range) { range.min = Math.min(range.min, it.rawDamage); range.max = Math.max(range.max, it.rawDamage) }
      else ranges.push({ min: it.rawDamage, max: it.rawDamage, limit: it.maxDamage })
    }
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.id.localeCompare(b.id))
}

/**
 * 显示名是不是一个没翻译的语言键（GregTech 的物品在服务器端常常这样，如 gt.metaitem.01.32764.name）。
 * 这种名字对模型没用，还会让它误以为那就是物品的名字。
 */
export function isUntranslatedName(name: string): boolean {
  return /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/.test(name)
}

/** 给人和模型看的显示名；没有或没翻译时返回 undefined。 */
export function displayName(name: string | undefined): string | undefined {
  return name && name.length > 0 && !isUntranslatedName(name) ? name : undefined
}

/** 物品表里查名字用的接口（packdata 的 ItemTable 满足）。 */
export interface LocalNames {
  get(id: string, meta?: number): { name: string; en?: string; variants?: number } | undefined
  byEnglishName(id: string, english: string): { name: string } | undefined
  /** 只有英文名、没有 id 的东西（接着的管道、东西所在的容器）：整张表里英文名正好是它的那个。 */
  byEnglishNameAlone?(english: string): { name: string } | undefined
}

/**
 * 本地物品表（中文名）。大脑启动时设一次（main.ts）；没设（没有本地资料）时，名字就用服务器给的英文名。
 * 放在模块里而不是一层层传：服务器回来的东西到处都在排版（背包、箱子、任务结果、事件），每一处都该用同一份名字。
 */
let localNames: LocalNames | undefined

/** 流体表里查名字用的接口（packdata 的 FluidTable 满足）：注册名 → 中文名、英文名。 */
export interface LocalFluids {
  get(fluid: string): { name: string; en?: string } | undefined
}

let localFluids: LocalFluids | undefined

export function useLocalNames(names: LocalNames | undefined, fluids?: LocalFluids): void {
  localNames = names
  localFluids = fluids
}

/**
 * 一种流体给模型看的名字：本地资料里有就用游戏里的中文名，没有就用身体给的（英文），再没有就是注册名。
 * fluid 是注册名（molten.steel），given 是身体给的显示名。
 */
export function fluidName(fluid: string | undefined, given?: string): string {
  return (fluid !== undefined ? localFluids?.get(fluid)?.name : undefined) ?? displayName(given) ?? fluid ?? 'fluid'
}

/** 一个流体罐：有多少、能装多少、是什么（带注册名，查配方用得上）；空罐只有容量。 */
export function tankText(t: Tank): string {
  const capacity = typeof t.capacity === 'number' ? t.capacity : undefined
  if (t.fluid === undefined || !((t.amount ?? 0) > 0)) return `empty${capacity !== undefined ? ` (holds up to ${capacity} mB)` : ''}`
  return `${t.amount}${capacity !== undefined ? ` of ${capacity}` : ''} mB ${fluidName(t.fluid, t.name)} [fluid ${t.fluid}]`
}

/** 一个方块的全部流体罐写成一句；没有罐是空串。 */
export function tanksText(tanks: readonly Tank[] | undefined): string {
  if (!tanks || tanks.length === 0) return ''
  return `${tanks.length === 1 ? 'tank' : 'tanks'}: ${tanks.map(tankText).join('; ')}`
}

/** 覆盖板里的东西怎么拿：好几处结果的末尾用同一句。 */
export const COVER_NOTE =
  'What a cover holds is not in the block\'s own slots: it is behind the cover\'s own screen, opened by sneaking and right-clicking that face. deposit_items / withdraw_items reach it with container {x, y, z, side, sneak: true}; open_screen with "at", "side" and sneak: true shows it.'

/** 一块覆盖板写成一句：哪个面、是什么、能装东西的还有装着什么。 */
export function coverText(c: Cover, itemLimit = 12): string {
  const what = c.id !== undefined ? `${nameOf(c) ?? c.id} [${itemKey({ id: c.id, meta: c.meta ?? 0 })}]` : (displayName(c.name) ?? 'a cover')
  let s = `cover on its ${c.side} face: ${what}`
  if (c.slots !== undefined) {
    const merged = mergeItems(c.items ?? [])
    const hidden = Math.max(0, merged.length - itemLimit) + count(c.moreKinds)
    const listed = merged.slice(0, itemLimit).map(formatItem).join(', ')
    s += `, ${c.usedSlots ?? '?'}/${c.slots} slots used: ${merged.length === 0 && hidden === 0 ? 'empty' : `${listed}${hidden > 0 ? `${listed ? ', ' : ''}… and ${hidden} more kinds` : ''}`}`
  } else if (c.screen === true) s += ' (has a screen of its own)'
  return s
}

/** 有没有哪块覆盖板是能装东西的（要不要在结果末尾说怎么拿）。 */
export const holdsCoverItems = (x: { covers?: readonly Cover[] }): boolean => (x.covers ?? []).some((c) => c.slots !== undefined)

/**
 * 一样东西给模型看的名字：有本地物品表就用中文名，否则是服务器给的英文名。
 * - 先拿服务器给的英文名在同一个 id 下对（世界里的方块、带附加数据的物品只有这个办法对得准）；
 * - 再按 id + meta 查（block 为 true 时不查：方块的 meta 是朝向之类，不是物品的 meta）。
 *   同一个 id + meta 下有好几种只靠附加数据区分的变体（匠魂工具每种材质一个）时，表里的名字只是其中一种的：
 *   服务器给了名字又和表里的对不上，说明手里这件是另一种变体，用服务器给的（英文但是准的）；
 * - 还对不上、或者压根没有 id（身体只报了名字：接着的管道、东西所在的容器），拿英文名在整张表里对；
 * - 都没有就是服务器给的名字（没翻译的语言键不算名字）。
 */
export function nameOf(x: { id?: unknown; meta?: unknown; name?: unknown }, opts: { block?: boolean } = {}): string | undefined {
  const server = typeof x.name === 'string' ? displayName(x.name) : undefined
  if (localNames && typeof x.id === 'string') {
    const byName = server !== undefined ? localNames.byEnglishName(x.id, server) : undefined
    if (byName) return byName.name
    if (!opts.block) {
      const exact = localNames.get(x.id, typeof x.meta === 'number' ? x.meta : undefined)
      if (exact && !(exact.variants && server !== undefined)) return exact.name
    }
  }
  if (localNames && server !== undefined) {
    const alone = localNames.byEnglishNameAlone?.(server)
    if (alone) return alone.name
  }
  return server
}

/**
 * 任务结果、错误详情这类原样给模型看的 JSON：里面带 id 的东西补上（或换成）本地物品表的名字。
 * 没有本地物品表时原样返回。
 */
export function withLocalNames(value: unknown, depth = 0): unknown {
  if (!localNames || depth > 6 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => withLocalNames(v, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) out[k] = withLocalNames(v, depth + 1)
  const thing = value as { id?: unknown; meta?: unknown; name?: unknown }
  if (typeof thing.id === 'string' && thing.id.includes(':')) {
    const name = nameOf(thing)
    if (name !== undefined) out.name = name
  }
  return out
}

/**
 * 工具结果的 data（给它写的程序用的那一份）里的名字：凡是带 id 的东西（物品、方块、容器、机器），name 换成游戏里的中文名，
 * 身体给的英文名留在 en 里。全局一个规矩：name 是游戏里看到的名字，en 是英文原名（和本地物品表、任务书的写法一致）。
 * 文字结果里早就是中文名了；data 不换的话，程序统计完只能自己翻译，译出来的未必是游戏里的叫法。
 * 没有本地物品表、或者这样东西表里查不到时原样不动。接着的管道（attached）只有名字没有 id，也照名字换。
 * 只换本来就带着名字的：没有 name 的东西（一个只有 id、meta、count 的清单项）不添字段，形状不变。
 */
export function dataWithLocalNames(value: unknown, depth = 0, key = ''): unknown {
  if ((!localNames && !localFluids) || depth > 10 || value === null || typeof value !== 'object') return value
  // 一个方块自己存的数据、自己说的话（inspect_block 的 detail）是原文，一个字都不动
  if (key === 'saved' || key === 'says') return value
  if (Array.isArray(value)) {
    // 一长串数字（每格一个下标的 cells、runs）不用看
    if (typeof value[0] === 'number') return value
    return value.map((v) => dataWithLocalNames(v, depth + 1, key))
  }
  const thing = value as { id?: unknown; meta?: unknown; name?: unknown; en?: unknown; x?: unknown; count?: unknown; fluid?: unknown; fluidName?: unknown; fluidEn?: unknown }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) out[k] = dataWithLocalNames(v, depth + 1, k)
  // 流体（罐、输入输出仓里的）：同一个规矩，名字是游戏里的中文名，身体给的英文名留在 en（仓上是 fluidEn）
  if (typeof thing.fluid === 'string') {
    const local = localFluids?.get(thing.fluid)?.name
    if (local !== undefined) {
      if (typeof thing.fluidName === 'string') {
        if (local !== thing.fluidName && thing.fluidEn === undefined) out.fluidEn = thing.fluidName
        out.fluidName = local
      } else if (typeof thing.name === 'string' && typeof thing.id !== 'string') {
        if (local !== thing.name && thing.en === undefined) out.en = thing.name
        out.name = local
      }
    }
    if (typeof thing.id !== 'string') return out
  }
  const named = typeof thing.id === 'string' && thing.id.includes(':')
  // 名字已经不是英文的（工具自己从本地资料里取的中文名、带着编号的写法）就不动它
  if (typeof thing.name === 'string' && /^[\x20-\x7e]*$/.test(thing.name) && (named || key === 'attached')) {
    // 世界里的方块（有坐标、没有数量）：meta 是朝向之类，不按物品的 meta 查
    const block = typeof thing.x === 'number' && typeof thing.count !== 'number'
    const local = nameOf(thing, { block })
    if (local !== undefined && local !== thing.name) {
      const english = typeof thing.name === 'string' ? displayName(thing.name) : undefined
      if (english !== undefined && thing.en === undefined) out.en = english
      out.name = local
    }
  }
  return out
}

export function formatItem(m: MergedItem): string {
  let s = `${m.count}× ${itemKey(m)}`
  const name = nameOf(m)
  if (name) s += ` "${name}"`
  if (m.minDurability !== undefined) s += ` (${Math.round(m.minDurability * 100)}% durability)`
  if (m.damageRanges?.length) s += ` [raw damage ${m.damageRanges.map((r) => `${r.min}${r.max !== r.min ? `–${r.max}` : ''}/${r.limit}`).join(', ')}]`
  if (m.fluidContainer) s += ` {container: ${tankText(m.fluidContainer)}}`
  return s
}

export function formatItems(items: readonly (Item | InventoryItem)[], limit: number): string {
  const merged = mergeItems(items)
  if (merged.length === 0) return 'empty'
  const shown = merged.slice(0, limit).map(formatItem).join(', ')
  return merged.length > limit ? `${shown}, … and ${merged.length - limit} more kinds` : shown
}

export const SKIPPED_EXAMPLES_SHOWN = 5

/**
 * 任务结果给模型看之前先收一收：区域任务的 skippedExamples 是一串坐标，只留前几个并说明还有多少。
 * 其余字段（removed、placed、skipped、freeSlots、level、clearedDownTo、moved、missing……）原样保留。
 */
export function trimTaskResult(result: Record<string, unknown>): Record<string, unknown> {
  const examples = result.skippedExamples
  if (!Array.isArray(examples) || examples.length <= SKIPPED_EXAMPLES_SHOWN) return result
  return {
    ...result,
    skippedExamples: examples.slice(0, SKIPPED_EXAMPLES_SHOWN),
    skippedExamplesNotShown: examples.length - SKIPPED_EXAMPLES_SHOWN,
  }
}

export function formatTask(task: TaskInfo, opts: { params?: boolean } = {}): string {
  let s = `${task.id} ${task.type} [${task.state}]`
  const p = task.progress
  if (p && (task.state === 'running' || task.state === 'queued')) {
    if (typeof p.done === 'number' && typeof p.total === 'number') s += ` ${p.done}/${p.total}`
    if (p.phase) s += ` ${p.phase}`
    if (p.note) s += ` (${p.note})`
  }
  if (opts.params && task.params) s += ` params=${compactJson(withLocalNames(task.params), 300)}`
  const lines = taskLines(task)
  if (task.state === 'failed' || task.error) {
    const e = task.error
    s += ` error=${e?.code ?? 'unknown'}`
    if (e?.message) s += `: ${e.message}`
    if (e?.detail && Object.keys(e.detail).length > 0) {
      s += lines.error ? lines.error.map((l) => `; ${l}`).join('') : ` detail=${compactJson(withLocalNames(e.detail), 300)}`
    }
  }
  if (task.result && Object.keys(task.result).length > 0) {
    const label = task.state === 'done' ? 'result' : 'partial result'
    s += lines.result ? `; ${label}: ${lines.result.join('; ')}` : ` ${label}=${compactJson(withLocalNames(trimTaskResult(task.result)), 600)}`
  }
  return s
}

/**
 * 有些任务的错误详情和结果是几张表（照图纸建的结果、合成时缺的原料）：原样的 JSON 很长，截断了模型就看不到后半截。
 * 这类任务在这里排成几行短文本（字段名照协议）。返回里没有的那一项，调用方照旧给紧凑 JSON。
 */
export function taskLines(task: TaskInfo): { error?: string[]; result?: string[] } {
  // 走路、区域任务和照图纸建的结果自己排垫脚和路上挖的；别的任务（去箱子、机器、水边……）路上也会垫、会挖，排在它们自己的结果后面
  if (task.result && !TERRAIN_OWN_TYPES.has(task.type) && hasTerrainLines(task.result)) {
    const rest: Record<string, unknown> = { ...task.result }
    for (const key of TERRAIN_KEYS) delete rest[key]
    const inner = taskLines({ ...task, result: rest })
    const own = inner.result ?? (Object.keys(rest).length > 0 ? [compactJson(withLocalNames(trimTaskResult(rest)), 600)] : [])
    return { ...inner, result: [...own, ...terrainLines(task.result)] }
  }
  const out: { error?: string[]; result?: string[] } = {}
  const detail = task.error?.detail
  const result = task.result
  if (task.type === 'blueprint') {
    if (detail && Object.keys(detail).length > 0) out.error = blueprintErrorLines(detail)
    if (result && Object.keys(result).length > 0) out.result = blueprintResultLines(result)
  } else if (task.type === 'collect') {
    if (result && Object.keys(result).length > 0) out.result = collectResultLines(result)
  } else if (task.type === 'craft') {
    if (detail && Array.isArray(detail.missing)) out.error = craftErrorLines(detail)
    if (result && isRecord(result.item)) out.result = craftResultLines(result)
  } else if (task.type === 'process') {
    // 机器没收原料、没开工时，detail 是那台机器的状态
    if (detail && (typeof detail.storedEU === 'number' || typeof detail.recipes === 'string')) out.error = processErrorLines(detail)
    // 放下就走（leave）的结果里没有产物，是“放进去了、机器开工了”和那一刻机器的状态
    if (result && result.left === true) out.result = processLeftLines(result, task.params)
    else if (result && Array.isArray(result.outputs)) out.result = processResultLines(result, task.params)
  } else if (task.type === 'place' || task.type === 'fill' || task.type === 'flatten' || task.type === 'dig' || task.type === 'clear') {
    // 一格也没放上的 place、fill 也走这里：跳过的原因是整句话，放进 JSON 会被截掉
    const placeLike = (task.type === 'place' || task.type === 'fill') && result !== undefined && (isRecord(result.skipped) || count(result.cameOutDifferent) > 0)
    if (result && (Array.isArray(result.placedItems) || placeLike || hasTerrainLines(result))) out.result = areaResultLines(result)
  } else if (task.type === 'goto' || task.type === 'goto_player' || task.type === 'follow') {
    if (result && isRecord(result.block)) out.result = moveResultLines(result)
  } else if (task.type === 'use') {
    if (result && (typeof result.used === 'string' || Array.isArray(result.gained))) out.result = useResultLines(result, task.params)
  } else if (task.type === 'hold') {
    if (result && typeof result.held === 'number') out.result = holdResultLines(result, task.params)
  }
  return out
}

/** Minecraft 的 dayTime（0–23999，0 是早上 6 点）换成钟点。 */
export function formatDayTime(dayTime: number): string {
  const t = ((dayTime % 24000) + 24000) % 24000
  const hour = Math.floor(t / 1000 + 6) % 24
  const minute = Math.floor(((t % 1000) * 60) / 1000)
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

export function formatStatus(status: BotStatus, opts: { itemLimit?: number } = {}): string {
  if (!status.online) return `${status.name}: OFFLINE (not in the game world; nothing can be done until it is brought online)`
  const lines: string[] = []
  const flags: string[] = []
  if (status.inWater) flags.push('in water')
  if (status.onGround === false) flags.push(airText(status.aboveGround, status.motion))
  lines.push(
    `${status.name}: online in ${dimName(status.dim)} at block ${formatPos(status.block ?? status.pos)}` +
      `, health ${status.health ?? '?'}/${status.maxHealth ?? '?'}, food ${status.food ?? '?'}` +
      (flags.length > 0 ? `, ${flags.join(', ')}` : ''),
  )
  if (status.held) lines.push(`Holding: ${formatItem(mergeItems([status.held])[0]!)}`)
  // 工具单独一行、全部列出：干活前模型最需要知道的就是手里有什么工具，不能被一长串杂物挤掉。
  const inv = status.inventory ?? []
  const tools = inv.filter((i) => typeof i.durability === 'number')
  const others = inv.filter((i) => typeof i.durability !== 'number')
  lines.push(`Tools: ${tools.length > 0 ? formatItems(tools, 12) : 'none'}`)
  lines.push(`Inventory (${status.freeSlots ?? '?'} of 36 slots free): ${formatItems(others, opts.itemLimit ?? 40)}`)
  const armor = (status.armor ?? []).filter((a): a is Item => a !== null && a !== undefined)
  if (armor.length > 0) lines.push(`Armor: ${formatItems(armor, 4)}`)
  for (const w of status.worn ?? []) lines.push(`Worn ${wornText(w)}`)
  lines.push(`Current task: ${status.task ? formatTask(status.task) : 'none'}`)
  const queue = status.queue ?? []
  if (queue.length > 0) lines.push(`Queued tasks: ${queue.map((t) => `${t.id} ${t.type}`).join(', ')}`)
  if (status.settings && Object.keys(status.settings).length > 0) {
    lines.push(
      `Settings: ${Object.entries(status.settings)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(', ')}`,
    )
  }
  return lines.join('\n')
}

/** 一个带小数的位置（飞的时候半格也要紧）。 */
export function exactPos(p: { x: number; y: number; z: number }): string {
  const n = (v: number): string => String(Math.round(v * 100) / 100)
  return `(${n(p.x)}, ${n(p.y)}, ${n(p.z)})`
}

/** 上一刻往哪动了多少（格/tick，一秒 20 tick）；几乎没动就是 not moving。 */
export function motionText(m: Vec3 | undefined): string {
  if (!m) return ''
  const parts: string[] = []
  if (Math.abs(m.y) >= 0.005) parts.push(`${m.y > 0 ? 'up' : 'down'} ${Math.abs(m.y)}`)
  const flat = Math.round(Math.hypot(m.x, m.z) * 100) / 100
  if (flat >= 0.01) parts.push(`${flat} sideways (x ${m.x}, z ${m.z})`)
  return parts.length > 0 ? `moving ${parts.join(' and ')} blocks per tick` : 'not moving'
}

/** 不在地上时：离下面多高、上一刻往哪动了。 */
export function airText(aboveGround: number | undefined, motion: Vec3 | undefined): string {
  const height = typeof aboveGround === 'number' ? `${aboveGround} blocks above the ground` : 'nothing below you within 256 blocks (or not loaded)'
  const moving = motionText(motion)
  return `in the air, ${height}${moving ? `, ${moving}` : ''}`
}

/** 一件东西自己存的数据里的单个值（数、字、开关）写成 path=value，最多 max 个；列表只说有几项。 */
export function dataValues(data: unknown, max: number): string {
  const out: string[] = []
  let more = 0
  const put = (path: string, text: string): void => {
    if (out.length < max) out.push(`${path}=${text}`)
    else more++
  }
  const walk = (v: unknown, path: string): void => {
    if (Array.isArray(v)) put(path, `[${v.length} entr${v.length === 1 ? 'y' : 'ies'}]`)
    else if (isRecord(v)) for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k)
    else put(path, typeof v === 'string' ? JSON.stringify(v) : String(v))
  }
  walk(data, '')
  return out.length === 0 ? '' : `${out.join(', ')}${more > 0 ? `, … and ${more} more` : ''}`
}

export const WORN_VALUES_SHOWN = 16

/** 一件穿在盔甲格以外的东西：在哪、是什么、它的罐、它自己存的数据里的值（键是那个 mod 起的名字，原样）。 */
export function wornText(w: WornItem): string {
  const name = nameOf(w)
  const parts = [`on your ${w.slot}: ${name ? `"${name}" ` : ''}[${itemKey(w)}]`]
  const tanks = tanksText(w.tanks)
  if (tanks) parts.push(tanks)
  const values = dataValues(w.data, WORN_VALUES_SHOWN)
  if (values) parts.push(`its data: ${values}${w.dataCut === true ? ' (cut short)' : ''}`)
  return parts.join('; ')
}

export function formatServerInfo(info: ServerInfo, botName: string, botDim: number | undefined): string {
  const lines: string[] = []
  const time: string[] = []
  if (typeof info.dayTime === 'number') time.push(`${formatDayTime(info.dayTime)} (${info.isDay === false ? 'night' : 'day'})`)
  if (info.raining !== undefined) time.push(info.raining ? 'raining' : 'clear')
  if (typeof info.tps === 'number' && info.tps < 15) time.push(`server is lagging (TPS ${info.tps.toFixed(1)})`)
  if (time.length > 0) lines.push(`Game time: ${time.join(', ')}`)
  const others = (info.players ?? []).filter((p) => p.name !== botName)
  if (others.length === 0) {
    lines.push('Players online: none')
  } else {
    const shown = others.slice(0, 20).map((p) => {
      const where = p.dim !== undefined && botDim !== undefined && p.dim !== botDim ? `in ${dimName(p.dim)} ` : ''
      return `${p.name}${p.isBot ? ' (bot)' : ''} ${where}at ${formatPos(p.pos)}`
    })
    lines.push(`Players online: ${shown.join('; ')}${others.length > 20 ? `; … ${others.length - 20} more` : ''}`)
  }
  return lines.join('\n')
}

export const SHARED_NOTE = 'one inventory shared with the blocks linked to it, such as ender chests of the same colours or linked ender barrels: what it holds is counted once, at one of them'

/**
 * 几次 world.stock 的答案合起来时，同一个存放点认作同一个的键：同一个 ME 网络、同一个共用物品栏（末影箱、连起来的末影桶）各算一处；
 * 其余按位置，同一个方块自己的格子和它各个面上的覆盖板是不同的存放点。
 */
/** 一个网络经接口读到的网络太多、没有一一跟下去时的说明。 */
export const MORE_NETWORKS_NOTE = 'this network reads more ME networks through interfaces than were followed: what those keep is in its terminal list but not counted separately here'

export function stockPlaceKey(place: StockPlace): string {
  if (place.kind === 'me_terminal' && typeof place.network === 'string') return `me:${place.network}`
  if (place.kind !== 'cover' && typeof place.shared === 'string') return `shared:${place.shared}`
  const at = `${place.x},${place.y},${place.z},${place.kind === 'cover' ? (place.side ?? '') : ''}`
  // 别的世界里的方块：和这个世界里同位置的不是一处
  return place.dim !== undefined ? `${place.dim}@${at}` : at
}

/**
 * 几次 world.stock 里同一样东西的存放点合成一份，每份东西只算一次：按 stockPlaceKey 取并集，同一个键只留第一处；
 * 留下那处的 readBy 是各处 readBy 的并集；
 * dropped：重复的那些处的 count 之和（各次答案的 total 加起来以后要减掉的）。
 */
export function mergeStockPlaces(lists: readonly (readonly StockPlace[] | undefined)[]): { places: StockPlace[]; dropped: number } {
  const places = new Map<string, StockPlace>()
  let dropped = 0
  for (const list of lists) {
    for (const place of list ?? []) {
      const key = stockPlaceKey(place)
      const kept = places.get(key)
      if (!kept) {
        places.set(key, place)
        continue
      }
      dropped += place.count
      const readBy = [...new Set([...(kept.readBy ?? []), ...(place.readBy ?? [])])]
      if (readBy.length > (kept.readBy?.length ?? 0)) places.set(key, { ...kept, readBy })
    }
  }
  return { places: [...places.values()], dropped }
}

export function formatContainer(c: ContainerInfo, itemLimit: number): string {
  // 抽屉（Storage Drawers）标出来：它的“格”是抽屉格，数量是真实库存，一格可以上万
  const drawers = c.kind === 'drawers' || c.kind === 'drawer_controller'
  // ME 终端（Applied Energistics）：电缆某个面上的一个部件，列的是它那个网络里存着的东西，没有格子
  const terminal = c.kind === 'me_terminal'
  const kind = c.kind === 'drawers' ? ' [drawers]' : c.kind === 'drawer_controller' ? ' [drawer controller]' : c.kind === 'deep_storage' ? ' [bulk storage]' : terminal ? ` [ME terminal${c.side ? ` on the ${c.side} face` : ''}]` : c.kind === 'me_network' ? ' [ME network]' : c.kind ? ` [${c.kind}]` : ''
  // GregTech 的机器：原料格、产物格分开数（整个物品栏的大小还算上了玩家不放东西的格子，说明不了能放几样料）
  const ms = c.machineSlots
  const machineSlotText =
    ms === undefined
      ? undefined
      : typeof ms.inputs === 'number' || typeof ms.outputs === 'number'
        ? ` ${[typeof ms.inputs === 'number' ? `input slots ${ms.inputsUsed ?? '?'}/${ms.inputs} used` : '', typeof ms.outputs === 'number' ? `output slots ${ms.outputsUsed ?? '?'}/${ms.outputs} used` : ''].filter(Boolean).join(', ')}`
        : typeof ms.slots === 'number'
          ? ` ${ms.slotsUsed ?? '?'}/${ms.slots} slots used`
          : undefined
  const slots = machineSlotText ?? (c.slots !== undefined ? ` ${c.usedSlots ?? '?'}/${c.slots} ${drawers ? 'drawer slots' : 'slots'} used` : '')
  const head = `${formatPos(c)} ${nameOf(c, { block: true }) ?? c.id} [${c.id}]${kind}${slots}`
  const notes: string[] = []
  // 抽屉管理器自己不装东西：它管的东西用 list_drawers 看
  if (c.kind === 'drawer_controller' && c.slaveOf) notes.push(`opens the drawers of the controller at ${formatPos(c.slaveOf)}; the library function list_drawers lists what they hold, given either position`)
  else if (c.kind === 'drawer_controller') notes.push(`manages ${c.drawers ?? '?'} drawer block(s); the library function list_drawers lists what they hold, given this position`)
  // 桶、超级箱：只装一种东西，数量是真实存量（它的格子只露出输出格那一组）
  if (c.kind === 'deep_storage') notes.push(`holds one kind of item in bulk; real count${typeof c.capacity === 'number' ? `, room for ${c.capacity} in all` : ''}`)
  // 末影箱、连起来的末影桶：几个是同一个箱子
  if (c.shared) notes.push(SHARED_NOTE)
  if (c.controller) notes.push(`managed by the drawer controller at ${formatPos(c.controller)}`)
  if (terminal && c.online !== false && !c.sameNetworkAs) notes.push(`what its ME network stores${typeof c.kinds === 'number' ? `, ${c.kinds} kind(s)` : ''}; real counts${(c.items ?? []).some((it) => it.own !== undefined && it.own < (it.count ?? 1)) ? '; part of it sits in the chests, drawers, barrels or other networks its storage buses read' : ''}`)
  // 经接口读到的网络：终端不在这份答案里，从读它的那个网络的终端取
  if (c.kind === 'me_network') notes.push(`ME network ${c.network ?? '?'}, reached through an interface by the network of the terminal at ${formatPos(c)}; withdraw there; what that network stores itself, real counts`)
  // ME 存储总线对着它：它的东西在那个网络的终端里也看得到
  if (c.dim !== undefined) notes.push(`in dimension ${c.dim}, reached by an ME network across worlds`)
  if (c.moreNetworks) notes.push(MORE_NETWORKS_NOTE)
  if (c.readBy && c.readBy.length > 0) notes.push(`an ME network's storage bus faces it (${c.readBy.join(', ')}), so its items also show in that network's terminals${c.outOfRange ? '; listed although out of range because a network listed here reaches it' : ''}`)
  if (ms !== undefined && typeof ms.circuit === 'number') notes.push(ms.circuit > 0 ? `programmed circuit ${ms.circuit} set (a setting of its own, not in a slot)` : 'no programmed circuit set')
  const auto = attachedText(c.attached)
  if (auto) notes.push(auto)
  // 流体罐里现在有什么（机器的罐、储罐、超级缸）
  const tanks = tanksText(c.tanks)
  if (tanks) notes.push(tanks)
  const note = notes.length > 0 ? ` (${notes.join('; ')})` : ''
  // 各个面上的覆盖板各占一行：能装东西的写出装着什么（这些东西不在它自己的格子里）
  const covers = (c.covers ?? []).map((cover) => `\n  ${coverText(cover, Math.min(itemLimit, 12))}`).join('')
  if (c.kind === 'drawer_controller') return `${head}${note}${covers}`
  // 黑着的终端什么都看不到；同一个网络的另一个终端已经把东西列出来了的，这里不再列（不是空的）
  if (terminal && c.online === false) return `${head}${note}: dark (its network has no power or no channel for it): nothing can be seen or taken through it`
  if (terminal && c.sameNetworkAs) return `${head}${note}: the same ME network as the terminal at ${formatPos(c.sameNetworkAs)}; its contents are listed there`
  // 没列出来的种数算在一起：这里只列前 itemLimit 种的，加上身体自己没给的（moreKinds）。怎么看全由调用的工具在结果里说
  const merged = mergeItems(c.items ?? [])
  const hidden = Math.max(0, merged.length - itemLimit) + count(c.moreKinds)
  const listed = merged.slice(0, itemLimit).map(formatItem).join(', ')
  return `${head}${note}: ${merged.length === 0 && hidden === 0 ? 'empty' : `${listed}${hidden > 0 ? `${listed ? ', ' : ''}… and ${hidden} more kinds` : ''}`}${covers}`
}

const SEEN_KINDS: Record<string, string> = { container: 'container', drawers: 'drawers', deep_storage: 'bulk storage', drawer_controller: 'drawer controller', machine: 'machine', me_terminal: 'ME terminal' }

/** 一个玩家站在哪、朝哪看、准星指着什么、面前有哪些容器（world.player）。给模型看的英文。 */
export function formatPlayerView(name: string, view: PlayerView): string {
  const lines = [`${name} is in ${dimName(view.dim)} at ${formatPos(view.block ?? view.pos)}${view.facing ? `, facing ${view.facing}` : ''}.`]
  const seen = (b: NonNullable<PlayerView['lookingAt']>): string => {
    const kind = b.kind ? ` (${SEEN_KINDS[b.kind] ?? b.kind})` : ''
    const auto = attachedText(b.attached)
    return `${nameOf(b, { block: true }) ?? b.id ?? 'a block'} at ${formatPos(b)}${kind}${typeof b.dist === 'number' ? `, ${b.dist.toFixed(0)} blocks from them` : ''}${auto ? `; ${auto}` : ''}`
  }
  lines.push(view.lookingAt ? `Crosshair on: ${seen(view.lookingAt)}.` : 'Crosshair on nothing within reach of sight.')
  const ahead = (view.ahead ?? []).filter((b) => !(view.lookingAt && b.x === view.lookingAt.x && b.y === view.lookingAt.y && b.z === view.lookingAt.z))
  if (ahead.length > 0) lines.push(`Containers in front of them, most directly ahead first:\n${ahead.map((b) => `- ${seen(b)}`).join('\n')}`)
  return lines.join('\n')
}

export function formatEntities(entities: readonly EntityInfo[]): string {
  if (entities.length === 0) return 'none'
  const players: string[] = []
  const groups = new Map<string, { count: number; nearest: number }>()
  for (const e of entities) {
    const dist = typeof e.dist === 'number' ? e.dist : Number.NaN
    if (e.type === 'player') {
      players.push(`player ${e.name ?? '?'} at ${formatPos(e.pos)}${Number.isNaN(dist) ? '' : ` (${dist.toFixed(0)} blocks away)`}`)
      continue
    }
    const label =
      e.type === 'item' ? `dropped item ${e.item ? `${itemKey(e.item)}${quoted(e.item)}` : (e.name ?? '?')}` : `${e.type} ${e.name ?? '?'}`
    const amount = e.type === 'item' && e.item && typeof e.item.count === 'number' ? e.item.count : 1
    const g = groups.get(label) ?? { count: 0, nearest: Number.POSITIVE_INFINITY }
    g.count += amount
    if (!Number.isNaN(dist)) g.nearest = Math.min(g.nearest, dist)
    groups.set(label, g)
  }
  const rest = [...groups.entries()]
    .sort((a, b) => a[1].nearest - b[1].nearest)
    .slice(0, 20)
    .map(([label, g]) => `${g.count}× ${label}${Number.isFinite(g.nearest) ? ` (nearest ${g.nearest.toFixed(0)} away)` : ''}`)
  const extra = groups.size > 20 ? [`… ${groups.size - 20} more kinds`] : []
  return [...players, ...rest, ...extra].join('; ')
}

// ── 地形扫描 ──

export const FULL_GRID_MAX = 24

interface ScanSummary {
  width: number
  depth: number
  histogram: [number, number][] // [y, 列数]，按 y 升序
  topBlocks: [string, number][] // [方块 id, 列数]，按列数降序
  liquidIds: Set<string> // topBlocks 里哪些是液体
  minY: number
  maxY: number
  modeY: number
  meanY: number
  empty: number
}

export function summarizeScan(scan: ScanResult): ScanSummary {
  const hist = new Map<number, number>()
  const tops = new Map<string, number>()
  let sum = 0
  let n = 0
  let empty = 0
  scan.heights.forEach((row, zi) => {
    row.forEach((y, xi) => {
      if (typeof y !== 'number' || y < 0) {
        empty++
        return
      }
      hist.set(y, (hist.get(y) ?? 0) + 1)
      sum += y
      n++
      const idx = scan.tops?.[zi]?.[xi]
      const id = typeof idx === 'number' ? scan.palette?.[idx] : undefined
      if (id) tops.set(id, (tops.get(id) ?? 0) + 1)
    })
  })
  const histogram = [...hist.entries()].sort((a, b) => a[0] - b[0])
  let modeY = -1
  let modeCount = -1
  for (const [y, c] of histogram) {
    if (c > modeCount) {
      modeY = y
      modeCount = c
    }
  }
  const liquidIds = new Set<string>()
  for (const idx of scan.liquidPalette ?? []) {
    const id = scan.palette?.[idx]
    if (id) liquidIds.add(id)
  }
  return {
    width: scan.x2 - scan.x1 + 1,
    depth: scan.z2 - scan.z1 + 1,
    histogram,
    liquidIds,
    topBlocks: [...tops.entries()].sort((a, b) => b[1] - a[1]),
    minY: histogram.length > 0 ? histogram[0]![0] : -1,
    maxY: histogram.length > 0 ? histogram[histogram.length - 1]![0] : -1,
    modeY,
    meanY: n > 0 ? sum / n : -1,
    empty,
  }
}

function scanHeader(scan: ScanResult, s: ScanSummary): string[] {
  const lines: string[] = []
  lines.push(
    `Area x ${scan.x1}..${scan.x2}, z ${scan.z1}..${scan.z2} (${s.width}×${s.depth} = ${s.width * s.depth} columns). ` +
      `Height = y of the surface: the highest block or liquid that blocks a player. Leaves, plants and thin snow do not count; tree trunks do, so a tree shows up as one very tall column.`,
  )
  if (s.histogram.length === 0) {
    lines.push('No blocks found in this area (empty or not loaded).')
  } else {
    lines.push(`Heights: min ${s.minY}, max ${s.maxY}, most common ${s.modeY}, mean ${s.meanY.toFixed(1)}.`)
    lines.push(`Height histogram (y:columns): ${s.histogram.map(([y, c]) => `${y}:${c}`).join(' ')}`)
  }
  if (s.topBlocks.length > 0) {
    const shown = s.topBlocks.slice(0, 8).map(([id, c]) => `${id}${s.liquidIds.has(id) ? ' (liquid)' : ''} ${c}`)
    lines.push(`Surface blocks (columns): ${shown.join(', ')}${s.topBlocks.length > 8 ? ', …' : ''}`)
  }
  const notes: string[] = []
  if (scan.liquidColumns) notes.push(`${scan.liquidColumns} columns have liquid on top${scan.liquidPalette ? ' (marked ~ in the grid)' : ''}`)
  if (scan.stats?.unloaded) notes.push(`${scan.stats.unloaded} columns are in unloaded chunks (go closer and scan again)`)
  if (s.empty > 0) notes.push(`${s.empty} columns have no block`)
  if (notes.length > 0) lines.push(`Note: ${notes.join('; ')}.`)
  return lines
}

function cell(y: number): string {
  return y < 0 ? '--' : String(y)
}

/** 这一列的顶上是不是液体（要有 liquidPalette 才知道）。 */
function isLiquidColumn(scan: ScanResult, zi: number, xi: number): boolean {
  const idx = scan.tops?.[zi]?.[xi]
  return typeof idx === 'number' && (scan.liquidPalette ?? []).includes(idx)
}

/**
 * 区域 ≤ 24×24 时给完整高度网格；更大时给降采样网格（每格是若干列的平均高度）。
 * 两种情况都带高度直方图。
 */
export function formatScan(scan: ScanResult): string {
  const s = summarizeScan(scan)
  const lines = scanHeader(scan, s)

  if (s.histogram.length > 0) {
    if (s.width <= FULL_GRID_MAX && s.depth <= FULL_GRID_MAX) {
      lines.push(
        `Height grid. Rows are z from ${scan.z1} (north) to ${scan.z2} (south); in each row x runs from ${scan.x1} (west) to ${scan.x2} (east):`,
      )
      scan.heights.forEach((row, zi) => {
        lines.push(`z=${scan.z1 + zi}: ${row.map((y, xi) => cell(y) + (isLiquidColumn(scan, zi, xi) ? '~' : '')).join(' ')}`)
      })
    } else {
      const step = Math.ceil(Math.max(s.width, s.depth) / FULL_GRID_MAX)
      lines.push(
        `Downsampled height grid: each cell is the rounded mean height of a ${step}×${step} block of columns. ` +
          `Rows start at the given z (north to south); cells start at x ${scan.x1} and advance ${step} per cell (west to east). ` +
          `Scan a smaller area (at most ${FULL_GRID_MAX}×${FULL_GRID_MAX}) for exact heights:`,
      )
      for (let zi = 0; zi < s.depth; zi += step) {
        const cells: string[] = []
        for (let xi = 0; xi < s.width; xi += step) {
          let sum = 0
          let n = 0
          for (let dz = 0; dz < step && zi + dz < s.depth; dz++) {
            for (let dx = 0; dx < step && xi + dx < s.width; dx++) {
              const y = scan.heights[zi + dz]?.[xi + dx]
              if (typeof y === 'number' && y >= 0) {
                sum += y
                n++
              }
            }
          }
          cells.push(n > 0 ? String(Math.round(sum / n)) : '--')
        }
        lines.push(`z=${scan.z1 + zi}: ${cells.join(' ')}`)
      }
    }
  }

  // 身体只给近地表的带数据方块（最低地表以下 6 格以内），矿洞深处的不在里面
  const tiles = scan.tileEntities ?? []
  if (tiles.length > 0) {
    const shown = tiles.slice(0, 24).map((t) => `${t.id} ${formatPos(t)}`)
    lines.push(
      `Blocks with data near the surface (chests, machines and the like; area tasks leave them alone): ${shown.join(', ')}` +
        (tiles.length > 24 ? `, … ${tiles.length - 24} more` : ''),
    )
  }
  return lines.join('\n')
}

/** look_around 用的一行地形摘要。 */
export function formatTerrainSummary(scan: ScanResult): string {
  const s = summarizeScan(scan)
  if (s.histogram.length === 0) return 'no terrain data'
  const parts = [`ground height ${s.minY}..${s.maxY} (most common ${s.modeY})`]
  if (s.topBlocks.length > 0) {
    parts.push(
      `surface: ${s.topBlocks
        .slice(0, 5)
        .map(([id, c]) => `${id}${s.liquidIds.has(id) ? ' (liquid)' : ''} ${Math.round((c * 100) / (s.width * s.depth))}%`)
        .join(', ')}`,
    )
  }
  if (scan.liquidColumns) parts.push(`${scan.liquidColumns} liquid columns`)
  const tiles = scan.tileEntities?.length ?? 0
  if (tiles > 0) parts.push(`${tiles} blocks with data near the surface (chests/machines)`)
  return parts.join('; ')
}

// ── 图纸 ──

/** blueprint.check 的结果里每张表最多给模型看这么多种（身体最多给 30 种）。 */
export const BLUEPRINT_MATERIALS_SHOWN = 30
export const BLUEPRINT_KINDS_SHOWN = 15
/** 层的概况最多列这么多行（相邻且数字相同的层合成一行）。 */
export const BLUEPRINT_LAYER_ROWS_SHOWN = 24
/** 任务失败时的缺料清单身体不设上限，这里最多列这么多种。 */
export const BLUEPRINT_MISSING_SHOWN = 12

/** 任务结果、错误详情里的一张表：只留带 id 的对象。 */
function kindList(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => isRecord(x) && typeof x.id === 'string') : []
}

function count(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

/** 一种方块：数量× id 或 id/meta，带显示名。 */
function kindText(n: unknown, b: { id?: unknown; meta?: unknown; name?: unknown }): string {
  const m: MergedItem = { id: String(b.id), meta: count(b.meta), count: count(n) }
  if (typeof b.name === 'string') m.name = b.name
  return formatItem(m)
}

/** 一张表最多列 limit 项，多出来的说明还有几种、共多少个。 */
function capKinds<T>(items: readonly T[], limit: number, line: (item: T) => string, amount: (item: T) => number): string[] {
  const out = items.slice(0, limit).map(line)
  if (items.length > limit) {
    const rest = items.slice(limit)
    out.push(`… and ${rest.length} more kinds (${rest.reduce((n, x) => n + amount(x), 0)} blocks)`)
  }
  return out
}

function materialText(m: BlueprintMaterial | Record<string, unknown>): string {
  // 放它用的是另一种物品（朝南的楼梯是普通的楼梯物品，上半砖是普通的台阶物品）：取的、数的都是那一种
  const item = isRecord(m.item) && typeof m.item.id === 'string' ? ` (placed with [${itemKey({ id: m.item.id, meta: typeof m.item.meta === 'number' ? m.item.meta : 0 })}])` : ''
  return `${kindText(m.need, m)}${item}${typeof m.have === 'number' ? ` (you carry ${m.have})` : ''}`
}

function byHandText(b: BlueprintByHand | Record<string, unknown>): string {
  return `${kindText(b.count, b)}${typeof b.why === 'string' && b.why.length > 0 ? ` (${b.why})` : ''}`
}

/** 挡路或多出来的一种方块：是不是天然地形、按现在的 clear 会挖掉多少、多少个带数据谁也不动。 */
function obstacleText(o: BlueprintObstacle | Record<string, unknown>): string {
  const notes: string[] = [o.natural === true ? 'natural terrain' : 'not natural terrain']
  if (typeof o.removable === 'number') notes.push(`clear digs ${o.removable}`)
  if (count(o.holdsData) > 0) notes.push(`${count(o.holdsData)} of them hold data and are never dug`)
  return `${kindText(o.count, o)} (${notes.join(', ')})`
}

export function formatBlueprintList(list: readonly BlueprintEntry[], folder: string | undefined): string {
  if (list.length === 0) {
    return (
      'There are no blueprints on the server yet. The owner can upload .schematic files on the blueprints page of the control panel' +
      `${folder ? `, or put them into ${folder} on the game server` : ''}.`
    )
  }
  const lines = list.slice(0, 60).map((b) => {
    if (b.error !== undefined || !b.size) return `- ${b.name}: cannot be used (${b.error ?? 'the server gave no size'})`
    return `- ${b.name}: ${b.size.x}×${b.size.y}×${b.size.z}, ${b.blocks ?? '?'} blocks`
  })
  if (list.length > 60) lines.push(`- … ${list.length - 60} more`)
  return `${list.length} blueprint(s) on the server. Sizes are x × y (height) × z, counted from the lowest corner:\n${lines.join('\n')}`
}

/** 层的概况：只列还有活要干的层，相邻且数字相同的合成一行。 */
function layerLines(layers: readonly number[][]): string[] {
  const rows = layers.filter((r) => Array.isArray(r) && r.length >= 6)
  const open = rows.filter((r) => r[1]! - r[2]! > 0 || r[5]! > 0)
  if (rows.length === 0) return []
  if (open.length === 0) return [`All ${rows.length} layers already match the blueprint.`]
  const runs: { from: number; to: number; row: number[] }[] = []
  for (const row of open) {
    const last = runs[runs.length - 1]
    if (last && row[0] === last.to + 1 && row.slice(1, 6).join() === last.row.slice(1, 6).join()) last.to = row[0]!
    else runs.push({ from: row[0]!, to: row[0]!, row })
  }
  const out = ["Layers with work left (done is out of that layer's blueprint blocks; layers not listed already match):"]
  for (const run of runs.slice(0, BLUEPRINT_LAYER_ROWS_SHOWN)) {
    const [, cells, done, toPlace, blocked, extra] = run.row
    const y = run.to === run.from ? `y ${run.from}` : `y ${run.from}..${run.to} (each layer)`
    out.push(`- ${y}: done ${done}/${cells}, toPlace ${toPlace}, blocked ${blocked}, extra ${extra}`)
  }
  if (runs.length > BLUEPRINT_LAYER_ROWS_SHOWN) out.push(`- … ${runs.length - BLUEPRINT_LAYER_ROWS_SHOWN} more rows`)
  return out
}

/**
 * blueprint.check 的结果排成短文本：各项计数、要放的材料、得由人放的、挡路的和多出来的、还有活要干的层。
 * clearGiven：这次检查有没有给 clear（不给就一块都不挖，要说清楚）。
 */
export function formatBlueprintCheck(c: BlueprintCheck, opts: { clearGiven: boolean }): string {
  const lines: string[] = []
  const box = c.box
  let head = `Blueprint "${c.name ?? '?'}" with its lowest corner at ${formatPos(c.origin)}.`
  if (box) {
    head +=
      ` Compared x ${box.x1}..${box.x2}, y ${box.y1}..${box.y2}, z ${box.z1}..${box.z2}` +
      ` (${box.x2 - box.x1 + 1}×${box.y2 - box.y1 + 1}×${box.z2 - box.z1 + 1}, x × y × z). Nothing was changed.`
  }
  lines.push(head)
  if (count(c.unloaded) > 0) {
    lines.push(
      `INCOMPLETE: ${c.unloaded} cells are in chunks that are not loaded and could not be compared. Those can only be compared from near enough for the chunks to be loaded, so these numbers are not the whole picture.`,
    )
  }

  const blocked = count(c.blocked)
  const extra = count(c.extra)
  lines.push(`Blueprint blocks in this range (cells): ${count(c.cells)}`)
  lines.push(`- done: ${count(c.done)} already in place`)
  lines.push(`- toPlace: ${count(c.toPlace)} empty spots you can fill`)
  lines.push(`- byHand: ${count(c.byHand)} empty spots a player has to fill`)
  lines.push(`- blocked: ${blocked} spots taken by some other block`)
  lines.push(`- extra: ${extra} blocks standing where the blueprint is empty`)
  if (blocked + extra > 0) {
    lines.push(
      opts.clearGiven
        ? `With this clear list ${count(c.willRemove)} of those ${blocked + extra} blocked/extra blocks would be dug out; the rest stay where they are.`
        : `No clear list was given, so nothing would be dug out: blocked spots are skipped and extra blocks stay.`,
    )
  }

  const materials = c.materials ?? []
  if (materials.length > 0) {
    lines.push('Materials to place (taken from your inventory, then from the supply containers):')
    for (const l of capKinds(materials, BLUEPRINT_MATERIALS_SHOWN, materialText, (m) => count(m.need))) lines.push(`- ${l}`)
    if (materials.every((m) => typeof m.have === 'number')) {
      const short = materials.reduce((n, m) => n + Math.max(0, count(m.need) - count(m.have)), 0)
      lines.push(
        short > 0
          ? `You are ${short} blocks short in total; they have to come from supply containers or the owner.`
          : 'You carry enough of all of them.',
      )
    }
  } else {
    lines.push('Materials to place: none.')
  }

  const byHand = c.byHandBlocks ?? []
  if (byHand.length > 0) {
    lines.push('A player has to place these (you cannot place them):')
    for (const l of capKinds(byHand, BLUEPRINT_KINDS_SHOWN, byHandText, (b) => count(b.count))) lines.push(`- ${l}`)
  }

  const blockedBy = c.blockedBy ?? []
  if (blockedBy.length > 0) {
    lines.push('In the way of blueprint blocks (blockedBy):')
    for (const l of capKinds(blockedBy, BLUEPRINT_KINDS_SHOWN, obstacleText, (o) => count(o.count))) lines.push(`- ${l}`)
  }
  const extraBlocks = c.extraBlocks ?? []
  if (extraBlocks.length > 0) {
    lines.push('Standing where the blueprint is empty (extraBlocks):')
    for (const l of capKinds(extraBlocks, BLUEPRINT_KINDS_SHOWN, obstacleText, (o) => count(o.count))) lines.push(`- ${l}`)
  }
  // 会被挖掉、又不是天然地形的：可能是别人盖的东西，单独点出来
  const built = [...blockedBy, ...extraBlocks].filter((o) => o.natural !== true && count(o.removable) > 0)
  if (built.length > 0) {
    lines.push(
      `Note: this clear list would dig out blocks that are not natural terrain (${built
        .slice(0, 8)
        .map((o) => kindText(o.removable, o))
        .join(', ')}${built.length > 8 ? ', …' : ''}). Someone may have built them.`,
    )
  }

  lines.push(...layerLines(c.layers ?? []))
  return lines.join('\n')
}

/** 身体报的“这次对地形做了什么”：垫的方块、路上挖掉的、没拆掉的垫脚、卸货卸下的东西。 */
/** 结果里自己排了垫脚和路上挖的任务。 */
const TERRAIN_OWN_TYPES = new Set(['blueprint', 'place', 'fill', 'flatten', 'dig', 'clear', 'goto', 'goto_player', 'follow'])

const TERRAIN_KEYS = [
  'climbingBlocks',
  'climbingBlocksNotListed',
  'climbingBlocksStanding',
  'olderClimbingBlocksTakenDown',
  'climbingBlockDropsNotPickedUp',
  'remainingDrops',
  'collectionProblem',
  'collectionSweeps',
  'climbingBlocksLeft',
  'climbingBlocksLeftStanding',
  'dugOnTheWay',
  'dugOnTheWayNotListed',
  'notTakenBack',
  'unloaded',
] as const

const BLUEPRINT_NOW_KEYS = ['cells', 'done', 'toPlace', 'byHand', 'blocked', 'extra', 'unloaded'] as const
const BLUEPRINT_RESULT_KEYS = new Set([
  'removed',
  'placed',
  'placedItems',
  'freeSlots',
  'skipped',
  'skippedExamples',
  'cameOutDifferent',
  'cameOutExamples',
  'needsClimbingBlocks',
  ...TERRAIN_KEYS,
  'now',
  'materials',
  'byHandBlocks',
  'blockedBy',
  'extraBlocks',
])

/**
 * blueprint 任务的结果排成几行短文本（字段名照协议）：挖了放了多少、跳过了什么、
 * now（此刻世界和图纸的对比）、还缺的材料、得由人放的、还挡着的。
 */
export function blueprintResultLines(result: Record<string, unknown>): string[] {
  const lines: string[] = []
  const head: string[] = []
  for (const key of ['removed', 'placed', 'freeSlots'] as const) {
    if (typeof result[key] === 'number') head.push(`${key} ${result[key]}`)
  }
  if (head.length > 0) lines.push(head.join(', '))
  const from = placedFromText(result.placedItems)
  if (from) lines.push(from)
  lines.push(...skippedLines(result), ...cameOutLines(result))
  if (result.needsClimbingBlocks === true) {
    lines.push('needsClimbingBlocks: true (some spots were too high to reach and you carry no dirt or cobblestone to climb on)')
  }
  lines.push(...terrainLines(result))
  if (isRecord(result.now)) {
    const now = result.now
    const parts = BLUEPRINT_NOW_KEYS.filter((k) => typeof now[k] === 'number').map((k) => `${k} ${String(now[k])}`)
    lines.push(`now (the world compared with the blueprint): ${parts.join(', ')}`)
  }
  const materials = kindList(result.materials)
  if (materials.length > 0) lines.push(`materials still to place: ${materials.map(materialText).join(', ')}`)
  const byHand = kindList(result.byHandBlocks)
  if (byHand.length > 0) lines.push(`byHandBlocks (a player has to place them): ${byHand.map(byHandText).join(', ')}`)
  const blockedBy = kindList(result.blockedBy)
  if (blockedBy.length > 0) lines.push(`blockedBy (still in the way): ${blockedBy.map(obstacleText).join(', ')}`)
  const extraBlocks = kindList(result.extraBlocks)
  if (extraBlocks.length > 0) lines.push(`extraBlocks (still where the blueprint is empty): ${extraBlocks.map(obstacleText).join(', ')}`)
  // 协议以后加的字段不能悄悄丢掉
  const rest = Object.fromEntries(Object.entries(result).filter(([k]) => !BLUEPRINT_RESULT_KEYS.has(k)))
  if (Object.keys(rest).length > 0) lines.push(`other: ${compactJson(rest, 300)}`)
  return lines
}

/**
 * 放方块的任务（place、fill、flatten、照图纸建）实际用的是哪几种物品：同一个 id 的不同 meta 是不同的方块，
 * 放混了一眼看得出来。身体给的 placedItems 没有就是空的。
 */
function placedFromText(placedItems: unknown): string {
  const kinds = kindList(placedItems)
  return kinds.length > 0 ? `placed from: ${kinds.map((k) => kindText(k.count, k)).join(', ')}` : ''
}

const pointText = (e: Record<string, unknown>): string => `(${String(e.x)},${String(e.y)},${String(e.z)})`

/**
 * 区域任务跳过的格子：每种原因一行，几格、举几个坐标。原因可能是一整句话（要朝某个方向放的格子写着缺什么），
 * 放在 JSON 里会被截断，所以单独成行；例子里的原因和那一行重复，只写坐标。
 */
function skippedLines(result: Record<string, unknown>): string[] {
  const skipped = isRecord(result.skipped) ? result.skipped : undefined
  if (!skipped || Object.keys(skipped).length === 0) return []
  const examples = Array.isArray(result.skippedExamples) ? result.skippedExamples.filter(isRecord) : []
  const total = Object.values(skipped).reduce((n: number, v) => n + count(v), 0)
  const lines = [`skipped ${total} cell(s), by reason:`]
  for (const [reason, n] of Object.entries(skipped)) {
    const at = examples.filter((e) => e.reason === reason)
    const shown = at.slice(0, SKIPPED_EXAMPLES_SHOWN).map(pointText)
    const more = count(n) > shown.length && shown.length > 0 ? `; ${count(n) - shown.length} more not listed` : ''
    lines.push(`- ${String(n)}× ${reason}${shown.length > 0 ? ` (at ${shown.join(', ')}${more})` : ''}`)
  }
  return lines
}

/** 放下去了、但朝向（meta）和要的不一样的格子。 */
function cameOutLines(result: Record<string, unknown>): string[] {
  const n = count(result.cameOutDifferent)
  if (n === 0) return []
  const examples = Array.isArray(result.cameOutExamples) ? result.cameOutExamples.filter(isRecord) : []
  const shown = examples.map((e) => `${pointText(e)} wanted /${String(e.want)}, came out /${String(e.got)}${typeof e.why === 'string' ? ` (${e.why})` : ''}`)
  return [`cameOutDifferent ${n} (placed, but not as the blockMeta asked): ${shown.join('; ')}${n > shown.length ? `; ${n - shown.length} more` : ''}`]
}

/**
 * 区域任务的结果：挖了放了多少等照旧是紧凑 JSON；放了哪几种、跳过了什么（按原因）、哪些放出来朝向不对、垫脚和路上挖的、卸了什么，
 * 各自成行（坐标和整句的原因不能被截断）。
 */
export function areaResultLines(result: Record<string, unknown>): string[] {
  const { placedItems, skipped, skippedExamples, cameOutDifferent, cameOutExamples, remainingDrops, collectionProblem, ...rest } = result
  const from = placedFromText(placedItems)
  for (const key of TERRAIN_KEYS) delete rest[key]
  return [compactJson(withLocalNames(trimTaskResult(rest)), 600), ...(from ? [from] : []), ...skippedLines(result), ...cameOutLines(result), ...terrainLines(result)]
}


/** 捡不到的物品逐堆列全：实际位置和整句原因不能被紧凑 JSON 截掉。地形改动由 taskLines 的通用分支追加。 */
function collectResultLines(result: Record<string, unknown>): string[] {
  const rest = { ...result }
  const head: string[] = []
  for (const key of ['pickedUpStacks', 'disappearedTargets'] as const) {
    if (typeof result[key] === 'number') {
      head.push(`${key} ${result[key]}`)
      delete rest[key]
    }
  }
  const lines = head.length > 0 ? [head.join(', ')] : []
  if (Array.isArray(result.remaining)) {
    delete rest.remaining
    lines.push(...remainingItemLines(result.remaining, 'remaining (not picked up):'))
  }
  if (Object.keys(rest).length > 0) lines.push(`other: ${compactJson(withLocalNames(rest), 300)}`)
  return lines
}

function remainingItemLines(items: unknown, title: string, snapshot = false): string[] {
  if (!Array.isArray(items) || items.length === 0) return []
  return [title, ...items.filter(isRecord).map((item) => {
    const entity = typeof item.entityId === 'number' ? ` (entity ${item.entityId})` : ''
    const capacity = typeof item.capacity === 'number'
      ? snapshot ? `; inventory could accept ${item.capacity} of this exact type at that time (shared space)`
        : `; inventory can accept ${item.capacity} of this exact type now (shared space)` : ''
    const cells = [item.itemCell, item.aboveItemCell].filter(isRecord).map((c) => `${cellText(c)} ${c.loaded === false ? 'not loaded' : `${String(c.id)}/${String(c.meta)}`}`)
    const nearby = cells.length > 0 ? `; item cell / above: ${cells.join(', ')}` : ''
    return `- ${kindText(item.count, item)} at ${pointText(item)}${entity}: ${String(item.reason ?? 'reason not reported')}${capacity}${nearby}`
  })]
}

function hasTerrainLines(result: Record<string, unknown>): boolean {
  return TERRAIN_KEYS.some((k) => result[k] !== undefined)
}

function cellText(c: Record<string, unknown>): string {
  return `(${String(c.x)},${String(c.y)},${String(c.z)})`
}

function cellsText(v: unknown, describe: (c: Record<string, unknown>) => string = cellText): string {
  return (Array.isArray(v) ? v.filter(isRecord) : []).map(describe).join(', ')
}

export function terrainLines(result: Record<string, unknown>): string[] {
  const lines: string[] = []
  const sweeps = Array.isArray(result.collectionSweeps) ? result.collectionSweeps.filter(isRecord) : []
  if (sweeps.length > 0) {
    lines.push('completed sweep snapshots; positions, capacity and reasons are observations at those times, not a current whole-task remainder:')
    for (const [index, sweep] of sweeps.entries()) {
      const time = typeof sweep.observedAt === 'number' ? new Date(sweep.observedAt).toISOString() : 'time not reported'
      const b = isRecord(sweep.bounds) ? sweep.bounds : undefined
      const bounds = b ? `; box (${b.minX},${b.minY},${b.minZ})..(${b.maxX},${b.maxY},${b.maxZ}) (maximum bounds exclusive)` : ''
      lines.push(`sweep ${index + 1}: ${String(sweep.kind ?? 'collection')} at ${time}; dim ${String(sweep.dim ?? '?')}${bounds}`)
      if (typeof sweep.pickedUpStacks === 'number') lines.push(`pickedUpStacks in this sweep: ${sweep.pickedUpStacks}`)
      if (typeof sweep.problem === 'string') lines.push(`drop collection: ${sweep.problem}`)
      if (typeof sweep.disappearedTargets === 'number') lines.push(`disappearedTargets in this sweep: ${sweep.disappearedTargets}`)
      if (Array.isArray(sweep.remaining) && sweep.remaining.length === 0) lines.push('no items remained in this sweep box at that time')
      else lines.push(...remainingItemLines(sweep.remaining, 'remaining in this box at that time (not necessarily all from this task):', true))
    }
  } else {
    if (typeof result.collectionProblem === 'string') lines.push(`drop collection: ${result.collectionProblem}`)
    lines.push(...remainingItemLines(result.remainingDrops, 'drops still in the work/cleanup area (not necessarily all from this task):'))
  }
  if (Array.isArray(result.climbingBlocks) && result.climbingBlocks.length > 0) {
    const all = result.climbingBlocks.filter(isRecord)
    const total = all.length + count(result.climbingBlocksNotListed)
    const standing = typeof result.climbingBlocksStanding === 'number' ? result.climbingBlocksStanding : all.filter((c) => c.standing === true).length
    // 每一块：还在、这个任务自己拆了（taken down）、不在了又不是它拆的（gone）
    const state = (c: Record<string, unknown>): string => (c.standing === true ? '' : c.takenDown === true ? ' (taken down)' : ' (gone)')
    let s = `climbing blocks put down on the way: ${total}, still standing ${standing}: ${cellsText(all, (c) => `${cellText(c)} ${String(c.id)}${state(c)}`)}`
    if (count(result.climbingBlocksNotListed) > 0) s += `; ${count(result.climbingBlocksNotListed)} more not listed`
    lines.push(s)
  }
  if (count(result.climbingBlockDropsNotPickedUp) > 0) {
    lines.push(`climbing blocks taken down whose drops did not come back into your inventory: ${count(result.climbingBlockDropsNotPickedUp)} (they lie on the ground nearby or are gone)`)
  }
  if (Array.isArray(result.olderClimbingBlocksTakenDown) && result.olderClimbingBlocksTakenDown.length > 0) {
    lines.push(`climbing blocks left by earlier work, taken down: ${cellsText(result.olderClimbingBlocksTakenDown, (c) => `${cellText(c)} ${String(c.id)}`)}`)
  }
  if (count(result.notTakenBack) > 0) lines.push(`not taken back (out of reach from where you stopped, or under your feet): ${count(result.notTakenBack)}`)
  if (count(result.climbingBlocksLeftStanding) > 0) {
    const at = cellsText(result.climbingBlocksLeft, (c) => `${cellText(c)}${typeof c.reason === 'string' ? ` (${c.reason})` : ''}`)
    lines.push(`climbingBlocksLeftStanding ${count(result.climbingBlocksLeftStanding)}${at ? ` at ${at}` : ''}`)
  }
  if (Array.isArray(result.dugOnTheWay) && result.dugOnTheWay.length > 0) {
    let s = `dug out of the way: ${cellsText(result.dugOnTheWay, (c) => `${cellText(c)} ${String(c.id)}${c.meta ? `/${String(c.meta)}` : ''}`)}`
    if (count(result.dugOnTheWayNotListed) > 0) s += `; ${count(result.dugOnTheWayNotListed)} more not listed`
    lines.push(s)
  }
  const unloaded = kindList(result.unloaded)
  if (unloaded.length > 0) lines.push(`left in the drop-off containers: ${unloaded.map((k) => kindText(k.count, k)).join(', ')}`)
  return lines
}

/** 走路类任务的结果：在哪、和要的高度差几格，再加路上对地形做了什么。 */
export function moveResultLines(result: Record<string, unknown>): string[] {
  const block = result.block as { x: number; y: number; z: number }
  let head = `at ${formatPos(block)}`
  if (typeof result.dy === 'number') head += result.dy === 0 ? ', feet at the height asked for' : `, feet ${Math.abs(result.dy)} ${result.dy > 0 ? 'above' : 'below'} the height asked for`
  const known = new Set<string>(['block', 'dy', ...TERRAIN_KEYS])
  const rest = Object.fromEntries(Object.entries(result).filter(([k]) => !known.has(k)))
  return [head, ...terrainLines(result), ...(Object.keys(rest).length > 0 ? [`other: ${compactJson(rest, 300)}`] : [])]
}

/** blueprint 任务失败时的 detail：missing 是每种材料缺多少。 */
export function blueprintErrorLines(detail: Record<string, unknown>): string[] {
  const lines: string[] = []
  const { missing, supplyProblem, ...rest } = detail
  const kinds = kindList(missing)
  if (kinds.length > 0) {
    lines.push(
      `missing (left unplaced for want of material): ${capKinds(kinds, BLUEPRINT_MISSING_SHOWN, (m) => kindText(m.count, m), (m) => count(m.count)).join(', ')}`,
    )
  } else if (missing !== undefined) {
    rest.missing = missing
  }
  if (typeof supplyProblem === 'string') lines.push(`supplyProblem: ${supplyProblem}`)
  else if (supplyProblem !== undefined) rest.supplyProblem = supplyProblem
  if (Object.keys(rest).length > 0) lines.push(`detail: ${compactJson(rest, 300)}`)
  return lines
}

// ── 物品、配方、库存 ──

/** id/meta 的写法；meta 缺省（任何变体都行）时写明 any meta，免得和 meta 0 混在一起。 */
function idText(x: { id?: unknown; meta?: unknown }): string {
  return typeof x.meta === 'number' ? itemKey({ id: String(x.id), meta: x.meta }) : `${String(x.id)} (any meta)`
}

/** 名字加引号（前面带一个空格）；没有名字就是空的。给的是带 id 的东西时用 nameOf（有中文名用中文名），只给了名字就用它。 */
function quoted(x: unknown, opts: { block?: boolean } = {}): string {
  const shown = typeof x === 'string' ? displayName(x) : isRecord(x) ? nameOf(x, opts) : undefined
  return shown ? ` "${shown}"` : ''
}

export function formatItemSearch(query: string, hits: readonly ItemSearchHit[]): string {
  if (hits.length === 0) {
    // 服务器上的显示名是英文的：中文名搜不到，要模型自己译成英文
    const english = /^[\x20-\x7e]*$/.test(query) ? '' : ' Item names on this server are in English: translate the name and search for that.'
    return `No item has all the words of "${query}" in its name or id.${english} Try fewer or other words (one distinctive word often works).`
  }
  const lines = hits.map((h) => {
    const r = h.recipes ?? {}
    const made: string[] = []
    if (count(r.crafting) > 0) made.push(`${r.crafting} crafting`)
    if (count(r.machine) > 0) made.push(`${r.machine} machine`)
    if (count(r.smelting) > 0) made.push(`${r.smelting} smelting`)
    const ores = (h.ores ?? []).length > 0 ? `; ore names: ${h.ores!.slice(0, 6).join(', ')}${h.ores!.length > 6 ? ', …' : ''}` : ''
    return `- ${itemKey({ id: h.id, meta: count(h.meta) })}${quoted(h)}: ${made.length > 0 ? `recipes: ${made.join(', ')}` : 'no known recipe'}${ores}`
  })
  return `${hits.length} item(s) match "${query}", best match first (written as id or id/meta):\n${lines.join('\n')}`
}

/** 配方里的一样原料：要几个、是确定的物品还是“任何 xxx”（矿辞名）、是不是只磨损不消耗的工具、身上已有几个。 */
export function ingredientText(ing: RecipeIngredient | Record<string, unknown>): string {
  const n = count(ing.count)
  let s: string
  if (typeof ing.id === 'string') {
    s = `${n}× ${idText(ing)}${quoted(ing)}`
  } else {
    // 矿辞（或一组可以互相替换的物品）：name 是 “Steel Screw (any screwSteel)” 这样的，去掉后缀就是 example 的名字
    const example = isRecord(ing.example) ? ing.example : undefined
    const exampleName = typeof ing.name === 'string' ? ing.name.replace(/ \((any [^()]*)\)$| or similar$/, '') : undefined
    const eg = example ? `${idText(example)}${quoted(exampleName)}` : quoted(exampleName).trim()
    const kinds = count(ing.alternatives) > 1 ? `${count(ing.alternatives)} kinds fit` : ''
    if (typeof ing.ore === 'string') {
      s = `${n}× any ${ing.ore} (ore name${kinds ? `, ${kinds}` : ''}${eg ? `; e.g. ${eg}` : ''})`
    } else {
      s = `${n}× ${eg || 'an item'} or a similar item${kinds ? ` (${kinds})` : ''}`
    }
  }
  if (ing.tool === true) s += ' [tool: must be carried; may wear out or be consumed]'
  if (ing.containerItem === true) s += ' [a carried item can return a crafting remainder; it may change or break]'
  if (typeof ing.have === 'number') s += `, you carry ${ing.have}`
  const incompatible = (ing as Record<string, unknown>).carriedIncompatible
  if (Array.isArray(incompatible) && incompatible.length > 0) s += `; carriedIncompatible (present, but wrong ingredient state): ${JSON.stringify(incompatible)}`
  if (typeof (ing as Record<string, unknown>).note === 'string') s += `; ${(ing as Record<string, unknown>).note}`
  return s
}

function machineRecipeText(r: MachineRecipe): string {
  const power = r.tier && typeof r.eut === 'number' ? `${r.tier} (${r.eut} EU/t)` : (r.tier ?? (typeof r.eut === 'number' ? `${r.eut} EU/t` : ''))
  const head = [r.machine, power, typeof r.seconds === 'number' ? `${r.seconds} s` : ''].filter((x) => x.length > 0).join(', ')
  const fluid = (f: { name: string; mb: number }) => `${f.mb} mB ${f.name}`
  const inputs = [
    ...(r.inputs ?? []).map((i) => (i.notConsumed === true ? `${itemKey(i)}${quoted(i)} (stays in the machine, not used up)` : kindText(i.count, i))),
    ...(r.fluidInputs ?? []).map(fluid),
  ]
  const outputs = [...(r.outputs ?? []).map((o) => kindText(o.count, o)), ...(r.fluidOutputs ?? []).map(fluid)]
  return `${head}: ${inputs.join(' + ') || 'nothing'} -> ${outputs.join(' + ') || 'nothing'}`
}

/**
 * recipe.find 的结果排成短文本：合成台配方（每样原料一行）、机器配方（一条一行）、每种机器有几条（一行）、熔炉。
 * machineFilter：这次查询有没有指定只看某种机器。
 */
export function formatRecipes(r: RecipeFindResult, opts: { machineFilter?: string } = {}): string {
  const item = r.item ?? { id: '?' }
  const total = r.total ?? {}
  const crafting = r.crafting ?? []
  const machines = r.machines ?? []
  const smelted = r.smeltedFrom ?? []
  const what = `${itemKey({ id: item.id, meta: count(item.meta) })}${quoted(item)}`
  const totalCrafting = Math.max(count(total.crafting), crafting.length)
  const totalMachines = Math.max(count(total.machines), machines.length)
  const totalSmelting = Math.max(count(total.smelting), smelted.length)
  if (totalCrafting + totalMachines + totalSmelting === 0) {
    return `No recipe is known for ${what} in this index: it lists no crafting, machine or smelting route. Other sources such as mining, drops or trading may apply; this is not a check of whether you can obtain it.`
  }
  const lines: string[] = [`Recipes for ${what}: ${totalCrafting} crafting, ${totalMachines} machine, ${totalSmelting} smelting.`]

  if (crafting.length > 0) {
    lines.push('Crafting by hand (craft_item; "recipe" is the number to pass):')
    for (const c of crafting) {
      if (c.unreadable === true) {
        lines.push(`- recipe ${c.index}: its ingredients cannot be read (a mod's own kind of recipe), so craft_item cannot make it`)
        continue
      }
      const grid = c.grid === '2x2' ? '2x2 grid (no crafting table needed)' : `${c.grid ?? '3x3'} grid (needs a crafting table or crafting station)`
      lines.push(`- recipe ${c.index}: gives ${c.gives ?? 1}, ${grid}. Ingredients for one round:`)
      for (const ing of c.ingredients ?? []) lines.push(`  - ${ingredientText(ing)}`)
    }
    if (totalCrafting > crafting.length) lines.push(`(${crafting.length} of ${totalCrafting} crafting recipes shown)`)
  } else if (totalCrafting === 0) {
    lines.push('Crafting by hand: no recipe. craft_item cannot make it.')
  }

  if (machines.length > 0) {
    lines.push(
      'Machine recipes (process_items uses a compatible machine with the required tier; fluids must already be available or supplied through supported containers/controls, or its multiblock fluids input; see the crafting manual):',
    )
    for (const m of machines) lines.push(`- ${machineRecipeText(m)}`)
  }
  const perMachine = Object.entries(r.machineRecipeCounts ?? {})
  if (perMachine.length > 0) {
    let line = `Machine recipes per machine: ${perMachine.map(([name, n]) => `${name} ${n}`).join(', ')}.`
    if (totalMachines > machines.length) {
      line += opts.machineFilter
        ? ` ${machines.length} shown for "${opts.machineFilter}".`
        : ` ${machines.length} of ${totalMachines} shown; give "way" (a machine name) to see the recipes of one machine.`
    }
    lines.push(line)
  }

  if (smelted.length > 0) lines.push(`Furnace: smelted from ${smelted.map((x) => kindText(x.count, x)).join(' or ')}.`)
  return lines.join('\n')
}

/** world.stock 的结果：每样东西一共多少、在哪几处（坐标、容器名、是不是抽屉、数量、具体是哪种物品）。 */
export function formatStock(res: StockResult, radius: number, from: { of: string; hint: string; looked?: string } = { of: 'you', hint: '' }): string {
  // 切成几块查的：查了哪几块、花了多久
  const looked = from.looked ? ` (${from.looked})` : ''
  const containers = count(res.containersLookedInto)
  const items = res.items ?? []
  if (containers === 0) {
    return `There is no container within ${radius} blocks of ${from.of}${looked} (only loaded chunks are searched). ${from.of === 'you' ? 'Look around where the storage is instead: give "at" (the position of a chest or drawer controller there, or where your owner stands), or go there.' : 'Check the position with your owner.'}`
  }
  const lines: string[] = [
    `Looked into ${containers} container(s) within ${radius} blocks of ${from.of}${looked}. withdraw_items takes things out (container = the position, items = the exact id/meta).`,
  ]
  let inCover = false
  for (const it of items) {
    // 点名了 meta 的带上名字（不限 meta 的不带：那会是 meta 0 的名字，具体是哪几种下面每一处都写着）
    const what = typeof it.ore === 'string' ? `any ${it.ore} (ore name)` : `${idText(it)}${typeof it.meta === 'number' ? quoted(it) : ''}`
    if (count(it.total) === 0) {
      lines.push(`- ${what}: none in storage here`)
      continue
    }
    lines.push(`- ${what}: ${it.total} in total`)
    for (const p of it.places ?? []) {
      const exact = (p.items ?? []).map((x) => kindText(x.count, x)).join(', ')
      if (p.kind === 'cover') {
        // 在覆盖板里：不在那个方块自己的格子里，要点那个面、蹲着打开覆盖板的界面才拿得到
        inCover = true
        const side = p.side ?? '?'
        lines.push(`  - ${formatPos(p)} ${nameOf({ name: p.container }) ?? 'block'}, in the cover "${nameOf({ name: p.cover }) ?? 'cover'}" on its ${side} face: ${p.count}${exact ? ` (${exact})` : ''} — container {x: ${p.x}, y: ${p.y}, z: ${p.z}, side: "${side}", sneak: true}`)
        continue
      }
      // 在 ME 网络里：从那个终端取，container 就是终端的位置
      const kind = p.kind === 'me_terminal' ? (p.through ? ` [ME network ${p.network ?? '?'}, through this terminal]` : ' [ME network, through this terminal]') : p.kind === 'deep_storage' ? ' [bulk storage]' : p.kind ? ` [${p.kind}]` : ''
      // ME 存储总线对着它：从那个网络的终端也取得出来
      const read = `${p.moreNetworks ? ` (${MORE_NETWORKS_NOTE})` : ''}${p.dim !== undefined ? ` (in dimension ${p.dim})` : ''}${p.readBy && p.readBy.length > 0 ? ` (an ME storage bus of ${p.readBy.join(', ')} faces it: also in that network's terminals)` : ''}`
      lines.push(`  - ${formatPos(p)} ${nameOf({ name: p.container }) ?? 'container'}${kind}: ${p.count}${exact ? ` (${exact})` : ''}${read}`)
    }
    if (count(it.morePlaces) > 0) lines.push(`  - … and ${it.morePlaces} more place(s) holding less`)
  }
  if (inCover) lines.push(`A place "in the cover … on its … face" is not the block's own slots: the cover has a screen of its own, opened by sneaking and right-clicking that face. withdraw_items / deposit_items take the container written after it.`)
  return lines.join('\n')
}

/** craft 任务以 no_material 失败时的 detail：missing 是每样原料还差多少（格式同配方里的原料）。 */
export function craftErrorLines(detail: Record<string, unknown>): string[] {
  const lines: string[] = []
  const { missing, ...rest } = detail
  const list = Array.isArray(missing) ? missing.filter(isRecord) : []
  if (list.length > 0) lines.push(`missing (not in your inventory, per ingredient): ${list.map(ingredientText).join('; ')}`)
  else if (missing !== undefined) rest.missing = missing
  if (Object.keys(rest).length > 0) lines.push(`detail: ${compactJson(rest, 300)}`)
  return lines
}

/** craft 任务的结果：多出来几个什么、背包还剩几格。 */
export function craftResultLines(result: Record<string, unknown>): string[] {
  const { crafted, item, rounds, requestedRounds, freeSlots, ...rest } = result
  let line = `crafted ${isRecord(item) ? kindText(crafted, item) : String(crafted)}`
  if (typeof rounds === 'number' && typeof requestedRounds === 'number') line += ` (${rounds} of ${requestedRounds} round(s))`
  if (typeof freeSlots === 'number') line += `, freeSlots ${freeSlots}`
  if (Object.keys(rest).length > 0) line += `, other: ${compactJson(rest, 200)}`
  return [line]
}

/**
 * use 任务的结果：右键用了一件东西以后看得见的变化（背包里多了少了什么、是否打开了界面、血量和饱食度）。
 * 做了什么由那件物品自己决定，身体只报这些痕迹；什么都没变时明说，免得模型以为用成了。
 */
export function useResultLines(result: Record<string, unknown>, params?: Record<string, unknown>): string[] {
  if (params?.entity !== undefined || result.entityBefore !== undefined) {
    const button = result.left === true ? 'left-click / attack' : 'right-click / interact'
    const lines = [`Entity ${button}: ${String(result.clicks ?? 0)} attempt(s), ${String(result.entityEvents ?? 0)} normal game event(s). ${String(result.note ?? 'Compare observations; an attempted click is not proof of its intended effect.')}`]
    // Preserve all observations, including drops, state and partial work on failure. No 200-character "other" cut.
    for (const [key, value] of Object.entries(result)) {
      if (!['clicks', 'entityEvents', 'left', 'note'].includes(key)) lines.push(`${key}: ${JSON.stringify(value)}`)
    }
    return lines
  }
  const { used, gained, lost, openedScreen, health, food, freeSlots, clicks, side, left, blockBefore, blockNow, dataChanged, dataChangedMore, dataMovingLeftOut, placeCell, notPlaced, lookedAt, liquid, crosshair, crosshairNone, fluidContainer, alsoInAir, looking, lookingAtNothing, faceUnseen, ...rest } = result
  const item = isRecord(params?.item) ? params.item : undefined
  // 没指定 meta 时不按 id + meta 查名字（那会拿到 meta 0 的名字）：只拿服务器给的名字在这个 id 下对
  const what = nameOf({ id: item?.id, meta: item?.meta, name: used }, { block: typeof item?.meta !== 'number' }) ?? (typeof item?.id === 'string' ? idText(item) : 'the item')
  const got = kindList(gained)
  const gone = kindList(lost)
  const list = (items: Record<string, unknown>[]): string => (items.length > 0 ? items.map((x) => kindText(x.count, x)).join(', ') : 'nothing')
  // 空手点方块时没有“用了什么”；对着方块点的写明点了几下、点的哪个面
  const button = left === true ? 'left-clicked' : 'right-clicked'
  const parts = [clicks === 0 ? `no click was made${params?.left === true ? ' (left click requested)' : ''}` : item === undefined && params?.on !== undefined ? `${button} with an empty hand` : left === true ? `left-clicked holding "${what}"` : `used "${what}"`]
  // A missing result flag says nothing about server version, especially when preparation failed before clicking.
  if (params?.left === true && left !== true && clicks !== 0) parts.push(left === false ? 'the body reported a RIGHT click although a left click was requested' : 'the body did not report which mouse button was used')
  if (typeof clicks === 'number' && (clicks !== 1 || typeof side === 'string')) parts.push(`${clicks} click(s)${typeof side === 'string' ? ` on the ${side} face` : ''}`)
  // 找不到看得见那个面的地方：点击隔着挡在前面的东西也到了，东西自己沿视线做的事碰到的是挡着的东西
  if (faceUnseen === true) parts.push('you found nowhere to stand with that face in sight, so you clicked it from within reach through what is in front of it (the server takes such a click; what an item does along your look, such as a bucket pouring, meets what is in front)')
  // 点的那一格点之前、现在是什么：方块变了、被带走了，在这里看得出
  const block = (v: unknown): string => {
    const m = typeof v === 'string' ? /^(.+)\/(\d+)$/.exec(v) : null
    if (!m) return String(v)
    const name = nameOf({ id: m[1], meta: Number(m[2]) }, { block: true })
    return `${name ? `${name} ` : ''}[${m[1]}/${m[2]}]`
  }
  const hitText = (h: Record<string, unknown>): string => `${block(h.block)} at (${String(h.x)},${String(h.y)},${String(h.z)}), its ${String(h.side)} face`
  // 对着液体：没有哪一下点击能瞄准液体，玩家是看着它右键；准星落在它后面、下面的实心方块上（或者够得着的地方什么都没有）
  if (typeof lookedAt === 'string') {
    const l = isRecord(liquid) ? liquid : {}
    const what = typeof l.name === 'string' ? l.name : 'liquid'
    const kind = l.source === false ? 'flowing, not a source block: buckets and cells take only source blocks (meta 0)' : 'a source block'
    parts.push(`you looked at the ${lookedAt} face of the ${what} (${kind}) and right-clicked, as a player does (no click is aimed at a liquid)`)
    if (isRecord(crosshair)) parts.push(`the click went to the block under the crosshair, ${hitText(crosshair)}`)
    else if (crosshairNone === true) parts.push('nothing solid was under the crosshair within reach, so the item was only used in the air')
  }
  // 点方块没起任何作用时，玩家的游戏会再对着视线方向用一次手里的东西（桶装水、倒水、吃东西都是这一下）
  if (typeof alsoInAir === 'number' && alsoInAir > 0) {
    const met = isRecord(looking) ? `its look met ${hitText(looking)}` : lookingAtNothing === true ? 'its look met nothing within reach' : ''
    const after = crosshairNone === true ? 'the item was used in the air' : 'the click on the block came to nothing, so the item was also used in the air along your look, as a player\'s game does'
    parts.push(`${after} (${alsoInAir} time(s))${met ? `; ${met}` : ''}`)
  }
  const blockChanged = typeof blockBefore === 'string' && typeof blockNow === 'string' && blockBefore !== blockNow
  if (typeof blockBefore === 'string' && typeof blockNow === 'string') {
    parts.push(blockChanged ? `the block there was ${block(blockBefore)}, now ${block(blockNow)}` : `the block there is still ${block(blockNow)}`)
  }
  // 手里的方块放进的是点的那个面外面的一格（点的是草、薄雪这类一碰就让开的东西时是它自己那一格）：那一格点之前、现在是什么
  let placeChanged = false
  if (isRecord(placeCell) && typeof placeCell.before === 'string' && typeof placeCell.now === 'string') {
    const at = `(${String(placeCell.x)},${String(placeCell.y)},${String(placeCell.z)})`
    placeChanged = placeCell.before !== placeCell.now
    const where = placeCell.clicked === true ? `the clicked block gives way, so a block from the hand goes into its own cell ${at}` : `the cell on that face, ${at}, where a block from the hand goes,`
    parts.push(placeChanged ? `${where} was ${block(placeCell.before)}, now ${block(placeCell.now)}` : `${where} is still ${block(placeCell.now)}`)
  }
  if (typeof notPlaced === 'string') parts.push(`the block in your hand did not go in: ${notPlaced}`)
  // 点的那个方块自己存的数据（朝向、覆盖板、设置）哪些值变了；点之前就在自己变的（进度、电量）身体已经去掉了
  const dataMoved = Array.isArray(dataChanged) && dataChanged.length > 0
  if (Array.isArray(dataChanged)) {
    const changes = dataChanged.filter(isRecord).map((c) => `${String(c.key)} ${c.was === undefined ? '(none)' : String(c.was)} → ${c.now === undefined ? '(gone)' : String(c.now)}`)
    const more = typeof dataChangedMore === 'number' && dataChangedMore > 0 ? `, and ${dataChangedMore} more` : ''
    const moving = typeof dataMovingLeftOut === 'number' && dataMovingLeftOut > 0 ? ` (${dataMovingLeftOut} value(s) that were already changing by themselves are left out)` : ''
    parts.push(changes.length > 0 ? `its saved data changed: ${changes.join(', ')}${more}${moving}` : `its saved data did not change${moving}`)
  }
  parts.push(`gained: ${list(got)}`, `lost: ${list(gone)}`)
  // 对着液体用了、背包没变：游戏的流体登记里这件东西装这种液体是什么样（一个空桶装了水是水桶），照实说
  if (got.length === 0 && gone.length === 0 && isRecord(fluidContainer)) {
    const filled = isRecord(fluidContainer.filledIs) ? fluidContainer.filledIs : undefined
    if (filled) parts.push(`the fluid registry lists ${kindText(1, filled)} as its filled form; that registry does not say which player action fills it; nothing was taken this time`)
    else if (fluidContainer.holdsFluidItself === true) parts.push('this item keeps fluid in itself, yet nothing was taken this time')
    else parts.push("the fluid registry lists no filled form for this item and liquid; its own click behavior may differ")
    if (fluidContainer.worldFill === 'block_click') parts.push('this item fills from the world during a block click, not use in air: look through the liquid source at a solid block within reach (for example a shallow bottom or bank)')
  }
  if (openedScreen === true) parts.push('it opened a screen, which was closed again: open_screen with the same item, at (the clicked block), side/hit and sneak opens it for click_slot / use_control; bag opens an item by using it in air only')
  else if (got.length === 0 && gone.length === 0) parts.push(blockChanged || dataMoved || placeChanged ? 'nothing changed in your inventory' : 'nothing visible changed in your inventory')
  if (typeof health === 'number') parts.push(`health ${health}`)
  if (typeof food === 'number') parts.push(`food ${food}`)
  if (typeof freeSlots === 'number') parts.push(`freeSlots ${freeSlots}`)
  if (Object.keys(rest).length > 0) parts.push(`other: ${compactJson(rest, 200)}`)
  return [parts.join('; ')]
}

export const HOLD_TRACK_SHOWN = 12

/** 为什么松的手（hold 任务结果的 stopped）。 */
const HOLD_STOPS: Record<string, string> = {
  ticks: 'the time was up',
  y: 'your feet reached the height given',
  above: 'your height above the ground reached the one given',
  arrived: 'you came within range of the point',
}

/**
 * hold 任务的结果：按了哪几个键、多久、为什么松手，现在在哪、离地多高、怎么在动，路上的几个点，穿着的东西的罐。
 * 做了什么由世界和身上穿的东西决定，这里只报看得见的。
 */
export function holdResultLines(result: Record<string, unknown>, params?: Record<string, unknown>): string[] {
  const keys = ['jump', 'sneak'].filter((k) => params?.[k] === true)
  const toward = isRecord(params?.toward) ? params.toward : undefined
  if (toward) keys.push(`forward toward (${String(toward.x)}, ${String(toward.z)})`)
  const held = typeof result.held === 'number' ? result.held : 0
  const why = typeof result.stopped === 'string' ? (HOLD_STOPS[result.stopped] ?? result.stopped) : undefined
  const lines = [`held ${keys.length > 0 ? keys.join(' + ') : 'no key'} for ${held / 20} s (${held} ticks)${why ? `, let go because ${why}` : ''}${typeof result.distance === 'number' ? ` (${result.distance} blocks from it now)` : ''}`]
  const at = isRecord(result.pos) ? exactPos(result.pos as unknown as Vec3) : '(?)'
  const motion = isRecord(result.motion) ? (result.motion as unknown as Vec3) : undefined
  const above = typeof result.aboveGround === 'number' ? result.aboveGround : undefined
  lines.push(`now at ${at}: ${result.onGround === true ? `on the ground${motion ? `, ${motionText(motion)}` : ''}` : airText(above, motion)}`)
  if (isRecord(result.from)) lines.push(`started at ${exactPos(result.from as unknown as Vec3)}; lowest y ${String(result.lowest)}, highest y ${String(result.highest)}`)
  const track = Array.isArray(result.track) ? result.track.filter(isRecord) : []
  if (track.length > 1) {
    const step = Math.max(1, Math.ceil(track.length / HOLD_TRACK_SHOWN))
    const shown = track.filter((_, n) => n % step === 0 || n === track.length - 1)
    lines.push(`on the way: ${shown.map((p) => `${Number(p.t) / 20}s ${exactPos(p as unknown as Vec3)}${typeof p.above === 'number' ? ` ${p.above} up` : ''}`).join('; ')}`)
  }
  const tanks = Array.isArray(result.tanks) ? result.tanks.filter(isRecord) : []
  if (tanks.length > 0) lines.push(`tanks of what you wear: ${tanks.map((t) => `${tankText(t as Tank)}${typeof t.was === 'number' ? ` (was ${t.was})` : ''}`).join('; ')}`)
  return lines
}

// ── 任务书 ──

export const QUEST_LINES_SHOWN = 120

/** 任务要的或奖励的一样物品。任务书里存的不一定齐全：id、meta、名字都可能缺。 */
export function questItemText(i: QuestItem): string {
  const n = count(i.count) || 1
  const what = typeof i.id === 'string' ? `${idText(i)}${quoted(i)}` : quoted(i.name).trim() || 'an unknown item'
  return `${n}× ${what}${typeof i.ore === 'string' && i.ore.length > 0 ? ` (or any ${i.ore})` : ''}`
}

/** 章节列表：每章总数；给了玩家时还有已完成的和现在能做的。 */
export function formatQuestLines(res: { lines?: QuestLine[]; quests?: number }, player: string | undefined): string {
  const lines = res.lines ?? []
  if (lines.length === 0) return 'The quest book has no chapters.'
  const withProgress = lines.some((l) => typeof l.complete === 'number')
  const head =
    `The quest book has ${res.quests ?? '?'} quests in ${lines.length} chapters, in the book's order. ` +
    (withProgress ? `Progress of ${player ?? 'the player'} per chapter: done / can be done now / total.` : 'Quests per chapter (no player given, so no progress):')
  const rows = lines.slice(0, QUEST_LINES_SHOWN).map((l) =>
    withProgress ? `- ${l.name}: ${l.complete ?? 0} / ${l.available ?? 0} / ${l.quests}` : `- ${l.name}: ${l.quests}`,
  )
  if (lines.length > QUEST_LINES_SHOWN) rows.push(`- … ${lines.length - QUEST_LINES_SHOWN} more chapters`)
  return `${head}\n${rows.join('\n')}`
}

/** 搜索结果：id、标题、章节、状态。 */
export function formatQuestSearch(
  res: { quests?: QuestHit[]; total?: number },
  asked: { query?: string; line?: string; state?: string; player?: string },
): string {
  const quests = res.quests ?? []
  const filters: string[] = []
  if (asked.state) filters.push(`state ${asked.state}`)
  if (asked.line) filters.push(`chapter contains "${asked.line}"`)
  if (asked.query) filters.push(`words "${asked.query}"`)
  const what = `${filters.length > 0 ? ` (${filters.join('; ')})` : ''}${asked.player ? ` for ${asked.player}` : ''}`
  if (quests.length === 0) {
    // 这个函数只在本地没有任务书资料、搜索落到服务器上时用：服务器那本是英文的
    const english = /^[\x20-\x7e]*$/.test(`${asked.query ?? ''}${asked.line ?? ''}`)
      ? ''
      : " The local quest book data is not loaded, so this search ran on the game server, whose quest book is in English: search with English words."
    return `No quest matches${what}.${english}`
  }
  const total = Math.max(count(res.total), quests.length)
  const head =
    total > quests.length
      ? `${total} quests match${what}; the first ${quests.length} are shown. Narrow it down with query or line, or raise limit.`
      : `${total} quest(s) match${what}:`
  const rows = quests.map((q) => `- ${q.id} "${q.name}"${q.line ? ` [${q.line}]` : ''}${q.state ? `: ${q.state}` : ''}`)
  return `${head} (id "title" [chapter]: state)\n${rows.join('\n')}`
}

/** 一个任务的详情：说明、前置（完成没）、每个子任务要什么（完成没、物品是否被收走）、奖励。 */
export function formatQuest(q: QuestDetail, player: string | undefined): string {
  const lines: string[] = []
  let head = `Quest ${q.id} "${q.name}"${q.line ? `, chapter "${q.line}"` : ''}.`
  if (q.state) {
    head += ` State${player ? ` for ${player}` : ''}: ${q.state}`
    if (q.state === 'locked') head += ' (a required quest is not complete yet)'
    else if (q.state === 'available') head += ' (unlocked, not complete yet)'
    else if (/unclaimed/.test(q.state)) head += ' (done; the reward has not been collected)'
    head += '.'
  }
  lines.push(head)
  const description = (q.description ?? '').replace(/\s+/g, ' ').trim()
  if (description.length > 0) lines.push(`Description: ${description}`)

  const requires = q.requires ?? []
  if (requires.length > 0) {
    lines.push('Requires these quests to be complete first:')
    for (const r of requires) lines.push(`- ${r.id} "${r.name}"${r.complete === undefined ? '' : r.complete ? ': done' : ': NOT done'}`)
  }

  if (q.buttons && player !== undefined) {
    lines.push(
      `The quest's buttons in ${player}'s quest book now: Detect/Submit ${q.buttons.submit === true ? 'can be pressed' : 'is greyed out'}, Claim ${q.buttons.claim === true ? 'can be pressed' : 'is greyed out'}.`,
    )
  }

  const tasks = q.tasks ?? []
  lines.push(tasks.length > 0 ? 'Tasks (what the quest asks for):' : 'Tasks: none listed.')
  for (const [k, t] of tasks.entries()) {
    const notes: string[] = []
    if (t.complete !== undefined) notes.push(t.complete ? 'done' : 'not done')
    if (t.optional === true) notes.push('optional')
    if (Array.isArray(t.progress)) notes.push(`so far ${t.progress.join(', ')}`)
    else if (typeof t.progress === 'number') notes.push(`so far ${t.progress}`)
    if (t.consumed !== undefined) notes.push(t.consumed ? 'the items are taken when handed in' : 'the items are kept')
    const wants: string[] = [
      ...(t.items ?? []).map(questItemText),
      ...(t.fluids ?? []).map((f) => `${f.mb} mB ${f.fluid}`),
    ]
    if (typeof t.target === 'string') wants.push(`kill ${t.count ?? 1}× ${t.target}`)
    if (t.location) wants.push(`be at ${formatPos(t.location)}${t.location.dim !== undefined ? ` in ${dimName(t.location.dim)}` : ''}`)
    lines.push(`- task ${k + 1}: ${[t.type, ...notes].join(', ')}: ${wants.join(', ') || '(nothing more is recorded about it)'}`)
  }

  const rewards = q.rewards ?? []
  if (rewards.length > 0) {
    lines.push('Rewards:')
    for (const [k, r] of rewards.entries()) {
      const items = (r.items ?? []).map(questItemText)
      const picked = typeof r.chosen === 'number' && r.chosen >= 0 && r.chosen < items.length ? `; chosen now: option ${r.chosen + 1}` : ''
      const listed = r.type === 'choice' ? ` (the player picks one): ${items.map((text, n) => `option ${n + 1}: ${text}`).join(', ')}${picked}` : items.length > 0 ? `: ${items.join(', ')}` : ''
      lines.push(`- reward ${k + 1}: ${r.type}${listed}`)
    }
  }
  return lines.join('\n')
}

// ── 机器 ──

/** 配方页的编号 → 页名（配方册里的中文名）。 */
export type WayName = (key: string) => string | undefined

/** 一台机器现在的状态：等级、有没有电、是不是正在忙、是不是被关掉了；多方块还有结构完不完整、炉温。 */
function machineStateText(m: MachineInfo | Record<string, unknown>, wayName?: WayName): string {
  if (m.unreadable === true) return 'its state cannot be read'
  const parts: string[] = []
  if (m.kind === 'multiblock') parts.push(m.formed === false ? 'multiblock, STRUCTURE NOT COMPLETE (cannot be used)' : 'multiblock, formed')
  // 跑哪种配方：配方册里那一页的名字（find_recipes 里的 way 就是它），没有配方册时是身体给的英文
  const way = typeof m.recipeKey === 'string' ? wayName?.(m.recipeKey) : undefined
  if (way !== undefined) parts.push(`runs "${way}" recipes`)
  else if (typeof m.recipes === 'string') parts.push(`runs ${m.recipes} recipes`)
  if (typeof m.tier === 'string') parts.push(`tier ${m.tier}${m.kind === 'multiblock' && typeof m.inputVoltage === 'number' ? ` (${m.inputVoltage} V)` : ''}`)
  if (typeof m.heat === 'number') parts.push(`coil heat ${m.heat} K`)
  if (typeof m.inputSlots === 'number') parts.push(`${m.inputSlots} input slot(s)${typeof m.outputSlots === 'number' ? `, ${m.outputSlots} output slot(s)` : ''}`)
  if (typeof m.circuit === 'number') parts.push(`programmed circuit ${m.circuit} set${typeof m.inputSlots === 'number' ? ' (a setting of its own, not in an input slot)' : ''}`)
  // 蒸汽机器不烧电：0 EU 不是“没电”（它有没有蒸汽身体读不出来）
  const steam = m.steam === true || /\bSteam\b/.test(typeof m.name === 'string' ? m.name : '')
  if (steam) parts.push('steam-powered (whether it has steam cannot be read)')
  else if (typeof m.storedEU === 'number') parts.push(m.storedEU > 0 ? `has power (${m.storedEU} EU stored)` : 'NO POWER (0 EU stored)')
  if (m.switchedOff === true) parts.push('SWITCHED OFF')
  const auto = autoOutputText(isRecord(m.autoOutput) ? (m.autoOutput as AutoOutput) : undefined)
  if (auto) parts.push(auto)
  if (m.active === true) {
    const done = count(m.maxProgress) > 0 ? ` (${Math.round((count(m.progress) * 100) / count(m.maxProgress))}% of the current item done)` : ''
    parts.push(`BUSY${done}${typeof m.currentEUt === 'number' ? `; current recipe ${m.maxProgress} ticks, ${m.currentEUt} EU/t (read from machine)` : ''}`)
  } else if (m.active === false) {
    parts.push(typeof m.idleReason === 'string' && m.idleReason.length > 0 ? `idle (it says: ${m.idleReason})` : 'idle')
  }
  return parts.join(', ')
}

/**
 * 单方块机器自己的自动输出（界面上的两个开关）：开着时，做出来的东西不留在它的产物格里，从输出面推给挨着的方块。
 * 实测：压缩机输出面朝下、下面是输入总线，做出的钢块一个不剩全进了总线。
 */
export function autoOutputText(a: AutoOutput | undefined, configurationOnly = false): string {
  if (!a) return ''
  const what = [a.items === true ? 'items' : '', a.fluids === true ? 'fluids' : ''].filter(Boolean).join(' and ')
  if (!what) return ''
  if (a.outputFaceIsFront === true) return `auto-output of ${what} on, but its output face is its front, so nothing is pushed out`
  if (typeof a.side !== 'string') return `auto-output of ${what} on`
  const to = a.to ? `${nameOf(a.to, { block: true }) ?? a.to.name ?? 'a block'} at ${formatPos(a.to)}` : 'nothing (no block stands there)'
  if (configurationOnly) return `AUTO-OUTPUT of ${what} on: output face ${a.side}, facing ${to}`
  return `AUTO-OUTPUT of ${what} on: what it makes leaves by its ${a.side} face, into ${to}`
}

/**
 * 服务器自己的保护（原版的出生点保护）用一句话说：是什么、范围多大、对谁。身体在任务失败的消息里说的是同一件事。
 * 只陈述事实：怎么办由模型自己定。
 */
export function protectionText(p: Protection): string {
  if (p.by !== 'spawn protection' || !p.spawn) return 'the server protects it from you (its own block protection; it is not the spawn area)'
  return `the server's spawn protection covers it: in the overworld, within ${p.range} block(s) of the world spawn (${p.spawn.x}, ${p.spawn.z}), that is x ${p.x1} to ${p.x2} and z ${p.z1} to ${p.z2} at every height, a player who is not a server operator can neither click, dig nor place, and you are not an operator`
}

/** 紧挨着一个容器、会自己送料抽料的方块：写出来提醒这是自动化的一环。 */
export function attachedText(attached: readonly AttachedBlock[] | undefined): string {
  if (!attached || attached.length === 0) return ''
  return `AUTOMATED: ${attached.map((a) => `${nameOf(a, { block: true }) ?? a.kind ?? 'pipe'} at ${formatPos(a)}`).join(', ')} feeds or drains it`
}

/** 多方块机器的一个总线或仓。 */
function hatchLine(h: MachineHatch): string {
  const parts: string[] = [`${h.kind ?? 'hatch'} ${formatPos(h)}`]
  if (h.slots !== undefined) parts.push(`${h.usedSlots ?? '?'}/${h.slots} slots used`)
  if (typeof h.circuit === 'number') parts.push(`circuit ${h.circuit}`)
  if (h.capacity !== undefined) parts.push(h.fluid ? `${h.amount ?? 0}/${h.capacity} mB ${fluidName(h.fluid, h.fluidName)} [fluid ${h.fluid}]` : `empty (${h.capacity} mB)`)
  const passes = (h.passesTo ?? []).map((p) => `${nameOf(p, { block: true }) ?? 'container'} at ${formatPos(p)}`)
  if (passes.length > 0) parts.push(`keeps nothing: pushes into ${passes.join(', ')}`)
  const auto = attachedText(h.attached)
  if (auto) parts.push(auto)
  return `    ${parts.join(', ')}`
}

/** world.machines 的结果：每台机器的坐标、名字、跑哪种配方、等级、有没有电、是不是正在忙。 */
/** 身体读不懂状态的机器（照配方册认出来的）：find_machines 里的一行。 */
export interface OtherMachineLine {
  x: number
  y: number
  z: number
  id: string
  name?: string
  item: { id: string; meta: number }
  /** 它能做哪几页配方（页的名字）。 */
  wayNames: string[]
  attached?: readonly AttachedBlock[]
}

/** 一台机器下面另带的一行：游戏内指南里讲它的页（每一页只说一次）、基地的做法里给它记的用途。find_machines 传进来。 */
type GuideLine = (m: { x?: number; y?: number; z?: number; id?: string; meta?: number; name?: string; item?: { id: string; meta: number } }) => string | undefined

function otherMachineLines(others: readonly OtherMachineLine[], radius: number, guide?: GuideLine): string[] {
  if (others.length === 0) return []
  const lines = [
    `${others.length} other machine(s) within ${Math.min(radius, 32)} blocks (other mods' machines, furnaces: recognised from the recipe book; their state cannot be read. process_items can try normal container operations; special slots or controls may require separate actions or support):`,
  ]
  for (const o of others.slice(0, 30)) {
    const auto = attachedText(o.attached)
    lines.push(`- ${formatPos(o)} "${nameOf(o.item) ?? nameOf(o, { block: true }) ?? o.name ?? o.id}": runs ${o.wayNames.slice(0, 4).map((w) => `"${w}"`).join(', ')}${o.wayNames.length > 4 ? ` and ${o.wayNames.length - 4} more kinds of` : ''} recipes${auto ? `; ${auto}` : ''}`)
    const page = guide?.(o)
    if (page !== undefined) lines.push(`    ${page}`)
  }
  if (others.length > 30) lines.push(`- … and ${others.length - 30} more`)
  return lines
}

export function formatMachines(
  res: { machines?: MachineInfo[]; total?: number },
  asked: { radius: number; name?: string; wayName?: WayName; of?: string; hint?: string; others?: readonly OtherMachineLine[]; guide?: GuideLine },
): string {
  const of = asked.of ?? 'you'
  const machines = res.machines ?? []
  const filter = asked.name ? ` whose name or recipe type contains "${asked.name}"` : ''
  const others = otherMachineLines(asked.others ?? [], asked.radius, asked.guide)
  if (machines.length === 0) {
    const none =
      `No GregTech machine${filter} within ${asked.radius} blocks of ${of} (only loaded chunks are searched). ` +
      (asked.name ? 'Look again without "name" to see every machine here. ' : '')
    if (others.length > 0) return `${none.trim()}\n${others.join('\n')}`
    return `${none}Any block with a screen can still be used as a machine: give its position to process_items, or open it with open_screen.${asked.hint ?? ''}`
  }
  const total = Math.max(count(res.total), machines.length)
  const lines: string[] = []
  let coverItems = false
  for (const m of machines) {
    const far = typeof m.dist === 'number' ? `, ${Math.round(m.dist)} blocks away` : ''
    lines.push(`- ${formatPos(m)}${quoted(m) || ' machine'}: ${machineStateText(m, asked.wayName)}${far}`)
    for (const h of [...(m.inputBuses ?? []), ...(m.inputHatches ?? []), ...(m.outputBuses ?? []), ...(m.outputHatches ?? [])]) lines.push(hatchLine(h))
    // 它自己的流体罐、各个面上的覆盖板
    const tanks = tanksText(m.tanks)
    if (tanks) lines.push(`    ${tanks}`)
    for (const cover of m.covers ?? []) lines.push(`    ${coverText(cover)}`)
    if (holdsCoverItems(m)) coverItems = true
    const page = asked.guide?.(m)
    if (page !== undefined) lines.push(`    ${page}`)
    // 它正在做（或者卡在）哪条配方：输入里有什么流体、设的几号电路都在上面了，拿去查就是那一条
    const way = typeof m.recipeKey === 'string' ? asked.wayName?.(m.recipeKey) : undefined
    const input = [...(m.inputHatches ?? [])].find((h) => h.fluid !== undefined && (h.amount ?? 0) > 0)
    // 编程电路：单方块设在机器上，多方块设在输入总线上
    const circuit = typeof m.circuit === 'number' ? m.circuit : (m.inputBuses ?? []).find((b) => typeof b.circuit === 'number')?.circuit
    if (way !== undefined && input?.fluid !== undefined) {
      lines.push(`    the recipe it is on, with all it takes and gives: the library function find_uses {fluid: "${input.fluid}", way: "${way}"${circuit !== undefined ? `, circuit: ${circuit}` : ''}}`)
    }
  }
  const more = total > machines.length ? ` (${total} in range, the nearest ${machines.length} shown: give "name" or a smaller radius to see the others)` : ''
  return (
    `${machines.length} GregTech machine(s)${filter} within ${asked.radius} blocks of ${of}${more}, nearest first. ` +
    `A machine can run a recipe when it runs that kind of recipe, its tier is at least the recipe's, it has power and is idle:\n${lines.join('\n')}` +
    (others.length > 0 ? `\n${others.join('\n')}` : '') +
    (coverItems ? `\n${COVER_NOTE}` : '')
  )
}

/** process 任务失败时的 detail：那台机器的状态，加上据此最可能的原因。 */
export function processErrorLines(detail: Record<string, unknown>): string[] {
  const where = typeof detail.x === 'number' ? ` at ${formatPos(detail as { x: number; y: number; z: number })}` : ''
  let line = `machine${quoted(detail)}${where}: ${machineStateText(detail)}`
  if (detail.switchedOff === true) line += '. It is currently switched off'
  // An idle snapshot can follow a completed, auto-output recipe. It is not a diagnosis of recipe failure.
  return [line]
}

/**
 * process 任务的结果：放进去多少、取回了什么（产物，以及没被消耗的电路、模具和没用完的原料）。
 * 产物是流体的配方（流体提取机把钢板化成熔融钢）没有物品可取：身体看到机器的罐（多方块是输出仓）里的东西变了，算做成，
 * 结果带 fluids（那里现在有什么）。照实说：做成了，产物是流体，现在在哪、多少；它留在原处。
 */
/** 多少 tick 写成人读的时长：一分钟以内写秒，以上写分秒。 */
function ticksText(ticks: number): string {
  const seconds = Math.max(0, ticks) / 20
  if (seconds < 60) return `${+seconds.toFixed(seconds < 10 ? 1 : 0)} s`
  const whole = Math.round(seconds)
  return `${Math.floor(whole / 60)} min${whole % 60 > 0 ? ` ${whole % 60} s` : ''}`
}

/**
 * process 任务带 leave 时的结果：原料放进去了、机器开工了，任务就结束了，产物和没消耗的模具留在机器里。
 * 这一轮、全部几轮大概还要多久：照那一刻机器的进度算（progress / maxProgress，单位 tick）；几轮是 process_items 发任务时带上的（params.recipe）。
 */
/**
 * 机器开工那一刻打算做出什么（身体读的是机器自己记着的产物）；和这次要的对不上时照实说：
 * 多半是别的东西进了机器（管道送来的），或者它还带着原来的编程电路。
 */
function makingText(making: unknown, params: Record<string, unknown> | undefined): string {
  const list = kindList(making)
  if (list.length === 0) return ''
  let text = `; when it started it set out to make ${list.map((o) => kindText(o.count, o)).join(', ')}`
  const expect = Array.isArray(params?.expect) ? (params.expect as unknown[]).filter(isRecord) : []
  if (expect.length > 0) {
    const same = (e: Record<string, unknown>, m: Record<string, unknown>): boolean => e.id === m.id && (typeof e.meta !== 'number' || e.meta === m.meta)
    if (!expect.some((e) => list.some((m) => same(e, m)))) {
      text += `: NOT what this batch was for (${kindList(expect).map((o) => kindText(o.count, o)).join(', ')}). Something else was in the machine (a pipe or cover feeding it), or it ran with the circuit it had`
    }
  }
  return text
}

export function processLeftLines(result: Record<string, unknown>, params: Record<string, unknown> | undefined): string[] {
  const { put, cellsPoured, left: _left, note: _note, machine, circuit, freeSlots, making, notPut, inputSlots, ...rest } = result
  const batch = isRecord(params?.recipe) ? params.recipe : {}
  const rounds = typeof batch.rounds === 'number' && batch.rounds >= 1 ? batch.rounds : undefined
  const at = isRecord(params?.machine) && typeof params.machine.x === 'number' ? formatPos(params.machine as { x: number; y: number; z: number }) : undefined
  let line = `put ${count(put)} item(s) into the machine${count(cellsPoured) > 0 ? `, poured ${count(cellsPoured)} cell(s) into it` : ''}${notPutText(notPut, inputSlots)}`
  if (isRecord(machine)) {
    line += '; it started, and the task ended there without waiting for it'
    const max = count(machine.maxProgress)
    const done = Math.min(max, count(machine.progress))
    if (max > 0) {
      line += `. On this machine a round takes ${ticksText(max)}; the one running has about ${ticksText(max - done)} left`
      if (rounds !== undefined && rounds > 1) line += `, all ${rounds} rounds about ${ticksText(rounds * max - done)} from now`
      else if (rounds === undefined) line += ' (how many rounds these inputs make is not known here)'
    }
  } else {
    line += '; the task ended there without waiting, and whether this machine started cannot be read (it is not a machine the body knows)'
    if (typeof batch.ticks === 'number' && batch.ticks > 0) line += `. By the recipe book a round takes ${ticksText(batch.ticks)}${rounds !== undefined && rounds > 1 ? `, ${rounds} rounds ${ticksText(rounds * batch.ticks)}` : ''}`
  }
  line += `. Nothing reports when it finishes: find_machines or inspect_block shows whether it is still busy, and set_reminder wakes you after the minutes you give. What it makes stays in the machine, and so does what was put in and is not used up (a mold): withdraw_items with ${at ? `container ${at}` : 'the machine as the container'} takes the products (a multiblock: from its output bus), and with fromInputs: true what sits in its input slots`
  line += makingText(making, params)
  // 电路没变（配方不要电路、机器上本来就没有）就不提
  const circuitText = (n: number): string => (n === 0 ? '0 (none)' : String(n))
  if (isRecord(circuit) && typeof circuit.now === 'number' && circuit.now !== count(circuit.was)) {
    line +=
      circuit.setBack === true
        ? // 身体在这一批做完后改回去（机器不跑配方了、原料格里没有这一批要消耗的东西了），改回去或者改不回去都会来一条消息
          `. Programmed circuit: now ${circuitText(circuit.now)}, it was ${circuitText(count(circuit.was))}; it stays ${circuitText(circuit.now)} for the rounds still to come, and the body sets it back to ${circuitText(count(circuit.was))} once this batch is done (the machine runs no recipe and nothing this batch uses up is left in its input slots); you are told when it has, or why it could not`
        : `. Programmed circuit: now ${circuitText(circuit.now)}, it was ${circuitText(count(circuit.was))}; it stays ${circuitText(circuit.now)} until someone sets it again`
  }
  if (typeof freeSlots === 'number') line += `; freeSlots ${freeSlots}`
  if (Object.keys(rest).length > 0) line += `; other: ${compactJson(rest, 200)}`
  return [line]
}

/** 产物被送到的一个容器（process 结果的 elsewhere 一项）：多少、哪个容器、挨着机器（多方块是输出总线）的哪个面。 */
function elsewhereText(p: Record<string, unknown>): string {
  const items = kindList(p.items)
    .map((o) => kindText(o.count, o))
    .join(', ')
  const where = typeof p.x === 'number' ? ` at ${formatPos(p as { x: number; y: number; z: number })}` : ''
  const bus = isRecord(p.bus) && typeof p.bus.x === 'number' ? ` of the output bus at ${formatPos(p.bus as { x: number; y: number; z: number })}` : ''
  const against = typeof p.side === 'string' ? `, against the ${p.side} face${bus || ' of the machine'}` : bus ? `, reached from the output bus at ${formatPos(p.bus as { x: number; y: number; z: number })} through a hopper` : ', reached from the machine through a hopper'
  return `${items} in${quoted(p, { block: true }) || ' a container'}${where}${against}`
}

/**
 * 原料没放全：哪样没放进去多少、身上还有几个；没放进去时原料格里有什么（挡着的多半就是它们）。
 * 身上已经不够的，是没带够，不是格子挡着。
 */
function notPutText(notPut: unknown, inputSlots: unknown): string {
  const missing = kindList(notPut)
  if (missing.length === 0) return ''
  const parts = missing.map((o) => {
    const carried = count((o as Record<string, unknown>).carried)
    return `${kindText(o.count, o)} did not go in (you carry ${carried}${carried < count(o.count) ? ': not enough with you' : ''})`
  })
  const held = kindList(inputSlots)
  return ` — NOT everything went in: ${parts.join('; ')}. Its input slots then held ${held.length > 0 ? held.map((o) => kindText(o.count, o)).join(', ') : 'nothing that could be read'}`
}

// Old bodies recorded only positive inventory deltas since loading. Do not attribute those to output-slot clicks.
function otherNetGains(outputs: unknown, returns: unknown): Record<string, unknown>[] {
  return kindList(outputs).map(o => {
    const back = kindList(returns).filter(r => r.id === o.id && count(r.meta) === count(o.meta)).reduce((n, r) => n + count(r.count), 0)
    return { ...o, count: count(o.count) - back }
  }).filter(o => o.count > 0)
}

function processFluidFacts(fluids: unknown, changes: unknown, made: unknown): string[] {
  const facts: string[] = []
  const records = (v: unknown): Record<string, unknown>[] => Array.isArray(v) ? v.filter(isRecord) : []
  const products = records(made), stockChanges = records(changes)
  if (products.length) facts.push(`fluid products of observed completed rounds: ${products.map(f => tankText({ fluid: String(f.fluid), amount: count(f.amount) })).join(', ')}`)
  const deltas = stockChanges.map(f => `${f.before} → ${f.after} (${count(f.delta) > 0 ? '+' : ''}${f.delta} mB) [fluid ${f.fluid}]`)
  if (deltas.length) facts.push(`net tank change: ${deltas.join(', ')}`)
  if (Array.isArray(fluids)) {
    const holds = records(fluids).map(f => {
      const hatch = typeof f.x === 'number'
      const t = tankText({ fluid: typeof f.fluid === 'string' ? f.fluid : undefined, name: typeof f.fluidName === 'string' ? f.fluidName : typeof f.name === 'string' && !hatch ? f.name : undefined, amount: count(f.amount), capacity: typeof f.capacity === 'number' ? f.capacity : undefined } as Tank)
      return hatch ? `${String(f.kind ?? 'hatch')} ${formatPos(f as { x: number; y: number; z: number })}: ${f.unreadable ? 'unreadable' : t}` : t
    })
    facts.push(`tank stock at end: ${holds.join('; ') || 'no tank reading'}`)
  }
  if (products.length && !Array.isArray(changes)) {
    facts.push('no comparable before/after tank readings; fluid destination unobserved')
  } else if (products.some(f => count(f.amount) > count(stockChanges.find(c => c.fluid === f.fluid)?.delta))) {
    facts.push('not all fluid production appears as a net tank increase; destination unobserved')
  }
  return facts
}

export function processResultLines(result: Record<string, unknown>, params?: Record<string, unknown>): string[] {
  if (result.observedExisting === true) {
    return [
      'observed existing processing; no inputs added, no circuit or mould changed, not a batch started by this task',
      `already working on arrival: ${result.alreadyWorking === true}; outputs already present: ${compactJson(result.existingOutputs, 4000)}`,
      `completions observed (not proof of ownership or requested rounds): ${count(result.observedRounds)}; observed products: ${compactJson(result.observedMade, 4000)}`,
      ...processFluidFacts(result.fluids, result.fluidChanges, result.observedMadeFluids),
      `actually collected: ${compactJson(result.outputs, 4000)}${typeof result.requestedOutputsCollected === 'boolean' ? `; requested counts collected: ${result.requestedOutputsCollected}` : ''}`,
      ...(Array.isArray(result.missingOutputs) && result.missingOutputs.length > 0 ? [`still missing: ${compactJson(result.missingOutputs, 4000)}${typeof result.stopReason === 'string' ? `; observation stopped: ${result.stopReason}` : ''}`] : []),
      ...(result.pickupLimited ? [`pickup limited by native whole/half clicks: ${compactJson(result.pickupLimited)}; that stack was left untouched, requested count NOT collected`] : []),
      ...(typeof result.note === 'string' ? [result.note] : []),
      ...(result.timedOut === true ? ['wait limit reached; any ongoing recipe remains in the machine'] : []),
    ]
  }
  const { put, outputs, outputsBasis: _outputsBasis, collected, timedOut, freeSlots, fluids, fluidChanges, madeFluids, making, rounds, made, elsewhere, autoOutput, attached, notPut, inputSlots, returnedInputs, inputsNotReturned, returnFailure, passedTo, ...rest } = result
  const got = kindList(collected)
  const list = (v: unknown): string => kindList(v).map((o) => kindText(o.count, o)).join(', ')
  let line = `put ${count(put)} item(s) into the machine${notPutText(notPut, inputSlots)}`
  // 机器自己记着的：这次看着它做完了几轮、做出了什么（和取回了多少是两件事：产物可能被它自己、覆盖板或管道送走）
  if (count(rounds) > 0) line += `; it finished ${count(rounds)} round(s) of a recipe${kindList(made).length > 0 ? `, making ${list(made)} in all` : ''}`
  if (Array.isArray(collected)) line += `; collected from output: ${list(got) || 'nothing'}`
  else {
    const other = list(otherNetGains(outputs, returnedInputs))
    if (other || !kindList(returnedInputs).length) line += `; ${kindList(returnedInputs).length ? 'other net inventory gain' : 'net inventory gain'}: ${other || 'none'}`
  }
  if (Array.isArray(returnedInputs)) line += `; inputs actually returned: ${list(returnedInputs) || 'none'}`
  if (Array.isArray(inputsNotReturned) && inputsNotReturned.length > 0) line += `; inputs NOT returned (consumed, moved on, or still inside): ${list(inputsNotReturned)}`
  if (typeof returnFailure === 'string') line += `; return attempt stopped: ${returnFailure}`
  line += makingText(making, params)
  const places = (Array.isArray(elsewhere) ? elsewhere : []).filter(isRecord)
  if (places.length > 0) {
    line += `; nearby containers gained${kindList(made).length > 0 ? ' matching items' : ' items while it ran'}: ${places.map(elsewhereText).join('; ')}`
  } else if (got.length === 0 && count(rounds) > 0 && kindList(made).length > 0 && (Array.isArray(collected) || !kindList(outputs).length)) {
    line += '; no matching gain observed nearby; item destination unknown'
  }
  if (places.length > 0 || (got.length === 0 && count(rounds) > 0)) {
    // 东西自己离开机器的路：它自己的自动输出，和接在它身上的管道、漏斗
    const auto = autoOutputText(isRecord(autoOutput) ? (autoOutput as AutoOutput) : undefined, true)
    if (auto) line += `; ${auto}`
    const plumbed = attachedText(Array.isArray(attached) ? (attached as AttachedBlock[]) : undefined)
    if (plumbed) line += `; ${plumbed}`
    // 身体那句英文说明讲的是同一件事，上面已经说全了
    delete rest.note
  }
  if (Array.isArray(passedTo) && passedTo.length) {
    line += `; containers connected to output bus (routing, not delivery): ${compactJson(passedTo)}`
    delete rest.note // older bodies asserted delivery based only on this connection
  }
  for (const fact of processFluidFacts(fluids, fluidChanges, madeFluids)) line += `; ${fact}`
  if (Array.isArray(fluids)) delete rest.note // older bodies called a tank snapshot proof of fluid production
  if (timedOut === true) {
    line += '; timedOut: the wait limit was reached; later production and delivery were not observed'
    // 身体的说明就是这一句
    if (got.length === 0 && count(rounds) === 0) delete rest.note
  }
  if (typeof freeSlots === 'number') line += `; freeSlots ${freeSlots}`
  if (Object.keys(rest).length > 0) line += `; other: ${compactJson(rest, 200)}`
  return [line]
}
