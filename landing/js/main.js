/**
 * Link destinations, kept in one place. Every <a data-link="key"> gets the
 * matching URL. The same URLs are also written in index.html so the links
 * work without JavaScript.
 */
const REPO = "https://github.com/akkki007/miro";

const LINKS = {
  repo: REPO,
  getStarted: `${REPO}#run-it`,
  issues: `${REPO}/issues`,
};

for (const el of document.querySelectorAll("a[data-link]")) {
  const href = LINKS[el.dataset.link];
  if (href) {
    el.setAttribute("href", href);
  } else {
    console.warn(`No URL configured for data-link="${el.dataset.link}"`);
  }
}
