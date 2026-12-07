import { hostname } from "node:os";

// The name of the machine Mormo runs on, as the owner and the model see it in prompts,
// alerts and pages. `[host] name` in the config, else the machine's own short hostname.
// loadConfig sets it once at startup (like the local time label in time.ts).

let configured = "";

export function setHostName(name: string): void {
  configured = name.trim();
}

/** The host's display name: `[host] name`, or the short hostname. */
export function hostName(): string {
  return configured || hostname().split(".")[0] || "the server";
}

/** The host's name as a fleet target name (lowercase letters, digits, dashes; starts with a letter). */
export function hostFleetName(): string {
  const n = hostName().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^[^a-z]+/, "").replace(/-+$/, "");
  return n || "host";
}
