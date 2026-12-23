# miro landing page

The public page for miro: what it is, a tour of the web app, the Morning Call, the real overnight
shift, and how to set it up. It is a plain static site (HTML, CSS and JavaScript, no build step).
miro itself runs on each developer's own computer (`npm run ui`); this page is the only part on the web.

## Deploy on Vercel

1. New Project → import `akkki007/miro`.
2. **Root Directory:** `landing`. **Framework Preset:** Other. Leave the build command and output directory empty.
3. Deploy. The page is served from the folder as it is.

## Preview locally

Any static server pointed at this folder works, for example `npx serve landing`. Opening
`index.html` straight from disk does not, because the page loads `data/run.json` with `fetch`.

## Where the content comes from

- `css/app.css`, `fonts/`, `img/` (except `img/shots/`), `vendor/`, `js/site/tower.js` and `js/site/proof.js` are copies from the web app (`src/ui/public/`), so both look the same. Copy them again if the web app changes.
- `data/run.json` is the web app's data for the demo run `a1-check`.
- `reports/` holds copies of the real reports `reports/a1-check.html` and `reports/overnight-2*.html`, byte for byte.
- `img/shots/` are screenshots of the real web app and of the `overnight-2` shift report.
- The Morning Call text is what `shiftBriefing()` in `src/reporter/voiceBriefing.ts` says for `overnight-2`.
- `css/landing.css` and `js/landing.js` are the landing page's own parts.
