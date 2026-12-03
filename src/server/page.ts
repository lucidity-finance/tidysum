import { readFileSync } from "node:fs";

// The admin page: what is costing the user money, the proposals that would fix it, connections
// (link a new one, repair or remove one), and the account and card comparisons behind the
// findings. Plain HTML, CSS and JS in ./web, read once at startup and served as separate files so
// the CSP can forbid inline scripts. No build step.

const read = (name: string) => readFileSync(new URL(`./web/${name}`, import.meta.url), "utf8");

export const INDEX_HTML = read("index.html");
export const APP_CSS = read("app.css");
export const APP_JS = read("app.js");
export const FAVICON_SVG = read("favicon.svg");
/** Add to Home Screen on a phone (decision 0018): the app's name, colours and icons. */
export const MANIFEST = read("manifest.webmanifest");
export const ICONS = Object.fromEntries(
  [180, 192, 512].map((size) => [
    `/icon-${size}.png`,
    readFileSync(new URL(`./web/icon-${size}.png`, import.meta.url)),
  ]),
);
/** Source Serif 4 (SIL Open Font License, see web/OFL.txt), for headings. */
export const SERIF_WOFF2 = readFileSync(new URL("./web/source-serif-4.woff2", import.meta.url));
