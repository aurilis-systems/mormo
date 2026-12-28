import { test } from "node:test";
import assert from "node:assert/strict";
import { dropTitleHeading, renderPage } from "../src/pages.js";

const TITLE = "Hen's itinerary (12/20 to 1/1)";

test("dropTitleHeading: a leading H1 matching the title is dropped", () => {
  assert.equal(dropTitleHeading(TITLE, "# Hen's itinerary (12/20 to 1/1)\n\nDay one."), "\nDay one.");
  // Formatting, case, spacing, curly quotes and trailing punctuation don't stop the match.
  assert.equal(dropTitleHeading(TITLE, "#  **hen’s  Itinerary** (12/20 to 1/1):  \nDay one."), "Day one.");
  assert.equal(dropTitleHeading(TITLE, "Hen's itinerary (12/20 to 1/1)\n===\nDay one."), "Day one.");
});

test("dropTitleHeading: a leading H2 matching the title is dropped", () => {
  assert.equal(dropTitleHeading(TITLE, "## Hen's itinerary (12/20 to 1/1) ##\nDay one."), "Day one.");
  assert.equal(dropTitleHeading(TITLE, "Hen's itinerary (12/20 to 1/1)\n---\nDay one."), "Day one.");
});

test("dropTitleHeading: a different first heading, or an H3, is kept", () => {
  for (const md of [
    "# Packing list\n\n# Hen's itinerary (12/20 to 1/1)",
    "### Hen's itinerary (12/20 to 1/1)\nx",
    "# Hen's itinerary (12/20 to 1/2)\nx",
    "Intro.\n\n# Hen's itinerary (12/20 to 1/1)",
  ]) {
    assert.equal(dropTitleHeading(TITLE, md), md);
  }
});

test("dropTitleHeading: a body with no heading is unchanged", () => {
  for (const md of ["Day one.\nDay two.", "", "\n\n", "- Hen's itinerary (12/20 to 1/1)\n---"]) assert.equal(dropTitleHeading(TITLE, md), md);
});

test("dropTitleHeading: leading blank lines before the heading are handled", () => {
  assert.equal(dropTitleHeading(TITLE, "\n\n  \r\n# Hen's itinerary (12/20 to 1/1)\r\nDay one."), "Day one.");
});

test("renderPage: the title shows once when the body repeats it", () => {
  const html = renderPage(TITLE, "# Hen's itinerary (12/20 to 1/1)\n\nDay one.", { public: true });
  assert.equal(html.match(/<h1>/g)?.length, 1);
  assert.ok(html.includes("<p>Day one.</p>"));
  assert.equal(renderPage(TITLE, "# Packing list\n\nx").match(/<h1>/g)?.length, 2, "a different heading stays");
});
