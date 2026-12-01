// 看仓库：附近的容器一个个列（list_containers），一个抽屉管理器管着的每一格（list_drawers），
// 一片仓库合成一张存货总表（list_stock）。都只读。
// list_drawers 和 list_stock 是库函数（tools/index.ts 的 LIBRARY_TOOLS）：不在发给模型的清单里，程序里调；模型直接调也照常执行。
// 身体一次只给一页（world.containers 的 total / offset），所以每个结果都写明“这是 N 个里的第几到第几个”，不悄悄截断。
// 每个容器里的东西向身体要全（kinds 给到上限）：程序拿到的 data 是全的，存货总表也是全的；给模型看的文字一个容器只列前
// KINDS_PER_LINE 种，并写明怎么把一个容器看全（radius 0）。
// 带 attached 的容器（旁边接着漏斗、管道）是主人自动化的一环，结果里标出来。
// ME 终端（kind "me_terminal"）当一个容器列：它的 items 是它那个 ME 网络里存着的东西。同一个网络的几个终端只有一个带着 items
// （身体在一次查询里已经这样给；切成几块查时这里再按 network 合一遍），所以存货总表不会把一个网络算两遍。

import type { ContainerInfo, DrawerSlot } from '../bridge/protocol.ts'
import { COVER_NOTE, formatContainer, formatPos, holdsCoverItems, itemKey, mergeItems, nameOf } from './format.ts'
import { BASE_RADIUS, eachPiece, pieces, piecesText, spotOf } from './reach.ts'
import type { Box3, Pieces } from './reach.ts'
import { int, obj, str } from './schema.ts'
import { fail } from './types.ts'
import type { Tool, ToolContext, ToolResult } from './types.ts'
import { AT, lookFrom } from './where.ts'
import type { At, LookFrom } from './where.ts'
import { CONTAINERS_MAX_RADIUS } from './observe.ts'

export const CONTAINERS_PER_PAGE = 20
export const DRAWER_SLOTS_PER_PAGE = 60
export const STOCK_LINES_PER_PAGE = 40
/** list_stock、list_containers 一次最多读这么多个容器（身体一页最多给 100 个）。 */
export const STOCK_MAX_CONTAINERS = 3000
/** 存货总表一次向身体要多少个容器：每个容器的东西都要全，所以一页要得少一些（协议一行最多 4 MiB）。 */
const SERVER_PAGE = 50
/** 一个容器里的东西向身体要全：这是协议允许的最大种数。 */
export const CONTAINER_KINDS_ALL = 2000
/** 一页列好几个容器时，每个容器在文字里最多列这么多种（data 里是全的）。 */
export const KINDS_PER_LINE = 30

/** 身体没列全的容器（老的身体不认 kinds，一个容器最多给 60 种）。 */
const cutByServer = (c: ContainerInfo): boolean => (c.moreKinds ?? 0) > 0 && c.kind !== 'me_terminal' && c.kind !== 'me_network'
/** 种数比身体一次给得了的还多的 ME 网络（身体给的是数量最多的那些）。 */
const hugeNetwork = (c: ContainerInfo): boolean => (c.moreKinds ?? 0) > 0 && (c.kind === 'me_terminal' || c.kind === 'me_network')
const HUGE_NETWORK_NOTE = `An ME network holding more than ${2000} kinds is listed only as far as that, most first: find_in_storage still finds any particular item in it.`

/**
 * 同一个 ME 网络的终端只留一个带着东西的：照给的顺序（由近到远）第一个带 items 的留着，后面同网络的清掉 items、指到它。
 * 身体在一次查询里已经这样做；这里管的是切成几块各查一次以后合起来的情形。
 */
export function oneListPerNetwork(containers: ContainerInfo[]): ContainerInfo[] {
  // 先定每个网络由哪个终端列：后面的终端（包括别的块里指向别处的）都指到它
  const first = new Map<string, ContainerInfo>()
  for (const c of containers) {
    if (c.kind === 'me_terminal' && typeof c.network === 'string' && c.online !== false && !c.sameNetworkAs && !first.has(c.network)) first.set(c.network, c)
  }
  return containers.map((c) => {
    if (c.kind !== 'me_terminal' || typeof c.network !== 'string' || c.online === false) return c
    const lister = first.get(c.network)
    if (!lister || lister === c) return c
    const { moreKinds: _more, kinds: _kinds, ...rest } = c
    return { ...rest, items: [], sameNetworkAs: { x: lister.x, y: lister.y, z: lister.z } }
  })
}

/**
 * 几份答案里的容器按键取并集：在线、自己列着东西的 ME 终端和 me_network 条目是 me:<网络名>，共用物品栏是 shared:<键>，其余按位置。
 * 同一个键只留第一个，readBy 取并集。twins 是被丢掉的共用物品栏的条目数（给“同一个物品栏”的说明用）。
 */
export function unionContainers(containers: readonly ContainerInfo[]): { containers: ContainerInfo[]; twins: number } {
  const kept = new Map<string, ContainerInfo>()
  let twins = 0
  for (const c of containers) {
    const lister = (c.kind === 'me_terminal' && c.online !== false && !c.sameNetworkAs) || c.kind === 'me_network'
    const key = lister && typeof c.network === 'string' ? `me:${c.network}` : c.shared !== undefined ? `shared:${c.shared}` : `${c.dim ?? ''}@${c.x},${c.y},${c.z}`
    const had = kept.get(key)
    if (!had) {
      kept.set(key, c)
      continue
    }
    if (key.startsWith('shared:')) twins++
    const readBy = [...new Set([...(had.readBy ?? []), ...(c.readBy ?? [])])]
    if (readBy.length > (had.readBy?.length ?? 0)) kept.set(key, { ...had, readBy })
  }
  return { containers: [...kept.values()], twins }
}

function pages(total: number, size: number): number {
  return Math.max(1, Math.ceil(total / size))
}

export const listContainers: Tool = {
  name: 'list_containers',
  description: `Containers around you or around "at", nearest first, a page at a time: position, name, kind (chest, [drawers], [drawer controller], [machine], [ME terminal]), slots used and contents merged per item (the first ${KINDS_PER_LINE} kinds of each; radius 0 lists one container whole). Drawer and ME network counts are what is really stored. "AUTOMATED" marks a container with a hopper or pipe attached: part of your owner's automation.`,
  inputSchema: obj({
    radius: int(`Search radius in blocks (default 16, up to ${BASE_RADIUS}: a whole base). 0: only the container at "at", with everything in it.`, { min: 0, max: BASE_RADIUS }),
    page: int(`Page (${CONTAINERS_PER_PAGE} containers per page, default 1).`, { min: 1 }),
    at: AT,
  }),
  async run(ctx, input: { radius?: number; page?: number; at?: At }): Promise<ToolResult | string> {
    const radius = input.radius ?? 16
    // radius 0 是“就看这一个容器”：得说是哪一个
    if (radius === 0 && !input.at) return fail('radius 0 looks at one container: give its position as "at".')
    const page = input.page ?? 1
    const offset = (page - 1) * CONTAINERS_PER_PAGE
    // 比身体一次看得了的远：切成几块各看一次，合起来照远近排、自己分页
    if (radius > CONTAINERS_MAX_RADIUS) {
      const wide = await containersInPieces(ctx, input.at, radius)
      if ('error' in wide) return fail(wide.error)
      const { containers, total, of, looked } = wide
      if (total === 0) return `No containers within ${radius} blocks of ${of} (${looked}).`
      const paged = containers.slice(offset, offset + CONTAINERS_PER_PAGE)
      if (paged.length === 0) return fail(`There is no page ${page}: ${containers.length} container(s) within ${radius} blocks, ${pages(containers.length, CONTAINERS_PER_PAGE)} page(s).`)
      const lines = paged.map((c) => `- ${formatContainer(c, KINDS_PER_LINE)}`)
      const range = containers.length > paged.length ? `containers ${offset + 1}–${offset + paged.length} of ${containers.length} (page ${page} of ${pages(containers.length, CONTAINERS_PER_PAGE)}), nearest first` : `${containers.length} container(s)`
      const notes: string[] = []
      if (total > containers.length) notes.push(`Only ${containers.length} of the ${total} containers there were read (at most ${STOCK_MAX_CONTAINERS} at a time): give a smaller radius or "at" to see the others.`)
      if (paged.some((c) => mergeItems(c.items ?? []).length > KINDS_PER_LINE || cutByServer(c))) notes.push('Where a line ends in "… more kinds", the rest is not shown here: list_containers with "at" that container and radius 0 lists everything in it (in a program, r.data.containers has every kind).')
      if (paged.some(holdsCoverItems)) notes.push(COVER_NOTE)
      if (paged.some(hugeNetwork)) notes.push(HUGE_NETWORK_NOTE)
      return { content: [`Within ${radius} blocks of ${of} (${looked}): ${range}.`, ...lines, ...notes].join('\n'), data: { total, offset, containers: paged }, keepWhole: true }
    }
    const from = await lookFrom(ctx, input.at)
    // 每个容器里的东西都要全：data 给程序的是全的；文字里一个容器列多少种在下面定
    const res = await ctx.bridge.worldContainers(from.center, { radius, offset, limit: CONTAINERS_PER_PAGE, kinds: CONTAINER_KINDS_ALL })
    // 老的身体不认 offset / limit，一次全给：自己切一页
    const all = res.containers ?? []
    const paged = res.offset === undefined && all.length > CONTAINERS_PER_PAGE ? all.slice(offset, offset + CONTAINERS_PER_PAGE) : all
    // 一共多少个以身体说的为准（它没说时就是给回来的这些）
    const total = res.total ?? (res.offset === undefined ? all.length : offset + all.length)
    if (total === 0) return radius === 0 ? `There is no container at ${from.of}.` : `No containers within ${radius} blocks of ${from.of}.${from.hint}`
    if (paged.length === 0) return fail(`There is no page ${page}: ${total} container(s) within ${radius} blocks, ${pages(total, CONTAINERS_PER_PAGE)} page(s).`)
    // 只有一个容器（radius 0，或者范围里就它一个）：里面的东西全列出来。好几个时每个只列前几种
    const whole = radius === 0 || total === 1
    const lines = paged.map((c) => `- ${formatContainer(c, whole ? Number.POSITIVE_INFINITY : KINDS_PER_LINE)}`)
    const range = total > paged.length ? `containers ${offset + 1}–${offset + paged.length} of ${total} (page ${page} of ${pages(total, CONTAINERS_PER_PAGE)}), nearest first` : `${total} container(s)`
    // 有没列全的：写明怎么看全，不让“还有 N 种”成了看不到
    const notes: string[] = []
    if (!whole && paged.some((c) => mergeItems(c.items ?? []).length > KINDS_PER_LINE || cutByServer(c))) {
      notes.push('Where a line ends in "… more kinds", the rest is not shown here: list_containers with "at" that container and radius 0 lists everything in it (in a program, r.data.containers has every kind).')
    }
    if (paged.some(holdsCoverItems)) notes.push(COVER_NOTE)
    const old = paged.filter(cutByServer).length
    if (whole && old > 0) notes.push('The game server did not list all of it (its mod is too old to list more than 60 kinds of a container). find_in_storage still finds a particular item in it.')
    if (paged.some(hugeNetwork)) notes.push(HUGE_NETWORK_NOTE)
    return { content: [`Within ${radius} blocks of ${from.of}: ${range}.`, ...lines, ...notes].join('\n'), data: { total, offset, containers: paged }, keepWhole: true }
  },
}

function drawerSlotLine(s: DrawerSlot): string {
  const what = `${s.count ?? 0}× ${nameOf(s) ?? itemKey({ id: s.id ?? '?', meta: s.meta ?? 0 })} [${itemKey({ id: s.id ?? '?', meta: s.meta ?? 0 })}]`
  return `- ${formatPos(s)} slot ${s.slot}: ${what}${typeof s.room === 'number' ? `, room for ${s.room} more` : ''}`
}

export const listDrawers: Tool = {
  name: 'list_drawers',
  brief: '{x, y, z, below?, page?}: slots of a drawer controller -> slots[{x, y, z, id, meta, count, front, hit}], total',
  description:
    'Every drawer slot a Storage Drawers controller manages, with the real count in each (or the slots of one drawer block). "below" lists only slots holding fewer than that many. Each line gives the drawer block to withdraw from.',
  inputSchema: obj(
    {
      x: int('x of the drawer controller (or of a drawer block)'),
      y: int('y', { min: 0, max: 255 }),
      z: int('z'),
      below: int('Only slots that hold something but fewer than this many.', { min: 1 }),
      page: int(`Page (${DRAWER_SLOTS_PER_PAGE} slots per page, default 1).`, { min: 1 }),
    },
    ['x', 'y', 'z'],
  ),
  async run(ctx, i: { x: number; y: number; z: number; below?: number; page?: number }): Promise<ToolResult | string> {
    const page = i.page ?? 1
    const offset = (page - 1) * DRAWER_SLOTS_PER_PAGE
    const res = await ctx.bridge.worldDrawers({ x: i.x, y: i.y, z: i.z, ...(i.below !== undefined ? { below: i.below } : {}), offset, limit: DRAWER_SLOTS_PER_PAGE })
    const slots = res.slots ?? []
    const total = res.total ?? offset + slots.length
    const where = res.controller ? `The drawer controller at ${formatPos(res.controller)} manages ${res.drawers ?? '?'} drawer block(s)` : `The drawers at ${formatPos(i)}`
    const head = `${where}: ${res.slotsUsed ?? '?'} of ${res.slotsTotal ?? '?'} slots hold something.`
    const which = i.below !== undefined ? `slots holding fewer than ${i.below}` : 'slots'
    if (total === 0) return { content: `${head} No ${which}.`, data: { ...res, slots: [] } }
    if (slots.length === 0) return fail(`There is no page ${page}: ${total} ${which}, ${pages(total, DRAWER_SLOTS_PER_PAGE)} page(s).`)
    const filled = slots.filter((s) => s.empty !== true)
    const empty = slots.filter((s) => s.empty === true)
    const lines = filled.map(drawerSlotLine)
    if (empty.length > 0) lines.push(`- ${empty.length} empty slot(s) with no item set: ${empty.slice(0, 8).map((s) => `${formatPos(s)} slot ${s.slot}`).join(', ')}${empty.length > 8 ? ', …' : ''}`)
    const range = total > slots.length ? `These are ${which} ${offset + 1}–${offset + slots.length} of ${total} (page ${page} of ${pages(total, DRAWER_SLOTS_PER_PAGE)}).` : `${total} ${which}:`
    return { content: `${head} ${range}\n${lines.join('\n')}`, data: res, keepWhole: true }
  },
}

interface StockLine {
  id: string
  meta: number
  name?: string
  count: number
  /** 其中在自动化容器（接着漏斗、管道）里的。 */
  automated: number
  /** kind 是 "cover" 的那一处：东西在这个方块 side 那一面的覆盖板里，不在它自己的格子里。 */
  places: { x: number; y: number; z: number; dim?: number; count: number; kind?: string; side?: string; automated?: boolean }[]
}

/** 把范围里的容器一页一页全读回来（到上限为止）。 */
async function allContainers(ctx: ToolContext, center: LookFrom['center'], radius: number, max = STOCK_MAX_CONTAINERS, areas?: Box3[]): Promise<{ containers: ContainerInfo[]; total: number }> {
  const containers: ContainerInfo[] = []
  let total = 0
  for (let offset = 0; offset < max; ) {
    const res = await ctx.bridge.worldContainers(center, { radius, offset, limit: SERVER_PAGE, kinds: CONTAINER_KINDS_ALL, ...(areas ? { areas } : {}) })
    const got = res.containers ?? []
    total = res.total ?? offset + got.length
    containers.push(...got)
    // 老的身体一次全给（没有 offset）：这就是全部了
    if (got.length === 0 || res.offset === undefined || offset + got.length >= total) break
    offset += got.length
  }
  return { containers, total }
}

/**
 * 一大片里的容器（比身体一次看得了的远）：切成每块每个方向 CONTAINERS_MAX_RADIUS 格的立方体，各读一遍再合起来，照到中心的远近排。
 * 块挨着不重叠，所以 total 是各块之和；读到上限（STOCK_MAX_CONTAINERS）就不再读，containers 比 total 少。
 */
async function containersInPieces(
  ctx: ToolContext,
  at: At | undefined,
  radius: number,
): Promise<{ containers: ContainerInfo[]; total: number; of: string; looked: string; pieces: Pieces } | { error: string }> {
  const where = await spotOf(ctx, at)
  if (!where) return { error: `${ctx.botName} is not in the game world, so there is no "around you" to look at: give "at".` }
  const started = Date.now()
  const cut = pieces(where.spot, radius, CONTAINERS_MAX_RADIUS)
  let read = 0
  // 有一块没读全（读到上限）：这时合起来的个数才比读到的多
  let capped = false
  const answers = await eachPiece(cut.centers, async (center) => {
    const left = Math.max(0, STOCK_MAX_CONTAINERS - read)
    if (left === 0) {
      // 已经读够了：这一块只问一共有几个
      const res = await ctx.bridge.worldContainers(center, { radius: CONTAINERS_MAX_RADIUS, offset: 0, limit: 1, kinds: 1 })
      if ((res.total ?? 0) > 0) capped = true
      return { containers: [] as ContainerInfo[], total: res.total ?? 0 }
    }
    // areas：合起来盖住的整片，在整片里却不在这一块自己范围里的方块留给把它放在范围里的那一块
    const got = await allContainers(ctx, center, CONTAINERS_MAX_RADIUS, left, [cut.box])
    read += got.containers.length
    if (got.containers.length < got.total) capped = true
    return got
  })
  // 块挨着不重叠，范围里的方块只在一块里；同一处还可能出现在几块里的：总线对着的范围外的方块（按位置），
  // 经接口读到的网络（按网络名：它的条目放在读它的终端的位置上，和那个终端同位置，不能按位置合）。readBy 取并集。
  const seen = new Map<string, ContainerInfo>()
  for (const a of answers) {
    for (const c of a.containers) {
      // 别的世界里的方块和这个世界里同位置的不是一处
      const key = c.kind === 'me_network' && typeof c.network === 'string' ? `me:${c.network}` : `${c.dim ?? ''}@${c.x},${c.y},${c.z}`
      const had = seen.get(key)
      if (!had) seen.set(key, c)
      else if (c.readBy?.length) seen.set(key, { ...had, readBy: [...new Set([...(had.readBy ?? []), ...c.readBy])] })
    }
  }
  // 经接口读到的网络，它自己的终端在别的块里列着：那个终端已经列了它，不再列一遍
  const listers = new Set([...seen.values()].filter((c) => c.kind === 'me_terminal' && c.online !== false && !c.sameNetworkAs && typeof c.network === 'string').map((c) => c.network!))
  for (const [key, c] of seen) if (c.kind === 'me_network' && typeof c.network === 'string' && listers.has(c.network)) seen.delete(key)
  const d = (c: ContainerInfo): number => Math.hypot(c.x - where.spot.x, c.y - where.spot.y, c.z - where.spot.z)
  const containers = oneListPerNetwork([...seen.values()].sort((a, b) => d(a) - d(b)))
  // 各块报的个数里有同一处（范围外的方块、网络）重复的：只有没读全时才用各块之和说一共有多少
  const total = capped ? Math.max(containers.length, answers.reduce((n, a) => n + a.total, 0)) : containers.length
  return { containers, total, of: where.of, looked: `looked ${piecesText(cut, Date.now() - started)}`, pieces: cut }
}

export const listStock: Tool = {
  name: 'list_stock',
  brief: '{radius?, contains?, below?, at?}: everything stored around -> items[{id, meta, count, places}]',
  description: `Everything stored around you, or around a place you give ("at"), as one table: each item with its total and where most of it is, summed over all chests, drawers and ME networks (through a terminal) within the radius, most first. Filter with "contains" (a word of the name or id) and "below" (items you have fewer than that of). Drawer controllers are not counted, and neither are machines unless an ME storage bus reads them; what sits in automated containers is marked.`,
  inputSchema: obj({
    radius: int(`Search radius in blocks (default 16, up to ${BASE_RADIUS}: a whole base).`, { min: 1, max: BASE_RADIUS }),
    contains: str('Only items whose name or id contains this.', { maxLength: 60 }),
    below: int('Only items whose total is below this.', { min: 1 }),
    page: int(`Page (${STOCK_LINES_PER_PAGE} items per page, default 1).`, { min: 1 }),
    at: AT,
  }),
  async run(ctx, i: { radius?: number; contains?: string; below?: number; page?: number; at?: At }): Promise<ToolResult | string> {
    const radius = i.radius ?? 16
    // 比身体一次看得了的远：切成几块各看一次
    let containers: ContainerInfo[]
    let total: number
    let of: string
    let hint = ''
    let looked = ''
    if (radius > CONTAINERS_MAX_RADIUS) {
      const wide = await containersInPieces(ctx, i.at, radius)
      if ('error' in wide) return fail(wide.error)
      ;({ containers, total, of } = wide)
      looked = ` (${wide.looked})`
    } else {
      const from = await lookFrom(ctx, i.at)
      ;({ containers, total } = await allContainers(ctx, from.center, radius))
      of = from.of
      hint = from.hint
    }
    if (total === 0) return { content: `No containers within ${radius} blocks of ${of}${looked}.${hint}`, data: { items: [] } }
    const listed = containers
    // 同一个键的只算一次：同一个网络、同颜色的末影箱和连起来的末影桶是同一处；其中哪一个接着自动化，整份都算接着
    const sharedAutomated = new Set(listed.filter((c) => c.shared !== undefined && (c.attached?.length ?? 0) > 0).map((c) => c.shared!))
    const { containers: unioned, twins } = unionContainers(listed)
    // 抽屉管理器自己不装东西；机器自己的格子不算，除非有 ME 存储总线对着它（那时它的东西就是网络的存货，像接着网络的输出总线）
    const countedMachine = (c: ContainerInfo): boolean => c.kind === 'machine' && (c.readBy?.length ?? 0) > 0
    const storage = unioned.filter((c) => c.kind !== 'drawer_controller' && (c.kind !== 'machine' || countedMachine(c)))
    const merged = new Map<string, StockLine>()
    let truncated = 0
    let huge = 0
    const put = (it: { id?: string; meta?: number; name?: string; count?: number }, place: Omit<StockLine['places'][number], 'count'>, automated: boolean): void => {
      if (!it || typeof it.id !== 'string') return
      const key = itemKey({ id: it.id, meta: it.meta ?? 0 })
      let line = merged.get(key)
      if (!line) merged.set(key, (line = { id: it.id, meta: it.meta ?? 0, count: 0, automated: 0, places: [], ...(it.name ? { name: it.name } : {}) }))
      const n = typeof it.count === 'number' ? it.count : 1
      line.count += n
      if (automated) line.automated += n
      line.places.push({ ...place, count: n, ...(automated ? { automated: true } : {}) })
    }
    for (const c of storage) {
      if (cutByServer(c)) truncated++
      if (hugeNetwork(c)) huge++
      const automated = (c.attached?.length ?? 0) > 0 || (c.shared !== undefined && sharedAutomated.has(c.shared))
      for (const it of c.items ?? []) {
        // ME 终端只算网络自己存储里的（own）：总线对着的箱子、抽屉、桶、别的网络各有各的条目；me_network 列的本来就是自己的
        const left = c.kind === 'me_terminal' ? (it.own ?? it.count ?? 1) : (it.count ?? 1)
        if (left > 0) put({ ...it, count: left }, { x: c.x, y: c.y, z: c.z, ...(c.dim !== undefined ? { dim: c.dim } : {}), ...(c.kind ? { kind: c.kind } : {}) }, automated)
      }
    }
    // 覆盖板里装着的东西（机器上的“槽位扩展”，模具常放在这里）也是存货：机器自己的格子不算，覆盖板里的算
    let covers = 0
    for (const c of unioned) {
      for (const cover of c.covers ?? []) {
        if (cover.slots === undefined) continue
        covers++
        for (const it of cover.items ?? []) put(it, { x: c.x, y: c.y, z: c.z, kind: 'cover', side: cover.side }, false)
      }
    }
    let list = [...merged.values()].sort((a, b) => b.count - a.count || a.id.localeCompare(b.id))
    const kinds = list.length
    const word = i.contains?.trim().toLowerCase()
    if (word) list = list.filter((l) => `${nameOf(l) ?? ''}\n${l.name ?? ''}\n${itemKey(l)}`.toLowerCase().includes(word))
    if (i.below !== undefined) list = list.filter((l) => l.count < i.below!)
    const skipped = unioned.filter((c) => c.kind === 'drawer_controller' || (c.kind === 'machine' && !countedMachine(c))).length
    // ME 网络：一个网络算一处（带着东西的那个终端）；黑着的终端看不到里面
    const terminals = storage.filter((c) => c.kind === 'me_terminal')
    const networks = terminals.filter((c) => c.online !== false && !c.sameNetworkAs).length + storage.filter((c) => c.kind === 'me_network').length
    const dark = terminals.filter((c) => c.online === false).length
    const plain = storage.filter((c) => c.kind !== 'me_terminal' && c.kind !== 'me_network').length
    const notes = [
      `Looked into ${plain} chest(s) and drawer(s)${networks > 0 ? ` and ${networks} ME network(s) (through a terminal)` : ''}${covers > 0 ? ` and ${covers} cover(s) that hold items` : ''} within ${radius} blocks of ${of}${looked}${skipped > 0 ? ` (the own slots of ${skipped} machine(s) and drawer controller(s) not counted)` : ''}${twins > 0 ? ` (${twins} linked container(s) left out: the same inventory as another one linked to them, counted there)` : ''}: ${kinds} kind(s) of item.`,
      ...(networks > 0 ? ['A place marked "ME network" is a terminal: withdraw_items with its position takes the item out of the network.'] : []),
      ...(dark > 0 ? [`${dark} ME terminal(s) are dark (no power or no channel): what their network stores cannot be seen and is not in these totals.`] : []),
      ...(huge > 0 ? [HUGE_NETWORK_NOTE.replace('is listed only as far as that, most first', 'is counted only as far as that')] : []),
      ...(covers > 0 ? ['A place marked "cover <side>" is a cover on that face of the block there: withdraw_items with container {x, y, z, side, sneak: true}.'] : []),
      ...(total > containers.length ? [`Only ${containers.length} of ${total} containers were read (at most ${STOCK_MAX_CONTAINERS} at a time): the totals are not complete. Use a smaller radius, or "at" where the storage is.`] : []),
      // 向身体要的是每个容器的全部；还有没列全的，只会是老的身体（不认 kinds，一个容器最多给 60 种）
      ...(truncated > 0 ? [`The game server did not list everything in ${truncated} container(s) (its mod is too old to list more than 60 kinds of a container): what it left out is missing from these totals. find_in_storage still finds a particular item.`] : []),
    ]
    const filter = [word ? `containing "${i.contains!.trim()}"` : '', i.below !== undefined ? `with fewer than ${i.below}` : ''].filter(Boolean).join(' and ')
    if (list.length === 0) return { content: `${notes.join(' ')} None ${filter || 'at all'}.`, data: { items: [] } }
    const page = i.page ?? 1
    const offset = (page - 1) * STOCK_LINES_PER_PAGE
    const shown = list.slice(offset, offset + STOCK_LINES_PER_PAGE)
    if (shown.length === 0) return fail(`There is no page ${page}: ${list.length} item(s)${filter ? ` ${filter}` : ''}, ${pages(list.length, STOCK_LINES_PER_PAGE)} page(s).`)
    const lines = shown.map((l) => {
      const places = [...l.places].sort((a, b) => b.count - a.count)
      const where = places.slice(0, 2).map((p) => `${formatPos(p)}${p.dim !== undefined ? ` in dim ${p.dim}` : ''}${p.kind === 'drawers' ? ' drawers' : p.kind === 'deep_storage' ? ' bulk storage' : p.kind === 'cover' ? ` cover ${p.side ?? '?'}` : p.kind === 'me_terminal' || p.kind === 'me_network' ? ' ME network' : ''}${p.automated ? ' AUTOMATED' : ''} ${p.count}`)
      const name = nameOf(l)
      return `- ${l.count}× ${name ? `${name} ` : ''}[${itemKey(l)}]: ${where.join(', ')}${places.length > 2 ? `, and ${places.length - 2} more place(s)` : ''}${l.automated > 0 ? ` (${l.automated} of them in automated containers)` : ''}`
    })
    const range = list.length > shown.length ? `Items ${offset + 1}–${offset + shown.length} of ${list.length}${filter ? ` ${filter}` : ''} (page ${page} of ${pages(list.length, STOCK_LINES_PER_PAGE)}), most first:` : `${list.length} item(s)${filter ? ` ${filter}` : ''}, most first:`
    return { content: `${notes.join(' ')} ${range}\n${lines.join('\n')}`, data: { items: list }, keepWhole: true }
  },
}

