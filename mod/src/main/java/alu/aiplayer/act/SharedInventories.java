package alu.aiplayer.act;

import java.lang.reflect.Field;

import net.minecraft.tileentity.TileEntity;

import alu.aiplayer.AiPlayerMod;

/**
 * Blocks whose slots are not their own, so that counted once per block what they hold would be counted once for
 * every such block:
 * <ul>
 * <li>EnderStorage ender chests: all of one owner and colours open one inventory.</li>
 * <li>JABBA barrels with the ender upgrade, linked with a tuning fork: they share one store.</li>
 * </ul>
 * Reached by reflection: either mod may be absent.
 */
public final class SharedInventories {

    private SharedInventories() {}

    private static boolean looked;
    private static Class<?> enderChest;
    private static Field freq, owner;

    private static synchronized boolean available() {
        if (looked) return enderChest != null;
        looked = true;
        try {
            Class<?> c = Class.forName("codechicken.enderstorage.storage.item.TileEnderChest");
            Class<?> base = Class.forName("codechicken.enderstorage.common.TileFrequencyOwner");
            freq = base.getField("freq");
            owner = base.getField("owner");
            enderChest = c;
        } catch (ClassNotFoundException e) {
            enderChest = null;
        } catch (Throwable t) {
            enderChest = null;
            AiPlayerMod.LOG.warn("EnderStorage is present but not in a form this mod knows", t);
        }
        return enderChest != null;
    }

    private static boolean barrelsLooked;
    private static Class<?> barrel;
    private static Field barrelId;
    private static Object bspace;
    private static Field links;

    private static synchronized boolean barrelsAvailable() {
        if (barrelsLooked) return barrel != null;
        barrelsLooked = true;
        try {
            Class<?> c = Class.forName("mcp.mobius.betterbarrels.common.blocks.TileEntityBarrel");
            Class<?> handler = Class.forName("mcp.mobius.betterbarrels.bspace.BSpaceStorageHandler");
            barrelId = c.getField("id");
            bspace = handler.getMethod("instance")
                .invoke(null);
            links = handler.getDeclaredField("links");
            links.setAccessible(true);
            barrel = c;
        } catch (ClassNotFoundException e) {
            barrel = null;
        } catch (Throwable t) {
            barrel = null;
            AiPlayerMod.LOG.warn("JABBA is present but its barrel links are not in a form this mod knows", t);
        }
        return barrel != null;
    }

    /** The same text for every block that opens the same inventory, null for a block whose slots are its own. */
    public static String key(TileEntity te) {
        if (te == null) return null;
        try {
            if (available() && enderChest.isInstance(te)) return "ender:" + owner.get(te) + "/" + freq.getInt(te);
            if (barrelsAvailable() && barrel.isInstance(te)) return barrelKey(barrelId.getInt(te));
        } catch (Throwable t) {
            return null;
        }
        return null;
    }

    /**
     * Linked barrels by the lowest id among them; null for a barrel linked to none. JABBA keeps, for each barrel
     * id, the ids of the barrels linked to it.
     */
    private static String barrelKey(int id) throws Exception {
        java.util.Map<?, ?> all = (java.util.Map<?, ?>) links.get(bspace);
        Object linked = all == null ? null : all.get(id);
        if (!(linked instanceof java.util.Collection) || ((java.util.Collection<?>) linked).isEmpty()) return null;
        int lowest = id;
        for (Object o : (java.util.Collection<?>) linked) if (o instanceof Integer && (Integer) o < lowest) lowest = (Integer) o;
        return "jabba:" + lowest;
    }
}
