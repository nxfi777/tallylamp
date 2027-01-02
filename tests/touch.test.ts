import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_SCALE, TYPING_START, TouchGestures, centredOn, clampPoint, clampView, diffTyped, fieldAt, fitScale,
  keyFor, openingScale, pageSizeFor, panBy, pointerGain, reveal, revealField, toRemote, zoomAt,
} from "../dashboard/shared/touch.js";
import { FIELD_PROBE, safeFields } from "../src/viewer-fields.js";

/** A page at the size an agent uses, seen on a phone, and one shaped for that phone. */
const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 620 };
const PHONE_PAGE = { width: 500, height: 795 };
const near = (a: number, b: number, by = 0.01) => assert.ok(Math.abs(a - b) <= by, `${a} is not ${b}`);

describe("where a picture sits on a phone", () => {
  it("opens close enough to read a form when the whole page would be too small", () => {
    near(fitScale(DESKTOP, PHONE), 0.305);
    near(openingScale(DESKTOP, PHONE), 390 / 560);
  });

  it("opens at the whole page when that is readable", () => {
    near(openingScale(PHONE_PAGE, PHONE), 0.78);
    near(openingScale(DESKTOP, { width: 1180, height: 700 }), 0.875);
  });

  it("never zooms out past the whole page, in past the limit, or off an edge", () => {
    const wide = clampView({ scale: 0.01, x: -900, y: 9000 }, DESKTOP, PHONE);
    near(wide.scale, fitScale(DESKTOP, PHONE));
    assert.equal(wide.x, 0);
    // The side with room to spare is centred: as much above the page as below it.
    near(wide.y, (DESKTOP.height - PHONE.height / wide.scale) / 2);
    const close = clampView({ scale: 99, x: 9000, y: 9000 }, DESKTOP, PHONE);
    assert.equal(close.scale, MAX_SCALE);
    near(close.x, DESKTOP.width - PHONE.width / MAX_SCALE);
    near(close.y, DESKTOP.height - PHONE.height / MAX_SCALE);
  });

  it("keeps what is under the fingers under them while it zooms", () => {
    const view = centredOn({ x: 640, y: 400 }, 1, DESKTOP, PHONE);
    const at = { x: 120, y: 300 };
    const before = toRemote(view, at);
    const after = toRemote(zoomAt(view, 1.6, at, DESKTOP, PHONE), at);
    near(after.x, before.x);
    near(after.y, before.y);
  });

  it("moves the picture first, and hands on what is left for the page to scroll by", () => {
    const view = clampView({ scale: 1, x: 100, y: 0 }, DESKTOP, PHONE);
    const moved = panBy(view, { x: -40, y: 30 }, DESKTOP, PHONE);
    assert.equal(moved.view.x, 140);
    assert.deepEqual(moved.rest, { x: 0, y: 30 }, "at the top already, so the page takes the 30");
    const edge = panBy({ ...view, y: 20 }, { x: 0, y: 50 }, DESKTOP, PHONE);
    assert.equal(edge.view.y, 0);
    near(edge.rest.y, 30);
  });

  it("keeps the pointer inside the view, with something to see around it", () => {
    const view = clampView({ scale: 1, x: 0, y: 0 }, DESKTOP, PHONE);
    const after = reveal(view, { x: 700, y: 100 }, 56, DESKTOP, PHONE);
    assert.equal(after.x, 700 - 390 + 56);
    assert.equal(after.y, 0);
    assert.deepEqual(reveal(view, { x: 200, y: 200 }, 56, DESKTOP, PHONE), view, "in sight already");
    assert.deepEqual(clampPoint({ x: -5, y: 9999 }, DESKTOP), { x: 0, y: 799 });
  });

  it("shows the whole of the field being typed into, in the strip a sideways phone's keyboard leaves", () => {
    const page = { width: 864, height: 320 };
    const strip = { width: 531, height: 67 };
    const view = { scale: 1, x: 0, y: 40 };
    const email = { x: 254, y: 189, w: 342, h: 42 };
    const tapped = { x: 590, y: 192 };
    const at = revealField(view, email, tapped, 56, page, strip);
    assert.ok(at.x < email.x && at.x + strip.width > email.x + email.w, "from side to side");
    near(at.y + strip.height / 2, email.y + email.h / 2);
    assert.deepEqual(revealField(at, email, tapped, 56, page, strip), at, "and then it stays");

    const wide = { ...email, x: 100, w: 700 };
    assert.ok(revealField(view, wide, tapped, 56, page, strip).x <= wide.x, "one that is too wide, from where it begins");
    const note = { x: 254, y: 40, w: 342, h: 240 };
    near(revealField(view, note, { x: 300, y: 240 }, 56, page, strip).y + strip.height / 2, 240);
    near(revealField({ ...view, y: 100 }, note, { x: 300, y: 10 }, 56, page, strip).y + strip.height / 2, note.y);
  });

  it("asks for a page the phone's own shape, no narrower than Chrome's window goes", () => {
    assert.deepEqual(pageSizeFor({ width: 390, height: 620 }), { width: 500, height: 795 });
    assert.deepEqual(pageSizeFor({ width: 1024, height: 700 }), { width: 1024, height: 700 });
    assert.deepEqual(pageSizeFor({ width: 844, height: 210 }), { width: 844, height: 320 }, "a phone on its side");
  });

  it("aims when the finger is slow and travels when it is fast", () => {
    assert.equal(pointerGain(0), 0.75);
    assert.ok(pointerGain(0.1) < 1);
    assert.ok(pointerGain(0.5) > 1);
    assert.equal(pointerGain(5), 2.4);
  });
});

describe("which gesture the fingers make", () => {
  let said: string[];
  let panned: number;
  let g: TouchGestures;
  const at = (x: number, y = 100) => ({ x, y });
  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout"] });
    said = [];
    panned = 0;
    const note = (name: string) => () => void said.push(name);
    g = new TouchGestures({
      tap: note("tap"), slide: (d: { x: number; y: number }) => void said.push(`slide ${d.x},${d.y}`), slideEnd: note("slideEnd"),
      hold: note("hold"), holdTap: note("holdTap"), holdSlide: (d: { x: number; y: number }) => void said.push(`holdSlide ${d.x},${d.y}`), holdEnd: note("holdEnd"),
      twoFingerTap: note("twoFingerTap"), pan: (d: { y: number }) => { said.push("pan"); panned += d.y; }, pinch: note("pinch"), panEnd: note("panEnd"), cancel: note("cancel"),
    });
  });
  afterEach(() => mock.timers.reset());

  it("a touch that stays put is a tap, even with a little wobble", () => {
    g.down(1, at(100), 0);
    g.move(1, at(104), 30);
    g.up(1, 80);
    assert.deepEqual(said, ["tap"]);
  });

  it("one that travels is a slide, and only the 8 points it took to tell are left out", () => {
    g.down(1, at(100), 0);
    g.move(1, at(116), 20);
    g.move(1, at(124), 40);
    g.up(1, 60);
    assert.deepEqual(said, ["slide 8,0", "slide 8,0", "slideEnd"]);
    said.length = 0;
    // A flick on a busy phone, all of it in one step.
    g.down(1, at(100, 100), 0);
    g.move(1, at(100, 164), 30);
    g.up(1, 31);
    assert.deepEqual(said, ["slide 0,56", "slideEnd"]);
  });

  it("one that rests is a hold, and then either a right click or a drag", () => {
    g.down(1, at(100), 0);
    mock.timers.tick(450);
    g.up(1, 460);
    assert.deepEqual(said, ["hold", "holdTap"]);
    said.length = 0;
    g.down(1, at(100), 0);
    mock.timers.tick(450);
    g.move(1, at(116), 470);
    g.move(1, at(121), 490);
    g.up(1, 500);
    assert.deepEqual(said, ["hold", "holdSlide 8,0", "holdSlide 5,0", "holdEnd"]);
  });

  it("aiming slowly is not a hold: the wait starts again each time the finger wanders", () => {
    g.down(1, at(100), 0);
    for (const [x, t] of [[104, 300], [100, 600], [104, 900]] as const) {
      mock.timers.tick(300);
      g.move(1, at(x), t);
    }
    assert.deepEqual(said, []);
    mock.timers.tick(450);
    assert.deepEqual(said, ["hold"]);
  });

  it("two fingers pan or pinch, never both, and a quick touch with two is a tap of its own", () => {
    g.down(1, at(100), 0);
    g.down(2, at(200), 5);
    g.up(2, 90);
    g.up(1, 95);
    assert.deepEqual(said, ["twoFingerTap"]);

    said.length = 0;
    g.down(1, at(100), 0);
    g.down(2, at(200), 5);
    for (let i = 1; i <= 4; i++) { g.move(1, at(100, 100 + i * 10), i * 16); g.move(2, at(200, 100 + i * 10), i * 16); }
    // Spreading the fingers halfway through a scroll does not turn it into a zoom.
    for (let i = 1; i <= 4; i++) { g.move(1, at(100 - i * 10, 140), 80 + i * 16); g.move(2, at(200 + i * 10, 140), 80 + i * 16); }
    g.up(1, 200);
    g.up(2, 205);
    assert.ok(said.includes("pan") && !said.includes("pinch"), said.join());
    assert.equal(said.filter((s) => s === "panEnd").length, 1, "the second finger to lift ends nothing");
    assert.equal(Math.round(panned), 32, "40 points, without the 8 it took to tell");

    said.length = 0;
    g.down(1, at(100), 0);
    g.down(2, at(200), 5);
    for (let i = 1; i <= 4; i++) { g.move(1, at(100 - i * 8), i * 16); g.move(2, at(200 + i * 8), i * 16); }
    g.up(1, 200);
    g.up(2, 205);
    assert.ok(said.includes("pinch") && !said.includes("pan"), said.join());
  });

  it("a second finger ends a slide, and the one left behind does nothing", () => {
    g.down(1, at(100), 0);
    g.move(1, at(116), 20);
    g.move(1, at(126), 30);
    g.down(2, at(220), 40);
    g.up(2, 600);
    g.move(1, at(160), 620);
    g.up(1, 640);
    assert.deepEqual(said, ["slide 8,0", "slide 10,0", "slideEnd"]);
  });

  it("says so when the system takes the touch away, and no hold follows", () => {
    g.down(1, at(100), 0);
    g.cancel(1);
    mock.timers.tick(1000);
    assert.deepEqual(said, ["cancel"]);
    said.length = 0;
    g.down(1, at(100), 0);
    g.dispose();
    mock.timers.tick(1000);
    assert.deepEqual(said, []);
  });
});

describe("what a phone's keyboard did to the box", () => {
  const after = (text: string) => diffTyped(TYPING_START, TYPING_START + text);

  it("sees typing, deleting and a corrected word", () => {
    assert.deepEqual(after("h"), { removed: 0, added: "h" });
    assert.deepEqual(diffTyped("_ hi", "_ h"), { removed: 1, added: "" });
    assert.deepEqual(diffTyped("_ teh", "_ the "), { removed: 2, added: "he " });
    assert.deepEqual(diffTyped("_ same", "_ same"), { removed: 0, added: "" });
  });

  it("counts an emoji as the one character a Backspace takes, and never sends half of it", () => {
    assert.deepEqual(diffTyped("_ 👨‍👩‍👧", "_ "), { removed: 1, added: "" });
    assert.deepEqual(diffTyped("_ 😀", "_ 😁"), { removed: 1, added: "😁" }, "the two share their first half");
  });

  it("retypes what follows a change in the middle, so the page ends up the same", () => {
    assert.deepEqual(diffTyped("_ abcd", "_ aXcd"), { removed: 3, added: "Xcd" });
  });

  it("starts with something to delete, a letter at a time, and ready for a new word", () => {
    assert.match(TYPING_START, /^(\S ){8,}$/);
  });
});

describe("a character as the key that types it", () => {
  it("names letters, digits and signs the way a US keyboard does", () => {
    assert.deepEqual(keyFor("a"), { key: "a", code: "KeyA", windowsVirtualKeyCode: 65, text: "a", modifiers: 0 });
    assert.deepEqual(keyFor("A"), { key: "A", code: "KeyA", windowsVirtualKeyCode: 65, text: "A", modifiers: 8 });
    assert.deepEqual(keyFor("2"), { key: "2", code: "Digit2", windowsVirtualKeyCode: 50, text: "2", modifiers: 0 });
    assert.deepEqual(keyFor("@"), { key: "@", code: "Digit2", windowsVirtualKeyCode: 50, text: "@", modifiers: 8 });
    assert.equal(keyFor(" ").modifiers, 0);
    assert.equal(keyFor("_").modifiers, 8);
  });

  it("presses Enter and Tab, and types what no US key has", () => {
    assert.deepEqual([keyFor("\n").key, keyFor("\n").text], ["Enter", "\r"]);
    assert.deepEqual([keyFor("\t").key, keyFor("\t").text], ["Tab", undefined]);
    for (const ch of ["é", "你", "😀"]) assert.deepEqual(keyFor(ch), { key: ch, text: ch, modifiers: 0 });
  });
});

describe("which field a finger landed on", () => {
  const box = { x: 100, y: 100, w: 200, h: 30, kind: "email" };
  const inner = { x: 110, y: 105, w: 60, h: 20, kind: "search" };

  it("takes the one underneath, the smallest when they nest, and a near miss", () => {
    assert.equal(fieldAt([box], { x: 150, y: 110 }), box);
    assert.equal(fieldAt([box, inner], { x: 120, y: 110 }), inner);
    assert.equal(fieldAt([box], { x: 150, y: 136 }, 10), box);
    assert.equal(fieldAt([box], { x: 150, y: 150 }, 10), null);
    const below = { ...box, y: 134 };
    assert.equal(fieldAt([box, below], { x: 150, y: 129 }, 10), box, "a hit counts for more than a near miss");
  });

  it("passes on what the page said only when it makes sense", () => {
    const good = { x: 1, y: 2, w: 3, h: 4, kind: "numeric", on: true, secret: true };
    assert.deepEqual(safeFields([good, { ...good, on: "yes", secret: 1, value: "hunter2" }]), [good, { x: 1, y: 2, w: 3, h: 4, kind: "numeric" }]);
    assert.deepEqual(safeFields([null, 7, { ...good, x: "1" }, { ...good, w: Infinity }, { ...good, kind: "<b>" }]), []);
    assert.deepEqual(safeFields({ length: 1, 0: good }), []);
    assert.equal(safeFields(Array.from({ length: 5000 }, () => good)).length, 100);
    assert.doesNotThrow(() => new Function(`return ${FIELD_PROBE}`), "it is sent as text, so nothing else parses it");
  });
});
