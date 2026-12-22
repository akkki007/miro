/**
 * Link destinations, kept in one place. Every <a data-link="key"> gets the
 * matching URL. The same URLs are also written in index.html so the links
 * work without JavaScript.
 */
const REPO = "https://github.com/akkki007/miro";

const LINKS = {
  repo: REPO,
  how: `${REPO}#how-it-works`,
  issues: `${REPO}/issues`,
  license: `${REPO}/blob/main/LICENSE`,
};

for (const el of document.querySelectorAll("a[data-link]")) {
  const href = LINKS[el.dataset.link];
  if (href) {
    el.setAttribute("href", href);
  } else {
    console.warn(`No URL configured for data-link="${el.dataset.link}"`);
  }
}

/** Copy buttons: copy the commands in the target block, without the comment lines. */
for (const button of document.querySelectorAll("button[data-copy-target]")) {
  button.addEventListener("click", async () => {
    const block = document.getElementById(button.dataset.copyTarget);
    if (!block || !navigator.clipboard) return;
    const commands = block.textContent
      .split("\n")
      .filter((line) => line.trim() && !line.trim().startsWith("#"))
      .join("\n");
    try {
      await navigator.clipboard.writeText(commands);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Press Ctrl+C";
    }
    setTimeout(() => {
      button.textContent = "Copy";
    }, 1600);
  });
}
