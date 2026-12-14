package com.beartell.dvcr;

import java.util.*;
import java.util.function.Consumer;

/** Chunk-safe streaming IncrementalSlotParser with template-lockout buffer. */
public final class SlotParser {
    public record SlotDelta(String template, String slot, String chunk) {}

    private final Set<String> allowedTemplates;
    private final Set<String> allowedSlots;
    private final Consumer<SlotDelta> onSlotDelta;

    private String template = "";
    private final List<SlotDelta> pending = new ArrayList<>();
    private int depth = 0;
    private boolean inString = false;
    private boolean escape = false;
    private boolean unicodeMode = false;
    private final StringBuilder unicodeBuf = new StringBuilder();
    private final StringBuilder curStr = new StringBuilder();
    private boolean expectKey = false;
    private boolean expectColon = false;
    private boolean expectValue = false;
    private String topKey = "";
    private boolean inSlotsObj = false;
    private int slotsDepth = 0;
    private String curSlotKey = "";
    private boolean capturingSlotVal = false;
    private boolean capturingTplVal = false;
    private boolean expectSlotColon = false;
    private boolean expectSlotVal = false;

    public SlotParser(Collection<String> allowedTemplates, Collection<String> allowedSlots, Consumer<SlotDelta> onSlotDelta) {
        this.allowedTemplates = new HashSet<>(allowedTemplates == null ? List.of() : allowedTemplates);
        this.allowedSlots = new HashSet<>(allowedSlots == null ? List.of() : allowedSlots);
        this.onSlotDelta = onSlotDelta;
    }

    public void feed(String chunk) {
        for (int i = 0; i < chunk.length(); i++) {
            char c = chunk.charAt(i);
            if (inString) {
                if (unicodeMode) {
                    unicodeBuf.append(c);
                    if (unicodeBuf.length() == 4) {
                        char decoded = (char) Integer.parseInt(unicodeBuf.toString(), 16);
                        unicodeBuf.setLength(0);
                        unicodeMode = false;
                        appendDecoded(String.valueOf(decoded));
                    }
                    continue;
                }
                if (escape) {
                    escape = false;
                    switch (c) {
                        case '"', '\\', '/' -> appendDecoded(String.valueOf(c));
                        case 'b' -> appendDecoded("\b");
                        case 'f' -> appendDecoded("\f");
                        case 'n' -> appendDecoded("\n");
                        case 'r' -> appendDecoded("\r");
                        case 't' -> appendDecoded("\t");
                        case 'u' -> { unicodeMode = true; unicodeBuf.setLength(0); }
                        default -> appendDecoded(String.valueOf(c));
                    }
                    continue;
                }
                if (c == '\\') { escape = true; continue; }
                if (c == '"') { inString = false; onStringEnd(); continue; }
                appendDecoded(String.valueOf(c));
                continue;
            }

            switch (c) {
                case ' ', '\t', '\r', '\n' -> {}
                case '{' -> {
                    depth++;
                    if (depth == 1) expectKey = true;
                    else if (depth == 2 && expectValue && "slots".equals(topKey)) {
                        inSlotsObj = true;
                        slotsDepth = depth;
                        expectValue = false;
                        expectKey = true;
                    }
                }
                case '}' -> {
                    if (inSlotsObj && depth == slotsDepth) {
                        inSlotsObj = false;
                        curSlotKey = "";
                        expectSlotColon = false;
                        expectSlotVal = false;
                    }
                    depth--;
                    if (depth == 1) {
                        expectKey = false;
                        expectValue = false;
                        topKey = "";
                    }
                }
                case ':' -> {
                    if (inSlotsObj && depth == slotsDepth && expectSlotColon) {
                        expectSlotColon = false;
                        expectSlotVal = true;
                    } else if (depth == 1 && expectColon) {
                        expectColon = false;
                        expectValue = true;
                    }
                }
                case ',' -> {
                    if (inSlotsObj && depth == slotsDepth) {
                        curSlotKey = "";
                        expectSlotVal = false;
                        expectKey = true;
                    } else if (depth == 1) {
                        topKey = "";
                        expectValue = false;
                        expectKey = true;
                    }
                }
                case '"' -> {
                    inString = true;
                    curStr.setLength(0);
                    capturingTplVal = false;
                    capturingSlotVal = false;
                    if (inSlotsObj && depth == slotsDepth && expectSlotVal) {
                        expectSlotVal = false;
                        if (allowedSlots.isEmpty() || allowedSlots.contains(curSlotKey)) {
                            capturingSlotVal = true;
                        }
                    } else if (depth == 1 && expectValue) {
                        expectValue = false;
                        if ("template".equals(topKey)) capturingTplVal = true;
                    }
                }
                default -> {}
            }
        }
    }

    private void appendDecoded(String s) {
        if (capturingSlotVal) {
            if (template.isEmpty()) pending.add(new SlotDelta("", curSlotKey, s));
            else if (onSlotDelta != null) onSlotDelta.accept(new SlotDelta(template, curSlotKey, s));
        } else {
            curStr.append(s);
        }
    }

    private void onStringEnd() {
        if (capturingSlotVal) {
            capturingSlotVal = false;
            return;
        }
        String val = curStr.toString();
        curStr.setLength(0);
        if (capturingTplVal) {
            capturingTplVal = false;
            if (!allowedTemplates.isEmpty() && !allowedTemplates.contains(val)) {
                throw new IllegalArgumentException("unauthorized template: " + val);
            }
            template = val;
            for (SlotDelta d : pending) {
                if (onSlotDelta != null) onSlotDelta.accept(new SlotDelta(template, d.slot(), d.chunk()));
            }
            pending.clear();
            return;
        }
        if (inSlotsObj && depth == slotsDepth && expectKey) {
            expectKey = false;
            curSlotKey = val;
            expectSlotColon = true;
            return;
        }
        if (depth == 1 && expectKey) {
            expectKey = false;
            topKey = val;
            expectColon = true;
        }
    }
}
