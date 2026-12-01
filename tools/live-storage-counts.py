#!/usr/bin/env python3
"""Real body against real storage mods, on THIS checkout's isolated testserver only: are items counted once?

An ME network (A) with storage buses on five blocks that hold items themselves or belong to another network: a
GregTech super chest, a JABBA barrel, an ender chest (its twin of the same colours stands 30 blocks away), a
Storage Drawers controller (with a drawer and a controller slave) and the ME interface of a second network (B).
world.stock and world.containers must count every item once: in the block that holds it, and in the network only
what its own storage cells hold. Then a narrow query whose range leaves some of those blocks out, with and without
`areas`, the way the brain asks when it puts several answers together.

The arena is written into the test world's save before the server starts (tools/make-storage-world.py: the blocks,
the parts on the cables, the drives' cells, and what the super chest, the barrel and the drawer hold). Here the bot
only does what a player does: deposits into the two networks through their terminals and into the far ender chest.
A second bot stands in the Nether so that the far end of the quantum bridge stays loaded.

  python tools/make-storage-world.py --replace
  bash tools/testserver start
  python tools/live-storage-counts.py --out storage-counts.json
"""
import argparse
import json
import os
import sys
import time

from bridge import Bridge, ROOT, _local_env
from rcon import run

ap = argparse.ArgumentParser()
ap.add_argument("--out", required=True)
a = ap.parse_args()

BOT = "StoreQA"
Y = 201
CABLES = [(x, Y, 60) for x in range(62, 68)]   # A's cables; its terminal on the first one's south face
TERM_A = CABLES[0]
# What each bus (on the north face of a cable) faces.
GT_CHEST = (63, Y, 59)
BARREL = (64, Y, 59)
ENDER_1 = (65, Y, 59)
CONTROLLER = (66, Y, 59)
IFACE_B = (67, Y, 59)
DRAWER = (66, Y, 58)
SLAVE = (65, Y, 58)
ENDER_2 = (95, Y, 60)                          # the twin, outside the first queries' range
# Network B: a cable with its terminal on the south face.
TERM_B = (69, Y, 58)
# What B's buses face, north of its cables at x=70..72: half of a double chest (the other half beyond it), a sky stone
# chest, and the interface of network C (no terminal), whose own bus faces CHEST_C.
CHEST_1, CHEST_2, SKY_CHEST, IFACE_C, CHEST_C = (70, Y, 57), (70, Y, 56), (71, Y, 57), (72, Y, 57), (73, Y, 55)
COAL, EMERALD, GLOWSTONE = "minecraft:coal", "minecraft:emerald", "minecraft:glowstone_dust"
WANTED_2 = [{"id": COAL, "meta": 0}, {"id": EMERALD, "meta": 0}, {"id": GLOWSTONE, "meta": 0}]
# East of x=100 (tools/make-storage-world.py): one arena per way a bus reaches items.
ME_CHEST, QUARTZ_CHEST, TERM_D, TERM_M = (103, Y, 60), (105, Y, 60), (104, Y, 63), (103, Y, 59)
GT_BUS, TERM_G = (111, Y, 59), (111, Y, 60)
TERM_P, TERM_R = (117, Y, 60), (124, Y, 60)
TERM_LA = (129, Y, 60)
TERM_F, TERM_H, ENDER_F, ENDER_H = (136, Y, 66), (138, Y, 66), (136, Y, 70), (138, Y, 70)
TERM_MA, TERM_MB = (105, Y, 66), (109, Y, 66)
QUARTZ, FLINT, BLAZE, PEARL, SLIME = "minecraft:quartz", "minecraft:flint", "minecraft:blaze_rod", "minecraft:ender_pearl", "minecraft:slime_ball"
BRICK, CLAY = "minecraft:brick", "minecraft:clay_ball"
WANTED_3 = [{"id": k, "meta": 0} for k in (QUARTZ, FLINT, BLAZE, PEARL, SLIME, BRICK, CLAY)]
# Buses that read nothing, an interface without a channel, and a network reaching the Nether through a quantum bridge.
TERM_W = (121, Y, 61)                          # W's insert-only bus faces R's interface
TERM_FB, FB_BUS = (114, Y, 66), (115, Y, 66)   # FB's fluid storage bus faces a GregTech bus of 20 sugar
TERM_X, TERM_Z = (102, Y, 73), (107, Y, 72)    # Z's bus faces X's interface, which has no channel
TERM_Z2 = (105, Y, 71)                         # Z2's bus faces an interface part of X, also without a channel
TERM_X2, ENDER_Q = (119, Y, 71), (121, Y, 73)  # X2's buses face this ender chest's twins in the Nether
NETHER_BOT = "StoreQB"
TERM_K, IFACE_K, TERM_V = (128, Y, 66), (129, Y, 66), (130, Y, 66)  # V's bus faces K's interface, set to keep lapis
WHEAT, LAPIS = "minecraft:wheat", "minecraft:dye"
SUGAR, BONE, FEATHER, STRING = "minecraft:sugar", "minecraft:bone", "minecraft:feather", "minecraft:string"
WANTED_4 = [{"id": k, "meta": 0} for k in (BLAZE, SUGAR, BONE, FEATHER, STRING)]


STONE, IRON, GOLD, REDSTONE, DIAMOND = "minecraft:cobblestone", "minecraft:iron_ingot", "minecraft:gold_ingot", "minecraft:redstone", "minecraft:diamond"
WANTED = [{"id": STONE, "meta": 0}, {"id": IRON, "meta": 0}, {"id": GOLD, "meta": 0}, {"id": REDSTONE, "meta": 0}, {"id": DIAMOND, "meta": 0}]

# Always the test instance's bridge and token, whatever AIPLAYER_BRIDGE_PORT or AIPLAYER_BRIDGE_TOKEN_FILE say; and
# only the port the test instance itself was given, so that a wrong setting cannot reach another server.
bridge_port = int(_local_env("AIPLAYER_TEST_BRIDGE_PORT") or "25591")
with open(os.path.join(ROOT, "testserver", "config", "aiplayer", "aiplayer.json"), encoding="utf-8") as fh:
    if json.load(fh).get("bridgePort") != bridge_port:
        sys.exit(f"bridge port {bridge_port} is not the test instance's (testserver/config/aiplayer/aiplayer.json)")
b = Bridge(port=bridge_port, token_file=os.path.join(ROOT, "testserver", "config", "aiplayer", "bridge-token.txt"))
password = open(os.path.join(ROOT, "testserver/.rcon-password")).read().strip()
port = int(_local_env("AIPLAYER_TEST_RCON_PORT") or "25576")
report = {"steps": []}
failures = []


def rc(cmd):
    for attempt in range(4):
        try:
            return run("127.0.0.1", port, password, cmd)
        except (ConnectionError, OSError):
            if attempt == 3:
                raise
            time.sleep(0.5)


def call(method, **params):
    return b.call(method, params)


def task(spec, seconds=90):
    call("task.start", bot=BOT, task=spec)
    try:
        return b.wait_task(BOT, seconds)
    except TimeoutError:
        active = call("task.list", bot=BOT)["active"]
        call("task.cancel", bot=BOT)
        return {"state": "timeout", "active": active}


def pos(p):
    return {"x": p[0], "y": p[1], "z": p[2]}


def summary(t):
    if not t:
        return None
    return {k: t.get(k) for k in ("type", "state", "result", "error") if t.get(k) is not None}


def check(name, ok, detail):
    report["steps"].append({"name": name, "ok": bool(ok), "detail": detail})
    print(("ok   " if ok else "FAIL ") + name + ("" if ok else "  " + json.dumps(detail, ensure_ascii=False)[:900]), flush=True)
    if not ok:
        failures.append(name)


def step(name, spec, seconds=90):
    """A task that has to work for the arena to be what the checks assume."""
    t = task(spec, seconds)
    report.setdefault("setup", []).append({"name": name, "task": summary(t)})
    if not t or t.get("state") != "done":
        print(f"SETUP {name}: {json.dumps(summary(t), ensure_ascii=False)}", flush=True)
    return t


def give(*gives):
    rc("clear " + BOT)
    for item, count, meta, *tag in gives:
        rc(f"give {BOT} {item} {count} {meta}" + (f" {tag[0]}" if tag else ""))
    time.sleep(0.4)


def stock(center, radius, areas=None, wanted=None):
    params = {"x": center[0], "y": center[1], "z": center[2], "radius": radius, "items": wanted or WANTED}
    if areas is not None:
        params["areas"] = areas
    res = call("world.stock", **params)
    return {it["id"]: it for it in res["items"]}


def places(item, kind=None):
    return [p for p in item.get("places", []) if kind is None or p.get("kind") == kind]


def at(p, place):
    return (place["x"], place["y"], place["z"]) == p


def box(c, r):
    return {"x1": c[0] - r, "y1": c[1] - r, "z1": c[2] - r, "x2": c[0] + r, "y2": c[1] + r, "z2": c[2] + r}


def containers(center, radius=8):
    return call("world.containers", x=center[0], y=center[1], z=center[2], radius=radius, kinds=2000, limit=100)["containers"]


def found_at(found, p):
    for c in found:
        if (c["x"], c["y"], c["z"]) == p:
            return c
    return None


def items_of(c):
    out = {}
    for it in (c or {}).get("items", []):
        out.setdefault(it["id"], []).append(it)
    return out


try:
    # ---- the arena is in the save (tools/make-storage-world.py); what a player puts in is put in here --------------
    try:
        online = call("bot.status", bot=BOT).get("online")
    except RuntimeError:
        online = False
    if not online:
        call("bot.spawn", name=BOT, x=62.5, y=Y, z=62.5)
    call("task.cancel", bot=BOT)
    rc(f"tp {BOT} 62.5 {Y} 62.5")
    time.sleep(2.0)
    report["blocks"] = {k: call("world.block", **pos(p)).get("id") for k, p in (
        ("cable_a", TERM_A), ("gt_chest", GT_CHEST), ("barrel", BARREL), ("ender_1", ENDER_1), ("ender_2", ENDER_2),
        ("drawer", DRAWER), ("controller", CONTROLLER), ("slave", SLAVE), ("interface_b", IFACE_B), ("cable_b", TERM_B),
        ("chest_1", CHEST_1), ("chest_2", CHEST_2), ("sky_chest", SKY_CHEST), ("interface_c", IFACE_C), ("chest_c", CHEST_C))}
    a_seen = found_at(containers(TERM_A), TERM_A)
    report["terminal_a_at_start"] = a_seen
    check("the arena loaded: A's terminal is lit", a_seen and a_seen.get("kind") == "me_terminal" and a_seen.get("online") is True, a_seen)

    # The buses have priority -1: what goes into a network goes to its own cell first.
    give((STONE, 10, 0), (IRON, 20, 0, '{display:{Name:"Marked"}}'), (DIAMOND, 30, 0), (GOLD, 40, 0))
    step("10 cobblestone and 20 named iron into A", {"type": "deposit", "container": pos(TERM_A), "items": [{"id": STONE, "meta": 0, "count": 10}, {"id": IRON, "meta": 0, "count": 20}]})
    step("30 diamonds into B", {"type": "deposit", "container": pos(TERM_B), "items": [{"id": DIAMOND, "meta": 0, "count": 30}]})
    rc(f"tp {BOT} 95.5 {Y} 62.5")
    time.sleep(1.5)
    step("40 gold into the far twin of the ender chest", {"type": "deposit", "container": pos(ENDER_2), "items": [{"id": GOLD, "meta": 0, "count": 40}]})
    rc(f"tp {BOT} 62.5 {Y} 62.5")
    time.sleep(2.0)
    give((QUARTZ, 20, 0), (BLAZE, 25, 0), (PEARL, 16, 0), (SLIME, 40, 0), (BRICK, 12, 0), (CLAY, 7, 0))
    for name, stand, target, item, n in (
        ("20 quartz into D (they go to the ME chest's cell)", (106.5, 63.5), TERM_D, QUARTZ, 20),
        ("25 blaze rods into R", (124.5, 62.5), TERM_R, BLAZE, 25),
        ("16 ender pearls into LA (they go round to LC's drive)", (129.5, 62.5), TERM_LA, PEARL, 16),
        ("40 slime balls into the orange ender chest", (136.5, 72.5), ENDER_F, SLIME, 40),
        # Each network's bus has priority -1, so what goes in stays in that network's own drive.
        ("12 bricks into MA", (105.5, 64.5), TERM_MA, BRICK, 12),
        ("7 clay balls into MB", (109.5, 64.5), TERM_MB, CLAY, 7),
    ):
        rc(f"tp {BOT} {stand[0]} {Y} {stand[1]}")
        time.sleep(1.5)
        step(name, {"type": "deposit", "container": pos(target), "items": [{"id": item, "meta": 0, "count": n}]})
    # The Nether end of the quantum bridge is only loaded while someone stands there.
    try:
        there = call("bot.status", bot=NETHER_BOT).get("online")
    except RuntimeError:
        there = False
    if not there:
        call("bot.spawn", name=NETHER_BOT, x=2.5, y=100, z=3.5, dim=-1)
    time.sleep(3.0)
    give((BONE, 9, 0), (FEATHER, 40, 0), (WHEAT, 11, 0))
    for name, stand, target, item, n in (
        ("9 bones into X", (100.5, 73.5), TERM_X, BONE, 9),
        ("11 wheat into K", (128.5, 64.5), TERM_K, WHEAT, 11),
        ("40 feathers into the ender chest whose twins X2 reads in the Nether", (121.5, 71.5), ENDER_Q, FEATHER, 40),
    ):
        rc(f"tp {BOT} {stand[0]} {Y} {stand[1]}")
        time.sleep(1.5)
        step(name, {"type": "deposit", "container": pos(target), "items": [{"id": item, "meta": 0, "count": n}]})
    rc(f"tp {BOT} 62.5 {Y} 62.5")
    time.sleep(2.0)
    report["inventory_left"] = call("bot.status", bot=BOT).get("inventory", [])

    # ---- everything in range: each item counted once ----------------------------------------------------------------
    wide = stock(CABLES[2], 16)
    report["stock_wide"] = wide
    s = wide[STONE]
    check("cobblestone: 310 in all, 300 at the super chest (bulk storage), 10 in A's network",
          s["total"] == 310 and any(at(GT_CHEST, p) and p["count"] == 300 and p.get("kind") == "deep_storage" for p in places(s))
          and [p["count"] for p in places(s, "me_terminal")] == [10], s)
    s = wide[IRON]
    check("iron: 120 in all, 100 in the barrel, the 20 named ones in A's network (what the bus sees is taken off once, not from each NBT variant)",
          s["total"] == 120 and any(at(BARREL, p) and p["count"] == 100 for p in places(s)) and [p["count"] for p in places(s, "me_terminal")] == [20], s)
    s = wide[GOLD]
    check("gold: 40, counted at the ender chest the bus faces; not again in the network",
          s["total"] == 40 and len(places(s)) == 1 and at(ENDER_1, places(s)[0]) and places(s)[0].get("shared", "").startswith("ender:"), s)
    s = wide[REDSTONE]
    check("redstone: 50, counted at the drawer; not at the controller or its slave, not in the network",
          s["total"] == 50 and len(places(s)) == 1 and at(DRAWER, places(s)[0]), s)
    s = wide[DIAMOND]
    check("diamonds: 30, counted in network B only (A sees them through B's interface)",
          s["total"] == 30 and len(places(s)) == 1 and at(TERM_B, places(s)[0]), s)

    found = containers(CABLES[2])
    report["containers"] = found
    gt, barrel, slave, term = found_at(found, GT_CHEST), found_at(found, BARREL), found_at(found, SLAVE), found_at(found, TERM_A)
    check("the super chest is listed as bulk storage holding its real 300", gt and gt.get("kind") == "deep_storage" and sum(i["count"] for i in items_of(gt).get(STONE, [])) == 300, gt)
    check("the barrel is listed as bulk storage holding 100", barrel and barrel.get("kind") == "deep_storage" and sum(i["count"] for i in items_of(barrel).get(IRON, [])) == 100, barrel)
    check("the controller slave is listed as a drawer controller holding nothing of its own", slave and slave.get("kind") == "drawer_controller" and not slave.get("items") and slave.get("slaveOf") == pos(CONTROLLER), slave)
    t = items_of(term)
    total = {k: sum(i["count"] for i in v) for k, v in t.items()}
    own = {k: sum(i.get("own", i["count"]) for i in t.get(k, [])) for k in (STONE, IRON, GOLD, REDSTONE, DIAMOND)}
    report["terminal_a"] = {"count": total, "own": own}
    check("A's terminal: its own is exactly what A's own cell holds (10 cobblestone, 20 iron, nothing else)",
          own == {STONE: 10, IRON: 20, GOLD: 0, REDSTONE: 0, DIAMOND: 0}, {"count": total, "own": own})
    a_id = term.get("network") if term else None
    marked = {name: (found_at(found, p_) or {}).get("readBy") for name, p_ in (("gt_chest", GT_CHEST), ("barrel", BARREL), ("drawer", DRAWER))}
    check("the blocks A's buses reach are marked read by A (the super chest, the barrel, the drawer behind the controller)",
          all(m == [a_id] for m in marked.values()), marked)
    only_a = containers(TERM_A, 0)
    report["containers_radius_0"] = only_a
    check("radius 0 at A's terminal lists that terminal alone, not what its buses reach",
          [(c["x"], c["y"], c["z"]) for c in only_a] == [TERM_A], only_a)
    check("A's buses show it everything in those blocks", total.get(STONE) == 310 and total.get(IRON) == 120 and total.get(GOLD) == 40 and total.get(REDSTONE) == 50 and total.get(DIAMOND) == 30, total)

    # ---- a narrow range that leaves the ender chest, the drawer and network B out --------------------------------------
    near = (62, Y, 61)
    narrow = stock(near, 2)
    report["stock_narrow"] = narrow
    s = narrow[GOLD]
    check("narrow: the ender chest is out of range, but A's bus reaches it: its 40 gold are listed at it, by its key, read by A",
          s["total"] == 40 and len(places(s)) == 1 and places(s)[0].get("shared") and places(s)[0].get("readBy") == [a_id], s)
    shared_key = places(s)[0].get("shared") if places(s) else None
    s = narrow[REDSTONE]
    check("narrow: the drawer is out of range: its 50 redstone are listed at the drawer, read by A",
          s["total"] == 50 and len(places(s)) == 1 and at(DRAWER, places(s)[0]) and places(s)[0].get("readBy") == [a_id], s)
    s = narrow[DIAMOND]
    dp = places(s, "me_terminal")
    check("narrow: network B's terminal is out of range: its 30 diamonds are listed as B's, through A's terminal",
          s["total"] == 30 and len(dp) == 1 and dp[0]["count"] == 30 and at(TERM_A, dp[0]) and dp[0].get("through") == a_id
          and dp[0].get("network") not in (None, a_id), s)
    s = narrow[STONE]
    check("narrow: the super chest is in range: 300 there, 10 in the network", s["total"] == 310 and [p["count"] for p in places(s, "me_terminal")] == [10], s)

    covered = stock(near, 2, areas=[box(near, 2), box(DRAWER, 0)])
    report["stock_narrow_areas"] = covered
    s = covered[REDSTONE]
    check("narrow with the drawer in areas: the network no longer counts the redstone (another answer counts it at the drawer)",
          s["total"] == 0 and not places(s, "me_terminal"), s)
    s = covered[GOLD]
    check("narrow with areas that leave both ender chests out: the gold is still listed at the ender chest A reads",
          s["total"] == 40 and len(places(s)) == 1 and places(s)[0].get("shared") == shared_key, s)

    far = stock(ENDER_2, 4)
    report["stock_far_twin"] = far
    s = far[GOLD]
    check("the far twin, asked on its own: 40 gold, under the same shared key the network marked",
          s["total"] == 40 and len(places(s)) == 1 and at(ENDER_2, places(s)[0]) and places(s)[0].get("shared") == shared_key, s)

    # ---- a double chest, an AE block that is only a chest, a network with no terminal --------------------------------
    wide2 = stock(CABLES[2], 16, wanted=WANTED_2)
    report["stock_wide_2"] = wide2
    s = wide2[COAL]
    check("coal: 100, at the two halves of the double chest (64 and 36); not in a network",
          s["total"] == 100 and sorted(p["count"] for p in places(s)) == [36, 64] and not places(s, "me_terminal"), s)
    s = wide2[EMERALD]
    check("emeralds: 25, at the sky stone chest (an AE block that only keeps items); not in a network",
          s["total"] == 25 and len(places(s)) == 1 and at(SKY_CHEST, places(s)[0]), s)
    s = wide2[GLOWSTONE]
    check("glowstone: 15, at the chest network C's bus faces; not in B, which sees it through C's interface, nor in A",
          s["total"] == 15 and len(places(s)) == 1 and at(CHEST_C, places(s)[0]), s)
    half = stock(TERM_B, 1, wanted=WANTED_2)
    report["stock_half_chest"] = half
    s = half[COAL]
    check("a range with one half of the double chest: 64 there, the other 36 listed at the other half, read by B",
          s["total"] == 100 and not places(s, "me_terminal") and any(at(CHEST_1, p) and p["count"] == 64 for p in places(s))
          and any(at(CHEST_2, p) and p["count"] == 36 and p.get("readBy") for p in places(s)), s)
    no_c = half[GLOWSTONE]
    check("a range without C's chest: the 15 glowstone listed at that chest, read by C (which B reads through C's interface)",
          no_c["total"] == 15 and len(places(no_c)) == 1 and at(CHEST_C, places(no_c)[0])
          and len(places(no_c)[0].get("readBy") or []) == 1, no_c)

    # ---- east of x=100 ---------------------------------------------------------------------------------------------
    rc(f"tp {BOT} 120.5 {Y} 64.5")
    time.sleep(2.0)
    wide3 = stock((120, Y, 64), 24, wanted=WANTED_3)
    report["stock_wide_3"] = wide3
    s = wide3[QUARTZ]
    check("quartz: 70, 50 at the chest D's bus faces and 20 in D (in its ME chest); not again in M, whose bus reads the ME chest",
          s["total"] == 70 and any(at(QUARTZ_CHEST, p) and p["count"] == 50 for p in places(s))
          and [p["count"] for p in places(s, "me_terminal")] == [20] and at(TERM_D, places(s, "me_terminal")[0]), s)
    s = wide3[FLINT]
    check("flint: 30, at the GregTech output bus; not again in G, whose bus faces it",
          s["total"] == 30 and len(places(s)) == 1 and at(GT_BUS, places(s)[0]), s)
    g = found_at(containers(TERM_G, 2), TERM_G)
    report["terminal_g"] = g
    gf = items_of(g).get(FLINT, [])
    gbus = found_at(containers(TERM_G, 2), GT_BUS)
    report["gt_bus"] = gbus
    check("G's terminal shows the 30 flint its bus sees, none of it its own; the GT bus is listed, read by G",
          sum(i["count"] for i in gf) == 30 and sum(i.get("own", i["count"]) for i in gf) == 0
          and gbus and gbus.get("readBy") == [g.get("network")], {"terminal": g, "bus": gbus})
    alone = found_at(containers((111, Y, 58), 1), GT_BUS)
    alone_s = stock((111, Y, 58), 1, wanted=WANTED_3)[FLINT]
    report["gt_bus_alone"] = {"containers": alone, "stock": alone_s}
    check("the GT bus asked about with G's terminal out of range: still marked read by G, in both queries",
          alone and alone.get("readBy") == [g.get("network")] and len(places(alone_s)) == 1
          and places(alone_s)[0].get("readBy") == [g.get("network")], report["gt_bus_alone"])
    s = wide3[BLAZE]
    check("blaze rods: 25, in R only (P sees them through Q and Q through R)",
          s["total"] == 25 and len(places(s)) == 1 and at(TERM_R, places(s)[0]), s)
    s = wide3[PEARL]
    check("ender pearls: 16, counted once in a loop of three networks (LA reads LB, LB reads LC, LC reads LA)",
          s["total"] == 16 and [p["count"] for p in places(s, "me_terminal")] == [16], s)
    s = wide3[SLIME]
    check("slime balls: 40, at one of the orange ender chests; not in F or H",
          s["total"] == 40 and len(places(s)) == 1 and places(s)[0].get("shared"), s)

    near_m = stock((104, Y, 60), 1, wanted=WANTED_3)[QUARTZ]
    report["stock_without_d"] = near_m
    mp = places(near_m, "me_terminal")
    check("without D's terminal: 50 at the chest (read by D), and D's 20 as D's network through M's terminal",
          near_m["total"] == 70 and [p["count"] for p in mp] == [20] and at(TERM_M, mp[0]) and mp[0].get("through")
          and any(at(QUARTZ_CHEST, p) and p["count"] == 50 and p.get("readBy") == [mp[0]["network"]] for p in places(near_m)), near_m)

    only_p = stock(TERM_P, 1, wanted=WANTED_3)[BLAZE]
    only_r = stock(TERM_R, 1, wanted=WANTED_3)[BLAZE]
    report["stock_only_p"], report["stock_only_r"] = only_p, only_r
    pp, rp = places(only_p, "me_terminal"), places(only_r, "me_terminal")
    check("P alone: R's 25 blaze rods listed as R's network, through P's terminal (P reads Q, Q reads R)",
          [p["count"] for p in pp] == [25] and at(TERM_P, pp[0]) and pp[0].get("through") and len(rp) == 1
          and pp[0].get("network") == rp[0]["network"], {"p": only_p, "r": only_r})

    both = stock((137, Y, 66), 1, wanted=WANTED_3)[SLIME]
    report["stock_f_and_h"] = both
    check("F and H without their ender chests: the 40 slime balls listed once, at an orange ender chest, read by both",
          both["total"] == 40 and len(places(both)) == 1 and places(both)[0].get("shared")
          and len(places(both)[0].get("readBy") or []) == 2, both)

    # ---- two networks that read each other -----------------------------------------------------------------------------
    s = wide3[BRICK]
    check("bricks: 12, counted once, in MA (MB reads them through MA's interface)",
          s["total"] == 12 and len(places(s)) == 1 and at(TERM_MA, places(s)[0]), s)
    s = wide3[CLAY]
    check("clay balls: 7, counted once, in MB (MA reads them through MB's interface)",
          s["total"] == 7 and len(places(s)) == 1 and at(TERM_MB, places(s)[0]), s)
    mutual = containers((107, Y, 66), 3)
    report["containers_mutual"] = mutual
    seen = {}
    for name, p in (("ma", TERM_MA), ("mb", TERM_MB)):
        t = items_of(found_at(mutual, p))
        seen[name] = {k: (sum(i["count"] for i in t.get(k, [])), sum(i.get("own", i["count"]) for i in t.get(k, []))) for k in (BRICK, CLAY)}
    report["terminals_mutual"] = seen
    check("both terminals list both items; each has only its own as own",
          seen == {"ma": {BRICK: (12, 12), CLAY: (7, 0)}, "mb": {BRICK: (12, 0), CLAY: (7, 7)}}, seen)
    only_ma = stock(TERM_MA, 1, wanted=WANTED_3)
    report["stock_only_ma"] = only_ma
    mp = places(only_ma[CLAY], "me_terminal")
    bp = places(only_ma[BRICK], "me_terminal")
    check("MA alone: its 12 bricks as its own, and MB's 7 clay balls as MB's network through MA's terminal",
          only_ma[BRICK]["total"] == 12 and only_ma[CLAY]["total"] == 7 and len(mp) == 1 and at(TERM_MA, mp[0])
          and mp[0].get("through") and len(bp) == 1 and not bp[0].get("through") and mp[0]["network"] != bp[0]["network"], only_ma)

    # ---- buses that read nothing -----------------------------------------------------------------------------------
    w = found_at(containers(TERM_W, 0), TERM_W)
    only_w = stock(TERM_W, 0, wanted=WANTED_4)[BLAZE]
    report["insert_only"] = {"terminal": w, "stock": only_w}
    check("W, whose only bus is insert-only and faces R's interface: its terminal is lit and lists nothing, and no blaze rods are counted through it",
          w and w.get("online") is True and not items_of(w).get(BLAZE) and only_w["total"] == 0 and not places(only_w), report["insert_only"])
    fb_all = containers(TERM_FB, 2)
    fb, fb_bus = found_at(fb_all, TERM_FB), found_at(fb_all, FB_BUS)
    sugar = stock(FB_BUS, 0, wanted=WANTED_4)[SUGAR]
    report["fluid_bus"] = {"terminal": fb, "gt_bus": fb_bus, "stock": sugar}
    check("the GregTech bus faced only by FB's fluid storage bus: 20 sugar there, read by no network, in both queries",
          fb and fb.get("online") is True and fb_bus and not fb_bus.get("readBy") and sugar["total"] == 20
          and len(places(sugar)) == 1 and at(FB_BUS, places(sugar)[0]) and not places(sugar)[0].get("readBy"), report["fluid_bus"])

    # ---- an interface without a channel ----------------------------------------------------------------------------
    x = found_at(containers(TERM_X, 0), TERM_X)
    z = found_at(containers(TERM_Z, 0), TERM_Z)
    only_z = stock(TERM_Z, 0, wanted=WANTED_4)[BONE]
    report["no_channel"] = {"x": x, "z": z, "stock_z": only_z}
    check("X's terminal lists its 9 bones (X works)", sum(i["count"] for i in items_of(x).get(BONE, [])) == 9, x)
    check("Z's terminal, whose bus faces X's interface that has no channel, lists no bones; none counted through Z",
          z and z.get("online") is True and not items_of(z).get(BONE) and only_z["total"] == 0 and not places(only_z), report["no_channel"])
    z2 = found_at(containers(TERM_Z2, 0), TERM_Z2)
    only_z2 = stock(TERM_Z2, 0, wanted=WANTED_4)[BONE]
    report["no_channel_part"] = {"z2": z2, "stock_z2": only_z2}
    check("Z2's terminal, whose bus faces an interface part of X without a channel (on a cable that has power), lists no bones; none counted through Z2",
          z2 and z2.get("online") is True and not items_of(z2).get(BONE) and only_z2["total"] == 0 and not places(only_z2), report["no_channel_part"])

    # ---- ender chests in the Nether, reached through a quantum bridge ------------------------------------------------
    x2 = found_at(containers(TERM_X2, 0), TERM_X2)
    x2_id = (x2 or {}).get("network")
    near = stock(TERM_X2, 2, wanted=WANTED_4)[FEATHER]
    far = stock(TERM_X2, 1, wanted=WANTED_4)[FEATHER]
    alone = stock(ENDER_Q, 0, wanted=WANTED_4)[FEATHER]
    report["quantum_bridge"] = {"terminal": x2, "near": near, "far": far, "alone": alone}
    # AE2 itself shows 80: each of the two buses reports the same 40.
    check("X2's terminal shows the feathers its two buses see in the Nether (the bridge is up: AE2 shows 80), none of them its own",
          sum(i["count"] for i in items_of(x2).get(FEATHER, [])) == 80 and sum(i.get("own", i["count"]) for i in items_of(x2).get(FEATHER, [])) == 0, x2)
    check("X2 and the overworld twin in range: 40 feathers, once, at the ender chest, read by X2; not again for the two Nether twins",
          near["total"] == 40 and len(places(near)) == 1 and places(near)[0].get("shared") and places(near)[0].get("readBy") == [x2_id], near)
    check("X2 with the overworld twin out of range: the 40 feathers once, at the Nether twins' shared inventory, read by X2",
          far["total"] == 40 and len(places(far)) == 1 and places(far)[0].get("shared") and places(far)[0].get("dim") == -1
          and places(far)[0].get("readBy") == [x2_id] and places(far)[0]["count"] == 40, far)
    check("the overworld twin asked about alone has the same shared key, so the brain merges the two answers into one place",
          alone["total"] == 40 and len(places(alone)) == 1 and len(places(far)) == 1
          and places(alone)[0].get("shared") == places(far)[0].get("shared"), {"alone": alone, "far": far})
    string = stock(TERM_X2, 1, wanted=WANTED_4)[STRING]
    report["quantum_bridge_chest"] = string
    sp = places(string)
    check("an ordinary chest X2 reads in the Nether: its 15 string as that chest, in dimension -1, read by X2; not in X2's own storage",
          string["total"] == 15 and len(sp) == 1 and (sp[0]["x"], sp[0]["y"], sp[0]["z"]) == (4, 100, -1) and sp[0].get("dim") == -1
          and sp[0].get("readBy") == [x2_id] and sp[0].get("kind") != "me_terminal", string)

    # ---- an interface set to keep something: a bus on it sees its buffer, not its network ------------------------
    wanted_k = [{"id": WHEAT, "meta": 0}, {"id": LAPIS, "meta": 4}]
    v = found_at(containers(TERM_V, 0), TERM_V)
    near_v = stock(TERM_V, 1, wanted=wanted_k)
    report["configured_interface"] = {"v": v, "stock": near_v}
    vi = items_of(v)
    check("V's terminal, whose bus faces K's interface set to keep 16 lapis: AE2 shows the 16 lapis, not K's wheat",
          sum(i["count"] for i in vi.get(LAPIS, [])) == 16 and not vi.get(WHEAT), v)
    lp = places(near_v[LAPIS])
    check("near V: no wheat counted through V; the 16 lapis once, at K's interface, read by V",
          near_v[WHEAT]["total"] == 0 and near_v[LAPIS]["total"] == 16 and len(lp) == 1 and at(IFACE_K, lp[0])
          and lp[0].get("readBy") == [(v or {}).get("network")], near_v)
finally:
    report["failures"] = failures
    with open(a.out, "w", encoding="utf-8") as fh:
        json.dump(report, fh, ensure_ascii=False, indent=1)
    print(f"{len(report['steps']) - len(failures)} of {len(report['steps'])} checks passed; report in {a.out}", flush=True)

sys.exit(1 if failures else 0)
