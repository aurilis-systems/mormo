import { readFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "smol-toml";
import { z } from "zod";
import { isZone, setLocalLabel } from "./time.js";
import { privateNetwork, TAILNET } from "./net.js";
import { hostFleetName, hostName, setHostName } from "./host.js";
import { DEFAULT_SNOOZES, parsePreset } from "./reminders.js";

// Everything Mormo knows about its environment comes from one TOML file plus the
// ANTHROPIC_API_KEY environment variable. Secrets that aren't the API key live in
// separate files referenced by path, so the config itself can be read safely.

const GoogleAccount = z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]*$/),
  label: z.string().default(""),
  token_file: z.string(),
  client_file: z.string(),
  calendar_id: z.string().default("primary"),
  // Use this account for mail, calendar, or both. Calendar-only accounts never get Gmail scopes.
  mail: z.boolean().default(true),
  calendar: z.boolean().default(true),
  triage: z.boolean().default(true),
});

const ImapAccount = z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]*$/),
  label: z.string().default(""),
  host: z.string().default("127.0.0.1"),
  port: z.number().int().default(1143),
  secure: z.boolean().default(false),
  // Proton Bridge serves a self-signed cert on localhost. Only allowed for loopback hosts.
  allow_self_signed_localhost: z.boolean().default(true),
  user: z.string(),
  password_file: z.string(),
  inbox: z.string().default("INBOX"),
  drafts: z.string().default("Drafts"),
  archive_folder: z.string().default("Archive"),
  // Proton Bridge's local SMTP. Sending always goes through the owner's approval.
  smtp_port: z.number().int().default(1025),
  // Your other addresses on this account, so mail from them counts as yours.
  aliases: z.array(z.string()).default([]),
  sent_folder: z.string().default("Sent"),
  all_folder: z.string().default("All Mail"),
  can_send: z.boolean().default(true),
  triage: z.boolean().default(true),
});

const IcsCalendar = z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]*$/),
  label: z.string().default(""),
  // The secret share link lives in a file, never in the config.
  url_file: z.string(),
});

// What fleet_status checks (see fleet.ts). Each kind has its own check; `alert` and
// `covered_by` keep fleet alerts from repeating ones that already exist: host and Mormo
// downtime belong to pasiphae-watch and Health, and Erigon and Jovitrack already have
// health checks, so a fleet alert for those only goes out while theirs isn't open.
const fleetName = z.string().regex(/^[a-z][a-z0-9-]*$/);
const FleetTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("host"), name: fleetName, label: z.string().default(""), alert: z.boolean().default(false), covered_by: z.array(z.string()).default([]), disks: z.array(z.string()).min(1).default(["/"]) }),
  z.object({ kind: z.literal("mormo"), name: fleetName, label: z.string().default(""), alert: z.boolean().default(false), covered_by: z.array(z.string()).default([]) }),
  z.object({ kind: z.literal("eth"), name: fleetName, label: z.string().default(""), alert: z.boolean().default(true), covered_by: z.array(z.string()).default(["health:erigon"]) }),
  z.object({
    kind: z.literal("https"),
    name: fleetName,
    label: z.string().default(""),
    alert: z.boolean().default(true),
    covered_by: z.array(z.string()).default([]),
    url: z.string().url().refine((u) => u.startsWith("https://"), "fleet https targets must be https"),
    cert_warn_days: z.number().int().min(1).default(14),
  }),
  z.object({ kind: z.literal("jovitrack"), name: fleetName, label: z.string().default(""), alert: z.boolean().default(true), covered_by: z.array(z.string()).default(["health:jovitrack"]) }),
  z.object({ kind: z.literal("anthropic"), name: fleetName, label: z.string().default(""), alert: z.boolean().default(false), covered_by: z.array(z.string()).default([]) }), // read from Mormo's own record of its API calls; ApiHealth already texts the owner, so no fleet alert
  z.object({ kind: z.literal("research"), name: fleetName, label: z.string().default(""), alert: z.boolean().default(false), covered_by: z.array(z.string()).default([]) }), // the research worker's heartbeat and queue (research.ts); Research.watch alerts on a stuck job itself, so no fleet alert
]);
const FLEET_DEFAULT = [
  { kind: "host", name: "host", label: "" }, // name and label become the host's own (loadConfig)
  { kind: "mormo", name: "mormo", label: "Mormo" },
  { kind: "eth", name: "eth-node", label: "Ethereum node" },
  // No websites by default: add an https target in config.toml, and remove it there when the site goes.
  { kind: "jovitrack", name: "jovitrack", label: "Jovitrack" },
  { kind: "anthropic", name: "anthropic-api", label: "anthropic api" }, { kind: "research", name: "research-runner", label: "Research runner" },
] as const;

const Config = z.object({
  // The owner's zone. [owner] timezone, if set, wins (loadConfig copies it here), so the rest
  // of the code reads one value. Scheduling ("daily at 07:00", active_hours, briefs) runs on
  // this zone's wall clock; displayed times are UTC with this zone's time beside (time.ts).
  timezone: z.string().default("America/New_York"),
  owner: z
    .object({
      timezone: z.string().optional(),
      // The city shown with local times, e.g. "San Diego". Empty: the zone's own city.
      local_label: z.string().default(""),
    })
    .prefault({}),
  model: z.string().default("claude-opus-5-6"),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high"),
  // "fast": same model, up to ~2.5x faster output at 2x the price, if `model` offers it (agent/mode.ts).
  // Falls back to standard when rate limited.
  speed: z.enum(["standard", "fast"]).default("standard"),
  // A stronger model the main one can consult mid-turn for hard problems (the advisor tool):
  // Sonnet does the work, Opus is asked when it matters. Empty turns it off. Must be at least
  // as capable as \`model\` (an invalid pair is a 400).
  advisor_model: z.string().default("claude-opus-5-6"),
  // The model for "smart" mode (mode_set in the chat).
  smart_model: z.string().default("claude-opus-5-6"),
  // The model for "fast" mode. Its own setting because the newest Opus may not have fast output:
  // the Claude API refuses it on Opus 5.6.
  fast_model: z.string().default("claude-opus-5-5"),
  // Hours smart/fast mode lasts before going back to standard, unless the owner says otherwise.
  mode_default_hours: z.number().positive().default(24),
  // The owner's own writable calendars. calendar_create adds an event to one of these without
  // an approval when the owner's own message asked and nobody is invited (tools/index.ts).
  own_calendars: z.array(z.string()).default(["personal"]),
  triage_model: z.string().default("claude-opus-5-6"),
  triage_effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("low"),
  // The legal pre-filter (src/agent/legal.ts): a separate cheap model call that judges actions
  // in the world before they run or ask for approval. enabled = false turns it off entirely.
  legal_check: z
    .object({
      enabled: z.boolean().default(true),
      model: z.string().default("claude-haiku-5-5"),
      timeout_ms: z.number().int().min(1000).max(60_000).default(15_000),
    })
    .prefault({}),
  owner_context: z.string().default(""),
  // How Mormo reaches the owner. The app always gets everything; [signal] (deprecated, docs/signal.md)
  // and [imessage] are listened to as well when they're set up. Naming one of them puts it first and
  // requires its section; "console" is a terminal, for development.
  channel: z.object({ kind: z.enum(["app", "signal", "imessage", "console"]).default("app") }).default({ kind: "app" }),
  // iMessage through the relay on the Mac mini. With [signal] also configured, both
  // work: replies go where the owner last wrote, and fall back to the other.
  imessage: z
    .object({
      relay_url: z.string().url(),
      token_file: z.string().default("secrets/imessage-relay-token"),
      owner_handles: z.array(z.string()).min(1),
    })
    .optional(),
  signal: z
    .object({
      rpc_url: z.string().default("http://127.0.0.1:8080"),
      data_dir: z.string().default("/var/lib/mormo/signal"),
      account: z.string(),
      allowed_numbers: z.array(z.string()).default([]),
      allowed_uuids: z.array(z.string()).default([]),
    })
    .optional(),
  pages: z
    .object({
      listen_host: z.string().default("127.0.0.1"),
      listen_port: z.number().int().default(8787),
      base_url: z.string().default("http://127.0.0.1:8787"),
      // Who is answered at all, besides this machine: Tailscale's addresses unless set (docs/deployments.md).
      networks: z.array(z.string().refine(privateNetwork, "a private network such as 192.168.1.0/24")).min(1).default([...TAILNET]),
    })
    .prefault({}),
  session: z
    .object({
      idle_hours: z.number().default(12),
      max_messages: z.number().int().default(240),
      // Start a fresh conversation (carrying saved notes and a transcript of this one) once a
      // call's context passes this many tokens. Smaller is cheaper: every step re-reads it.
      rollover_tokens: z.number().int().min(60_000).default(150_000),
    })
    .default({ idle_hours: 12, max_messages: 240, rollover_tokens: 150_000 }),
  triage: z
    .object({
      enabled: z.boolean().default(true),
      interval_minutes: z.number().int().min(2).default(10),
      quiet_start: z.string().default("23:00"),
      quiet_end: z.string().default("07:30"),
    })
    .default({ enabled: true, interval_minutes: 10, quiet_start: "23:00", quiet_end: "07:30" }),
  // The built-in morning brief event. Off by default: the owner's standing brief tasks (morning
  // and evening, published with brief_publish) replace it, and both would send a brief each morning.
  brief: z
    .object({ enabled: z.boolean().default(false), time: z.string().default("08:00") })
    .default({ enabled: false, time: "08:00" }),
  weekly: z
    .object({
      enabled: z.boolean().default(true),
      day: z.enum(["sun", "mon", "tue", "wed", "thu", "fri", "sat"]).default("sun"),
      time: z.string().regex(/^\d{2}:\d{2}$/).default("18:00"),
    })
    .default({ enabled: true, day: "sun", time: "18:00" }),
  share: z
    .object({
      bucket: z.string(),
      base_url: z.string().url(),
      key_file: z.string(),
      prefix: z.string().default("m"),
    })
    .optional(),
  // Torrent fetch (magnet.ts, magnet-worker.ts, docs/magnet-fetch.md). Off unless present. The
  // VPN is the worker's setting (MORMO_MAGNET_WG_CONFIG in its environment), not Mormo's.
  magnet: z
    .object({
      spool: z.string().default("/srv/mormo-magnet"),
      max_gb: z.number().positive().default(20),
      quota_gb: z.number().positive().default(100),
      seed_ratio: z.number().min(0).max(5).default(0),
      keep_days: z.number().int().positive().default(30),
      scan_command: z.array(z.string()).default(["clamdscan", "--fdpass", "--no-summary", "--infected"]),
    })
    .optional(),
  // Static sites Caddy serves on preview-mormo (tailnet) and public-mormo (Cloudflare); see sites.ts.
  sites: z
    .object({
      dir: z.string().default("/srv/mormo-sites"),
      preview_url: z.string().url(),
      public_url: z.string().url(),
    })
    .optional(),
  // The public status page at <sites public_url>/status/ (allowlisted fields only; see status-page.ts).
  status_page: z.object({ enabled: z.boolean().default(true) }).prefault({}), apod: z.object({ enabled: z.boolean().default(true), listen_host: z.string().default("127.0.0.1"), listen_port: z.number().int().default(8791) }).prefault({}), /* public /apod (src/apod.ts, docs/apod.md): loopback only, Caddy proxies to it */
  // Research trials (research.ts, docs/research-runner.md): always on, the tools say "host setup not done" until it is.
  // The rest is what one research job (research-jobs.ts) may use, and how many run at once.
  research: z
    .object({
      spool: z.string().default("/srv/mormo-research"),
      max_minutes: z.number().min(5).max(240).default(60),
      max_cost_usd: z.number().positive().max(50).default(3),
      max_trials: z.number().int().min(1).max(20).default(4),
      max_running: z.number().int().min(1).max(5).default(2),
    })
    .prefault({}),
  // The `mormo` command-line client's local socket (src/cli.ts, cli/README.md). Group members can
  // connect; nothing listens on the network.
  cli: z
    .object({
      enabled: z.boolean().default(true),
      socket: z.string().default("/run/mormo/cli.sock"),
      group: z.string().regex(/^[a-z_][a-z0-9_-]*$/).default("mormo-cli"),
    })
    .prefault({}),
  voice: z
    .object({
      whisper_bin: z.string().default("/opt/whisper/bin/whisper-cli"),
      model: z.string().default("/opt/whisper/models/ggml-large-v3-turbo-q8_0.bin"),
      ffmpeg: z.string().default("/usr/bin/ffmpeg"),
      threads: z.number().int().min(1).max(64).default(16),
      // English first; auto-detect only when the English pass comes back low-confidence ("" turns that off).
      language: z.string().default("en"),
      fallback_language: z.string().default("auto"),
      // whisper's initial prompt, so words it doesn't know transcribe as spelled; names from saved notes are added.
      vocabulary: z
        .array(z.string())
        .default(["Mormo", "Pasiphae", "Mysafe", "Ganymede", "Callisto", "Jovitrack", "Aave", "wstETH", "Safe", "Signal", "Verizon", "CPD", "Proton", "Turo"]),
    })
    .prefault({}),
  vault: z
    .object({
      path: z.string().default("/var/lib/mormo/vault"),
      mac_path: z.string().default("/Users/hen/Mormo"),
      obsidian_vault: z.string().default("Mormo"),
    })
    .default({ path: "/var/lib/mormo/vault", mac_path: "/Users/hen/Mormo", obsidian_vault: "Mormo" }),
  wallets: z
    .array(z.object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/), label: z.string(), kind: z.enum(["safe", "eoa"]) }))
    .default([]),
  alerts: z
    .object({
      large_eth: z.number().default(0.5), safe_queue: z.boolean().default(true), safe_api: z.string().url().default("https://api.safe.global/tx-service/eth"),
      // Aave health factor tiers (markets.ts): `aave` for every watched wallet, `aave_wallets` overrides by wallet label or address. Only config sets them; loadConfig checks the order.
      aave: z.object({ notify: z.number().default(1.6), urgent: z.number().default(1.3), critical: z.number().default(1.15) }).prefault({}), aave_wallets: z.record(z.string().min(1), z.object({ notify: z.number().optional(), urgent: z.number().optional(), critical: z.number().optional() })).default({}),
    })
    .prefault({}),
  // A reminder card's snooze choices (src/reminders.ts), in order: "<n>m", "<n>h", "tomorrow HH:MM"
  // and "next week HH:MM" (same weekday), local times in the owner's zone.
  reminders: z
    .object({
      snooze: z
        .array(z.string())
        .min(1)
        .max(8)
        .default(DEFAULT_SNOOZES)
        .refine((l) => l.every((s) => parsePreset(s)) && new Set(l.map((s) => parsePreset(s)?.key)).size === l.length, 'each snooze choice once, as "10m", "1h", "tomorrow 08:00" or "next week 08:00"'),
    })
    .prefault({}),
  duffel: z.object({ token_file: z.string().default("secrets/duffel-token") }).default({ token_file: "secrets/duffel-token" }),
  // Hotel booking through Nuitee/LiteAPI (key in secrets/liteapi-key; a sand_ key is test mode).
  hotels: z
    .object({
      key_file: z.string().default("secrets/liteapi-key"),
      max_booking_usd: z.number().positive().default(1500),
      guest_nationality: z.string().length(2).default("US"),
      // A sand_ key gives test hotels. Off: real searches go to Google Hotels until a production key is set.
      use_sandbox: z.boolean().default(false),
    })
    .default({ key_file: "secrets/liteapi-key", max_booking_usd: 1500, guest_nationality: "US", use_sandbox: false }),
  flightaware: z.object({ key_file: z.string().default("secrets/aeroapi-key") }).default({ key_file: "secrets/aeroapi-key" }),
  coinbase: z.object({ key_file: z.string().default("secrets/coinbase-key.json") }).default({ key_file: "secrets/coinbase-key.json" }),
  massive: z.object({ key_file: z.string().default("secrets/massive-key") }).default({ key_file: "secrets/massive-key" }), trades: z.object({ price_ttl_seconds: z.number().int().min(30).default(300), chains: z.array(z.object({ name: z.string().regex(/^[a-z0-9-]+$/i), rpc_url: z.string().url(), explorer: z.string().url().optional(), native: z.string().default("ETH"), log_range: z.number().int().min(100).default(10_000) })).default([]) }).prefault({}), // trades: src/trades/chain.ts says why a listed chain's RPC is read
  // Anthropic's own web search and page reading, behind Mormo's (search_web, browse_page). Off: only Mormo's.
  web: z.object({ anthropic: z.boolean().default(true) }).prefault({}),
  flights: z.object({ serpapi_key_file: z.string().default("secrets/serpapi-key") }).default({ serpapi_key_file: "secrets/serpapi-key" }),
  news: z.object({ guardian_key_file: z.string().default("secrets/guardian-key") }).default({ guardian_key_file: "secrets/guardian-key" }),
  spend: z
    .object({ daily_alert_usd: z.number().positive().default(60) })
    .default({ daily_alert_usd: 60 }),
  // fleet_status: checked and recorded every interval_minutes (in code, no model).
  fleet: z
    .object({
      interval_minutes: z.number().int().min(1).default(5),
      retain_days: z.number().int().min(1).default(90),
      targets: z.array(FleetTarget).prefault([...FLEET_DEFAULT]),
    })
    .prefault({}),
  // The self-custody ETH/USDC trading bot (needs [chain]). Off by default; once on, idle until set up and started. The
  // limits can be tightened here but not loosened past the owner's: 10% daily loss, 20 trades/day.
  bot: z
    .object({
      enabled: z.boolean().default(false),
      run_hours: z.number().min(1).max(72).default(24),
      max_gas_gwei: z.number().positive().max(200).default(30),
      gas_reserve_eth: z.number().min(0.002).default(0.01),
      daily_loss: z.number().positive().max(0.1).default(0.1),
      max_trades_per_day: z.number().int().min(1).max(20).default(20),
      // Never sent to, never used as the withdrawal address; resolved through the node at setup.
      never_link: z.array(z.string()).default([]),
    })
    .prefault({}),
  // The machine Mormo runs on (src/host.ts). name: how prompts, alerts and pages refer to it
  // (empty: the short hostname). updates_file: the host updater's report (deploy/host), read by
  // Health and the fleet's host target; nothing happens while it doesn't exist.
  host: z
    .object({
      name: z.string().default(""),
      updates_file: z.string().default("/var/lib/mormo-host-update/status.json"),
    })
    .prefault({}),
  // The weekly package update ships by itself when it's routine (src/autoship.ts). Off: it asks.
  updates: z.object({ auto_ship: z.boolean().default(true) }).prefault({}),
  // Mormo's own search data (docs/own-search.md), kept by the data worker and only read here.
  // Without it, search_web goes straight to Google.
  data: z.object({ dir: z.string().default("/srv/mormo-data") }).prefault({}),
  // Second users' portal (src/portal.ts). guest_ips: the tailnet addresses of devices shared
  // with a portal user. Requests from them reach only the portal's pages even without a
  // session cookie, so unsigned paths like /status stay the owner's.
  portal: z
    .object({
      guest_ips: z.array(z.string().regex(/^(100\.\d{1,3}\.\d{1,3}\.\d{1,3}|fd7a:115c:a1e0:[0-9a-f:]+)$/i)).default([]),
    })
    .prefault({}),
  // The owner's private app (src/app.ts). password_login = false turns username and password
  // sign-in off entirely (src/app-password.ts): no form, no set links, no password sign-ins.
  app: z
    .object({
      password_login: z.boolean().default(true),
    })
    .prefault({}),
  // The chat app (chat/, docs/chat-app-run.md), a separate service Mormo only administers through
  // its admin socket. public_url is the app's https origin, used to build the invite links texted
  // to the owner. Off unless present.
  chat: z
    .object({
      admin_socket: z.string().default("/run/chat/admin.sock"),
      public_url: z.string().url().refine((u) => u.startsWith("https://"), "https only"),
    })
    .optional(),
  // Optional Safe Transaction Service API key, for the queue watcher (more frequent checks).
  safe_api_key_file: z.string().default("secrets/safe-api-key"),
  backup: z
    .object({
      bucket: z.string().default("pasiphae-mormo-backups"),
      key_file: z.string().default("secrets/gcs-backup-key.json"),
      recipient: z.string().describe("age public key; the private key stays on the owner's Mac"),
      time: z.string().regex(/^\d{2}:\d{2}$/).default("03:30"),
    })
    .optional(),
  pushover: z.object({ token_file: z.string(), user_file: z.string() }).optional(),
  jovitrack: z.object({ base_url: z.string().url(), token_file: z.string() }).optional(),
  chain: z.object({ rpc_url: z.string().url() }).optional(),
  google: z.array(GoogleAccount).default([]),
  imap: z.array(ImapAccount).default([]),
  ics: z.array(IcsCalendar).default([]),
  // The fact check (src/agent/factcheck.ts): a separate cheap model call on replies that state
  // facts about the world without looking anything up; it sends the draft back for one verify
  // pass. A failed or slow check lets the draft go. enabled = false turns it off entirely.
  fact_check: z
    .object({
      enabled: z.boolean().default(true),
      model: z.string().default("claude-haiku-5-5"),
      timeout_ms: z.number().int().min(1000).max(60_000).default(8_000),
    })
    .prefault({}),
  // This install's own additions to the style guide (docs/style-guide.md) for published pages:
  // a markdown file, relative to the vault (e.g. "notes/style.md") or absolute. Empty: the
  // repo's guide alone. Read once at start, into the system prompt (src/agent/publish-style.ts).
  style: z.object({ file: z.string().default("") }).prefault({}),
});

export type Config = z.infer<typeof Config> & { home: string };
export type GoogleAccountConfig = z.infer<typeof GoogleAccount>;
export type ImapAccountConfig = z.infer<typeof ImapAccount>;
export type IcsCalendarConfig = z.infer<typeof IcsCalendar>;
export type FleetTargetConfig = z.infer<typeof FleetTarget>;

export function mormoHome(): string {
  return resolve(process.env.MORMO_HOME ?? join(homedir(), ".mormo"));
}

export function loadConfig(): Config {
  const home = mormoHome();
  const path = process.env.MORMO_CONFIG ?? join(home, "config.toml");
  const raw = existsSync(path) ? parse(readFileSync(path, "utf8")) : {};
  const parsed = Config.parse(raw);
  const cfg = { ...parsed, timezone: parsed.owner.timezone ?? parsed.timezone };
  if (!isZone(cfg.timezone)) throw new Error(`config: timezone "${cfg.timezone}" is not an IANA time zone`);
  setLocalLabel(cfg.timezone, cfg.owner.local_label);
  setHostName(cfg.host.name);
  // The default host target is named after this host, so its history keeps one name.
  if (!(raw as { fleet?: { targets?: unknown } }).fleet?.targets)
    cfg.fleet.targets = cfg.fleet.targets.map((t) => (t.kind === "host" && t.name === "host" ? { ...t, name: hostFleetName(), label: hostName() } : t));

  const names = [...cfg.google.filter((g) => g.mail), ...cfg.imap].map((a) => a.name);
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) throw new Error(`config: mail account name "${dup}" is used twice`);
  const fleet = cfg.fleet.targets.map((t) => t.name);
  const fdup = fleet.find((n, i) => fleet.indexOf(n) !== i);
  if (fdup) throw new Error(`config: fleet target name "${fdup}" is used twice`);

  if (cfg.channel.kind === "signal" && !cfg.signal) throw new Error("config: [signal] is required when channel.kind = \"signal\"");
  if (cfg.channel.kind !== "console" && cfg.signal && cfg.signal.allowed_numbers.length + cfg.signal.allowed_uuids.length === 0)
    throw new Error("config: signal.allowed_numbers or signal.allowed_uuids must name the owner");
  if (cfg.channel.kind === "imessage" && !cfg.imessage) throw new Error("config: [imessage] is required when channel.kind = \"imessage\"");
  for (const [who, t] of [["alerts.aave", cfg.alerts.aave] as const, ...Object.entries(cfg.alerts.aave_wallets).map(([w, o]) => [`alerts.aave_wallets."${w}"`, mergeTiers(cfg.alerts.aave, o)] as const)]) {
    const bad = aaveTierProblem(t);
    if (bad) throw new Error(`config: ${who}: ${bad}`);
  }
  return { ...cfg, home };
}

export type AaveTiers = { notify: number; urgent: number; critical: number };
export type AaveAlertConfig = Pick<Config["alerts"], "aave" | "aave_wallets">;

/** Why a set of tiers is unusable, or undefined. Below 1.0 the position is already being liquidated. */
export function aaveTierProblem(t: AaveTiers): string | undefined {
  if (![t.notify, t.urgent, t.critical].every((x) => Number.isFinite(x) && x > 1)) return "every tier must be above 1.0";
  if (!(t.critical < t.urgent && t.urgent < t.notify)) return "tiers must be ordered critical < urgent < notify";
  return undefined;
}

function mergeTiers(base: AaveTiers, o: Partial<AaveTiers>): AaveTiers {
  return { notify: o.notify ?? base.notify, urgent: o.urgent ?? base.urgent, critical: o.critical ?? base.critical };
}

/** The tiers for one watched wallet: an override keyed by its address wins over one keyed by its label. */
export function aaveTiersFor(c: AaveAlertConfig, w: { address: string; label: string }): AaveTiers {
  const entries = Object.entries(c.aave_wallets).map(([k, v]) => [k.toLowerCase(), v] as const);
  const o = entries.find(([k]) => k === w.address.toLowerCase())?.[1] ?? entries.find(([k]) => k === w.label.toLowerCase())?.[1];
  return o ? mergeTiers(c.aave, o) : c.aave;
}

/** Read a secret file, refusing ones other users can read. */
export function readSecret(cfg: Config, file: string): string {
  const path = resolve(cfg.home, file);
  const mode = statSync(path).mode & 0o777;
  if (mode & 0o077) throw new Error(`secret ${path} is readable by others (mode ${mode.toString(8)}); chmod 600 it`);
  return readFileSync(path, "utf8").trim();
}

export function secretPath(cfg: Config, file: string): string {
  return resolve(cfg.home, file);
}
