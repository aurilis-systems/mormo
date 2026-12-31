# Mormo's own search

`search_web` tries sources Mormo keeps or can ask directly, and goes to Google last, because Google's
results come through SerpApi and its searches are counted by the month.

| Order | Source | Answers | Code |
|---|---|---|---|
| 1 | The same search in the last 12 hours (1 hour for news) | Anything asked twice | `search_cache` table |
| 2 | GitHub, npm, PyPI | Searches that name one of them | `src/integrations/code-registries.ts` |
| 3 | Map data: every named US place in OpenStreetMap | A place by name, or a kind of place in an area | `src/data/places.ts` |
| 4 | Wikipedia | What something is, its official site, and a link to the live article | `src/data/reference.ts` |
| 5 | Google, through SerpApi | Everything else | `src/integrations/websearch.ts` |

Each of ours answers only when it plainly has what was asked: every word that says which place must match,
and the place must have a website to confirm on. Rankings, prices, reviews and news always go to Google. The
model is told which source answered, and can ask Google instead (`where: google`).

Weather and water have their own tools and never need a search: `weather` asks the National Weather Service,
and `water_conditions` asks NOAA's buoys and tide tables and the US Geological Survey's gauges.

## Wikipedia

Mormo keeps the text of every English Wikipedia article. The `wikipedia` tool reads one by its title, or finds
articles by their title, other names and opening lines. Every result links to the live article, which Mormo
opens (`browse_page`) for anything recent, and for tables and infoboxes: the copy leaves those out.

## The data

A separate service, `mormo-data`, downloads and rebuilds the data in `/srv/mormo-data`. Mormo only reads it.

| Data | From | Rebuilt |
|---|---|---|
| Places | [Geofabrik](https://download.geofabrik.de/north-america/us.html), a file per state | Every 7 days |
| Wikipedia | [Wikimedia's search dump](https://dumps.wikimedia.org/other/cirrus_search_index/) | Every 30 days |

It runs as its own user at the lowest priority, and can't reach Mormo's files, the tailnet or anything
private. It installs no packages: the readers are our own code (`src/data/`). A new build replaces the old one
only when it's complete and not much smaller. If one fails, the old data stays in use, it tries again the next
day, and you get an alert once the data is really out of date.

`updates.sh` sets it up ([the host](host.md#updates)). The first build is a download of about 55 GB and takes
an hour or two; what's kept is about 25 GB, and twice that during a refresh.

    sudo systemctl start --no-block mormo-data    # build what's due now
    journalctl -u mormo-data -f                   # watch it

**Limits:** volunteers keep the map, so a small shop may be missing, closed or without hours. Only US places are
covered. The credit "© OpenStreetMap contributors" has to stay with map results (its licence is the ODbL);
Wikipedia's text is CC BY-SA.
