package alu.aiplayer.world;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.PriorityQueue;
import java.util.Set;

import net.minecraft.block.Block;
import net.minecraft.block.material.Material;
import net.minecraft.entity.Entity;
import net.minecraft.inventory.IInventory;
import net.minecraft.item.Item;
import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.util.AxisAlignedBB;
import net.minecraft.world.World;
import net.minecraft.world.WorldServer;
import net.minecraft.world.chunk.Chunk;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import alu.aiplayer.act.DeepStorage;
import alu.aiplayer.act.Drawers;
import alu.aiplayer.act.ItemFilter;
import alu.aiplayer.act.Machines;
import alu.aiplayer.act.MeNetworks;
import alu.aiplayer.act.SharedInventories;
import alu.aiplayer.act.Stores;
import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.nav.NavWorld;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Names;

/** Read-only views of the world for the brain. None of them load or generate chunks. */
public final class WorldQueries {

    private WorldQueries() {}

    public static JsonObject block(World w, int x, int y, int z) {
        JsonObject o = J.pos(x, y, z);
        if (y < 0 || y > 255 || !w.blockExists(x, y, z)) {
            o.addProperty("loaded", false);
            return o;
        }
        Block b = w.getBlock(x, y, z);
        int meta = w.getBlockMetadata(x, y, z);
        o.addProperty("id", Names.blockId(b));
        o.addProperty("meta", meta);
        TileEntity here = w.getTileEntity(x, y, z);
        String gregTech = Machines.name(here);
        o.addProperty("name", gregTech != null ? gregTech : blockName(b, meta));
        o.addProperty("air", b.isAir(w, x, y, z));
        o.addProperty(
            "solid",
            b.getMaterial()
                .isSolid());
        o.addProperty(
            "liquid",
            b.getMaterial()
                .isLiquid());
        o.addProperty("replaceable", b.isReplaceable(w, x, y, z));
        o.addProperty("hardness", J.round(b.getBlockHardness(w, x, y, z)));
        TileEntity te = w.getTileEntity(x, y, z);
        o.addProperty("tileEntity", te != null);
        o.addProperty("inventory", te instanceof IInventory);
        if (te != null) Machines.attachments(o, te);
        if (Drawers.is(te)) {
            int front = Drawers.front(te);
            if (front >= 0 && front < SIDE_NAMES.length) {
                JsonObject orientation = new JsonObject();
                orientation.addProperty("front", SIDE_NAMES[front]);
                orientation.addProperty("source", "tile.Dir (not block metadata)");
                orientation.addProperty("placement", "the drawer faces the player placing it; looking more than 65 degrees up/down makes it face down/up");
                o.add("orientation", orientation);
            }
        }
        return o;
    }

    /**
     * Everything a block knows about itself, with nothing assumed about its kind: what it tells a scanner, if it
     * is one that does, and its own saved data. {@code path} picks a part of the saved data to see in full.
     */
    public static JsonObject blockDetail(World w, int x, int y, int z, String path) {
        JsonObject o = block(w, x, y, z);
        TileEntity te = y < 0 || y > 255 || !w.blockExists(x, y, z) ? null : w.getTileEntity(x, y, z);
        if (te == null) {
            o.addProperty("detail", "this block keeps no data of its own: its id and meta are all there is");
            return o;
        }
        o.addProperty("class", te.getClass().getName());
        JsonArray says = Machines.says(te);
        if (says.size() > 0) o.add("says", says);
        try {
            net.minecraft.nbt.NBTTagCompound tag = new net.minecraft.nbt.NBTTagCompound();
            te.writeToNBT(tag);
            net.minecraft.nbt.NBTBase part = alu.aiplayer.util.Nbt.at(tag, path);
            alu.aiplayer.util.Nbt.Limits limits = new alu.aiplayer.util.Nbt.Limits();
            if (path != null && !path.trim().isEmpty()) {
                o.addProperty("path", path.trim());
                limits.depth = 12;
                limits.list = 200;
                limits.chars = 60_000;
                if (part == null) {
                    o.addProperty("pathNotFound", true);
                    part = tag;
                    limits.depth = 2;
                }
            }
            o.add("saved", alu.aiplayer.util.Nbt.json(part, limits));
            if (limits.cut) o.addProperty("savedCut", true);
        } catch (Throwable t) {
            o.addProperty("savedError", String.valueOf(t));
        }
        return o;
    }

    public static String blockName(Block b, int meta) {
        try {
            Item item = Item.getItemFromBlock(b);
            if (item != null) return new ItemStack(item, 1, meta).getDisplayName();
            return b.getLocalizedName();
        } catch (Throwable t) {
            return Names.blockId(b);
        }
    }

    /**
     * True for blocks that count as terrain surface: liquids and anything the bot would bump into, except foliage.
     * Thin covers such as a snow layer do not count; the ground under them does.
     */
    public static boolean isSurface(World w, Block b, int x, int y, int z) {
        Material m = b.getMaterial();
        if (m == Material.air || m == Material.leaves || m == Material.plants || m == Material.vine) return false;
        return NavWorld.classify(w, x, y, z) != NavWorld.OPEN;
    }

    /** The y of the highest surface block in a column, or -1. Leaves, plants and thin snow do not count. */
    public static int surfaceY(World w, int x, int z) {
        Chunk chunk = w.getChunkFromBlockCoords(x, z);
        int top = Math.min(255, chunk.getTopFilledSegment() + 15);
        for (int y = top; y >= 0; y--) {
            Block b = chunk.getBlock(x & 15, y, z & 15);
            if (b.getMaterial() == Material.air) continue;
            if (isSurface(w, b, x, y, z)) return y;
        }
        return -1;
    }

    public static JsonObject scan(World w, int ax, int az, int bx, int bz) {
        int x1 = Math.min(ax, bx), x2 = Math.max(ax, bx), z1 = Math.min(az, bz), z2 = Math.max(az, bz);
        if ((long) x2 - x1 + 1 > 64 || (long) z2 - z1 + 1 > 64) {
            throw RpcException.tooLarge("scan area is limited to 64x64 columns");
        }
        JsonObject o = new JsonObject();
        o.addProperty("x1", x1);
        o.addProperty("z1", z1);
        o.addProperty("x2", x2);
        o.addProperty("z2", z2);
        Map<String, Integer> palette = new LinkedHashMap<>();
        JsonArray heights = new JsonArray();
        JsonArray tops = new JsonArray();
        int minY = Integer.MAX_VALUE, maxY = -1, unloaded = 0, liquid = 0, counted = 0;
        long sum = 0;
        int[] histogram = new int[256];
        for (int z = z1; z <= z2; z++) {
            JsonArray hRow = new JsonArray();
            JsonArray tRow = new JsonArray();
            for (int x = x1; x <= x2; x++) {
                if (!w.blockExists(x, 64, z)) {
                    unloaded++;
                    hRow.add(J.prim(-1));
                    tRow.add(J.prim(-1));
                    continue;
                }
                int y = surfaceY(w, x, z);
                hRow.add(J.prim(y));
                if (y < 0) {
                    tRow.add(J.prim(-1));
                    continue;
                }
                Block b = w.getBlock(x, y, z);
                if (b.getMaterial()
                    .isLiquid()) liquid++;
                String id = Names.blockId(b);
                Integer idx = palette.get(id);
                if (idx == null) {
                    idx = palette.size();
                    palette.put(id, idx);
                }
                tRow.add(J.prim(idx));
                minY = Math.min(minY, y);
                maxY = Math.max(maxY, y);
                sum += y;
                counted++;
                histogram[y]++;
            }
            heights.add(hRow);
            tops.add(tRow);
        }
        o.add("heights", heights);
        o.add("tops", tops);
        JsonArray pal = new JsonArray();
        JsonArray liquids = new JsonArray();
        for (Map.Entry<String, Integer> e : palette.entrySet()) {
            pal.add(J.prim(e.getKey()));
            Block pb = Names.block(e.getKey());
            if (pb != null && pb.getMaterial()
                .isLiquid()) liquids.add(J.prim(e.getValue()));
        }
        o.add("palette", pal);
        o.add("liquidPalette", liquids);
        JsonObject stats = new JsonObject();
        int mode = -1;
        for (int y = 0; y < 256; y++) if (mode < 0 || histogram[y] > histogram[mode]) mode = y;
        stats.addProperty("minY", counted == 0 ? -1 : minY);
        stats.addProperty("maxY", maxY);
        stats.addProperty("modeY", counted == 0 ? -1 : mode);
        stats.addProperty("meanY", counted == 0 ? -1 : J.round((double) sum / counted));
        stats.addProperty("columns", (x2 - x1 + 1) * (z2 - z1 + 1));
        stats.addProperty("unloaded", unloaded);
        o.add("stats", stats);
        o.addProperty("liquidColumns", liquid);
        JsonArray tes = new JsonArray();
        // Chests and machines at or near the surface matter to whoever reshapes it; things deep underground do not.
        int floor = counted == 0 ? 0 : minY - 6;
        for (TileEntity te : tileEntities(w, x1, z1, x2, z2)) {
            if (tes.size() >= 64) break;
            if (te.yCoord < floor) continue;
            JsonObject t = J.pos(te.xCoord, te.yCoord, te.zCoord);
            t.addProperty("id", Names.blockId(te.getBlockType()));
            tes.add(t);
        }
        o.add("tileEntities", tes);
        return o;
    }

    /** Tile entities in loaded chunks whose x/z fall inside the rectangle. */
    public static List<TileEntity> tileEntities(World w, int x1, int z1, int x2, int z2) {
        List<TileEntity> out = new ArrayList<>();
        for (int cx = x1 >> 4; cx <= x2 >> 4; cx++) {
            for (int cz = z1 >> 4; cz <= z2 >> 4; cz++) {
                if (!w.getChunkProvider()
                    .chunkExists(cx, cz)) continue;
                Chunk chunk = w.getChunkFromChunkCoords(cx, cz);
                for (Object v : new ArrayList<Object>(chunk.chunkTileEntityMap.values())) {
                    TileEntity te = (TileEntity) v;
                    if (te.isInvalid()) continue;
                    if (te.xCoord >= x1 && te.xCoord <= x2 && te.zCoord >= z1 && te.zCoord <= z2) out.add(te);
                }
            }
        }
        return out;
    }

    public static JsonObject find(World w, int cx, int cy, int cz, int radius, Set<Block> wanted, int limit) {
        if (radius > 48) throw RpcException.tooLarge("radius is limited to 48");
        final int fx = cx, fy = cy, fz = cz;
        // Only the nearest few are wanted; a common block can match hundreds of thousands of cells.
        PriorityQueue<int[]> nearest = new PriorityQueue<>(
            limit + 1,
            (a, b) -> Long.compare(dist2(b, fx, fy, fz), dist2(a, fx, fy, fz)));
        int total = 0;
        int yLo = Math.max(0, cy - radius), yHi = Math.min(255, cy + radius);
        for (int chX = (cx - radius) >> 4; chX <= (cx + radius) >> 4; chX++) {
            for (int chZ = (cz - radius) >> 4; chZ <= (cz + radius) >> 4; chZ++) {
                if (!w.getChunkProvider()
                    .chunkExists(chX, chZ)) continue;
                Chunk chunk = w.getChunkFromChunkCoords(chX, chZ);
                int top = Math.min(yHi, chunk.getTopFilledSegment() + 15);
                for (int y = yLo; y <= top; y++) {
                    for (int lx = 0; lx < 16; lx++) {
                        int x = (chX << 4) + lx;
                        if (x < cx - radius || x > cx + radius) continue;
                        for (int lz = 0; lz < 16; lz++) {
                            int z = (chZ << 4) + lz;
                            if (z < cz - radius || z > cz + radius) continue;
                            if (!wanted.contains(chunk.getBlock(lx, y, lz))) continue;
                            total++;
                            int[] hit = { x, y, z };
                            if (nearest.size() < limit) {
                                nearest.add(hit);
                            } else if (dist2(hit, fx, fy, fz) < dist2(nearest.peek(), fx, fy, fz)) {
                                nearest.poll();
                                nearest.add(hit);
                            }
                        }
                    }
                }
            }
        }
        List<int[]> hits = new ArrayList<>(nearest);
        Collections.sort(hits, (a, b) -> Long.compare(dist2(a, fx, fy, fz), dist2(b, fx, fy, fz)));
        JsonArray matches = new JsonArray();
        for (int[] h : hits) {
            JsonObject m = J.pos(h[0], h[1], h[2]);
            m.addProperty("id", Names.blockId(w.getBlock(h[0], h[1], h[2])));
            m.addProperty("meta", w.getBlockMetadata(h[0], h[1], h[2]));
            m.addProperty("dist", J.round(Math.sqrt(dist2(h, fx, fy, fz))));
            matches.add(m);
        }
        JsonObject o = new JsonObject();
        o.add("matches", matches);
        o.addProperty("total", total);
        return o;
    }

    private static long dist2(int[] p, int x, int y, int z) {
        long dx = p[0] - x, dy = p[1] - y, dz = p[2] - z;
        return dx * dx + dy * dy + dz * dz;
    }

    private static final int[][] SIDES = { { 0, -1, 0 }, { 0, 1, 0 }, { 0, 0, -1 }, { 0, 0, 1 }, { -1, 0, 0 }, { 1, 0, 0 } };
    private static final java.util.regex.Pattern MOVER = java.util.regex.Pattern
        .compile("(?i)pipe|conduit|duct|tube|translocator|chute|funnel|transfernode|hopper|logistic");

    /**
     * What stands against a container and moves things in or out of it by itself: hoppers, pipes and their like.
     * A player sees at a glance that a chest is plumbed in; whoever reads a list needs to be told.
     */
    public static JsonArray attached(World w, TileEntity te) {
        JsonArray out = new JsonArray();
        for (int[] d : SIDES) {
            int x = te.xCoord + d[0], y = te.yCoord + d[1], z = te.zCoord + d[2];
            if (y < 0 || y > 255 || !w.blockExists(x, y, z)) continue;
            TileEntity n = w.getTileEntity(x, y, z);
            if (n == null) continue;
            String kind = null;
            if (n instanceof net.minecraft.tileentity.TileEntityHopper) kind = "hopper";
            else if (Machines.isGregTech(n)) kind = Machines.pipeKind(n);
            else if (MOVER.matcher(
                n.getClass()
                    .getSimpleName())
                .find()) kind = "pipe";
            if (kind == null) continue;
            JsonObject o = J.pos(x, y, z);
            String name = Machines.name(n);
            o.addProperty("name", name != null ? name : blockName(n.getBlockType(), n.getBlockMetadata()));
            o.addProperty("kind", kind);
            out.add(o);
        }
        return out;
    }

    /**
     * Where the things that land in a container end up when it does not keep them: the chests standing against it
     * and the ones its hoppers lead to. An output bus pushes into whatever it faces, so its products are often to
     * be found one block further on.
     */
    public static List<TileEntity> passesTo(World w, TileEntity from) {
        List<TileEntity> out = new ArrayList<>();
        java.util.Set<Long> seen = new java.util.HashSet<>();
        java.util.ArrayDeque<int[]> queue = new java.util.ArrayDeque<>();
        queue.add(new int[] { from.xCoord, from.yCoord, from.zCoord, 0 });
        seen.add(packed(from.xCoord, from.yCoord, from.zCoord));
        while (!queue.isEmpty() && out.size() < 4) {
            int[] at = queue.poll();
            for (int[] d : SIDES) {
                int x = at[0] + d[0], y = at[1] + d[1], z = at[2] + d[2];
                if (y < 0 || y > 255 || !w.blockExists(x, y, z) || !seen.add(packed(x, y, z))) continue;
                TileEntity n = w.getTileEntity(x, y, z);
                if (!(n instanceof IInventory)) continue;
                if (n instanceof net.minecraft.tileentity.TileEntityHopper) {
                    if (at[3] < 3) queue.add(new int[] { x, y, z, at[3] + 1 });
                } else if ((!Machines.isGregTech(n) || DeepStorage.is(n)) && !Drawers.isController(n) && !Drawers.isSlave(n)) {
                    // GregTech's own blocks there are machines, buses and pipes, except its super and quantum chests.
                    out.add(n);
                }
            }
        }
        return out;
    }

    /**
     * Where a block can hand things on without anyone carrying them: every block with an inventory against one of its
     * faces (machines, buses and pipes included), then the containers its hoppers lead on to (as {@link #passesTo}).
     * Each as {x, y, z, side}: the face of {@code from} it stands against, -1 for one further on.
     */
    public static List<int[]> around(World w, TileEntity from) {
        List<int[]> out = new ArrayList<>();
        java.util.Set<Long> seen = new java.util.HashSet<>();
        seen.add(packed(from.xCoord, from.yCoord, from.zCoord));
        for (int side = 0; side < SIDES.length; side++) {
            int x = from.xCoord + SIDES[side][0], y = from.yCoord + SIDES[side][1], z = from.zCoord + SIDES[side][2];
            if (y < 0 || y > 255 || !w.blockExists(x, y, z)) continue;
            if (w.getTileEntity(x, y, z) instanceof IInventory && seen.add(packed(x, y, z))) out.add(new int[] { x, y, z, side });
        }
        for (TileEntity t : passesTo(w, from)) {
            if (seen.add(packed(t.xCoord, t.yCoord, t.zCoord))) out.add(new int[] { t.xCoord, t.yCoord, t.zCoord, -1 });
        }
        return out;
    }

    /** What a container holds, by kind ("id@meta"), each with its name and count; drawers by their real counts. */
    public static Map<String, JsonObject> holds(World w, TileEntity te) {
        Map<String, JsonObject> out = new LinkedHashMap<>();
        if (!(te instanceof IInventory)) return out;
        JsonArray items = describeContainer(w, te, Integer.MAX_VALUE).getAsJsonArray("items");
        for (com.google.gson.JsonElement e : items) out.put(alu.aiplayer.util.Kinds.key(e.getAsJsonObject()), e.getAsJsonObject());
        return out;
    }

    /**
     * Every drawer a controller manages (or the drawers of one block), slot by slot, with what each really holds.
     *
     * @param below only slots holding something, and fewer than this; 0 for all slots, empty ones included
     */
    public static JsonObject drawers(World w, int x, int y, int z, int below, int offset, int limit) {
        TileEntity te = w.blockExists(x, y, z) ? w.getTileEntity(x, y, z) : null;
        List<int[]> blocks = new ArrayList<>();
        JsonObject out = new JsonObject();
        // A controller's slave opens the same drawers as the controller it is joined to.
        TileEntity controller = Drawers.isController(te) ? te : Drawers.controllerOfSlave(te);
        if (controller != null) {
            blocks = Drawers.managed(controller);
            out.add("controller", J.pos(controller.xCoord, controller.yCoord, controller.zCoord));
        } else if (Drawers.isSlave(te)) {
            throw RpcException.notFound("the drawer controller slave at " + x + "," + y + "," + z + " is joined to no controller");
        } else if (Drawers.is(te)) {
            blocks.add(new int[] { x, y, z });
        } else {
            throw RpcException.notFound("there is no drawer or drawer controller at " + x + "," + y + "," + z);
        }
        out.addProperty("drawers", blocks.size());
        JsonArray slots = new JsonArray();
        int all = 0, used = 0, matched = 0;
        for (int[] b : blocks) {
            TileEntity d = w.getTileEntity(b[0], b[1], b[2]);
            if (!Drawers.is(d)) continue;
            for (Drawers.Slot slot : Drawers.slots(d)) {
                all++;
                boolean holds = slot.prototype != null && slot.count > 0;
                if (holds) used++;
                if (below > 0 && (!holds || slot.count >= below)) continue;
                if (matched++ < offset || slots.size() >= limit) continue;
                JsonObject o = J.pos(b[0], b[1], b[2]);
                o.addProperty("slot", slot.index);
                if (slot.prototype == null) {
                    o.addProperty("empty", true);
                } else {
                    o.addProperty("id", Names.itemId(slot.prototype.getItem()));
                    o.addProperty("meta", Names.meta(slot.prototype));
                    o.addProperty("name", Names.displayName(slot.prototype));
                    o.addProperty("count", slot.count);
                    o.addProperty("room", slot.room);
                }
                // Where a player clicks for this slot: the face the fronts are on, and a point of it.
                int front = Drawers.front(d);
                float[] hit = front < 0 ? null : Drawers.hit(d, slot.index);
                if (hit != null) {
                    o.addProperty("front", SIDE_NAMES[front]);
                    JsonObject h = new JsonObject();
                    h.addProperty("x", hit[0]);
                    h.addProperty("y", hit[1]);
                    h.addProperty("z", hit[2]);
                    o.add("hit", h);
                }
                slots.add(o);
            }
        }
        out.addProperty("slotsTotal", all);
        out.addProperty("slotsUsed", used);
        out.add("slots", slots);
        out.addProperty("total", matched);
        out.addProperty("offset", offset);
        return out;
    }

    /**
     * The blocks of a box, for drawing it: a palette and runs of palette indexes, x fastest, then z, then y.
     */
    public static JsonObject blocks(World w, int ax, int ay, int az, int bx, int by, int bz) {
        int x1 = Math.min(ax, bx), x2 = Math.max(ax, bx), z1 = Math.min(az, bz), z2 = Math.max(az, bz);
        int y1 = Math.max(0, Math.min(ay, by)), y2 = Math.min(255, Math.max(ay, by));
        if (x2 - x1 >= 64 || z2 - z1 >= 64 || y2 - y1 >= 64) throw RpcException.tooLarge("each side is limited to 64 blocks");
        Map<String, Integer> index = new HashMap<>();
        JsonArray palette = new JsonArray();
        JsonObject air = new JsonObject();
        air.addProperty("id", "minecraft:air");
        air.addProperty("meta", 0);
        palette.add(air);
        index.put("minecraft:air/0", 0);
        JsonArray runs = new JsonArray();
        int last = -1, run = 0, unloaded = 0;
        for (int y = y1; y <= y2; y++) for (int z = z1; z <= z2; z++) for (int x = x1; x <= x2; x++) {
            int i;
            if (!w.blockExists(x, y, z)) {
                unloaded++;
                Integer known = index.get("?");
                if (known == null) {
                    JsonObject o = new JsonObject();
                    o.addProperty("id", "?");
                    palette.add(o);
                    known = palette.size() - 1;
                    index.put("?", known);
                }
                i = known;
            } else {
                Block b = w.getBlock(x, y, z);
                if (b.isAir(w, x, y, z)) {
                    i = 0;
                } else {
                    int meta = w.getBlockMetadata(x, y, z);
                    String key = Names.blockId(b) + "/" + meta;
                    Integer known = index.get(key);
                    if (known == null) {
                        JsonObject o = new JsonObject();
                        o.addProperty("id", Names.blockId(b));
                        o.addProperty("meta", meta);
                        palette.add(o);
                        known = palette.size() - 1;
                        index.put(key, known);
                    }
                    i = known;
                }
            }
            if (i == last) {
                run++;
            } else {
                if (run > 0) {
                    runs.add(J.prim(last));
                    runs.add(J.prim(run));
                }
                last = i;
                run = 1;
            }
        }
        if (run > 0) {
            runs.add(J.prim(last));
            runs.add(J.prim(run));
        }
        JsonObject o = new JsonObject();
        o.addProperty("x", x1);
        o.addProperty("y", y1);
        o.addProperty("z", z1);
        o.addProperty("sx", x2 - x1 + 1);
        o.addProperty("sy", y2 - y1 + 1);
        o.addProperty("sz", z2 - z1 + 1);
        o.add("palette", palette);
        o.add("runs", runs);
        o.addProperty("unloaded", unloaded);
        return o;
    }

    private static final String[] SIDE_NAMES = { "down", "up", "north", "south", "west", "east" };

    /**
     * The containers around a point, nearest first; then the stores the ME networks listed here reach that are not
     * among them (see {@link #readNetworks}): blocks out of range that their storage buses face, and networks they
     * read through interfaces whose terminals are not here. Each store is in the list once, so a stock table made of
     * the list counts it once: a terminal's items say how many of each are in its network's own storage ("own").
     */
    public static JsonObject containers(World w, int cx, int cy, int cz, int radius, int offset, int limit,
        int kinds, List<int[]> areas) {
        if (radius > 32) throw RpcException.tooLarge("radius is limited to 32");
        Survey sv = survey(w, cx, cy, cz, radius, areas, offset > 0);
        List<Object> all = sv.all;
        Map<Long, TileEntity> controllerOf = sv.controllerOf;
        Map<Object, TileEntity> lists = sv.lists;
        Map<TileEntity, MeNetworks.View> views = sv.views;
        Map<String, Place> stores = sv.stores;
        JsonArray list = new JsonArray();
        for (int i = Math.max(0, offset); i < all.size() && list.size() < limit; i++) {
            Object o = all.get(i);
            if (o instanceof Place) {
                list.add(describeReached(w, (Place) o, kinds));
                continue;
            }
            TileEntity te = (TileEntity) o;
            if (MeNetworks.isTerminalHost(te)) {
                list.add(describeTerminal(te, kinds, lists, views, stores));
                continue;
            }
            JsonObject c = describeContainer(w, te, kinds);
            TileEntity controller = controllerOf.get(packed(te.xCoord, te.yCoord, te.zCoord));
            if (controller != null) c.add("controller", J.pos(controller.xCoord, controller.yCoord, controller.zCoord));
            JsonArray attached = attached(w, te);
            if (attached.size() > 0) c.add("attached", attached);
            // What the covers on its faces hold is not among its own slots: listed with it, face by face.
            JsonArray covers = Machines.coversJson(te, kinds);
            if (covers.size() > 0) c.add("covers", covers);
            Place p = Stores.isStore(te) ? stores.get(storeKey(te, w)) : null;
            if (p != null && !p.readBy.isEmpty()) c.add("readBy", strings(p.readBy));
            list.add(c);
        }
        JsonObject o = new JsonObject();
        o.add("containers", list);
        o.addProperty("total", all.size());
        o.addProperty("offset", Math.max(0, offset));
        return o;
    }

    /**
     * A store the listed networks reach that is not among the containers here: a block, described as any container,
     * or a network read through an interface (kind me_network), at the terminal of the network that reads it, with
     * what it keeps in its own storage.
     */
    private static JsonObject describeReached(World w, Place p, int kinds) {
        if (p.network == null) {
            World there = p.te.getWorldObj();
            JsonObject c = describeContainer(there, p.te, kinds);
            // Not near where the question was asked: listed because a bus of a network listed here reaches it.
            c.addProperty("outOfRange", true);
            if (p.elsewhere) c.addProperty("dim", there.provider.dimensionId);
            JsonArray attached = attached(there, p.te);
            if (attached.size() > 0) c.add("attached", attached);
            if (!p.readBy.isEmpty()) c.add("readBy", strings(p.readBy));
            return c;
        }
        JsonObject c = J.pos(p.te.xCoord, p.te.yCoord, p.te.zCoord);
        c.addProperty("id", Names.blockId(p.te.getBlockType()));
        c.addProperty("name", "ME network");
        c.addProperty("kind", "me_network");
        c.addProperty("side", SIDE_NAMES[p.view.side]);
        c.addProperty("network", p.network);
        if (p.through != null) c.addProperty("through", p.through);
        Map<String, JsonObject> merged = new LinkedHashMap<>();
        for (MeNetworks.Stored st : p.items()) tallyKind(merged, st.prototype, st.count);
        listMostFirst(c, merged, kinds);
        return c;
    }

    /** {@code merged} into c's items, most first, at most {@code kinds} of them; kinds and moreKinds say how many. */
    private static void listMostFirst(JsonObject c, Map<String, JsonObject> merged, int kinds) {
        List<JsonObject> sorted = new ArrayList<>(merged.values());
        Collections.sort(
            sorted,
            (a, b) -> Long.compare(
                b.get("count")
                    .getAsLong(),
                a.get("count")
                    .getAsLong()));
        JsonArray items = new JsonArray();
        for (JsonObject item : sorted) {
            if (items.size() >= kinds) break;
            items.add(item);
        }
        c.add("items", items);
        c.addProperty("kinds", merged.size());
        if (merged.size() > items.size()) c.addProperty("moreKinds", merged.size() - items.size());
    }

    /**
     * What world.containers lists, told over everything found rather than over the page asked for: the containers in
     * range, nearest first, then the stores the listed networks reach that are not among them. Reading the networks
     * is the costly part, and every page needs all of it; a later page of the same question (offset above 0) asked
     * within a second reuses that question's survey, which also keeps the pages of one listing to one moment.
     */
    private static final class Survey {

        final String key;
        final World world;
        final long made;
        final List<Object> all;
        final Map<Long, TileEntity> controllerOf;
        final Map<Object, TileEntity> lists;
        final Map<TileEntity, MeNetworks.View> views;
        final Map<String, Place> stores;

        Survey(String key, World world, long made, List<Object> all, Map<Long, TileEntity> controllerOf, Map<Object, TileEntity> lists,
            Map<TileEntity, MeNetworks.View> views, Map<String, Place> stores) {
            this.key = key;
            this.world = world;
            this.made = made;
            this.all = all;
            this.controllerOf = controllerOf;
            this.lists = lists;
            this.views = views;
            this.stores = stores;
        }
    }

    /**
     * The latest surveys, by query: a listing cut into pieces asks for the pages of several pieces in turn, and each
     * piece's later pages reuse its own survey.
     */
    private static final Map<String, Survey> recent = new LinkedHashMap<String, Survey>(16, 0.75f, true) {

        @Override
        protected boolean removeEldestEntry(Map.Entry<String, Survey> eldest) {
            return size() > 16;
        }
    };

    private static Survey survey(World w, int cx, int cy, int cz, int radius, List<int[]> areas, boolean laterPage) {
        StringBuilder k = new StringBuilder().append(w.provider.dimensionId)
            .append(':')
            .append(cx)
            .append(',')
            .append(cy)
            .append(',')
            .append(cz)
            .append('/')
            .append(radius);
        if (areas != null) for (int[] a : areas) k.append('|')
            .append(java.util.Arrays.toString(a));
        String key = k.toString();
        Survey s = recent.get(key);
        long age = s == null ? -1 : w.getTotalWorldTime() - s.made;
        if (laterPage && s != null && s.world == w && age >= 0 && age <= 20) return s;
        int[] range = cube(cx, cy, cz, radius);
        if (areas == null) areas = Collections.singletonList(range);
        List<TileEntity> found = new ArrayList<>();
        for (TileEntity te : tileEntities(w, cx - radius, cz - radius, cx + radius, cz + radius)) {
            if (Math.abs(te.yCoord - cy) > radius) continue;
            if (te instanceof IInventory || MeNetworks.isTerminalHost(te)) found.add(te);
        }
        final int fx = cx, fy = cy, fz = cz;
        Collections.sort(
            found,
            (a, b) -> Long.compare(
                dist2(new int[] { a.xCoord, a.yCoord, a.zCoord }, fx, fy, fz),
                dist2(new int[] { b.xCoord, b.yCoord, b.zCoord }, fx, fy, fz)));
        // Which controller, if any, each drawer block answers to.
        Map<Long, TileEntity> controllerOf = new HashMap<>();
        for (TileEntity te : found) {
            if (!Drawers.isController(te)) continue;
            for (int[] b : Drawers.managed(te)) controllerOf.put(packed(b[0], b[1], b[2]), te);
        }
        // Every terminal of one ME network shows the same things: the nearest one lists them, the others say which
        // one that is. Told over everything found, not over the page asked for, so that the pages add up.
        Map<Object, TileEntity> lists = new java.util.IdentityHashMap<>();
        for (TileEntity te : found) {
            MeNetworks.View v = MeNetworks.glance(te, MeNetworks.terminalSide(te, null));
            if (v != null && v.online && v.network != null && !lists.containsKey(v.network)) lists.put(v.network, te);
        }
        // The stores here, and what the listed networks reach; also told over everything found.
        Map<String, Place> stores = new LinkedHashMap<>();
        for (TileEntity te : found) if (Stores.isStore(te)) addStore(stores, te, w);
        List<Object[]> read = new ArrayList<>();
        Map<TileEntity, MeNetworks.View> views = new java.util.IdentityHashMap<>();
        for (TileEntity te : lists.values()) {
            MeNetworks.View v = MeNetworks.view(te, MeNetworks.terminalSide(te, null));
            if (v == null || !v.online) continue;
            views.put(te, v);
            read.add(new Object[] { te, v });
        }
        Set<String> listedHere = new HashSet<>(stores.keySet());
        for (MeNetworks.View v : views.values()) if (v.networkId != null) listedHere.add("me:" + v.networkId);
        readNetworks(w, range, areas, read, stores);
        List<Object> all = new ArrayList<Object>(found);
        // Radius 0 looks at one container in full: what its network reaches elsewhere is not asked for.
        if (radius > 0) for (Map.Entry<String, Place> e : stores.entrySet()) if (!listedHere.contains(e.getKey())) all.add(e.getValue());
        s = new Survey(key, w, w.getTotalWorldTime(), all, controllerOf, lists, views, stores);
        recent.put(key, s);
        return s;
    }

    private static long packed(int x, int y, int z) {
        return ((long) (x + 30000000) << 36) | ((long) (z + 30000000) << 10) | (y & 1023);
    }

    /**
     * The GregTech machines around a point, nearest first: what each is, which recipes it runs, whether it is busy
     * and whether it has power.
     *
     * @param like only machines whose name or recipe list contains this; null for all
     */
    public static JsonObject machines(World w, int cx, int cy, int cz, int radius, String like, int limit) {
        if (radius > 64) throw RpcException.tooLarge("radius is limited to 64");
        String want = like == null || like.trim()
            .isEmpty() ? null
                : like.trim()
                    .toLowerCase(java.util.Locale.ROOT);
        List<Object[]> found = new ArrayList<>();
        for (TileEntity te : tileEntities(w, cx - radius, cz - radius, cx + radius, cz + radius)) {
            if (Math.abs(te.yCoord - cy) > radius || !Machines.isRunnable(te)) continue;
            JsonObject m = Machines.describe(te);
            if (m == null) continue;
            if (want != null) {
                String text = (J.str(m, "name", "") + " " + J.str(m, "recipes", "")).toLowerCase(java.util.Locale.ROOT);
                if (!text.contains(want)) continue;
            }
            long dx = te.xCoord - cx, dy = te.yCoord - cy, dz = te.zCoord - cz;
            found.add(new Object[] { dx * dx + dy * dy + dz * dz, m });
        }
        Collections.sort(found, (a, b) -> Long.compare((Long) a[0], (Long) b[0]));
        JsonArray list = new JsonArray();
        for (Object[] f : found) {
            if (list.size() >= limit) break;
            JsonObject m = (JsonObject) f[1];
            m.addProperty("dist", J.round(Math.sqrt((Long) f[0])));
            list.add(m);
        }
        JsonObject out = new JsonObject();
        out.add("machines", list);
        out.addProperty("total", found.size());
        return out;
    }

    /** One thing to look for in storage: an item (with or without a particular meta) or an ore-dictionary name. */
    private static final class Sought {

        final ItemFilter filter;
        final String ore;
        final List<ItemStack> alternatives;

        Sought(JsonObject o) {
            ore = J.str(o, "ore", null);
            if (ore != null) {
                filter = null;
                alternatives = net.minecraftforge.oredict.OreDictionary.getOres(ore);
            } else {
                filter = ItemFilter.parse(o);
                alternatives = null;
            }
        }

        boolean matches(ItemStack s) {
            if (filter != null) return filter.matches(s);
            for (ItemStack alt : alternatives) {
                if (net.minecraftforge.oredict.OreDictionary.itemMatches(alt, s, false)) return true;
            }
            return false;
        }

        /** Whether the answer should say which exact items were found, because the question left that open. */
        boolean open() {
            return filter == null || filter.meta < 0;
        }
    }

    /**
     * Where the listed items are kept: every store in loaded chunks within the radius, and every store the ME
     * networks there reach (see {@link #readNetworks}), each once. For each item: the total, and the places holding
     * the most. A place another answer may report as well (a network, a shared inventory, a store a network reaches)
     * is always listed, so that answers put together count it once.
     */
    public static JsonObject stock(World w, int cx, int cy, int cz, int radius, JsonArray wantedJson,
        List<int[]> areas) {
        if (radius > 64) throw RpcException.tooLarge("radius is limited to 64");
        int[] range = cube(cx, cy, cz, radius);
        if (areas == null) areas = Collections.singletonList(range);
        List<Sought> wanted = new ArrayList<>();
        for (JsonElement e : wantedJson) wanted.add(new Sought(e.getAsJsonObject()));
        Map<String, Place> stores = new LinkedHashMap<>();
        // An ME network is read once, at the terminal of it nearest to the centre.
        Map<Object, Object[]> terminals = new java.util.IdentityHashMap<>();
        for (TileEntity te : tileEntities(w, cx - radius, cz - radius, cx + radius, cz + radius)) {
            if (Math.abs(te.yCoord - cy) > radius) continue;
            int side = MeNetworks.terminalSide(te, null);
            if (side >= 0) {
                MeNetworks.View v = MeNetworks.glance(te, side);
                if (v == null || !v.online || v.network == null) continue;
                long d = dist2(new int[] { te.xCoord, te.yCoord, te.zCoord }, cx, cy, cz);
                Object[] best = terminals.get(v.network);
                if (best == null || d < (Long) best[1]) terminals.put(v.network, new Object[] { te, d, side });
                continue;
            }
            if (!Stores.isStore(te)) continue;
            // Ender chests of the same colours open one inventory: one store, at the first of them.
            addStore(stores, te, w);
            // What the covers on its faces hold: a store each, reached from that face.
            for (Machines.Cover cover : Machines.covers(te)) {
                if (cover.holds != null) stores.put(te.xCoord + "," + te.yCoord + "," + te.zCoord + "," + cover.side, Place.cover(te, cover));
            }
        }
        List<Object[]> read = new ArrayList<>();
        for (Object[] terminal : terminals.values()) {
            TileEntity te = (TileEntity) terminal[0];
            MeNetworks.View v = MeNetworks.stores(te, (Integer) terminal[2]);
            if (v != null && v.online) read.add(new Object[] { te, v });
        }
        readNetworks(w, range, areas, read, stores);
        JsonArray items = new JsonArray();
        for (Sought want : wanted) {
            JsonObject o;
            if (want.ore != null) {
                o = new JsonObject();
                o.addProperty("ore", want.ore);
            } else {
                o = want.filter.toJson();
                o.remove("count");
            }
            long total = 0;
            List<Object[]> at = new ArrayList<>();
            for (Place p : stores.values()) {
                long count = 0;
                Map<String, JsonObject> kinds = new LinkedHashMap<>();
                for (MeNetworks.Stored st : p.items()) {
                    if (!want.matches(st.prototype)) continue;
                    count += st.count;
                    tallyKind(kinds, st.prototype, st.count);
                }
                if (count <= 0) continue;
                total += count;
                at.add(new Object[] { p, count, kinds });
            }
            o.addProperty("total", total);
            Collections.sort(at, (a, b) -> Long.compare((Long) b[1], (Long) a[1]));
            JsonArray where = new JsonArray();
            int plain = 0;
            for (Object[] pl : at) {
                Place p = (Place) pl[0];
                if (!p.joined() && plain++ >= 6) continue;
                JsonObject c = p.json();
                c.addProperty("count", (Long) pl[1]);
                if (want.open()) {
                    // Which exact items these are, so they can be asked for by id and meta.
                    JsonArray exact = new JsonArray();
                    @SuppressWarnings("unchecked")
                    Map<String, JsonObject> found = (Map<String, JsonObject>) pl[2];
                    for (JsonObject k : found.values()) if (exact.size() < 4) exact.add(k);
                    c.add("items", exact);
                }
                where.add(c);
            }
            o.add("places", where);
            if (at.size() > where.size()) o.addProperty("morePlaces", at.size() - where.size());
            items.add(o);
        }
        JsonObject out = new JsonObject();
        out.add("items", items);
        out.addProperty("containersLookedInto", stores.size());
        return out;
    }

    /** The box of a query's own range: every direction radius blocks from the centre. */
    private static int[] cube(int cx, int cy, int cz, int radius) {
        return new int[] { cx - radius, cy - radius, cz - radius, cx + radius, cy + radius, cz + radius };
    }

    private static boolean inAreas(List<int[]> areas, int x, int y, int z) {
        for (int[] a : areas) {
            if (x >= a[0] && y >= a[1] && z >= a[2] && x <= a[3] && y <= a[4] && z <= a[5]) return true;
        }
        return false;
    }

    /**
     * One store, as an answer reports it: a block's own slots, a cover on one face of a block, a shared inventory
     * (at the block it was found through), or one ME network's own storage (at the terminal it is reached through).
     * Two answers that report the same store name it the same way (stockPlaceKey in the brain).
     */
    private static final class Place {

        /** The block; for a network, the terminal it is reached through. */
        final TileEntity te;
        /** What it keeps; a block's is read when first asked for (world.containers describes blocks anew). */
        private List<MeNetworks.Stored> items;
        /** A network's: the terminal's view, the network's name, and the network that reads it (null: itself). */
        final MeNetworks.View view;
        final String network, through;
        final Machines.Cover cover;
        /** The networks whose storage buses face this block. */
        final Set<String> readBy = new java.util.LinkedHashSet<>();
        /** In another world than the one asked about (a shared inventory reached across worlds). */
        boolean elsewhere;

        private Place(TileEntity te, List<MeNetworks.Stored> items, MeNetworks.View view, String network, String through,
            Machines.Cover cover) {
            this.te = te;
            this.items = items;
            this.view = view;
            this.network = network;
            this.through = through;
            this.cover = cover;
        }

        static Place block(TileEntity te) {
            Place p = new Place(te, null, null, null, null, null);
            // Told from the block's neighbours, so that every answer reporting it says it: a machine an ME bus
            // reads is stock, whichever answer read that bus's network.
            p.readBy.addAll(MeNetworks.busesFacing(te));
            // A bus on either half of a double chest reads both.
            TileEntity half = te instanceof net.minecraft.tileentity.TileEntityChest ? Stores.otherHalf(te) : null;
            if (half != null) p.readBy.addAll(MeNetworks.busesFacing(half));
            return p;
        }

        static Place cover(TileEntity te, Machines.Cover cover) {
            List<MeNetworks.Stored> held = new ArrayList<>();
            for (ItemStack st : cover.holds) if (st != null && st.stackSize > 0) held.add(new MeNetworks.Stored(st, st.stackSize));
            return new Place(te, held, null, null, null, cover);
        }

        static Place network(TileEntity terminal, MeNetworks.View v, String network, List<MeNetworks.Stored> own) {
            return new Place(terminal, new ArrayList<>(own), v, network, network.equals(v.networkId) ? null : v.networkId, null);
        }

        List<MeNetworks.Stored> items() {
            if (items == null) items = Stores.contents(te);
            return items;
        }

        String shared() {
            return network == null && cover == null ? SharedInventories.key(te) : null;
        }

        /** Whether another answer may report it too, so that it has to be listed for them to be put together. */
        boolean joined() {
            return network != null || !readBy.isEmpty() || shared() != null;
        }

        /** Where it is and what it is, as world.stock gives a place (without the count). */
        JsonObject json() {
            JsonObject c = J.pos(te.xCoord, te.yCoord, te.zCoord);
            if (network != null) {
                // In the ME network: taken through that terminal, by its position.
                c.addProperty("container", view.name);
                c.addProperty("kind", "me_terminal");
                c.addProperty("side", SIDE_NAMES[view.side]);
                c.addProperty("network", network);
                if (through != null) c.addProperty("through", through);
                if (through == null && view.moreNetworks) c.addProperty("moreNetworks", true);
                return c;
            }
            String machine = Machines.name(te);
            c.addProperty("container", machine != null ? machine : blockName(te.getBlockType(), te.getBlockMetadata()));
            if (cover != null) {
                // Inside a cover on one face of that block: sneak and right-click the face to open it.
                c.addProperty("kind", "cover");
                c.addProperty("cover", Names.displayName(cover.item));
                c.addProperty("side", Machines.SIDES[cover.side]);
                return c;
            }
            if (Drawers.is(te)) c.addProperty("kind", "drawers");
            else if (DeepStorage.is(te)) c.addProperty("kind", "deep_storage");
            String shared = shared();
            if (shared != null) c.addProperty("shared", shared);
            if (!readBy.isEmpty()) c.add("readBy", strings(readBy));
            if (elsewhere) c.addProperty("dim", te.getWorldObj().provider.dimensionId);
            return c;
        }
    }

    /**
     * The name a store's block goes by in every answer about world w: a shared inventory's key, else its position,
     * after its world's id when that is not w (stockPlaceKey in the brain).
     */
    private static String storeKey(TileEntity te, World w) {
        String shared = SharedInventories.key(te);
        if (shared != null) return "shared:" + shared;
        String at = te.xCoord + "," + te.yCoord + "," + te.zCoord + ",";
        return te.getWorldObj() == w ? at : te.getWorldObj().provider.dimensionId + "@" + at;
    }

    /**
     * A store found in range, under its key; a twin of a shared inventory already there adds the buses facing it, so
     * that readBy does not depend on which twin was found first.
     */
    private static void addStore(Map<String, Place> stores, TileEntity te, World w) {
        String key = storeKey(te, w);
        Place had = stores.get(key);
        if (had == null) stores.put(key, Place.block(te));
        else had.readBy.addAll(MeNetworks.busesFacing(te));
    }

    private static JsonArray strings(Iterable<String> all) {
        JsonArray a = new JsonArray();
        for (String s : all) a.add(new com.google.gson.JsonPrimitive(s));
        return a;
    }

    /**
     * Adds what the networks read here ({@code read}: terminal, view) reach to {@code stores}: each network's own
     * storage, at its own terminal when one is read here, else at the terminal of a network that reads it through
     * an interface; and the stores their storage buses face, each marked with the networks that read it. A store a
     * bus faces is left out when it lies in {@code areas} but outside this query's {@code range}: the answer whose
     * range holds it reports it. Networks that read each other, in a loop or both ways, are each read once.
     */
    private static void readNetworks(World w, int[] range, List<int[]> areas, List<Object[]> read, Map<String, Place> stores) {
        for (Object[] r : read) {
            MeNetworks.View v = (MeNetworks.View) r[1];
            if (v.networkId == null) continue;
            // Without the list of where it keeps things, its list as it stands is all there is to go by.
            stores.put("me:" + v.networkId, Place.network((TileEntity) r[0], v, v.networkId, v.self != null ? v.self.own : v.stored));
        }
        List<int[]> range1 = Collections.singletonList(range);
        Set<String> walked = new HashSet<>();
        for (Object[] r : read) {
            TileEntity terminal = (TileEntity) r[0];
            MeNetworks.View v = (MeNetworks.View) r[1];
            if (v.self == null) continue;
            List<MeNetworks.Net> nets = new ArrayList<>();
            nets.add(v.self);
            nets.addAll(v.reached.values());
            for (MeNetworks.Net net : nets) {
                if (net.id == null || !walked.add(net.id)) continue;
                stores.computeIfAbsent("me:" + net.id, k -> Place.network(terminal, v, net.id, net.own));
                for (TileEntity t : net.reaches) {
                    // In another world (reached through a quantum bridge): a store of its own, marked with that world,
                    // under a key naming the world; a shared inventory (an ender chest) under its key, as any answer
                    // that has a twin in this world names it.
                    boolean elsewhere = t.getWorldObj() != w;
                    String key = storeKey(t, w);
                    Place p = stores.get(key);
                    if (p == null) {
                        if (!elsewhere && !inAreas(range1, t.xCoord, t.yCoord, t.zCoord) && inAreas(areas, t.xCoord, t.yCoord, t.zCoord)) continue;
                        stores.put(key, p = Place.block(t));
                        p.elsewhere = elsewhere;
                    }
                    p.readBy.add(net.id);
                }
            }
        }
    }

    private static void tallyKind(Map<String, JsonObject> into, ItemStack s, long count) {
        String key = Names.itemId(s.getItem()) + "@" + Names.meta(s);
        JsonObject k = into.get(key);
        long had = 0;
        if (k == null) {
            k = Names.describe(s);
            k.remove("durability");
            into.put(key, k);
        } else {
            had = k.get("count")
                .getAsLong();
        }
        k.addProperty("count", had + count);
    }

    /**
     * A processing machine's or bus's own layout: how many slots take inputs and how many hold products, and how
     * many of each are in use. Its inventory as a whole also counts slots a player never puts anything in (the
     * programmed-circuit setting, display slots), so its size says little.
     */
    private static void machineSlots(JsonObject c, IInventory inv, TileEntity te) {
        int[] in = Machines.inputSlots(te), out = Machines.outputSlots(te);
        if (in == null && out == null) return;
        JsonObject m = new JsonObject();
        try {
            if (in != null && out != null && in[0] == out[0] && in[1] == out[1]) {
                // A bus: one set of slots, which way they go is the bus's kind.
                m.addProperty("slots", in[1]);
                m.addProperty("slotsUsed", usedIn(inv, in));
            } else {
                if (in != null) {
                    m.addProperty("inputs", in[1]);
                    m.addProperty("inputsUsed", usedIn(inv, in));
                }
                if (out != null) {
                    m.addProperty("outputs", out[1]);
                    m.addProperty("outputsUsed", usedIn(inv, out));
                }
            }
            int circuit = Machines.circuit(te);
            if (circuit >= 0) m.addProperty("circuit", circuit);
        } catch (Throwable t) {
            return;
        }
        c.add("machineSlots", m);
    }

    private static int usedIn(IInventory inv, int[] range) {
        int used = 0;
        for (int i = 0; i < range[1] && range[0] + i < inv.getSizeInventory(); i++) {
            ItemStack s = inv.getStackInSlot(range[0] + i);
            if (s != null && s.stackSize > 0) used++;
        }
        return used;
    }

    /**
     * A terminal of an ME network (Applied Energistics), given as a container: what its network lists, merged per
     * item with real counts, the way a drawer's are. {@code lists} says, for each network, which terminal of it
     * carries the list; the others name that one in sameNetworkAs and list nothing, so nothing is counted twice. Of
     * each item, "own" says how many are in the network's own storage when that is not all of them: the rest is in
     * stores its buses face or networks it reads, listed as containers of their own.
     */
    private static JsonObject describeTerminal(TileEntity te, int kinds, Map<Object, TileEntity> lists,
        Map<TileEntity, MeNetworks.View> views, Map<String, Place> stores) {
        JsonObject c = J.pos(te.xCoord, te.yCoord, te.zCoord);
        c.addProperty("id", Names.blockId(te.getBlockType()));
        int side = MeNetworks.terminalSide(te, null);
        MeNetworks.View glance = MeNetworks.glance(te, side);
        c.addProperty("name", glance == null ? "ME Terminal" : glance.name);
        c.addProperty("kind", "me_terminal");
        c.addProperty("side", SIDE_NAMES[side]);
        if (glance == null || !glance.online) {
            // Dark: no power or no channel. A player sees nothing in it either.
            c.add("items", new JsonArray());
            c.addProperty("online", false);
            return c;
        }
        c.addProperty("online", true);
        if (glance.networkId != null) c.addProperty("network", glance.networkId);
        TileEntity first = lists.get(glance.network);
        if (first != null && first != te) {
            c.add("items", new JsonArray());
            c.add("sameNetworkAs", J.pos(first.xCoord, first.yCoord, first.zCoord));
            return c;
        }
        MeNetworks.View v = views.get(te);
        if (v == null) {
            c.add("items", new JsonArray());
            c.addProperty("unreadable", true);
            return c;
        }
        Map<String, JsonObject> merged = new LinkedHashMap<>();
        for (MeNetworks.Stored st : v.stored) tallyKind(merged, st.prototype, st.count);
        Place home = v.networkId == null ? null : stores.get("me:" + v.networkId);
        if (home != null) {
            Map<String, Long> own = new HashMap<>();
            for (MeNetworks.Stored st : home.items()) own.merge(Names.itemId(st.prototype.getItem()) + "@" + Names.meta(st.prototype), st.count, Long::sum);
            for (Map.Entry<String, JsonObject> e : merged.entrySet()) {
                long count = e.getValue()
                    .get("count")
                    .getAsLong();
                long mine = Math.min(count, own.getOrDefault(e.getKey(), 0L));
                if (mine < count) e.getValue()
                    .addProperty("own", mine);
            }
        }
        listMostFirst(c, merged, kinds);
        if (v.moreNetworks) c.addProperty("moreNetworks", true);
        return c;
    }

    /** {@code kinds}: how many different items are listed at most; what is left out is counted in moreKinds. */
    public static JsonObject describeContainer(World w, TileEntity te, int kinds) {
        IInventory inv = (IInventory) te;
        JsonObject c = J.pos(te.xCoord, te.yCoord, te.zCoord);
        Block b = te.getBlockType();
        c.addProperty("id", Names.blockId(b));
        String machine = Machines.name(te);
        c.addProperty("name", machine != null ? machine : blockName(b, te.getBlockMetadata()));
        if (machine != null) c.addProperty("kind", "machine");
        String shared = SharedInventories.key(te);
        if (shared != null) c.addProperty("shared", shared);
        int size = 0, used = 0;
        Map<String, JsonObject> merged = new LinkedHashMap<>();
        if (Drawers.isSlave(te)) {
            // It opens the drawers of the controller it is joined to, as the controller does: nothing of its own.
            c.addProperty("kind", "drawer_controller");
            TileEntity controller = Drawers.controllerOfSlave(te);
            if (controller != null) c.add("slaveOf", J.pos(controller.xCoord, controller.yCoord, controller.zCoord));
        } else if (Drawers.isController(te)) {
            // It shows every drawer it manages as if it were one chest, a stack per slot. The drawers are listed
            // in their own right with their real counts (world.drawers gives them all at once), so nothing here.
            c.addProperty("kind", "drawer_controller");
            List<int[]> managed = Drawers.managed(te);
            c.addProperty("drawers", managed.size());
            for (int[] at : managed) {
                for (Drawers.Slot d : Drawers.slots(w.getTileEntity(at[0], at[1], at[2]))) {
                    size++;
                    if (d.prototype != null && d.count > 0) used++;
                }
            }
        } else if (Drawers.is(te)) {
            // A drawer's hopper-facing slots show one stack; what it really holds is asked of the drawer itself.
            c.addProperty("kind", "drawers");
            for (Drawers.Slot d : Drawers.slots(te)) {
                size++;
                if (d.prototype == null || d.count <= 0) continue;
                used++;
                String key = Names.itemId(d.prototype.getItem()) + "@" + Names.meta(d.prototype);
                JsonObject item = merged.get(key);
                long already = item == null ? 0
                    : item.get("count")
                        .getAsLong();
                if (item == null) {
                    item = Names.describe(d.prototype);
                    item.remove("durability");
                    merged.put(key, item);
                }
                item.addProperty("count", already + d.count);
            }
        } else if (DeepStorage.is(te)) {
            // A barrel: one kind of item in bulk, its slots showing only the stack in the output slot.
            c.addProperty("kind", "deep_storage");
            size = 1;
            int capacity = DeepStorage.capacity(te);
            if (capacity >= 0) c.addProperty("capacity", capacity);
            for (DeepStorage.Held h : DeepStorage.contents(te)) {
                used = 1;
                // Kinds told apart only by their tags are one line here, as in any chest.
                String key = Names.itemId(h.item.getItem()) + "@" + Names.meta(h.item);
                JsonObject item = merged.get(key);
                long already = item == null ? 0
                    : item.get("count")
                        .getAsLong();
                if (item == null) {
                    item = Names.describe(h.item);
                    item.remove("durability");
                    merged.put(key, item);
                }
                item.addProperty("count", already + h.count);
            }
        } else try {
            size = inv.getSizeInventory();
            for (int i = 0; i < size; i++) {
                ItemStack s = inv.getStackInSlot(i);
                if (s == null || s.stackSize <= 0) continue;
                used++;
                String key = Names.itemId(s.getItem()) + "@" + Names.meta(s);
                JsonObject item = merged.get(key);
                if (item == null) {
                    item = Names.describe(s);
                    item.remove("durability");
                    merged.put(key, item);
                } else {
                    item.addProperty(
                        "count",
                        item.get("count")
                            .getAsLong() + s.stackSize);
                }
            }
        } catch (Throwable t) {
            c.addProperty("unreadable", true);
        }
        c.addProperty("slots", size);
        c.addProperty("usedSlots", used);
        machineSlots(c, inv, te);
        JsonArray items = new JsonArray();
        for (JsonObject item : merged.values()) {
            if (items.size() >= kinds) break;
            items.add(item);
        }
        c.add("items", items);
        if (merged.size() > items.size()) c.addProperty("moreKinds", merged.size() - items.size());
        return c;
    }

    public static JsonObject entities(WorldServer w, double cx, double cy, double cz, int radius, int offset, int limit) {
        if (offset < 0 || limit < 1 || limit > 100) throw RpcException.badRequest("offset >= 0 and limit 1..100 required");
        if (radius > 64) throw RpcException.tooLarge("radius is limited to 64");
        AxisAlignedBB box = AxisAlignedBB
            .getBoundingBox(cx - radius, cy - radius, cz - radius, cx + radius, cy + radius, cz + radius);
        List<Entity> found = new ArrayList<>();
        Set<Integer> loadedOnly = new HashSet<>();
        for (Object e : w.getEntitiesWithinAABB(Entity.class, box)) {
            Entity en = (Entity) e;
            if (en.isDead || !loadedOnly.add(en.getEntityId())) continue;
            // The search box is a cube; keep what is inside the sphere.
            if (en.getDistanceSq(cx, cy, cz) > (double) radius * radius) continue;
            found.add(en);
        }
        final double fx = cx, fy = cy, fz = cz;
        Collections.sort(found, (a, b) -> {
            int d = Double.compare(a.getDistanceSq(fx, fy, fz), b.getDistanceSq(fx, fy, fz));
            return d == 0 ? a.getUniqueID().compareTo(b.getUniqueID()) : d;
        });
        JsonArray list = new JsonArray();
        for (int i = offset; i < found.size() && list.size() < limit; i++) {
            Entity en = found.get(i);
            JsonObject entry = EntityView.describe(en);
            entry.addProperty("dist", J.round(Math.sqrt(en.getDistanceSq(cx, cy, cz))));
            list.add(entry);
        }
        JsonObject o = new JsonObject();
        o.add("entities", list);
        o.addProperty("total", found.size());
        o.addProperty("offset", offset);
        o.addProperty("more", Math.max(0, found.size() - offset - list.size()));
        return o;
    }
}
