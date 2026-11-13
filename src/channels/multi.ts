import { log } from "../log.js";
import type { Channel, InboundMessage } from "./types.js";

// Several channels to the same owner (iMessage and Signal). Inbound from any of
// them; replies go to whichever the owner last wrote on, and fall back to the
// others if that one fails (the Mac is asleep, the relay is restarting). Which one was
// last is kept in `remember`, so a restart (a deploy, a shipped self-edit) doesn't send the
// next notice to the first channel instead of where the owner is talking.

export class MultiChannel implements Channel {
  readonly name: string;
  private preferred: Channel;

  constructor(
    private channels: Channel[],
    private remember?: { get(): string | undefined; set(name: string): void },
  ) {
    if (!channels.length) throw new Error("no channels");
    this.name = channels.map((c) => c.name).join("+");
    const last = remember?.get();
    this.preferred = channels.find((c) => c.name === last) ?? channels[0]!;
  }

  get current(): Channel {
    return this.preferred;
  }

  find<T extends Channel>(cls: new (...a: never[]) => T): T | undefined {
    return this.channels.find((c): c is T => c instanceof cls);
  }

  async start(onMessage: (msg: InboundMessage) => void): Promise<void> {
    for (const c of this.channels)
      await c.start((msg) => {
        if (this.preferred !== c) {
          this.preferred = c;
          try {
            this.remember?.set(c.name);
          } catch (e) {
            log.warn("channel: couldn't save the last channel", { error: String(e) });
          }
        }
        onMessage(msg);
      });
  }

  async send(text: string, files?: string[]): Promise<void> {
    const ranked = [this.preferred, ...this.channels.filter((c) => c !== this.preferred)];
    const ready = ranked.filter((c) => c.available?.() !== false);
    const order = ready.length ? ready : ranked;
    let last: unknown;
    for (const c of order) {
      try {
        await c.send(text, files);
        if (c !== this.preferred && this.preferred.available?.() !== false) log.warn("channel: delivered on fallback", { failed: this.preferred.name, used: c.name });
        return;
      } catch (e) {
        last = e;
        log.warn("channel: send failed", { channel: c.name, error: String(e) });
      }
    }
    throw last;
  }

  async typing(on: boolean): Promise<void> {
    await this.preferred.typing?.(on);
  }

  async stop(): Promise<void> {
    await Promise.all(this.channels.map((c) => c.stop()));
  }
}
