import { z } from "zod";
import { defineTool, type ToolDef } from "./types.js";

// The owner's voice notes are kept a day (src/agent/voice.ts, VoiceStore), so one that came
// through garbled can be transcribed again without asking for a resend. Read-only: it reads
// the owner's own audio and changes nothing.

const voiceRetranscribe = defineTool({
  name: "voice_retranscribe",
  description:
    "Transcribe one of the owner's voice notes from the last 24 hours again, by the id in its transcript's header. Use it when the owner asks, or with language 'auto' (or a two-letter code) when they spoke something other than English. The result carries low_confidence and its reasons: if it's still low, ask the owner to resend rather than acting on it.",
  input: z.object({
    id: z.string().regex(/^[0-9a-f]{16}$/),
    language: z
      .string()
      .regex(/^(auto|[a-z]{2,3})$/)
      .optional(),
  }),
  async run(i, ctx) {
    if (!ctx.transcribe || !ctx.voiceAudio) throw new Error("transcription isn't set up on this server");
    const audio = ctx.voiceAudio(i.id);
    if (!audio) throw new Error(`no voice note ${i.id}: kept notes are removed after 24 hours`);
    const t = await ctx.transcribe(audio, { language: i.language });
    return { text: t.text, seconds: Math.round(t.seconds), language: t.language, low_confidence: !!t.doubts?.length, reasons: t.doubts ?? [] };
  },
});

export const VOICE_TOOLS: ToolDef[] = [voiceRetranscribe];
