import type { IncomingMessage } from "node:http";
import type { DB } from "./db.js";
import type * as ui from "./ui/index.js";

// How the owner's app is laid out: the sections in the nav, and the tabs inside each. A page that
// has its own module and signed link (self-edits, activity, briefs) is a tab too; opened with the
// app's session it gets this nav and needs no key, opened by its signed link it stands alone.

export const SECTIONS = [
  { key: "chat", label: "chat", path: "/" },
  { key: "inbox", label: "inbox", path: "/app/inbox" },
  { key: "ops", label: "ops", path: "/app/ops" },
  { key: "library", label: "library", path: "/app/library" },
  { key: "settings", label: "settings", path: "/app/settings" },
  // Out of the nav by the owner's choice; it opens by its URL.
  { key: "money", label: "money", path: "/app/money", hidden: true },
] as const;
export type SectionKey = (typeof SECTIONS)[number]["key"];

/** Each section's pages, in order. The first is the section itself. */
export const TABS = {
  inbox: [
    { key: "waiting", label: "waiting", path: "/app/inbox" },
    { key: "approvals", label: "approvals", path: "/app/inbox/approvals" },
    { key: "alerts", label: "alerts", path: "/app/inbox/alerts" },
  ],
  ops: [
    { key: "now", label: "now", path: "/app/ops" },
    { key: "builds", label: "builds", path: "/changes" },
    { key: "schedule", label: "schedule", path: "/app/ops/schedule" },
    { key: "system", label: "system", path: "/app/ops/system" },
    { key: "activity", label: "activity", path: "/activity" },
    { key: "research", label: "research", path: "/ops/research" },
    { key: "log", label: "log", path: "/app/ops/log" },
  ],
  library: [
    { key: "latest", label: "latest", path: "/app/library" },
    { key: "files", label: "files", path: "/app/library/files" },
    { key: "briefs", label: "briefs", path: "/briefs" },
    { key: "reports", label: "reports", path: "/reports" },
  ],
} as const satisfies Partial<Record<SectionKey, readonly ui.NavItem[]>>;

/** App paths that moved, and where they went: an old bookmark or home-screen link still lands. */
export const MOVED: Record<string, string> = { "/app/work": "/app/ops", "/app/work/ops": "/app/ops", "/app/chat": "/" };

export type Nav = NonNullable<ui.PageOpts["nav"]>;

/** The app around a page: whether a request is the owner's, and the nav for where it is. */
export class AppFrame {
  constructor(
    private o: {
      /** A live owner session, on the private host. */
      session: (req: IncomingMessage) => boolean;
      /** What waits on the owner now, shown beside "inbox". */
      waiting?: () => number;
    },
  ) {}

  session(req: IncomingMessage): boolean {
    return this.o.session(req);
  }

  nav(section: SectionKey, tab?: string): Nav {
    let n = 0;
    try {
      n = this.o.waiting?.() ?? 0;
    } catch {
      // The count is a hint; a page never fails for it.
    }
    const items = SECTIONS.filter((s) => !("hidden" in s)).map((s): ui.NavItem => ({ key: s.key, label: s.label, path: s.path, ...(s.key === "inbox" ? { count: n } : {}) }));
    const tabs = (TABS as Partial<Record<SectionKey, readonly ui.NavItem[]>>)[section];
    return { items, current: section, ...(tabs ? { tabs, tab: tab ?? tabs[0]!.key } : {}) };
  }
}

/** Links as the app shows them: plain paths, which the session opens. Stands in for the signer a page is usually given. */
export const APP_LINKS = { signedLink: (path: string) => path };

/** Whether an alert still wants the owner: urgent or critical, open and not snoozed. The rest are news. */
export const LOUD = "status = 'open' AND severity IN ('urgent','critical') AND snoozed_until IS NULL";

export interface LoudAlert {
  id: number;
  title: string;
  severity: string;
  detail: string;
  created_at: number;
}

export function loudAlerts(db: DB, max = 20): LoudAlert[] {
  return db.prepare(`SELECT id, title, severity, detail, created_at FROM alerts WHERE ${LOUD} ORDER BY id DESC LIMIT ?`).all(max) as unknown as LoudAlert[];
}
