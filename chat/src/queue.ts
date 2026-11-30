import { randomBytes } from "node:crypto";

// Undelivered messages, held in this process's memory only: never in a database, never on disk,
// never in a backup. A message is opaque ciphertext the server can't open (public/e2e.js); what
// the server knows is who sent it, to whom, and its size, and it forgets that too as soon as the
// recipient acks it, or after 24 hours. A restart empties the queue; the sender can resend.

export const MESSAGE_TTL = 24 * 3600_000;
/** Past these the server refuses new messages rather than growing. */
export const MAX_QUEUE_BYTES = 64 * 1024 * 1024;
export const MAX_PER_RECIPIENT = 1000;
export const MAX_CIPHERTEXT = 64 * 1024;

interface Queued {
  id: string;
  fromId: number;
  from: string;
  ciphertext: Buffer;
  expiresAt: number;
}

export interface Delivery {
  id: string;
  from: string;
  ciphertext: string;
}

export class Queue {
  private readonly byRecipient = new Map<number, Map<string, Queued>>();
  private readonly waiters = new Map<number, Set<() => void>>();
  private total = 0;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  get bytes(): number {
    return this.total;
  }

  get count(): number {
    let n = 0;
    for (const m of this.byRecipient.values()) n += m.size;
    return n;
  }

  /** Queue ciphertext for one recipient; its id, or "full" when a cap is reached. */
  put(fromId: number, from: string, toId: number, ciphertext: Buffer): string | "full" {
    const box = this.byRecipient.get(toId) ?? new Map<string, Queued>();
    if (box.size >= MAX_PER_RECIPIENT || this.total + ciphertext.length > MAX_QUEUE_BYTES) return "full";
    const id = randomBytes(12).toString("base64url");
    box.set(id, { id, fromId, from, ciphertext, expiresAt: this.now() + MESSAGE_TTL });
    this.byRecipient.set(toId, box);
    this.total += ciphertext.length;
    for (const wake of this.waiters.get(toId) ?? []) wake();
    return id;
  }

  /** What is waiting for a recipient, oldest first. Stays queued until acked. */
  pending(toId: number, limit = 100): Delivery[] {
    const now = this.now();
    const out: Delivery[] = [];
    for (const q of this.byRecipient.get(toId)?.values() ?? []) {
      if (q.expiresAt <= now) continue;
      out.push({ id: q.id, from: q.from, ciphertext: q.ciphertext.toString("base64url") });
      if (out.length >= limit) break;
    }
    return out;
  }

  /** The recipient has these; delete them now. */
  ack(toId: number, ids: string[]): number {
    const box = this.byRecipient.get(toId);
    if (!box) return 0;
    let n = 0;
    for (const id of ids) {
      const q = box.get(id);
      if (!q) continue;
      this.drop(box, q);
      n++;
    }
    if (box.size === 0) this.byRecipient.delete(toId);
    return n;
  }

  /** Everything to or from an account (ban). */
  dropAccount(accountId: number): number {
    let n = this.byRecipient.get(accountId)?.size ?? 0;
    for (const q of this.byRecipient.get(accountId)?.values() ?? []) this.drop(this.byRecipient.get(accountId)!, q);
    this.byRecipient.delete(accountId);
    for (const [to, box] of this.byRecipient) {
      for (const q of box.values()) {
        if (q.fromId !== accountId) continue;
        this.drop(box, q);
        n++;
      }
      if (box.size === 0) this.byRecipient.delete(to);
    }
    return n;
  }

  /** Delete what is past its TTL. */
  sweep(): number {
    const now = this.now();
    let n = 0;
    for (const [to, box] of this.byRecipient) {
      for (const q of box.values()) {
        if (q.expiresAt > now) continue;
        this.drop(box, q);
        n++;
      }
      if (box.size === 0) this.byRecipient.delete(to);
    }
    return n;
  }

  /** Resolve when something arrives for toId, or after ms; returns a cancel function too. */
  wait(toId: number, ms: number): { done: Promise<void>; cancel: () => void } {
    let cancel = () => {};
    const done = new Promise<void>((resolve) => {
      const set = this.waiters.get(toId) ?? new Set<() => void>();
      const finish = () => {
        clearTimeout(timer);
        set.delete(finish);
        if (set.size === 0) this.waiters.delete(toId);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      set.add(finish);
      this.waiters.set(toId, set);
      cancel = finish;
    });
    return { done, cancel };
  }

  private drop(box: Map<string, Queued>, q: Queued): void {
    box.delete(q.id);
    this.total -= q.ciphertext.length;
    // Zero the bytes rather than wait for the garbage collector.
    q.ciphertext.fill(0);
  }
}
