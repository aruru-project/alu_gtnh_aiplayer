package alu.aiplayer.act;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.List;

import net.minecraft.inventory.IInventory;
import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;

import alu.aiplayer.AiPlayerMod;

/**
 * Blocks that hold one kind of item in bulk, far more than their slots show:
 * <ul>
 * <li>JABBA barrels and the like: blocks with MineFactory Reloaded's deep storage methods. Their slots show only the
 * stack waiting in the output slot. The interface itself cannot be relied on: JABBA declares it optional on
 * MineFactory Reloaded, which GTNH does not ship, so Forge strips it from the barrel at load time; the methods stay,
 * and they are what is looked for.</li>
 * <li>GregTech super and quantum chests. The bulk is a counter inside the chest; its slots are an input, an output
 * of at most a stack, and a display copy of the stored item that is not an item of its own.</li>
 * </ul>
 * Counting their slots gets the amount wrong, so what they hold is asked of them.
 * <p>
 * Both are reached by reflection: they ship inside other mods' jars and may be absent.
 */
public final class DeepStorage {

    private DeepStorage() {}

    /** Per block class: its deep storage methods (stored item type, capacity), or none. */
    private static final java.util.Map<Class<?>, Method[]> units = new java.util.concurrent.ConcurrentHashMap<>();
    private static final Method[] NOT_A_UNIT = new Method[0];

    private static Method[] unit(TileEntity te) {
        return units.computeIfAbsent(te.getClass(), c -> {
            try {
                Method type = c.getMethod("getStoredItemType");
                Method max = c.getMethod("getMaxStoredCount");
                if (type.getReturnType() != ItemStack.class || max.getReturnType() != int.class) return NOT_A_UNIT;
                return new Method[] { type, max };
            } catch (Throwable t) {
                return NOT_A_UNIT;
            }
        });
    }

    private static boolean chestLooked;
    private static Class<?> chest;
    private static Method chestStack, chestCount, chestMax;

    private static synchronized boolean chestAvailable() {
        if (chestLooked) return chest != null;
        chestLooked = true;
        try {
            Class<?> c = Class.forName("gregtech.common.tileentities.storage.MTEDigitalChestBase");
            chestStack = c.getMethod("getItemStack");
            chestCount = c.getMethod("getItemCount");
            chestMax = c.getMethod("getMaxItemCount");
            chest = c;
        } catch (ClassNotFoundException e) {
            chest = null;
        } catch (Throwable t) {
            chest = null;
            AiPlayerMod.LOG.warn("GregTech's digital chest is present but not in a form this mod knows", t);
        }
        return chest != null;
    }

    /** The GregTech super or quantum chest inside this block, or null. */
    private static Object digitalChest(TileEntity te) {
        if (!chestAvailable()) return null;
        Object m = Machines.meta(te);
        return m != null && chest.isInstance(m) ? m : null;
    }

    public static boolean is(TileEntity te) {
        if (te == null) return false;
        if (digitalChest(te) != null) return true;
        return unit(te).length == 2;
    }

    /** One kind of item it holds and how many: the item's own stack size means nothing. */
    public static final class Held {

        public final ItemStack item;
        public final long count;

        Held(ItemStack item, long count) {
            this.item = item;
            this.count = count;
        }
    }

    /** What it holds, each kind once with its real count; empty when it is empty or cannot be read. */
    public static List<Held> contents(TileEntity te) {
        List<Held> out = new ArrayList<>();
        try {
            Object m = digitalChest(te);
            if (m != null) chestContents(m, (IInventory) te, out);
            else {
                ItemStack s = (ItemStack) unit(te)[0].invoke(te);
                if (s != null && s.getItem() != null && s.stackSize > 0) out.add(new Held(s.copy(), s.stackSize));
            }
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn("Cannot read a deep storage block", t);
            out.clear();
        }
        return out;
    }

    /**
     * The counter, plus the stack in the output slot (already taken off the counter) and what waits in the input
     * slot (not yet put on it). Those two can hold another kind than the counter: with the chest's filter off any
     * item goes into the input slot, and the output slot keeps the old kind when the counter has moved on to a new
     * one. The third slot only shows a copy of the counter's item and is left out.
     */
    private static void chestContents(Object m, IInventory inv, List<Held> out) throws Exception {
        ItemStack kind = (ItemStack) chestStack.invoke(m);
        if (kind != null && kind.getItem() != null) {
            long count = (Integer) chestCount.invoke(m);
            if (count > 0) out.add(new Held(kind.copy(), count));
        }
        for (int slot = 0; slot < 2; slot++) {
            ItemStack s = inv.getStackInSlot(slot);
            if (s == null || s.getItem() == null || s.stackSize <= 0) continue;
            int at = -1;
            for (int i = 0; i < out.size(); i++) if (same(out.get(i).item, s)) at = i;
            if (at < 0) out.add(new Held(s.copy(), s.stackSize));
            else out.set(at, new Held(out.get(at).item, out.get(at).count + s.stackSize));
        }
    }

    private static boolean same(ItemStack a, ItemStack b) {
        return a.getItem() == b.getItem() && a.getItemDamage() == b.getItemDamage() && ItemStack.areItemStackTagsEqual(a, b);
    }

    /** How many items it can hold in all, or -1 when it cannot be told. */
    public static int capacity(TileEntity te) {
        try {
            Object m = digitalChest(te);
            if (m != null) return (Integer) chestMax.invoke(m);
            return (Integer) unit(te)[1].invoke(te);
        } catch (Throwable t) {
            return -1;
        }
    }
}
