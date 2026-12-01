package alu.aiplayer.act;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.inventory.Container;
import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;
import net.minecraftforge.common.util.ForgeDirection;

import alu.aiplayer.AiPlayerMod;
import cpw.mods.fml.common.Loader;

/**
 * Applied Energistics 2, used the way a player uses it: through a terminal. A terminal is a part on one face of a
 * cable; right-clicking that face opens a screen that lists everything the ME network stores, with real counts, and
 * takes and stores items by clicks.
 * <p>
 * The list is not made of slots: a client draws it from what the server sends, and a click on one of its entries
 * reaches the server as "this stack, this kind of click". The body does that client half: it reads the list the
 * open screen would be sent ({@link #stored}) and makes the clicks by calling what the server runs when a client's
 * click arrives ({@link #click}), so the network's own rules (power, security, how much one click moves) all apply.
 * The bot's own inventory in that screen is ordinary slots, and a shift-click on one stores the stack in the network,
 * as it does for a player.
 * <p>
 * Looking at a network without opening anything ({@link #view}) reads what a terminal of it would show, the way
 * chests and drawers are looked into.
 * <p>
 * The mod is optional. Everything of it is touched only inside {@link Ae2}, which is not loaded unless the mod is
 * there; in a form this code does not know, terminals are simply not recognised.
 */
public final class MeNetworks {

    private MeNetworks() {}

    /** One kind of item a network stores. */
    public static final class Stored {

        /** One item of the kind. */
        public final ItemStack prototype;
        public final long count;

        public Stored(ItemStack prototype, long count) {
            this.prototype = prototype;
            this.count = count;
        }
    }

    /** What one terminal shows of its network, without opening it. */
    public static final class View {

        /** The face of the block the terminal is on (0 down .. 5 east). */
        public final int side;
        /** The terminal's own name ("ME Terminal", "ME Crafting Terminal"). */
        public final String name;
        /** False when the terminal is dark: no power, no channel, or not joined to a network yet. */
        public final boolean online;
        /** The same object for every terminal of one network, for as long as the network stays as it is. */
        public final Object network;
        /** A name for that network that can be told apart in text: where its first block is. Null when offline. */
        public final String networkId;
        /** Empty when offline. */
        public final List<Stored> stored;
        /** What the network keeps, the stores it reaches, the networks it reads. Null when offline or without the list. */
        public final Net self;
        /** The other networks it reads through interfaces, and those they read in turn, each once, by name. */
        public final java.util.Map<String, Net> reached;
        /** It reads more networks than one view follows: what those keep is in its list but not in {@link #reached}. */
        public boolean moreNetworks;

        View(int side, String name, boolean online, Object network, String networkId, List<Stored> stored, Net self,
            java.util.Map<String, Net> reached) {
            this.side = side;
            this.name = name;
            this.online = online;
            this.network = network;
            this.networkId = networkId;
            this.stored = stored;
            this.self = self;
            this.reached = reached;
        }
    }

    /**
     * Where one network's items are. Its own storage ({@link #own}) is what no block can be read for: its storage
     * cells, and what its buses show of blocks that are no inventory. The stores its buses face ({@link #reaches}:
     * chests, drawers, barrels, machines) are stores of their own, read as blocks. A bus on another network's
     * interface (or ME chest) reaches that network: a link, not storage of this one.
     */
    public static final class Net {

        public final String id;
        /** Item by item (items that differ in NBT apart). */
        public final List<Stored> own = new ArrayList<>();
        /** Each store once, however many buses face it or which block of it they face. */
        public final List<TileEntity> reaches = new ArrayList<>();
        /** The other networks it reads, by name. */
        public final List<String> links = new ArrayList<>();

        Net(String id) {
            this.id = id;
        }
    }

    /** The clicks on an entry of a terminal's list, as the server names them. */
    public enum Click {
        /** Shift and left: a stack of that kind straight into the inventory, as much of one as there is room for. */
        TAKE_STACK,
        /** Left: with an empty cursor, a stack of that kind onto it; with a full one, all of it into the network. */
        PICK_UP_OR_PUT_DOWN,
        /** Right: with an empty cursor, half a stack onto it; with a full one, one item of it into the network. */
        SPLIT_OR_PUT_ONE
    }

    private static boolean looked;
    private static boolean usable;

    private static synchronized boolean available() {
        if (looked) return usable;
        looked = true;
        if (!Loader.isModLoaded("appliedenergistics2")) return false;
        try {
            Ae2.check();
            usable = true;
        } catch (Throwable t) {
            usable = false;
            AiPlayerMod.LOG.warn("Applied Energistics 2 is installed but not in a form this mod knows; ME terminals are not used", t);
        }
        return usable;
    }

    /** The faces of this block that carry a terminal (0 down .. 5 east); empty for anything else. */
    public static int[] terminalSides(TileEntity te) {
        if (te == null || !available()) return NONE;
        try {
            return Ae2.terminalSides(te);
        } catch (Throwable t) {
            return NONE;
        }
    }

    private static final int[] NONE = new int[0];

    public static boolean isTerminalHost(TileEntity te) {
        return terminalSides(te).length > 0;
    }

    /**
     * The terminal of this block to use: the one on the face the player's eyes are in front of, else one on a
     * side face (those can be walked up to), else whichever there is. -1 when the block carries none.
     */
    public static int terminalSide(TileEntity te, EntityPlayerMP p) {
        int[] sides = terminalSides(te);
        if (sides.length == 0) return -1;
        if (p != null) {
            for (int s : sides) if (Drawers.inFront(p, te.xCoord, te.yCoord, te.zCoord, s)) return s;
        }
        for (int s : sides) if (s >= 2) return s;
        return sides[0];
    }

    /** What the terminal on that face shows; null when there is none there or it cannot be read. */
    public static View view(TileEntity te, int side) {
        if (te == null || side < 0 || side > 5 || !available()) return null;
        try {
            return Ae2.view(te, side, true);
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn("Cannot read an ME network", t);
            return null;
        }
    }

    /** As {@link #view} without the list of what is stored: which network it is and whether it is on. */
    /**
     * As {@link #view}, without what the terminal lists unless where the network keeps things cannot be read: for
     * counting, which goes by the stores.
     */
    public static View stores(TileEntity te, int side) {
        if (te == null || side < 0 || side > 5 || !available()) return null;
        try {
            return Ae2.view(te, side, true, false);
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn("Cannot read an ME network", t);
            return null;
        }
    }

    public static View glance(TileEntity te, int side) {
        if (te == null || side < 0 || side > 5 || !available()) return null;
        try {
            return Ae2.view(te, side, false);
        } catch (Throwable t) {
            return null;
        }
    }

    /**
     * The ME networks (by name, as {@link View#networkId}) whose working storage buses face this block from a
     * neighbouring cable. A fact about the block itself, so any answer that reports the block can say it, whichever
     * networks that answer read.
     */
    public static List<String> busesFacing(TileEntity te) {
        if (te == null || !available()) return Collections.emptyList();
        try {
            return Ae2.busesFacing(te);
        } catch (Throwable t) {
            return Collections.emptyList();
        }
    }

    /** Whether the open screen is a terminal's: one whose list of stored items is clicked through {@link #click}. */
    public static boolean isTerminalScreen(Container c) {
        if (c == null || !available()) return false;
        try {
            return Ae2.isScreen(c);
        } catch (Throwable t) {
            return false;
        }
    }

    /** Whether the open terminal screen is lit: a dark one lists nothing and moves nothing. */
    public static boolean screenOnline(Container c) {
        try {
            return Ae2.online(c);
        } catch (Throwable t) {
            return false;
        }
    }

    /** What the open terminal screen lists, most first. */
    public static List<Stored> stored(Container c) {
        try {
            return Ae2.stored(c);
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn("Cannot read what an ME terminal lists", t);
            return Collections.emptyList();
        }
    }

    /**
     * One click on the entry of the open terminal's list that shows this kind of item ({@code target} null for a
     * click on the list where no entry is, which is where a held stack is put down). What it moved is told from the
     * inventory and the cursor afterwards, as with any click.
     */
    public static void click(Container c, EntityPlayerMP p, ItemStack target, Click click) {
        try {
            Ae2.click(c, p, target, click);
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn("A click in an ME terminal failed", t);
        }
    }

    /** Everything that names Applied Energistics 2. Loaded only when the mod is. */
    private static final class Ae2 {

        /** Where the network's first block is: the same text for every part of one network. */
        static String idOf(appeng.api.networking.IGrid grid) {
            try {
                appeng.api.util.DimensionalCoord at = grid.getPivot()
                    .getGridBlock()
                    .getLocation();
                return at.getDimension() + ":" + at.x + "," + at.y + "," + at.z;
            } catch (Throwable t) {
                return null;
            }
        }

        /** Fails when the classes this needs are not what it was written against. */
        static void check() throws Exception {
            appeng.container.implementations.ContainerMEMonitorable.class.getMethod(
                "doMonitorableAction",
                appeng.helpers.MonitorableAction.class,
                int.class,
                EntityPlayerMP.class);
            appeng.container.AEBaseContainer.class.getMethod("setTargetStack", appeng.api.storage.data.IAEStack.class);
            appeng.container.AEBaseContainer.class.getMethod("getTarget");
        }

        /**
         * A terminal whose screen is the network's list: the plain, crafting and pattern terminals. Other mods add
         * terminals of their own with screens of their own, and the crafting diagnostic terminal shows no list at
         * all; those are left to the generic screen handling.
         */
        private static boolean isTerminal(appeng.api.parts.IPart part) {
            return part instanceof appeng.parts.reporting.AbstractPartTerminal
                && !(part instanceof appeng.parts.reporting.PartCraftingDiagnosticTerminal)
                && part.getClass()
                    .getName()
                    .startsWith("appeng.");
        }

        static int[] terminalSides(TileEntity te) {
            if (!(te instanceof appeng.api.parts.IPartHost)) return NONE;
            appeng.api.parts.IPartHost host = (appeng.api.parts.IPartHost) te;
            int n = 0;
            int[] found = new int[6];
            for (ForgeDirection d : ForgeDirection.VALID_DIRECTIONS) {
                if (isTerminal(host.getPart(d))) found[n++] = d.ordinal();
            }
            return n == 0 ? NONE : java.util.Arrays.copyOf(found, n);
        }

        static View view(TileEntity te, int side, boolean withList) {
            return view(te, side, withList, true);
        }

        /** {@code terminalList}: also what the terminal lists (else only when where it keeps things cannot be read). */
        static View view(TileEntity te, int side, boolean withList, boolean terminalList) {
            if (!(te instanceof appeng.api.parts.IPartHost)) return null;
            appeng.api.parts.IPart part = ((appeng.api.parts.IPartHost) te).getPart(ForgeDirection.getOrientation(side));
            if (!isTerminal(part)) return null;
            String name = "ME Terminal";
            try {
                ItemStack item = part.getItemStack(appeng.api.parts.PartItemStack.Pick);
                if (item != null) name = alu.aiplayer.util.Names.displayName(item);
            } catch (Throwable ignored) {}
            appeng.api.networking.IGridNode node = part.getGridNode();
            appeng.api.networking.IGrid grid = node == null ? null : node.getGrid();
            if (grid == null || !node.isActive())
                return new View(side, name, false, grid, null, Collections.<Stored>emptyList(), null, Collections.<String, Net>emptyMap());
            String id = idOf(grid);
            List<Stored> stored = Collections.emptyList();
            Net self = null;
            java.util.Map<String, Net> reached = new java.util.LinkedHashMap<>();
            boolean more = false;
            if (withList) {
                appeng.api.networking.storage.IStorageGrid storage = grid.getCache(appeng.api.networking.storage.IStorageGrid.class);
                try {
                    java.util.Map<String, appeng.api.networking.IGrid> linked = new java.util.LinkedHashMap<>();
                    self = netOf(grid, linked);
                    // The networks it reads, and those they read: each read once, however it is reached.
                    java.util.ArrayDeque<appeng.api.networking.IGrid> queue = new java.util.ArrayDeque<>(linked.values());
                    while (!queue.isEmpty() && reached.size() < MAX_REACHED) {
                        appeng.api.networking.IGrid g = queue.poll();
                        String gid = idOf(g);
                        if (gid == null || gid.equals(id) || reached.containsKey(gid)) continue;
                        java.util.Map<String, appeng.api.networking.IGrid> further = new java.util.LinkedHashMap<>();
                        reached.put(gid, netOf(g, further));
                        queue.addAll(further.values());
                    }
                    for (appeng.api.networking.IGrid g : queue) {
                        String gid = idOf(g);
                        if (gid != null && !gid.equals(id) && !reached.containsKey(gid)) more = true;
                    }
                } catch (Throwable t) {
                    AiPlayerMod.LOG.warn("Cannot read where an ME network keeps its items", t);
                    self = null;
                }
                if (terminalList || self == null) stored = list(storage.getItemInventory());
            }
            View view = new View(side, name, true, grid, id, stored, self, reached);
            view.moreNetworks = more;
            return view;
        }

        private static Class<?> busClass;

        /**
         * Whether a block belongs to an ME network itself (a cable bus, an interface, a drive): what a storage bus
         * shows of it is not kept in it. GregTech's machines join networks too but keep their items themselves, so
         * this goes by mod rather than by whether the block can join a grid.
         */
        private static boolean isAeBlock(TileEntity te) {
            if (te instanceof appeng.api.parts.IPartHost) return true;
            String n = te.getClass()
                .getName();
            return n.startsWith("appeng.") || n.startsWith("com.glodblock.") || n.startsWith("extracells.");
        }

        /**
         * Whether a bus facing this ME block from that side reads another network through it (an interface, as a
         * block or as a part on that face) rather than an inventory or a cell kept in the block.
         */
        private static boolean opensNetwork(TileEntity te, ForgeDirection towardsBus) {
            if (te instanceof appeng.api.parts.IPartHost) {
                return ((appeng.api.parts.IPartHost) te)
                    .getPart(towardsBus) instanceof appeng.api.implementations.tiles.ITileStorageMonitorable;
            }
            return te instanceof appeng.api.implementations.tiles.ITileStorageMonitorable;
        }

        /** The network an ME block facing a bus belongs to, as seen from the bus's side; null when it cannot be told. */
        private static appeng.api.networking.IGrid gridOf(TileEntity te, ForgeDirection towardsBus) {
            try {
                appeng.api.networking.IGridNode node;
                if (te instanceof appeng.api.parts.IPartHost) {
                    // The part's own node: the host answers for that face with its cable's, which needs no channel.
                    appeng.api.parts.IPart part = ((appeng.api.parts.IPartHost) te).getPart(towardsBus);
                    node = part == null ? null : part.getGridNode();
                } else if (te instanceof appeng.api.networking.IGridHost) {
                    node = ((appeng.api.networking.IGridHost) te).getGridNode(towardsBus);
                } else {
                    return null;
                }
                // An interface without power or a channel shows the bus nothing of its network.
                return node == null || !node.isActive() ? null : node.getGrid();
            } catch (Throwable t) {
                return null;
            }
        }

        static List<String> busesFacing(TileEntity te) throws Exception {
            if (busClass == null) busClass = Class.forName("appeng.parts.misc.PartStorageBus");
            List<String> out = new ArrayList<>();
            net.minecraft.world.World w = te.getWorldObj();
            for (ForgeDirection d : ForgeDirection.VALID_DIRECTIONS) {
                int x = te.xCoord + d.offsetX, y = te.yCoord + d.offsetY, z = te.zCoord + d.offsetZ;
                if (y < 0 || y > 255 || !w.blockExists(x, y, z)) continue;
                TileEntity n = w.getTileEntity(x, y, z);
                if (!(n instanceof appeng.api.parts.IPartHost)) continue;
                // The part on the neighbour's face that looks back at this block.
                appeng.api.parts.IPart part = ((appeng.api.parts.IPartHost) n).getPart(d.getOpposite());
                if (!busClass.isInstance(part) || !readsItems(part)) continue;
                appeng.api.networking.IGridNode node = part.getGridNode();
                if (node == null || !node.isActive() || node.getGrid() == null) continue;
                String id = idOf(node.getGrid());
                if (id != null && !out.contains(id)) out.add(id);
            }
            return out;
        }

        /**
         * Whether a storage bus lets its network read items through it. A fluid storage bus (AE2 Fluid Crafting's
         * is a storage bus too) has no item handler; an insert-only bus has one without read access: the network
         * sees nothing through either, so neither reaches a store or another network.
         */
        @SuppressWarnings("rawtypes")
        private static boolean readsItems(Object bus) {
            if (!(bus instanceof appeng.api.storage.ICellProvider)) return false;
            for (appeng.api.storage.IMEInventoryHandler h : ((appeng.api.storage.ICellProvider) bus)
                .getCellArray(appeng.api.storage.StorageChannel.ITEMS)) {
                if (h != null && h.getAccess()
                    .hasPermission(appeng.api.config.AccessRestriction.READ)) return true;
            }
            return false;
        }

        private static java.lang.reflect.Method connectedGrid;

        /**
         * The other network a storage bus passes through to (PartStorageBus.getConnectedGrid, called by name: the class
         * cannot be named at compile time), or null.
         */
        private static appeng.api.networking.IGrid connectedGrid(Object bus) {
            try {
                if (connectedGrid == null) connectedGrid = busClass.getMethod("getConnectedGrid");
                return (appeng.api.networking.IGrid) connectedGrid.invoke(bus);
            } catch (Throwable t) {
                return null;
            }
        }

        /** How many other networks one view reads at most. */
        private static final int MAX_REACHED = 32;

        /**
         * Where one network's items are (see {@link Net}). A bus on another network's interface or ME chest is a
         * link; that network goes into {@code linked}.
         */
        static Net netOf(appeng.api.networking.IGrid grid, java.util.Map<String, appeng.api.networking.IGrid> linked)
            throws Exception {
            if (busClass == null) busClass = Class.forName("appeng.parts.misc.PartStorageBus");
            String id = idOf(grid);
            Net net = new Net(id);
            java.util.Set<TileEntity> reached = java.util.Collections.newSetFromMap(new java.util.IdentityHashMap<TileEntity, Boolean>());
            for (appeng.api.networking.IGridNode node : grid.getNodes()) {
                if (!node.isActive()) continue;
                Object m = node.getMachine();
                if (!(m instanceof appeng.api.storage.ICellProvider)) continue;
                if (!busClass.isInstance(m)) {
                    // A drive, an ME chest or another holder of the network's own cells.
                    net.own.addAll(seenThrough((appeng.api.storage.ICellProvider) m));
                    continue;
                }
                if (!(m instanceof appeng.parts.AEBasePart) || !readsItems(m)) continue;
                appeng.parts.AEBasePart bus = (appeng.parts.AEBasePart) m;
                TileEntity host = bus.getTile();
                ForgeDirection side = bus.getSide();
                if (host == null || side == null || side == ForgeDirection.UNKNOWN) continue;
                int x = host.xCoord + side.offsetX, y = host.yCoord + side.offsetY, z = host.zCoord + side.offsetZ;
                if (y < 0 || y > 255 || !host.getWorldObj()
                    .blockExists(x, y, z)) continue;
                TileEntity facing = host.getWorldObj()
                    .getTileEntity(x, y, z);
                if (facing == null) continue;
                boolean opens = isAeBlock(facing) && opensNetwork(facing, side.getOpposite());
                if (opens) {
                    // What the bus is really joined to: another network only while the interface passes it through
                    // (powered, with a channel, no config slot set, the security station letting it). An ME chest
                    // is not passed through: what it opens is told by its own node (see the known limitation).
                    appeng.api.networking.IGrid other = connectedGrid(m);
                    if (other == null && facing instanceof appeng.tile.storage.TileChest) other = gridOf(facing, side.getOpposite());
                    if (other != null) {
                        String network = idOf(other);
                        if (network == null || network.equals(id)) continue;
                        if (!net.links.contains(network)) net.links.add(network);
                        linked.putIfAbsent(network, other);
                        continue;
                    }
                    // Otherwise an interface shows the bus only what it holds itself: an interface block as any
                    // inventory, a part through the bus.
                } else if (isAeBlock(facing) && !(facing instanceof net.minecraft.inventory.IInventory)) continue;
                if (!(facing instanceof net.minecraft.inventory.IInventory)) {
                    // Storage AE reads by a handler of its own: only the bus can tell what is there.
                    net.own.addAll(seenThrough((appeng.api.storage.ICellProvider) m));
                    continue;
                }
                for (TileEntity store : Stores.behind(facing)) if (reached.add(store)) net.reaches.add(store);
            }
            return net;
        }

        /**
         * Exactly what a holder of cells or a bus lets its network see, item by item: a bus's filter, its access
         * mode and the block's own rules are all in these handlers.
         */
        @SuppressWarnings("unchecked")
        private static List<Stored> seenThrough(appeng.api.storage.ICellProvider provider) {
            appeng.api.storage.data.IItemList<appeng.api.storage.data.IAEItemStack> seen = appeng.api.AEApi.instance()
                .storage()
                .createItemList();
            for (appeng.api.storage.IMEInventoryHandler<?> h : provider.getCellArray(appeng.api.storage.StorageChannel.ITEMS)) {
                appeng.api.storage.data.IItemList<appeng.api.storage.data.IAEItemStack> got = ((appeng.api.storage.IMEInventoryHandler<appeng.api.storage.data.IAEItemStack>) h)
                    .getAvailableItems(seen);
                // Some handlers answer with a list of their own rather than filling the one given.
                if (got != null && got != seen) for (appeng.api.storage.data.IAEItemStack st : got) seen.add(st);
            }
            List<Stored> out = new ArrayList<>();
            for (appeng.api.storage.data.IAEItemStack st : seen) {
                if (st == null || st.getStackSize() <= 0) continue;
                ItemStack one = st.getItemStack();
                if (one == null || one.getItem() == null) continue;
                one.stackSize = 1;
                out.add(new Stored(one, st.getStackSize()));
            }
            return out;
        }

        private static List<Stored> list(appeng.api.storage.IMEMonitor<appeng.api.storage.data.IAEItemStack> monitor) {
            List<Stored> out = new ArrayList<>();
            if (monitor == null) return out;
            for (appeng.api.storage.data.IAEItemStack s : monitor.getStorageList()) {
                // The list also names what the network could craft or has on order; only what is there counts.
                if (s == null || s.getStackSize() <= 0) continue;
                ItemStack one = s.getItemStack();
                if (one == null || one.getItem() == null) continue;
                one.stackSize = 1;
                out.add(new Stored(one, s.getStackSize()));
            }
            Collections.sort(out, (a, b) -> Long.compare(b.count, a.count));
            return out;
        }

        static boolean isScreen(Container c) {
            return c instanceof appeng.container.implementations.ContainerMEMonitorable;
        }

        static boolean online(Container c) {
            appeng.container.implementations.ContainerMEMonitorable m = (appeng.container.implementations.ContainerMEMonitorable) c;
            if (m.getPowerSource() == null) return false;
            appeng.api.networking.IGridNode node = m.getNetworkNode();
            // A wireless terminal or a portable cell has no node of its own; its power source is what counts.
            return node == null || node.isActive();
        }

        static List<Stored> stored(Container c) {
            Object target = ((appeng.container.AEBaseContainer) c).getTarget();
            if (!(target instanceof appeng.api.storage.ITerminalHost)) return Collections.emptyList();
            return list(((appeng.api.storage.ITerminalHost) target).getItemInventory());
        }

        static void click(Container c, EntityPlayerMP p, ItemStack target, Click click) {
            appeng.container.implementations.ContainerMEMonitorable m = (appeng.container.implementations.ContainerMEMonitorable) c;
            // A client first names the entry under its cursor, then says how it clicked; the server does this with
            // the two messages.
            m.setTargetStack(target == null ? null : appeng.api.AEApi.instance()
                .storage()
                .createItemStack(target));
            appeng.helpers.MonitorableAction action;
            switch (click) {
                case TAKE_STACK:
                    action = appeng.helpers.MonitorableAction.SHIFT_CLICK;
                    break;
                case PICK_UP_OR_PUT_DOWN:
                    action = appeng.helpers.MonitorableAction.PICKUP_OR_SET_DOWN;
                    break;
                default:
                    action = appeng.helpers.MonitorableAction.SPLIT_OR_PLACE_SINGLE;
            }
            m.doMonitorableAction(action, 0, p);
            m.detectAndSendChanges();
        }
    }
}
