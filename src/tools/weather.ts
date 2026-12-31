import { z } from "zod";
import { defineTool, untrusted, type ToolDef } from "./types.js";
import { waterNear } from "../integrations/water.js";
import { forecast, geocode, resolvePlace, usState, type Place } from "../integrations/weather.js";

const titleCase = (s: string) => s.replace(/\b\p{L}/gu, (c) => c.toUpperCase());

const spot = {
  place: z.string().min(2).max(80).describe("'City, ST' or 'Neighbourhood, City'; for an exact spot (a hotel) also pass latitude/longitude"),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
};
interface Spot {
  place: string;
  latitude?: number;
  longitude?: number;
}

async function locate(i: Spot): Promise<{ place: Place; approximate?: string }> {
  if (i.latitude !== undefined && i.longitude !== undefined) {
    // The name only says which country (and so which forecast service and units) the spot is in.
    // A named US state settles that even when the geocoder doesn't know the place, so a spot in
    // "St. Augustine Beach, FL" still gets the NWS and °F.
    const state = usState(i.place);
    const near = state ? (await resolvePlace(i.place))?.place : (await geocode(i.place))[0];
    const us = state ? { country: "United States", countryCode: "US", region: near?.region ?? titleCase(state) } : undefined;
    return { place: { name: i.place, country: near?.country ?? "", countryCode: near?.countryCode ?? "", region: near?.region, ...us, latitude: i.latitude, longitude: i.longitude, timezone: near?.timezone ?? "auto" } };
  }
  const r = await resolvePlace(i.place);
  if (!r) throw new Error(`couldn't find ${i.place}`);
  return r;
}

const weather = defineTool({
  name: "weather",
  description:
    "Current forecast for a place: official US National Weather Service forecasts and active warnings for US places, Open-Meteo elsewhere. Give a place like 'Burlington, VT', 'Williamsburg, Brooklyn' or 'Lisbon'. days: how many days ahead (1-7); hours: an hour-by-hour list for the next N hours (0 for none). Use this for any weather question, and for weather in briefs and wires; mention active alerts first.",
  input: z.object({
    ...spot,
    days: z.number().int().min(1).max(7).default(3),
    hours: z.number().int().min(0).max(48).default(0),
  }),
  async run(i) {
    const { place, approximate } = await locate(i);
    const f = await forecast(place, i.days, i.hours);
    return untrusted("weather", { ...f, approximate });
  },
});

const water = defineTool({
  name: "water_conditions",
  description:
    "Water temperature, waves and the next tides near a US place, straight from the instruments: NOAA's buoys and coastal stations, NOAA's tide predictions, and US Geological Survey gauges in lakes and rivers. Use it before searching for anything like 'how warm is the water' or 'when is high tide'. Each reading has its station, distance and time: say which one you used, prefer the same body of water over a nearer river, and don't pass off a far one as the place's own. Lakes often have no gauge in winter.",
  input: z.object({ ...spot }),
  async run(i, ctx) {
    const { place, approximate } = await locate(i);
    // Within half a mile: near enough for a gauge, and not the owner's street.
    const at = (n: number) => Math.round(n * 100) / 100;
    const w = await waterNear(at(place.latitude), at(place.longitude), ctx.now());
    return untrusted("water_conditions", { place: [place.name, place.region].filter(Boolean).join(", "), timezone: place.timezone, approximate, ...w });
  },
});

export const WEATHER_TOOLS: ToolDef[] = [weather, water] as ToolDef[];
