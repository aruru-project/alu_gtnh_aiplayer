package alu.aiplayer.task;

/**
 * Checks what the name tag says about a task. StatusLabel touches no game classes, so this runs without the game or a
 * test framework (none is available offline in this build). {@code ./gradlew test} runs it; by hand:
 *
 * <pre>
 * javac -encoding UTF-8 -d "$OUT" mod/src/main/java/alu/aiplayer/task/StatusLabel.java \
 *     mod/src/test/java/alu/aiplayer/task/StatusLabelCheck.java
 * java -cp "$OUT" alu.aiplayer.task.StatusLabelCheck
 * </pre>
 *
 * Exits with 1 and lists each failed case.
 */
public final class StatusLabelCheck {

    private static int failed;

    private static void eq(String what, String want, String got) {
        if (want.equals(got)) return;
        failed++;
        System.out.println("FAIL " + what + ": want [" + want + "] got [" + got + "]");
    }

    private static void ok(String what, boolean cond) {
        if (cond) return;
        failed++;
        System.out.println("FAIL " + what);
    }

    public static void main(String[] args) {
        eq("progress with a total", " [加工 3/5]", StatusLabel.suffix("process", 3, 5));
        eq("a total and nothing done yet", " [搬运 0/40]", StatusLabel.suffix("haul", 0, 40));
        eq("a count with no total", " [拾取 12]", StatusLabel.suffix("collect", 12, 0));
        eq("no progress at all", " [走路]", StatusLabel.suffix("goto", 0, 0));
        eq("idle shows nothing", "", StatusLabel.suffix(null, 0, 0));

        String[][] verbs = {
            { "wait", "等待" }, { "goto", "走路" }, { "goto_player", "找玩家" }, { "follow", "跟随" }, { "home", "回家" },
            { "dig", "挖掘" }, { "place", "放置" }, { "clear", "清理" }, { "fill", "填充" }, { "flatten", "平地" },
            { "deposit", "存放" }, { "withdraw", "取出" }, { "haul", "搬运" }, { "collect", "拾取" }, { "give", "给予" },
            { "blueprint", "建造" }, { "craft", "合成" }, { "process", "加工" }, { "use", "使用" }, { "hold", "按键" } };
        for (String[] v : verbs) eq("verb of " + v[0], " [" + v[1] + "]", StatusLabel.suffix(v[0], 0, 0));

        eq("a negative count counts as nothing done", " [搬运 0/40]", StatusLabel.suffix("haul", -3, 40));
        eq("a negative count with no total", " [拾取]", StatusLabel.suffix("collect", -3, 0));
        eq("a negative total is no total", " [拾取 12]", StatusLabel.suffix("collect", 12, -5));

        eq("an unmapped type shows its own name"," [frobnicate]", StatusLabel.suffix("frobnicate", 0, 0));
        eq("an unmapped type with progress", " [frob 2/9]", StatusLabel.suffix("frob", 2, 9));

        eq("wide numbers still fit whole", " [平地 1000/2000]", StatusLabel.suffix("flatten", 1000, 2000));
        eq("a total too wide to fit is dropped before the count", " [平地 10000]", StatusLabel.suffix("flatten", 10000, 20000));
        eq("a long verb gives up its total first", " [找玩家 1000000]", StatusLabel.suffix("goto_player", 1000000, 2000000));
        eq("a count that fills the room is shown whole", " [平地 2147483647]", StatusLabel.suffix("flatten", Integer.MAX_VALUE, 0));
        eq("a count that does not fit is dropped", " [找玩家]", StatusLabel.suffix("goto_player", Integer.MAX_VALUE, 0));

        String longType = StatusLabel.suffix("a_type_name_far_too_long_to_show", 0, 0);
        ok("a long type is cut to the limit", longType.length() <= StatusLabel.LIMIT);
        ok("a cut label still closes its bracket", longType.startsWith(" [") && longType.endsWith("]"));

        // U+1F600 is two chars; cutting between them would put half a character on the wire.
        String astral = StatusLabel.suffix("abcdefghijkl" + new String(Character.toChars(0x1F600)) + "xyz", 0, 0);
        eq("an astral character is not cut in half", " [abcdefghijkl]", astral);
        ok("a cut around an astral character fits", astral.length() <= StatusLabel.LIMIT);

        String[] types = { null, "process", "flatten", "goto_player", "blueprint", "x", "", "unknown_long_type_name" };
        int[] counts = { 0, 1, 9, 10, 99, 100, 999, 1000, 9999, 10000, 99999, 1000000, Integer.MAX_VALUE };
        for (String t : types) {
            for (int d : counts) {
                for (int total : counts) {
                    String s = StatusLabel.suffix(t, d, total);
                    ok("fits for " + t + " " + d + "/" + total + ": [" + s + "]", s.length() <= StatusLabel.LIMIT);
                    ok("empty or bracketed for " + t, s.isEmpty() || (s.startsWith(" [") && s.endsWith("]")));
                }
            }
        }
        ok("a task with no type has no suffix", StatusLabel.suffix(null, 5, 5).isEmpty());

        java.util.UUID a = java.util.UUID.fromString("01234567-89ab-cdef-0123-456789abcdef");
        java.util.UUID b = java.util.UUID.fromString("fedcba98-7654-3210-fedc-ba9876543210");
        eq("a bot's team name", "aip_0123456789ab", StatusLabel.teamName(a));
        ok("a bot's team name fits", StatusLabel.teamName(a).length() <= 16);
        eq("a bot's team name is stable", StatusLabel.teamName(a), StatusLabel.teamName(java.util.UUID.fromString(a.toString())));
        ok("two bots get two teams", !StatusLabel.teamName(a).equals(StatusLabel.teamName(b)));
        ok("the prefix marks our teams", StatusLabel.teamName(b).startsWith(StatusLabel.TEAM_PREFIX));

        if (failed > 0) {
            System.out.println(failed + " check(s) failed");
            System.exit(1);
        }
        System.out.println("all checks passed");
    }
}
