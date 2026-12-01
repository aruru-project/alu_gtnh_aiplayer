package alu.aiplayer.act;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

import net.minecraft.inventory.IInventory;
import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;

/**
 * Blocks that keep items in a place of their own, and what each keeps, with real counts. Every item in a base sits
 * in exactly one store: a block's own slots (or drawers, or bulk), a cover on one face of a block, a shared inventory
 * (ender chests of one colour), or one ME network's own storage. An ME terminal, a storage bus, a drawer controller
 * are ways to reach stores, not stores.
 * <p>
 * A block is read the same way however it is reached (looked into where it stands, or through a storage bus facing
 * it), so two answers that reach one store report the same count for it.
 */
public final class Stores {

    private Stores() {}

    /**
     * Whether the block keeps items of its own. A drawer controller and its slaves show the drawers they manage,
     * which are stores in their own right.
     */
    public static boolean isStore(TileEntity te) {
        return te instanceof IInventory && !Drawers.isController(te) && !Drawers.isSlave(te);
    }

    /** What a store keeps, item by item (items that differ in NBT apart); empty when it cannot be read. */
    public static List<MeNetworks.Stored> contents(TileEntity te) {
        List<MeNetworks.Stored> out = new ArrayList<>();
        try {
            if (Drawers.is(te)) {
                // A drawer's hopper-facing slots show one stack; what it really holds is asked of the drawer.
                for (Drawers.Slot d : Drawers.slots(te)) {
                    if (d.prototype != null && d.count > 0) out.add(new MeNetworks.Stored(d.prototype, d.count));
                }
            } else if (DeepStorage.is(te)) {
                // A barrel's slots show only the stack in its output slot; it says itself how much it holds.
                for (DeepStorage.Held h : DeepStorage.contents(te)) out.add(new MeNetworks.Stored(h.item, h.count));
            } else if (te instanceof IInventory) {
                IInventory inv = (IInventory) te;
                for (int i = 0; i < inv.getSizeInventory(); i++) {
                    ItemStack s = inv.getStackInSlot(i);
                    if (s == null || s.getItem() == null || s.stackSize <= 0) continue;
                    out.add(new MeNetworks.Stored(s, s.stackSize));
                }
            }
        } catch (Throwable t) {
            return Collections.emptyList();
        }
        return out;
    }

    /**
     * Where a storage bus facing this block really reaches items: the drawers behind a drawer controller or its
     * slave, both halves of a double chest, else the block itself when it is a store. Empty when it reaches no store
     * (a slave joined to nothing, a block that is no inventory).
     */
    public static List<TileEntity> behind(TileEntity faced) {
        List<TileEntity> out = new ArrayList<>();
        TileEntity controller = Drawers.isController(faced) ? faced : Drawers.controllerOfSlave(faced);
        if (controller != null) {
            for (int[] at : Drawers.managed(controller)) {
                TileEntity d = controller.getWorldObj()
                    .getTileEntity(at[0], at[1], at[2]);
                if (d != null) out.add(d);
            }
            return out;
        }
        if (Drawers.isSlave(faced) || !isStore(faced)) return out;
        out.add(faced);
        TileEntity half = faced instanceof net.minecraft.tileentity.TileEntityChest ? otherHalf(faced) : null;
        if (half != null) out.add(half);
        return out;
    }

    /** The other half of a double chest, or null. */
    public static TileEntity otherHalf(TileEntity chest) {
        net.minecraft.world.World w = chest.getWorldObj();
        int[][] around = { { 0, -1 }, { 0, 1 }, { -1, 0 }, { 1, 0 } };
        for (int[] d : around) {
            int x = chest.xCoord + d[0], z = chest.zCoord + d[1];
            if (!w.blockExists(x, chest.yCoord, z)) continue;
            TileEntity n = w.getTileEntity(x, chest.yCoord, z);
            if (n instanceof net.minecraft.tileentity.TileEntityChest && n.getBlockType() == chest.getBlockType()) return n;
        }
        return null;
    }
}
