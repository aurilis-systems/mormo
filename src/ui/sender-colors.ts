// Sender colors for the app's chat (src/app-chat.ts): a colored left rule on each message and a
// tinted "you" / "mormo" label, which the owner asked for so who said what reads at a glance. The
// pages stay black on white; this is the chat panel only. Each preset is mid-light, so the rule
// shows on the light and the dark background alike, and the label mixes it toward the text color
// (color-mix with var(--ink)) so it stays legible in both. Kept here because hex lives in src/ui.

export interface SenderPreset {
  name: string;
  hex: string;
}

export const SENDER_PRESETS: readonly SenderPreset[] = [
  { name: "teal", hex: "#14a3a3" },
  { name: "orange", hex: "#e8772e" },
  { name: "blue", hex: "#3b82f6" },
  { name: "violet", hex: "#8b5cf6" },
  { name: "rose", hex: "#e0457b" },
  { name: "green", hex: "#2f9e44" },
  { name: "amber", hex: "#c99a06" },
  { name: "slate", hex: "#7a8794" },
];

/** Teal for Mormo, warm orange for the owner. */
export const SENDER_DEFAULTS = { you: "#e8772e", mormo: "#14a3a3" } as const;
