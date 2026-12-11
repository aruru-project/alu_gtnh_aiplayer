// 界面上格子以外的东西（开关、选项、页签、流体格、按钮）和“产物是流体”的加工。
// 主人的那个用例：钢板在流体提取机里化成了熔融钢，流体留在提取机的罐里；固化器是空的，因为提取机的“流体自动输出”关着——
// 它得能打开机器的界面、看到这个开关、把它按开。
// 入口是干活线的模型用的工具和它写的例程；游戏是按方法名应答的假服务器。控件的名字照真的界面起的那样（界面自己的名字，身体和大脑都不解释）。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { BridgeError } from '../src/bridge/protocol.ts'
import { DesignWorkspace } from '../src/design/index.ts'
import { loadPackData } from '../src/packdata/index.ts'
import { useLocalNames } from '../src/tools/format.ts'
import { lineCalls, makeAgent, modelCalls, reply, taskEnded, told } from './agent-harness.ts'
import type { AgentHarness } from './agent-harness.ts'
import { tmpDir, waitFor } from './helpers.ts'

const GT = 'gregtech:gt.metaitem.01'
const EXTRACTOR = { x: -527, y: 70, z: 41 }
const PANEL = 'basicmachine.fluidextractor.tier.02'
const PLATE = { id: GT, meta: 17305, count: 2, name: 'Steel Plate' }
const MOLD = { id: GT, meta: 32322, count: 1, name: 'Mold (Ring)' }

/** 流体提取机的界面：一个原料格、一个产物格，加上它自己的那些控件。state 是测试里会变的那几样。 */
function screen(state: { autoOutput: boolean; coverOpen: boolean; mode: string; limit: number; label: string }) {
  return {
    open: true,
    screen: 'Basic Fluid Extractor',
    slotCount: (state.coverOpen ? 11 : 2) + 36,
    slots: [
      { slot: 0, item: PLATE },
      { slot: 1, takesNothing: true },
      // 覆盖板的页签开着时，它那 9 格接在机器自己的格子后面
      ...(state.coverOpen ? [{ slot: 2, item: MOLD }, ...Array.from({ length: 8 }, (_, n) => ({ slot: 3 + n }))] : []),
    ],
    controls: [
      { panel: PANEL, key: 'fluidAutoOutput:0', kind: 'switch', value: state.autoOutput },
      { panel: PANEL, key: 'itemAutoOutput:0', kind: 'switch', value: false },
      { panel: PANEL, key: 'powerfail:0', kind: 'switch', value: false, readOnly: true },
      { panel: PANEL, key: 'cover_panel_west', kind: 'panel', open: state.coverOpen },
      { panel: PANEL, key: 'auto_sync:tank:3', kind: 'fluid', fluid: 'molten.steel', name: 'Molten Steel', amount: 288, capacity: 32000, fills: false, drains: true },
      { panel: PANEL, key: 'auto_sync:tank:4', kind: 'fluid', amount: 0, capacity: 16000, fills: true, drains: true },
      { panel: PANEL, key: 'outputMode:0', kind: 'choice', value: state.mode, options: ['NONE', 'ITEMS', 'FLUIDS'] },
      { panel: PANEL, key: 'limit:0', kind: 'number', value: state.limit },
      { panel: PANEL, key: 'label:0', kind: 'text', value: state.label },
      { panel: PANEL, key: 'progress:0', kind: 'value', value: '0/24', type: 'ProgressSH' },
      // 另一个面板上有个重名的开关
      { panel: 'sideSelection_fluid', key: 'fluidAutoOutput:0', kind: 'switch', value: true },
      { panel: 'sideSelection_fluid', key: 'reset', kind: 'button' },
    ],
  }
}

function setup(t: { after(fn: () => void): void }): AgentHarness & { state: Parameters<typeof screen>[0] } {
  const tmp = tmpDir()
  // 一小份本地资料：只为了流体有中文名（熔融钢）
  const dir = path.join(tmp.dir, 'packdata')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'items.jsonl'), `${JSON.stringify({ id: GT, meta: 17305, name: '钢板', en: 'Steel Plate' })}\n${JSON.stringify({ id: GT, meta: 32322, name: '模具（环）', en: 'Mold (Ring)' })}\n`)
  fs.writeFileSync(path.join(dir, 'handlers.json'), JSON.stringify([{ key: 'gt.recipe.fluidextractor', name: '流体提取机', mod: 'GregTech', machines: [], read: 'gregtech' }]))
  fs.writeFileSync(path.join(dir, 'recipes.jsonl'), `${JSON.stringify({ h: 'gt.recipe.fluidextractor', in: [{ id: GT, meta: 17305, n: 1 }], out: [], fout: [{ f: 'molten.steel', name: '熔融钢', mb: 144 }], eut: 30, ticks: 24 })}\n`)
  const packdata = loadPackData(dir)
  useLocalNames(packdata.items, packdata.fluids)
  const h = makeAgent({ dir: tmp.dir, design: new DesignWorkspace({ dataDir: tmp.dir, packdata }), packdata })
  t.after(async () => {
    await h.agent.stop()
    useLocalNames(undefined)
    packdata.recipes?.close()
    tmp.cleanup()
  })
  const state = { autoOutput: false, coverOpen: false, mode: 'NONE', limit: 0, label: '' }
  const g = h.game.handlers
  g['screen.open'] = () => screen(state)
  g['screen.look'] = () => screen(state)
  // 和真的身体一样：按名字找控件（写全，或者只写冒号前的那一段；重名时要给面板），做完给界面的新样子
  const find = (p: Record<string, unknown>) => {
    const found = screen(state).controls.filter((c) => (p.panel === undefined || c.panel === p.panel) && (c.key === p.key || c.key.slice(0, c.key.lastIndexOf(':')) === p.key))
    if (found.length === 0) throw new BridgeError('bad_request', `the screen has no control "${String(p.key)}"; screen.look lists them`)
    if (found.length > 1) throw new BridgeError('bad_request', `more than one control is called "${String(p.key)}": give its full key and its panel`)
    return found[0]!
  }
  g['screen.press'] = (p) => {
    const c = find(p)
    if (c.readOnly) throw new BridgeError('denied', `the screen only shows "${String(p.key)}"; it does not take a change of it from a player`)
    if (c.key === 'fluidAutoOutput:0' && c.panel === PANEL) state.autoOutput = !state.autoOutput
    else if (c.key === 'cover_panel_west') state.coverOpen = !state.coverOpen
    else if (c.kind === 'choice' || c.kind === 'number' || c.kind === 'text' || c.kind === 'value') throw new BridgeError('bad_request', `"${String(p.key)}" is not something a click works; set its value instead`)
    return screen(state)
  }
  g['screen.set'] = (p) => {
    const c = find(p)
    if (c.readOnly) throw new BridgeError('denied', `the screen only shows "${String(p.key)}"; it does not take a change of it from a player`)
    if (c.key === 'outputMode:0') {
      if (!['NONE', 'ITEMS', 'FLUIDS'].includes(String(p.value))) throw new BridgeError('bad_request', '"outputMode" is one of: [NONE, ITEMS, FLUIDS]')
      state.mode = String(p.value)
    } else if (c.key === 'limit:0') state.limit = Number(p.value)
    else if (c.key === 'label:0') state.label = String(p.value)
    else if (c.key === 'fluidAutoOutput:0') state.autoOutput = p.value === true
    else throw new BridgeError('bad_request', `"${String(p.key)}" is not a value that can be set; press it, or look at what kind it is`)
    return screen(state)
  }
  return Object.assign(h, { state })
}

const CONTROLS_HEAD = "Its controls besides slots (12; the names are the screen's own, use_control works them):"

describe('界面上格子以外的控件', () => {
  it('打开一台机器的界面：开关、只是显示的、页签、流体格、选项、数字、文字、按钮都照实列出来——名字是界面自己起的原样，种类和现在的值写明，流体叫游戏里的中文名；程序拿到的数据里一个不少', async (t) => {
    const h = setup(t)
    const opened = await modelCalls(h, 'open_screen', { at: EXTRACTOR })
    assert.deepEqual(opened.content.split('\n'), [
      'Screen "Basic Fluid Extractor" is open (38 slots in all).',
      'Its slots (2):',
      '- slot 0: 2× 钢板 [gregtech:gt.metaitem.01/17305]',
      '- slot 1 (OUTPUT: products appear here, nothing can be put in): empty',
      CONTROLS_HEAD,
      'on panel "basicmachine.fluidextractor.tier.02":',
      '- fluidAutoOutput:0 [switch]: off',
      '- itemAutoOutput:0 [switch]: off',
      '- powerfail:0 [switch, display only]: off',
      '- cover_panel_west [panel]: closed',
      '- auto_sync:tank:3 [fluid slot]: 288 of 32000 mB 熔融钢 [fluid molten.steel]; gives to a fluid container on your cursor',
      '- auto_sync:tank:4 [fluid slot]: empty (holds up to 16000 mB); gives to and takes from a fluid container on your cursor',
      '- outputMode:0 [choice]: "NONE" of NONE, ITEMS, FLUIDS',
      '- limit:0 [number]: 0',
      '- label:0 [text]: ""',
      '- progress:0 [shown value, ProgressSH]: "0/24"',
      'on panel "sideSelection_fluid":',
      '- fluidAutoOutput:0 [switch]: on',
      '- reset [button]',
      'Your own inventory is empty.',
      'Nothing on your cursor.',
    ])
    // 例程里（会动手的程序）拿到的是同一份，控件一个不少
    h.llm.enqueue(reply('', [{ name: 'start_routine', input: { code: `const r = await tool('open_screen', { at: ${JSON.stringify(EXTRACTOR)} }); return r.data.controls.map((c) => [c.key, c.kind, c.value ?? c.open ?? c.amount ?? null])` } }]), reply(''))
    h.agent.handleEvent(told('看看那台机器的界面'))
    await waitFor('the routine finished', () => h.agent.status().routine?.status === 'done')
    assert.deepEqual(JSON.parse(h.agent.status().routine!.value!), [
      ['fluidAutoOutput:0', 'switch', false], ['itemAutoOutput:0', 'switch', false], ['powerfail:0', 'switch', false], ['cover_panel_west', 'panel', false],
      ['auto_sync:tank:3', 'fluid', 288], ['auto_sync:tank:4', 'fluid', 0], ['outputMode:0', 'choice', 'NONE'], ['limit:0', 'number', 0], ['label:0', 'text', ''], ['progress:0', 'value', '0/24'],
      ['fluidAutoOutput:0', 'switch', true], ['reset', 'button', null],
    ])
  })

  it('按：把“流体自动输出”按开、点开覆盖板的页签——身体收到的是按哪个控件，回来的是界面的新样子（开关变成 on；页签开了，覆盖板里那几格出现在格子里）；右键、按着 Shift 也带得到', async (t) => {
    const h = setup(t)
    await modelCalls(h, 'open_screen', { at: EXTRACTOR })
    // 重名的开关：另一个面板上也有一个 fluidAutoOutput，所以要说是哪个面板的
    const pressed = (await modelCalls(h, 'use_control', { key: 'fluidAutoOutput', panel: PANEL })).content.split('\n')
    assert.equal(pressed[6], '- fluidAutoOutput:0 [switch]: on')
    const tab = (await modelCalls(h, 'use_control', { key: 'cover_panel_west' })).content.split('\n')
    assert.deepEqual(tab.slice(0, 7), [
      'Screen "Basic Fluid Extractor" is open (47 slots in all).',
      'Its slots (11):',
      '- slot 0: 2× 钢板 [gregtech:gt.metaitem.01/17305]',
      '- slot 1 (OUTPUT: products appear here, nothing can be put in): empty',
      '- slot 2: 1× 模具（环） [gregtech:gt.metaitem.01/32322]',
      '- slots 3–10: empty (8)',
      CONTROLS_HEAD,
    ])
    assert.ok(tab.includes('- cover_panel_west [panel]: open (its slots are among the slots above)'))
    // 流体格：鼠标上拿着容器去点，右键、Shift 原样带给身体
    await modelCalls(h, 'use_control', { key: 'auto_sync:tank:3', right: true, shift: true })
    await modelCalls(h, 'use_control', { key: 'reset' })
    assert.deepEqual(h.game.callsOf('screen.press'), [
      { bot: 'Alu', key: 'fluidAutoOutput', panel: PANEL },
      { bot: 'Alu', key: 'cover_panel_west' },
      { bot: 'Alu', key: 'auto_sync:tank:3', button: 1, shift: true },
      { bot: 'Alu', key: 'reset' },
    ])
    assert.equal(h.game.callsOf('screen.set').length, 0)
  })

  it('设：选项选一个、数字、文字、开关设成真假——身体收到的值是它本来的类型（真假就是真假，数就是数）；回来的界面上是新值', async (t) => {
    const h = setup(t)
    await modelCalls(h, 'open_screen', { at: EXTRACTOR })
    const mode = (await modelCalls(h, 'use_control', { key: 'outputMode', value: 'FLUIDS' })).content
    assert.match(mode, /\n- outputMode:0 \[choice\]: "FLUIDS" of NONE, ITEMS, FLUIDS\n/)
    await modelCalls(h, 'use_control', { key: 'limit', value: 64 })
    await modelCalls(h, 'use_control', { key: 'label', value: '钢水' })
    const sw = (await modelCalls(h, 'use_control', { key: 'fluidAutoOutput:0', panel: PANEL, value: true })).content
    assert.match(sw, /\n- fluidAutoOutput:0 \[switch\]: on\n/)
    assert.match(sw, /\n- limit:0 \[number\]: 64\n- label:0 \[text\]: "钢水"\n/)
    assert.deepEqual(h.game.callsOf('screen.set'), [
      { bot: 'Alu', key: 'outputMode', value: 'FLUIDS' },
      { bot: 'Alu', key: 'limit', value: 64 },
      { bot: 'Alu', key: 'label', value: '钢水' },
      { bot: 'Alu', key: 'fluidAutoOutput:0', panel: PANEL, value: true },
    ])
    assert.equal(h.game.callsOf('screen.press').length, 0)
  })

  it('按不了、设不了的照实说：只是显示用的不收改动；没有这个名字、重名、给的不是它的选项——用的是界面的原话，并指到怎么把控件再列一遍；什么都没改', async (t) => {
    const h = setup(t)
    await modelCalls(h, 'open_screen', { at: EXTRACTOR })
    const cases: [Record<string, unknown>, string][] = [
      [{ key: 'powerfail' }, 'Not changed: the screen only shows "powerfail"; it does not take a change of it from a player. A control marked "display only" shows a state and takes no change.'],
      [{ key: 'powerfail', value: true }, 'Not changed: the screen only shows "powerfail"; it does not take a change of it from a player. A control marked "display only" shows a state and takes no change.'],
      [{ key: 'autoOutput' }, 'Not done: the screen has no control "autoOutput"; screen.look lists them. open_screen without arguments lists the controls of the open screen with their kinds and values.'],
      [{ key: 'fluidAutoOutput' }, 'Not done: more than one control is called "fluidAutoOutput": give its full key and its panel. open_screen without arguments lists the controls of the open screen with their kinds and values.'],
      [{ key: 'outputMode', value: 'BOTH' }, 'Not done: "outputMode" is one of: [NONE, ITEMS, FLUIDS]. open_screen without arguments lists the controls of the open screen with their kinds and values.'],
      [{ key: 'limit' }, 'Not done: "limit" is not something a click works; set its value instead. open_screen without arguments lists the controls of the open screen with their kinds and values.'],
      [{ key: 'limit', value: 5, right: true }, '"right" and "shift" are for pressing; with "value" the control is set, not pressed.'],
    ]
    for (const [input, expected] of cases) {
      const res = await modelCalls(h, 'use_control', input)
      assert.deepEqual([res.isError, res.content], [true, expected], JSON.stringify(input))
    }
    assert.deepEqual(h.state, { autoOutput: false, coverOpen: false, mode: 'NONE', limit: 0, label: '' })
  })

  it('编程电路设置（主人那次：process 带 leave 走开后组装机留着电路 1，想改回没有）：列成一个电路控件，现在是几号；设 0 是不要电路，身体收到的就是 0', async (t) => {
    const h = setup(t)
    let circuit = 1
    const assembler = () => ({
      open: true,
      screen: 'ModularContainer',
      slotCount: 48,
      slots: [{ slot: 0 }, { slot: 1, takesNothing: true }],
      controls: [
        { panel: 'basicmachine.assembler.tier.03', key: 'powerSwitch:0', kind: 'switch', value: true },
        { panel: 'basicmachine.assembler.tier.03', key: 'ghostCircuitIndex:0', kind: 'text', value: String(circuit), readOnly: true },
        { panel: 'basicmachine.assembler.tier.03', key: 'item_slot:ghost_circuit:0', kind: 'circuit', value: circuit, range: '0 (none) or 1-24' },
      ],
    })
    h.game.handlers['screen.open'] = assembler
    h.game.handlers['screen.set'] = (p) => {
      circuit = Number(p.value)
      return assembler()
    }
    const opened = (await modelCalls(h, 'open_screen', { at: EXTRACTOR })).content.split('\n')
    assert.ok(opened.includes('- item_slot:ghost_circuit:0 [programmed circuit]: 1; use_control with value 0 (none) or 1–24 picks one, as clicking a number in its window does'), opened.join('\n'))
    const set = (await modelCalls(h, 'use_control', { key: 'item_slot:ghost_circuit:0', value: 0 })).content.split('\n')
    assert.ok(set.includes('- item_slot:ghost_circuit:0 [programmed circuit]: none; use_control with value 0 (none) or 1–24 picks one, as clicking a number in its window does'), set.join('\n'))
    assert.deepEqual(h.game.callsOf('screen.set'), [{ bot: 'Alu', key: 'item_slot:ghost_circuit:0', value: 0 }])
  })

  it('GregTech 机器的格子按用途标出来（主人那次：它猜组装机能放 16 格、9 格减电路、9 格，三次说法不一样）：几个原料格、产物格、特殊格、电池格，编号各是哪几个；编程电路是设置，不占原料格；list_containers 也按原料格、产物格数，不再用整个物品栏的大小', async (t) => {
    const h = setup(t)
    const P = 'basicmachine.assembler.tier.03'
    // 测试服上进阶组装机的界面照实抄下来的样子：0 特殊格（机器里第 3 格）、1 电池格（第 1 格）、2–10 原料格（第 5–13 格）、11 产物格（第 14 格）
    h.game.handlers['screen.open'] = () => ({
      open: true,
      screen: 'ModularContainer',
      slotCount: 48,
      slots: [
        { slot: 0, index: 3, role: 'special' },
        { slot: 1, index: 1, role: 'battery' },
        ...Array.from({ length: 9 }, (_, n) => ({ slot: 2 + n, index: 5 + n, role: 'input', ...(n === 0 ? { item: { id: 'minecraft:gravel', meta: 0, count: 64, name: 'Gravel' } } : {}) })),
        { slot: 11, index: 14, role: 'output', takesNothing: true },
      ],
      controls: [{ panel: P, key: 'auto_sync:basicmachine.assembler.tier.03:2', kind: 'circuit', value: 24, range: '0 (none) or 1-24' }],
    })
    const lines = (await modelCalls(h, 'open_screen', { at: EXTRACTOR })).content.split('\n')
    assert.deepEqual(lines.slice(1, 8), [
      'Its slots (12):',
      'Of these, by what the machine uses them for: 9 input (slots 2–10), 1 output (slot 11), 1 special (slot 0), 1 battery (slot 1). The programmed circuit is not one of them: it is a setting of its own (the [programmed circuit] control below), so it takes no input slot.',
      '- slot 0 (SPECIAL: the one extra item some recipes read, such as a mold or a data stick; not an input slot): empty',
      '- slot 1 (BATTERY: a battery that powers the machine or that it charges; not an input slot): empty',
      '- slot 2 (INPUT): 64× Gravel [minecraft:gravel]',
      '- slots 3–10 (INPUT): empty (8)',
      '- slot 11 (OUTPUT: products appear here): empty',
    ])
    h.game.handlers['world.containers'] = () => ({
      containers: [
        { x: -536, y: 69, z: 40, id: 'gregtech:gt.blockmachines', name: 'Advanced Assembling Machine II', kind: 'machine', slots: 16, usedSlots: 1, machineSlots: { inputs: 9, inputsUsed: 1, outputs: 1, outputsUsed: 0, circuit: 24 }, items: [{ id: 'minecraft:gravel', meta: 0, count: 64, name: 'Gravel' }] },
        { x: -535, y: 69, z: 40, id: 'gregtech:gt.blockmachines', name: 'Output Bus (LV)', kind: 'machine', slots: 4, usedSlots: 0, machineSlots: { slots: 4, slotsUsed: 0 }, items: [] },
      ],
      total: 2,
      offset: 0,
    })
    const listed = (await modelCalls(h, 'list_containers', { at: { x: -536, y: 69, z: 40 }, radius: 2 })).content
    assert.match(listed, /\(-536,69,40\) Advanced Assembling Machine II \[gregtech:gt\.blockmachines\] \[machine\] input slots 1\/9 used, output slots 0\/1 used \(programmed circuit 24 set \(a setting of its own, not in a slot\)\): 64× minecraft:gravel "Gravel"/)
    assert.match(listed, /\(-535,69,40\) Output Bus \(LV\) \[gregtech:gt\.blockmachines\] \[machine\] 0\/4 slots used: empty/)
    assert.equal(/16 slots/.test(listed), false)
  })

  it('没有界面开着就去按：告诉它先打开界面', async (t) => {
    const h = setup(t)
    h.game.handlers['screen.press'] = () => {
      throw new BridgeError('bad_request', 'no screen is open; open one first')
    }
    const res = await modelCalls(h, 'use_control', { key: 'fluidAutoOutput' })
    assert.deepEqual([res.isError, res.content], [true, 'No screen is open: open_screen opens one and lists its controls.'])
  })

  it('没有任何控件的界面（不是那种做法的界面）：只列格子，不凭空写一段；没有格子也没有控件的照实说', async (t) => {
    const h = setup(t)
    h.game.handlers['screen.open'] = () => ({ open: true, screen: 'Chest', slotCount: 63, slots: [{ slot: 0, item: PLATE }] })
    const chest = (await modelCalls(h, 'open_screen', { at: EXTRACTOR })).content
    assert.equal(/controls/i.test(chest), false)
    h.game.handlers['screen.open'] = () => ({ open: true, screen: 'Odd', slotCount: 36, slots: [] })
    assert.equal((await modelCalls(h, 'open_screen', { at: EXTRACTOR })).content.split('\n')[1], 'It has no slots of its own, and lists no other controls (a screen whose buttons are not listed cannot be pressed from here).')
  })

  it('按和设是动手的事：只有干活线有这个工具；对话线调了不执行，如实告诉它交给干活线；例程里一样能调', async (t) => {
    const h = setup(t)
    const talk = await lineCalls(h, 'talk', 'use_control', { key: 'fluidAutoOutput' })
    assert.deepEqual([talk.isError, talk.content], [true, 'Not done: "use_control" acts with the body or changes something in the game, and only the worker line does that; the talk line has no tool that does. To have it done, hand it over with tell_worker (say what you want done; the worker has use_control).'])
    assert.equal(h.game.callsOf('screen.press').length, 0)
    // 例程：打开界面、看开关是不是关着、关着就按开
    h.llm.enqueue(
      reply('', [{ name: 'start_routine', input: { code: `const s = await tool('open_screen', { at: ${JSON.stringify(EXTRACTOR)} })
const sw = s.data.controls.find((c) => c.key === 'fluidAutoOutput:0' && c.panel === '${PANEL}')
if (sw.value === false) await tool('use_control', { key: sw.key, panel: sw.panel })
const after = await tool('close_screen')
return [sw.value, after.ok]` } }]),
      reply(''),
    )
    h.agent.handleEvent(told('把提取机的流体自动输出打开'))
    await waitFor('the routine finished', () => h.agent.status().routine?.status !== 'running' && h.agent.status().routine !== undefined)
    assert.deepEqual([h.agent.status().routine!.status, h.state.autoOutput, h.game.callsOf('screen.press')], ['done', true, [{ bot: 'Alu', key: 'fluidAutoOutput:0', panel: PANEL }]])
  })
})

describe('格子是干什么的、画在哪', () => {
  // 意见簿：部件加工台格 2 放绑定结模具、格 3 放圆石，产物格始终为空。格 2、3 是材料格，模具要放的 0、1 两格只收模具；模具不在身上时
  // 身体拿圆石、煤这几样去试，都不收，就把它们报成了“什么都放不进”（大脑说成 OUTPUT）。下面是测试服上照它那样放完以后身体给的原样。
  const PART_BUILDER = { x: -500, y: 64, z: 88 }
  const PATTERN_SLOT = { class: 'SlotPattern', takes: [], accepts: [{ id: 'TConstruct:metalPattern', meta: 0, name: 'Ingot Cast' }, { id: 'TConstruct:clayPattern', meta: 0, name: 'Ingot Clay Cast' }, { id: 'TConstruct:Pattern', meta: 0, name: 'Shuriken Pattern' }, { id: 'TConstruct:Cast', meta: 0, name: 'Shuriken Cast' }] }
  const OUT = { class: 'SlotOnlyTake', takesNothing: true }
  const partBuilder = {
    open: true,
    screen: 'PartCrafterContainer',
    slotCount: 44,
    slots: [
      { slot: 0, x: 40, y: 27, ...PATTERN_SLOT },
      { slot: 1, x: 40, y: 45, ...PATTERN_SLOT },
      { slot: 2, x: 58, y: 27, item: { id: 'TConstruct:woodPattern', meta: 9, count: 1, name: 'Tool Binding Pattern' } },
      { slot: 3, x: 58, y: 45, item: { id: 'minecraft:cobblestone', meta: 0, count: 8, name: 'Cobblestone' } },
      { slot: 4, x: 102, y: 27, ...OUT },
      { slot: 5, x: 120, y: 27, ...OUT },
      { slot: 6, x: 102, y: 45, ...OUT },
      { slot: 7, x: 120, y: 45, ...OUT },
    ],
  }

  it('部件加工台（意见簿：模具和圆石放进格 2、3，产物格始终是空的，分不清格子的用途）：只收模具的两格写着它的种类和它收哪一类东西，不再当成产物格；界面一行行怎么排（模具格、材料格、两个产物格）写在最后', async (t) => {
    const h = setup(t)
    h.game.handlers['screen.open'] = () => partBuilder
    const lines = (await modelCalls(h, 'open_screen', { at: PART_BUILDER })).content.split('\n')
    assert.deepEqual(lines, [
      'Screen "PartCrafterContainer" is open (44 slots in all).',
      'Its slots (8):',
      '- slots 0–1 [SlotPattern] (takes only some things; of what you carry: none; it takes e.g. Ingot Cast [TConstruct:metalPattern], Ingot Clay Cast [TConstruct:clayPattern], Shuriken Pattern [TConstruct:Pattern], Shuriken Cast [TConstruct:Cast]): empty (2)',
      '- slot 2: 1× Tool Binding Pattern [TConstruct:woodPattern/9]',
      '- slot 3: 8× Cobblestone [minecraft:cobblestone]',
      '- slot 4 [SlotOnlyTake] (OUTPUT: products appear here, nothing can be put in): empty',
      '- slot 5 [SlotOnlyTake] (OUTPUT: products appear here, nothing can be put in): empty',
      '- slot 6 [SlotOnlyTake] (OUTPUT: products appear here, nothing can be put in): empty',
      '- slot 7 [SlotOnlyTake] (OUTPUT: products appear here, nothing can be put in): empty',
      'Where the screen draws them (pixels from its top left; rows top to bottom, each left to right, slot numbers): y 27: 0 (x 40), 2 (x 58), 4–5 (x 102–120); y 45: 1 (x 40), 3 (x 58), 6–7 (x 102–120)',
      'Your own inventory is empty.',
      'Nothing on your cursor.',
    ])
  })

  it('GregTech 的界面自己摆格子：身体不给位置，就不写“画在哪”那一行', async (t) => {
    const h = setup(t)
    h.game.handlers['screen.open'] = () => ({ open: true, screen: 'ModularContainer', slotCount: 40, slots: [{ slot: 0, class: 'MachineModularSlot', index: 5, role: 'input' }, { slot: 1, class: 'MachineModularSlot', index: 6, role: 'output', takesNothing: true }] })
    const lines = (await modelCalls(h, 'open_screen', { at: EXTRACTOR })).content.split('\n')
    assert.deepEqual(lines.slice(2, 5), ['Of these, by what the machine uses them for: 1 input (slot 0), 1 output (slot 1).', '- slot 0 [MachineModularSlot] (INPUT): empty', '- slot 1 [MachineModularSlot] (OUTPUT: products appear here): empty'])
    assert.equal(lines.some((l) => l.startsWith('Where the screen draws them')), false)
  })
})

describe('服务器自己的保护', () => {
  it('出生点保护里的方块打不开（以前身体只报“没有界面”）：模型看到身体的原话——是服务器的出生点保护、出生点和范围；补充的那句只说再试一样，不说别的玩家做得了', async (t) => {
    const h = setup(t)
    // 测试服上身体的原话（spawn-protection=1，出生点 (-136, 154)）
    const said =
      "opening that was refused: the server's spawn protection covers the block at (-137,70,154): in the overworld, within 1 block(s) of the world spawn (-136, 154), that is x -137 to -135 and z 153 to 155 at every height, a player who is not a server operator can neither click, dig nor place, and the bot is not an operator"
    h.game.handlers['screen.open'] = () => {
      throw new BridgeError('denied', said)
    }
    const res = await modelCalls(h, 'open_screen', { at: { x: -137, y: 70, z: 154 } })
    assert.deepEqual([res.isError, res.content], [true, `denied: ${said} (The server refused this; asking again gives the same answer.)`])
  })
})

describe('GregTech 单方块机器界面里只给自己画图用的值', () => {
  // 测试服上的 LV 组装机（身体给的原样）。ghostCircuitIndex 总是电路号减一（没设是 -1）；auto_sync…:0 是这一轮做了几成，空着时 0/0 是 NaN。
  // 日志里 bot 把“ghost 显示 10”和电路 11 一起记，把 NaN 当一个值抄来抄去。
  const ASM = 'basicmachine.assembler.tier.01'
  const assembler = (circuit: number, progress: string) => ({
    open: true,
    screen: 'ModularContainer',
    slotCount: 45,
    slots: [],
    controls: [
      { panel: ASM, key: 'powerfail:0', kind: 'switch', value: false, readOnly: true },
      { panel: ASM, key: 'ghostCircuitIndex:0', kind: 'text', value: String(circuit - 1), readOnly: true },
      { panel: ASM, key: `auto_sync:${ASM}:0`, kind: 'text', value: progress, readOnly: true },
      { panel: ASM, key: `auto_sync:${ASM}:2`, kind: 'circuit', value: circuit, range: '0 (none) or 1-24' },
    ],
  })

  it('有电路控件时不再列它的影子 ghostCircuitIndex；只读的数字写成数（NaN 写成现在没有值，长小数留三位）；data 里照旧一个不少', async (t) => {
    const h = setup(t)
    h.game.handlers['screen.open'] = () => assembler(0, 'NaN')
    const idle = (await modelCalls(h, 'open_screen', { at: EXTRACTOR })).content.split('\n')
    const at = idle.indexOf(`on panel "${ASM}":`)
    assert.deepEqual(idle.slice(at - 1, at + 4), [
      "Its controls besides slots (3; the names are the screen's own, use_control works them):",
      `on panel "${ASM}":`,
      '- powerfail:0 [switch, display only]: off',
      `- auto_sync:${ASM}:0 [number, display only]: no value now`,
      `- auto_sync:${ASM}:2 [programmed circuit]: none; use_control with value 0 (none) or 1–24 picks one, as clicking a number in its window does`,
    ])
    h.game.handlers['screen.open'] = () => assembler(5, '0.11333333333333333')
    const running = await modelCalls(h, 'open_screen', { at: EXTRACTOR })
    assert.match(running.content, new RegExp(`\\n- auto_sync:${ASM.replace(/\./g, '\\.')}:0 \\[number, display only\\]: 0\\.113\\n`))
    assert.doesNotMatch(running.content, /ghostCircuitIndex/)
    h.llm.enqueue(reply('', [{ name: 'start_routine', input: { code: `const r = await tool('open_screen', { at: ${JSON.stringify(EXTRACTOR)} }); return r.data.controls.map((c) => c.key)` } }]), reply(''))
    h.agent.handleEvent(told('看看组装机的界面'))
    await waitFor('the routine finished', () => h.agent.status().routine?.status === 'done')
    assert.deepEqual(JSON.parse(h.agent.status().routine!.value!), ['powerfail:0', 'ghostCircuitIndex:0', `auto_sync:${ASM}:0`, `auto_sync:${ASM}:2`])
  })

  it('只读文字的数字写法：Infinity 照写、很小的数不被四舍五入成 0、整数原样、小写 infinity 是文字', async (t) => {
    const h = setup(t)
    const shownFor = async (value: string, readOnly = true): Promise<string> => {
      h.game.handlers['screen.open'] = () => ({ open: true, screen: 'ModularContainer', slotCount: 0, slots: [], controls: [{ panel: ASM, key: 'v', kind: 'text', value, ...(readOnly ? { readOnly } : {}) }] })
      const line = (await modelCalls(h, 'open_screen', { at: EXTRACTOR })).content.split('\n').find((l) => l.startsWith('- v '))
      assert.ok(line, `no line for ${value}`)
      return line
    }
    const cases: Array<[string, string]> = [
      ['NaN', '- v [number, display only]: no value now'],
      ['Infinity', '- v [number, display only]: Infinity'],
      ['-Infinity', '- v [number, display only]: -Infinity'],
      ['0.0002', '- v [number, display only]: 0.0002'],
      ['-0.0002', '- v [number, display only]: -0.0002'],
      ['1.234e-7', '- v [number, display only]: 1.23e-7'],
      ['0.001', '- v [number, display only]: 0.001'],
      ['0.11333333333333333', '- v [number, display only]: 0.113'],
      ['0.9996', '- v [number, display only]: 0.999'],
      ['-0.9996', '- v [number, display only]: -0.999'],
      ['0.29', '- v [number, display only]: 0.29'],
      ['0.0000', '- v [number, display only]: 0'],
      ['9007199254740993', '- v [number, display only]: 9007199254740993'],
      ['-12345678901234567890', '- v [number, display only]: -12345678901234567890'],
      ['infinity', '- v [text, display only]: "infinity"'],
      ['nan', '- v [text, display only]: "nan"'],
      ['Running', '- v [text, display only]: "Running"'],
    ]
    for (const [value, line] of cases) assert.equal(await shownFor(value), line, value)
  })

  it('能编辑的文字控件里是数字串也还是 [text]', async (t) => {
    const h = setup(t)
    h.game.handlers['screen.open'] = () => ({ open: true, screen: 'ModularContainer', slotCount: 0, slots: [], controls: [{ panel: ASM, key: 'name', kind: 'text', value: '0.11333333333333333' }] })
    assert.match((await modelCalls(h, 'open_screen', { at: EXTRACTOR })).content, /\n- name \[text\]: "0\.11333333333333333"\n/)
  })

  it('没有电路控件的界面上，叫 ghostCircuitIndex 的照样列出来', async (t) => {
    const h = setup(t)
    h.game.handlers['screen.open'] = () => ({ ...assembler(3, '0.5'), controls: assembler(3, '0.5').controls.filter((c) => c.kind !== 'circuit') })
    assert.match((await modelCalls(h, 'open_screen', { at: EXTRACTOR })).content, /\n- ghostCircuitIndex:0 \[number, display only\]: 2\n/)
  })

  it('电路控件读不出号时，ghostCircuitIndex 是模型唯一能看到的号，照样列出来', async (t) => {
    const h = setup(t)
    const controls = assembler(3, '0.5').controls.map((c) => (c.kind === 'circuit' ? { ...c, value: undefined, unreadable: true } : c))
    h.game.handlers['screen.open'] = () => ({ ...assembler(3, '0.5'), controls })
    assert.match((await modelCalls(h, 'open_screen', { at: EXTRACTOR })).content, /\n- ghostCircuitIndex:0 \[number, display only\]: 2\n/)
  })

  it('电路控件排在 80 个以外没列出来时，ghostCircuitIndex 照样列出来', async (t) => {
    const h = setup(t)
    const [powerfail, ghostIndex, progress, circuit] = assembler(3, '0.5').controls
    const filler = Array.from({ length: 80 }, (_, i) => ({ panel: ASM, key: `filler:${i}`, kind: 'switch', value: false, readOnly: true }))
    h.game.handlers['screen.open'] = () => ({ ...assembler(3, '0.5'), controls: [powerfail, ghostIndex, progress, ...filler, circuit] })
    const content = (await modelCalls(h, 'open_screen', { at: EXTRACTOR })).content
    assert.match(content, /\n- ghostCircuitIndex:0 \[number, display only\]: 2\n/)
    assert.doesNotMatch(content, /programmed circuit/)
    assert.match(content, /Its controls besides slots \(84;/)
  })
})

describe('机器自己的自动输出', () => {
  // 测试服上那台压缩机：物品自动输出开着，输出面朝下，下面是一个输入总线（身体给的原样）
  const COMPRESSOR = { x: -532, y: 72, z: 58, name: 'Basic Compressor', id: 'gregtech:gt.blockmachines', meta: 241, recipes: 'Compressor', recipeKey: 'gt.recipe.compressor', tier: 'LV', inputSlots: 1, outputSlots: 1, active: false, storedEU: 2048, inputVoltage: 32, autoOutput: { items: true, fluids: false, side: 'down', to: { x: -532, y: 71, z: 58, name: 'Input Bus (LV)' } } }

  it('find_machines：开着自动输出的机器写明做出来的东西从哪一面出去、进了什么里；输出面就是正面的照实说推不出去', async (t) => {
    const h = setup(t)
    h.game.handlers['world.machines'] = () => ({ machines: [COMPRESSOR, { ...COMPRESSOR, x: -530, autoOutput: { items: true, fluids: true, outputFaceIsFront: true } }], total: 2 })
    const lines = (await modelCalls(h, 'find_machines', {})).content.split('\n')
    assert.equal(lines[1], '- (-532,72,58) "Basic Compressor": runs Compressor recipes, tier LV, 1 input slot(s), 1 output slot(s), has power (2048 EU stored), AUTO-OUTPUT of items on: what it makes leaves by its down face, into Input Bus (LV) at (-532,71,58), idle')
    assert.equal(lines[2], '- (-530,72,58) "Basic Compressor": runs Compressor recipes, tier LV, 1 input slot(s), 1 output slot(s), has power (2048 EU stored), auto-output of items and fluids on, but its output face is its front, so nothing is pushed out, idle')
  })
})

describe('产物是流体的加工', () => {
  it('旧流体提取机回执只有罐存量：报中文名和余量，不照抄旧身体把罐存量称作产物的说明', async (t) => {
    const h = setup(t)
    h.llm.enqueue(reply('', [{ name: 'process_items', input: { machine: EXTRACTOR, inputs: [{ id: GT, meta: 17305, count: 2 }] } }]), reply(''))
    h.agent.handleEvent(told('把两个钢板化了'))
    await h.agent.whenIdle()
    const before = h.llm.requests.length
    h.llm.enqueue(reply(''))
    h.agent.handleEvent(
      taskEnded('t1', 'done', {
        type: 'process',
        result: {
          put: 2,
          outputs: [],
          freeSlots: 35,
          note: 'the machine ran and gave no item: what it made is a fluid, which stays in its tank (fluids shows what is there now)',
          fluids: [{ fluid: 'molten.steel', name: 'Molten Steel', amount: 288, capacity: 32000 }, { amount: 0, capacity: 16000 }],
        },
      }),
    )
    await h.agent.whenIdle()
    const woken = h.llm.lastUserText(before)
    assert.match(
      woken,
      /任务 t1（process）完成了。 结果：put 2 item\(s\) into the machine; net inventory gain: none; tank stock at end: 288 of 32000 mB 熔融钢 \[fluid molten\.steel\]; empty \(holds up to 16000 mB\); freeSlots 35$/m,
    )
    // 身体那句英文说明讲的是同一件事，没有再原样贴一遍
    assert.equal(woken.includes('fluids shows what is there now'), false)
  })

  it('多方块（蒸馏塔）做出来的流体在输出仓：结果里一个仓一句，在哪、多少；例程里等这个任务拿到的数据里流体名是中文、英文留着', async (t) => {
    const h = setup(t)
    const HATCHES = [
      { x: -518, y: 70, z: 58, name: 'Output Hatch (HV)', kind: 'output hatch', capacity: 16000, fluid: 'molten.steel', fluidName: 'Molten Steel', amount: 1000 },
      { x: -518, y: 71, z: 58, name: 'Output Hatch (HV)', kind: 'output hatch', capacity: 16000 },
    ]
    h.llm.enqueue(reply('', [{ name: 'start_routine', input: { code: `const r = await tool('process_items', { machine: { x: -518, y: 69, z: 56 }, inputs: [{ id: '${GT}', meta: 17305, count: 1 }] }); return { ok: r.ok, text: r.text, fluids: r.data.result.fluids }` } }]), reply(''))
    h.agent.handleEvent(told('开一炉'))
    await waitFor('the routine started its task', () => h.game.callsOf('task.start').length === 1)
    h.agent.handleEvent(taskEnded('t1', 'done', { type: 'process', result: { put: 1, outputs: [], note: 'the machine ran and gave no item: what it made is a fluid, which stays in its output hatches (fluids shows what is there now)', fluids: HATCHES } }))
    await waitFor('the routine finished', () => h.agent.status().routine?.status === 'done')
    const got = JSON.parse(h.agent.status().routine!.value!)
    assert.equal(got.ok, true)
    assert.match(got.text, /; tank stock at end: output hatch \(-518,70,58\): 1000 of 16000 mB 熔融钢 \[fluid molten\.steel\]; output hatch \(-518,71,58\): empty \(holds up to 16000 mB\)/)
    assert.deepEqual(got.fluids, [{ ...HATCHES[0], fluidName: '熔融钢', fluidEn: 'Molten Steel' }, HATCHES[1]])
  })

  it('有物品出来的加工照旧：结果里不提流体', async (t) => {
    const h = setup(t)
    h.llm.enqueue(reply('', [{ name: 'process_items', input: { machine: EXTRACTOR, inputs: [{ id: GT, meta: 17305, count: 2 }] } }]), reply(''))
    h.agent.handleEvent(told('加工'))
    await h.agent.whenIdle()
    const before = h.llm.requests.length
    h.llm.enqueue(reply(''))
    h.agent.handleEvent(taskEnded('t1', 'done', { type: 'process', result: { put: 2, outputs: [{ id: GT, meta: 32322, name: 'Mold (Ring)', count: 1 }], freeSlots: 34 } }))
    await h.agent.whenIdle()
    assert.match(h.llm.lastUserText(before), /任务 t1（process）完成了。 结果：put 2 item\(s\) into the machine; net inventory gain: 1× gregtech:gt\.metaitem\.01\/32322 "模具（环）"; freeSlots 34$/m)
  })
})
