import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

// What the data worker (worker.ts) says about the search data it keeps, for Mormo to read.

export const DATASETS = {
  places: { file: "places.db", every_days: 7, label: "Map data (OpenStreetMap)" },
  reference: { file: "reference.db", every_days: 30, label: "Wikipedia and official sites" },
} as const;
export type DatasetName = keyof typeof DATASETS;

const Entry = z.object({
  /** When the data in use was started. Missing until a first build works. */
  at: z.number().optional(),
  rows: z.number().optional(),
  bytes: z.number().optional(),
  took_s: z.number().optional(),
  tried_at: z.number(),
  /** Why the last try failed. */
  error: z.string().max(600).optional(),
});
const ManifestSchema = z.object({ places: Entry.optional(), reference: Entry.optional() });
export type Manifest = z.infer<typeof ManifestSchema>;

export function readManifest(dir: string): Manifest {
  try {
    return ManifestSchema.parse(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")));
  } catch {
    return {};
  }
}
