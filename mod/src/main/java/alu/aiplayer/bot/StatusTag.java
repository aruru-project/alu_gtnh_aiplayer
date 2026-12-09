package alu.aiplayer.bot;

import java.util.ArrayList;
import java.util.List;

import net.minecraft.scoreboard.Scoreboard;
import net.minecraft.scoreboard.ScorePlayerTeam;
import net.minecraft.server.MinecraftServer;
import net.minecraft.world.WorldServer;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.task.StatusLabel;
import alu.aiplayer.task.Task;

/**
 * Shows what one bot is doing in its name tag and its Tab-list entry. A client draws a team's prefix and suffix
 * around the names of its members, and every client does, so a team of the bot's own whose suffix is the status
 * reaches players who have no mod.
 * <p>
 * The team exists only while the bot has something to show. A bot that is on someone else's team is left there and
 * shows nothing: the team is theirs, and joining ours would take the bot out of it.
 */
final class StatusTag {

    /** Ticks between looks at the task. Each change of the suffix goes to every player on the server. */
    private static final int INTERVAL = 20;

    private final Bot bot;
    private final String team;
    private int wait;
    private boolean broken;

    StatusTag(Bot bot) {
        this.bot = bot;
        this.team = StatusLabel.teamName(bot.uuid);
    }

    void tick() {
        if (!bot.manager()
            .config().statusTag || broken || --wait > 0) return;
        wait = INTERVAL;
        Task active = bot.tasks.active();
        try {
            show(active == null || active.finished() ? "" : active.statusSuffix());
        } catch (RuntimeException e) {
            // A name tag is not worth the bot: its tick logs it out when anything is thrown.
            broken = true;
            AiPlayerMod.LOG.warn("Cannot show the status of bot {} in its name tag", bot.name, e);
        }
    }

    /** Takes the team away, e.g. when the bot goes offline. */
    void clear() {
        try {
            Scoreboard board = board();
            if (board != null) release(board);
        } catch (RuntimeException e) {
            // 别的 mod 的计分板可能抛错；下线流程不能因此停在 bot.despawned 之前
            AiPlayerMod.LOG.warn("Cannot take the name tag team of bot {} away", bot.name, e);
        }
    }

    /** Removes every team this mod made: leftovers of a crash, and what a server saves with its world. */
    static void purge() {
        try {
            Scoreboard board = board();
            if (board == null) return;
            List<ScorePlayerTeam> ours = new ArrayList<>();
            for (Object o : board.getTeams()) {
                ScorePlayerTeam t = (ScorePlayerTeam) o;
                if (t.getRegisteredName()
                    .startsWith(StatusLabel.TEAM_PREFIX)) ours.add(t);
            }
            for (ScorePlayerTeam t : ours) board.removeTeam(t);
        } catch (RuntimeException e) {
            // 停服时抛出会跳过 bots.json 的最后一次保存
            AiPlayerMod.LOG.warn("Cannot remove the name tag teams", e);
        }
    }

    private void show(String suffix) {
        Scoreboard board = board();
        if (board == null) return;
        ScorePlayerTeam in = board.getPlayersTeam(bot.name);
        if ((in != null && !in.getRegisteredName()
            .equals(team)) || suffix.isEmpty()) {
            release(board);
            return;
        }
        ScorePlayerTeam mine = in != null ? in : board.getTeam(team);
        if (mine == null) mine = board.createTeam(team);
        if (!suffix.equals(mine.getColorSuffix())) mine.setNameSuffix(suffix);
        if (in == null) board.func_151392_a(bot.name, team);
    }

    private void release(Scoreboard board) {
        ScorePlayerTeam mine = board.getTeam(team);
        if (mine != null) board.removeTeam(mine);
    }

    /** All dimensions share one scoreboard; the overworld's is the one the world saves. */
    private static Scoreboard board() {
        MinecraftServer server = MinecraftServer.getServer();
        WorldServer world = server == null ? null : server.worldServerForDimension(0);
        return world == null ? null : world.getScoreboard();
    }
}
