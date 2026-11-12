// Links for finishing a booking with the airline, signed in, with saved card and miles.
//
// Tested on the owner's phone (2026-11-12): any delta.com/flight-search/book-a-flight or
// united.com/…/us/flights link opens the airline's app, but on its booking screen with nothing
// filled in. Neither app takes a search from a link, and Delta's app even swallows its
// prefilled web link. Google Flights' "Book with <airline>" step is the one that carries the
// exact flight over, so it comes first.

export interface LinkQuery {
  from: string;
  to: string;
  departDate: string;
  returnDate?: string;
  adults: number;
}

export function bookingLinks(q: LinkQuery, carriers: string[], _flights: string[] = [], googleUrl?: string) {
  const links: Record<string, string> = {};
  // Google's own URL for the search: pick the flight, then "Book with Delta/United".
  if (googleUrl) links.google_flights = googleUrl;
  const only = (c: string) => carriers.length > 0 && carriers.every((x) => x === c);
  if (only("DL")) links.delta_app = "https://www.delta.com/flight-search/book-a-flight";
  if (only("UA")) {
    links.united_app = "https://www.united.com/en/us/flights";
    // united.com's results page isn't claimed by the app, so this opens prefilled in the browser.
    const p = new URLSearchParams({ f: q.from, t: q.to, d: q.departDate, tt: q.returnDate ? "0" : "1", sc: "7", px: String(q.adults), taxng: "1", clm: "7", st: "bestmatches" });
    if (q.returnDate) p.set("r", q.returnDate);
    links.united_web_prefilled = `https://www.united.com/en/us/fsr/choose-flights?${p}`;
  }
  return links;
}
