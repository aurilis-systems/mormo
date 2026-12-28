// HTML-escape. Its own module so src/pages.ts can build its pages with src/ui without the two
// importing each other; pages.ts re-exports it as escapeHtml.
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
