// Links that finish a booking on the airline's own site, which on the owner's phone open in
// the airline's app (signed in, saved card, miles).

export interface LinkQuery {
  from: string;
  to: string;
  departDate: string;
  returnDate?: string;
  adults: number;
}

/**
 * Links to finish booking on the airline's own site, which on the owner's phone open in
 * the airline's app (signed in, saved card, miles). Delta's app claims /flight-search/
 * book-a-flight (checked in delta.com's apple-app-site-association); United's file isn't
 * readable from here, so its search URL is the website's own.
 */
export function bookingLinks(q: LinkQuery, carriers: string[], _flights: string[] = [], googleUrl?: string) {
  const links: Record<string, string> = {};
  const only = (c: string) => carriers.length > 0 && carriers.every((x) => x === c);
  if (only("UA")) {
    const p = new URLSearchParams({ f: q.from, t: q.to, d: q.departDate, tt: q.returnDate ? "0" : "1", sc: "7", px: String(q.adults), taxng: "1", clm: "7", st: "bestmatches" });
    if (q.returnDate) p.set("r", q.returnDate);
    links.united = `https://www.united.com/en/us/fsr/choose-flights?${p}`;
  }
  if (only("DL")) {
    const p = new URLSearchParams({ tripType: q.returnDate ? "ROUND_TRIP" : "ONE_WAY", fromCity: q.from, toCity: q.to, departureDate: q.departDate, paxCount: String(q.adults) });
    if (q.returnDate) p.set("returnDate", q.returnDate);
    links.delta = `https://www.delta.com/flight-search/book-a-flight?${p}`;
  }
  // Google's own URL for the search (from the results), not one built here.
  if (googleUrl) links.google_flights = googleUrl;
  return links;
}

