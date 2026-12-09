package alu.aiplayer.task;

import java.util.HashMap;
import java.util.Map;
import java.util.UUID;

/**
 * What a bot's name tag says about its task, as text. Kept free of game classes so it can be checked on its own
 * (see StatusLabelCheck).
 */
public final class StatusLabel {

    /** The longest a team's prefix or suffix may be; a client that is sent more drops the connection. */
    public static final int LIMIT = 16;
    /** Marks the teams this mod made, so leftovers of a crashed run can be told from anyone else's. */
    public static final String TEAM_PREFIX = "aip_";

    private static final Map<String, String> VERBS = new HashMap<>();
    static {
        VERBS.put("wait", "等待");
        VERBS.put("goto", "走路");
        VERBS.put("goto_player", "找玩家");
        VERBS.put("follow", "跟随");
        VERBS.put("home", "回家");
        VERBS.put("dig", "挖掘");
        VERBS.put("place", "放置");
        VERBS.put("clear", "清理");
        VERBS.put("fill", "填充");
        VERBS.put("flatten", "平地");
        VERBS.put("deposit", "存放");
        VERBS.put("withdraw", "取出");
        VERBS.put("haul", "搬运");
        VERBS.put("collect", "拾取");
        VERBS.put("give", "给予");
        VERBS.put("blueprint", "建造");
        VERBS.put("craft", "合成");
        VERBS.put("process", "加工");
        VERBS.put("use", "使用");
        VERBS.put("hold", "按键");
    }

    private StatusLabel() {}

    /**
     * The team suffix for a task: " [加工 3/5]", or "" for a bot with nothing to do. When the progress does not fit
     * the limit, the total goes first, then the count, so a number is never cut in the middle.
     */
    public static String suffix(String type, int done, int total) {
        if (type == null || type.isEmpty()) return "";
        String verb = VERBS.containsKey(type) ? VERBS.get(type) : type;
        int room = LIMIT - 3;
        if (done < 0) done = 0;
        if (total > 0) {
            String full = verb + " " + done + "/" + total;
            if (full.length() <= room) return wrap(full);
        }
        if (done > 0) {
            String count = verb + " " + done;
            if (count.length() <= room) return wrap(count);
        }
        return wrap(cut(verb, room));
    }

    /** The name of the team that carries one bot's status; the same on every run. */
    public static String teamName(UUID bot) {
        return TEAM_PREFIX + bot.toString()
            .replace("-", "")
            .substring(0, LIMIT - TEAM_PREFIX.length());
    }

    private static String wrap(String label) {
        return " [" + label + "]";
    }

    private static String cut(String text, int max) {
        if (text.length() <= max) return text;
        int end = max;
        // Half of a surrogate pair is not a character; the client cannot draw it.
        if (Character.isHighSurrogate(text.charAt(end - 1))) end--;
        return text.substring(0, end);
    }
}
