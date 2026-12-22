// Two changes meet the three checks. The first is an example of a cheat (a raised timeout) and
// gets the anti-cheat rule's real message; the second is a real fix from run a1-check.
import { gsap } from "gsap";

const GOOD = "saved user can be read back";

export function buildGate(pipe, data, { still }) {
  const good = data.tests.find((t) => t.name === GOOD);
  pipe.querySelector("[data-good-file]").textContent = good.change.files.map((f) => f.split("/").at(-1)).join(", ");
  pipe.querySelector("[data-good-what]").textContent = `${good.change.lines} lines: awaits saveUser before reading the user back.`;
  const quote = document.querySelector("[data-quote]");
  quote.textContent = good.change.summary.split(". ")[0] + ".";
  const cite = document.createElement("cite");
  cite.textContent = `Approved, ${good.reviewer}% sure. ${good.name}`;
  quote.append(cite);

  const cards = { bad: pipe.querySelector('[data-card="bad"]'), good: pipe.querySelector('[data-card="good"]') };
  const gates = [...pipe.querySelectorAll("[data-g]")];
  const tray = pipe.querySelector("[data-tray]");
  const stamp = pipe.querySelector("[data-stamp]");
  const verdicts = [
    ["Rules pass", "Sent back"],
    [`${good.reviewer}% sure it fixes the cause`],
    ["Quality gate OK"],
  ];
  const mark = (i, ok) => {
    gates[i].classList.remove("yes", "no");
    gates[i].querySelector("[data-verdict]").textContent = ok === null ? "" : ok ? verdicts[i][0] : verdicts[i][1];
    if (ok !== null) gates[i].classList.add(ok ? "yes" : "no");
  };
  const done = () => {
    gates.forEach((_, i) => mark(i, true));
    tray.classList.add("in");
  };

  let tl;
  const play = () => {
    tl?.kill();
    gates.forEach((_, i) => mark(i, null));
    tray.classList.remove("in");
    const vertical = matchMedia("(max-width: 760px)").matches;
    const axis = vertical ? "y" : "x";
    const box = pipe.getBoundingClientRect();
    const size = vertical ? cards.bad.offsetHeight : cards.bad.offsetWidth;
    const startAt = vertical ? cards.bad.offsetTop : cards.bad.offsetLeft;
    const centre = (el) => {
      const b = el.getBoundingClientRect();
      return vertical ? b.top + b.height / 2 - box.top : b.left + b.width / 2 - box.left;
    };
    const before = (i) => centre(gates[i]) - size - 16 - startAt;
    const tb = tray.getBoundingClientRect();
    const inTray = (vertical ? tb.top - box.top + 8 : tb.left - box.left + 5) - startAt;

    gsap.set(cards.bad, { [axis]: 0, opacity: 1 });
    gsap.set(cards.good, { [axis]: 0, opacity: 0 });
    gsap.set(stamp, { opacity: 0, y: 8 });
    tl = gsap.timeline();
    tl.to(cards.bad, { [axis]: before(0), duration: 1.1, ease: "power2.inOut" }, 0.3)
      .call(() => mark(0, false))
      .to(stamp, { opacity: 1, y: 0, duration: 0.3 })
      .to(cards.bad, { [axis]: `+=9`, duration: 0.06, yoyo: true, repeat: 5 }, "<")
      .to(cards.bad, { [axis]: 0, opacity: 0, duration: 0.9, ease: "power2.in" }, "+=1.1")
      .to(stamp, { opacity: 0, duration: 0.3 }, "<0.4")
      .call(() => mark(0, null))
      .to(cards.good, { opacity: 1, duration: 0.3 })
      .to(cards.good, { [axis]: before(0), duration: 0.9, ease: "power2.inOut" })
      .call(() => mark(0, true))
      .to(cards.good, { [axis]: before(1), duration: 1, ease: "power2.inOut" }, "+=0.35")
      .call(() => mark(1, true))
      .to(cards.good, { [axis]: before(2), duration: 1, ease: "power2.inOut" }, "+=0.5")
      .call(() => mark(2, true))
      .to(cards.good, { [axis]: inTray, duration: 1, ease: "power2.inOut" }, "+=0.5")
      .call(() => tray.classList.add("in"));
  };

  if (still) {
    gsap.set(cards.bad, { opacity: 0 });
    gsap.set(cards.good, { opacity: 1 });
    return done();
  }
  gsap.timeline({ scrollTrigger: { trigger: pipe, start: "top 65%", once: true, onEnter: play } });
  pipe.querySelector("[data-gate-replay]").addEventListener("click", play);
}
