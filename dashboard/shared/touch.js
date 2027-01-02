/**
 * Driving a live browser by finger: a pointer moved the way a trackpad moves one, or direct
 * touch, over the same picture a mouse uses, and the phone's own keyboard for typing.
 *
 * Shared by the dashboard and the guest page, and it knows about neither. Each hands it a
 * picture, a place for its buttons and a way to send one viewer message.
 *
 * Two kinds of distance. "Remote" points are CSS pixels of the page being driven, which is what
 * the server clicks on. "css" ones are this screen's. A view's `scale` is css per remote.
 */

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ---------------------------------------------------------------------------------------------
// Where the view sits. No DOM in here or in the two sections after it, so they can be tested.

/** About the width of a sign-in form with its margins. */
const READABLE_WIDTH = 560;
/** Showing everything is fine once text keeps this much of its size. */
const READABLE_SCALE = 0.6;
export const MAX_SCALE = 3;

export const fitScale = (content, room) => Math.min(room.width / content.width, room.height / content.height);

/** The zoom a picture opens at: everything when that is readable, else close enough to read a form. */
export function openingScale(content, room) {
  const fit = fitScale(content, room);
  if (fit >= READABLE_SCALE) return fit;
  return Math.max(fit, Math.min(1, room.width / READABLE_WIDTH));
}

/** Keep the view on the content, centring whichever side has room to spare. */
export function clampView(view, content, room) {
  const scale = clamp(view.scale, Math.min(fitScale(content, room), MAX_SCALE), MAX_SCALE);
  const axis = (at, length, space) => (length <= space ? (length - space) / 2 : clamp(at, 0, length - space));
  return {
    scale,
    x: axis(view.x, content.width, room.width / scale),
    y: axis(view.y, content.height, room.height / scale),
  };
}

export const centredOn = (p, scale, content, room) =>
  clampView({ scale, x: p.x - room.width / scale / 2, y: p.y - room.height / scale / 2 }, content, room);

/** Zoom by `factor`, keeping what is under `at` (css, from the stage's corner) where it is. */
export function zoomAt(view, factor, at, content, room) {
  const scale = clamp(view.scale * factor, Math.min(fitScale(content, room), MAX_SCALE), MAX_SCALE);
  return clampView(
    { scale, x: view.x + at.x / view.scale - at.x / scale, y: view.y + at.y / view.scale - at.y / scale },
    content, room,
  );
}

/**
 * Move the picture with the fingers. `rest` is the css distance the view could not take because
 * it reached its edge: what is left over scrolls the page itself.
 */
export function panBy(view, d, content, room) {
  const next = clampView({ ...view, x: view.x - d.x / view.scale, y: view.y - d.y / view.scale }, content, room);
  const left = (moved, asked) => (Math.abs(asked - moved) < 0.01 ? 0 : asked - moved);
  return {
    view: next,
    rest: { x: left((view.x - next.x) * view.scale, d.x), y: left((view.y - next.y) * view.scale, d.y) },
  };
}

/** Move the view just enough to keep `p` at least `margin` css inside it. */
export function reveal(view, p, margin, content, room) {
  const axis = (at, target, space) => {
    const m = Math.min(margin / view.scale, space / 2);
    return clamp(at, target - space + m, target - m);
  };
  return clampView(
    { scale: view.scale, x: axis(view.x, p.x, room.width / view.scale), y: axis(view.y, p.y, room.height / view.scale) },
    content, room,
  );
}

/**
 * The same for a text field: all of its width, or its beginning when that is too much. One taller
 * than the picture is shown where it was tapped (`at`), which is where the text goes.
 */
export function revealField(view, field, at, margin, content, room) {
  const y = field.h * view.scale < room.height ? field.y + field.h / 2 : clamp(at.y, field.y, field.y + field.h);
  const end = reveal(view, { x: field.x + field.w, y }, margin, content, room);
  return reveal(end, { x: field.x, y }, margin, content, room);
}

export const toRemote = (view, css) => ({ x: view.x + css.x / view.scale, y: view.y + css.y / view.scale });

/** Keep a point on the page, and so on a pixel that can be clicked. */
export const clampPoint = (p, content) => ({ x: clamp(p.x, 0, content.width - 1), y: clamp(p.y, 0, content.height - 1) });

/** Slow fingers aim, fast ones travel: how far the pointer goes per css pixel of finger. */
export const pointerGain = (cssPerMs) => clamp(0.75 + cssPerMs * 1.1, 0.75, 2.4);

/**
 * The page size that fills this stage. Chrome's window stops at about 500 px wide, so a phone
 * asks for that, at its own proportions, and the picture is drawn a little under full size. A
 * phone on its side asks for a page tall enough to hold something, and sees it a little smaller.
 */
export function pageSizeFor(room) {
  const width = Math.max(500, room.width);
  return { width: Math.round(width), height: Math.round(Math.max(320, (room.height * width) / room.width)) };
}

// ---------------------------------------------------------------------------------------------
// Which gesture a set of touches is.

const SLOP = 8;
const HOLD_MS = 420;
/** A resting finger wanders this much. More is somebody aiming, slowly. */
const REST_SLOP = 3;
const TWO_FINGER_TAP_MS = 350;
const PINCH_SLOP = 18;
/**
 * How far a movement has gone once it is clear what it is. Not the distance it took to tell, or
 * the pointer would jump by it, but all of the rest: on a busy phone a quick flick is two or
 * three steps long.
 */
const beyondSlop = (from, to, far) => {
  const part = 1 - SLOP / far;
  return { x: (to.x - from.x) * part, y: (to.y - from.y) * part };
};

/** Turns touches into gestures. Feed it every touch, in css pixels from the stage's corner. */
export class TouchGestures {
  #state = "idle";
  #touches = new Map();
  #start = { x: 0, y: 0, t: 0 };
  #rest = { x: 0, y: 0 };
  #last = { x: 0, y: 0, t: 0 };
  #centre = { x: 0, y: 0 };
  #startCentre = { x: 0, y: 0 };
  #distance = 1;
  #startDistance = 1;
  #timer = 0;
  #on;

  /**
   * `tap(at)`, `slide(d, ms, at)`, `slideEnd()` for one finger; `hold(at)` once it has rested
   * long enough to pick something up, then `holdTap(at)` or `holdSlide(d, ms, at)` and
   * `holdEnd()`; `twoFingerTap()`, `pan(d)`, `pinch(factor, at, d)`, `panEnd()` for two;
   * `cancel()` when the system takes the touch away.
   */
  constructor(on) {
    this.#on = on;
  }

  down(id, at, t) {
    this.#touches.set(id, at);
    if (this.#touches.size === 1) {
      this.#state = "pressed";
      this.#start = this.#last = { ...at, t };
      this.#await(at);
      return;
    }
    if (this.#touches.size === 2 && (this.#state === "pressed" || this.#state === "sliding")) {
      clearTimeout(this.#timer);
      if (this.#state === "sliding") this.#on.slideEnd();
      this.#state = "two";
      this.#start = { ...at, t };
      this.#measure();
      this.#startCentre = this.#centre;
      this.#startDistance = this.#distance;
    }
    // A finger more than the gesture needs (a palm, a third one) changes nothing.
  }

  move(id, at, t) {
    if (!this.#touches.has(id)) return;
    this.#touches.set(id, at);
    if (this.#state === "pressed" || this.#state === "held") {
      const far = Math.hypot(at.x - this.#start.x, at.y - this.#start.y);
      if (far < SLOP) {
        if (this.#state === "pressed" && Math.hypot(at.x - this.#rest.x, at.y - this.#rest.y) > REST_SLOP) this.#await(at);
        return;
      }
      clearTimeout(this.#timer);
      this.#state = this.#state === "pressed" ? "sliding" : "holdSliding";
      this.#slide(beyondSlop(this.#start, at, far), at, t);
    } else if (this.#state === "sliding" || this.#state === "holdSliding") {
      this.#slide({ x: at.x - this.#last.x, y: at.y - this.#last.y }, at, t);
    } else if (this.#state === "two") {
      this.#measure();
      const apart = Math.abs(this.#distance - this.#startDistance);
      const moved = Math.hypot(this.#centre.x - this.#startCentre.x, this.#centre.y - this.#startCentre.y);
      // One or the other until the fingers lift, so scrolling never wobbles the zoom.
      if (apart > PINCH_SLOP && apart > moved) this.#state = "pinching";
      else if (moved > SLOP) {
        this.#state = "panning";
        this.#on.pan(beyondSlop(this.#startCentre, this.#centre, moved));
      }
    } else if ((this.#state === "panning" || this.#state === "pinching") && this.#touches.size >= 2) {
      const before = { centre: this.#centre, distance: this.#distance };
      this.#measure();
      const d = { x: this.#centre.x - before.centre.x, y: this.#centre.y - before.centre.y };
      if (this.#state === "panning") this.#on.pan(d);
      else this.#on.pinch(this.#distance / before.distance, this.#centre, d);
    }
  }

  up(id, t) {
    if (!this.#touches.delete(id)) return;
    clearTimeout(this.#timer);
    const state = this.#state;
    this.#state = this.#touches.size ? "spent" : "idle";
    if (state === "pressed") this.#on.tap(this.#start);
    else if (state === "sliding") this.#on.slideEnd();
    else if (state === "held") this.#on.holdTap(this.#start);
    else if (state === "holdSliding") this.#on.holdEnd();
    else if (state === "two" && t - this.#start.t < TWO_FINGER_TAP_MS) this.#on.twoFingerTap();
    else if (state === "panning" || state === "pinching") this.#on.panEnd();
  }

  cancel(id) {
    if (!this.#touches.delete(id)) return;
    clearTimeout(this.#timer);
    const busy = this.#state !== "spent" && this.#state !== "idle";
    this.#state = this.#touches.size ? "spent" : "idle";
    if (busy) this.#on.cancel();
  }

  /** Forget every touch: the view is going away. */
  dispose() {
    clearTimeout(this.#timer);
    this.#touches.clear();
    this.#state = "idle";
  }

  #slide(d, at, t) {
    const ms = Math.max(1, t - this.#last.t);
    this.#last = { ...at, t };
    if (!d.x && !d.y) return;
    if (this.#state === "sliding") this.#on.slide(d, ms, at);
    else this.#on.holdSlide(d, ms, at);
  }

  /** It is a hold once the finger has rested at one place for long enough. */
  #await(at) {
    clearTimeout(this.#timer);
    this.#rest = at;
    this.#timer = setTimeout(() => {
      if (this.#state !== "pressed") return;
      this.#state = "held";
      this.#on.hold(this.#start);
    }, HOLD_MS);
  }

  #measure() {
    const [a, b] = [...this.#touches.values()];
    this.#centre = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    this.#distance = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
  }
}

// ---------------------------------------------------------------------------------------------
// Typing.

/**
 * What the hidden text box holds before anything is typed. A phone's keyboard only reports
 * Backspace by deleting a character, so there has to be one to delete. Words of one letter,
 * because a held Backspace soon deletes a word at a time, and the page would lose as much. It
 * ends in a space, so what is typed or dictated next starts a word of its own.
 */
export const TYPING_START = "_ ".repeat(12);

/**
 * What changed in the box: how many characters went, and what came after them. Everything past
 * the first difference counts as retyped, so the page ends up with what the box holds wherever
 * the change was. Counted as a person sees characters, since one Backspace takes a whole emoji.
 */
export function diffTyped(before, after) {
  let same = 0;
  while (same < before.length && same < after.length && before[same] === after[same]) same++;
  // Never between the two halves of one character.
  if (same && /[\uD800-\uDBFF]/.test(before[same - 1])) same--;
  return { removed: characters(before.slice(same)).length, added: after.slice(same) };
}

const segmenter = typeof Intl !== "undefined" && Intl.Segmenter ? new Intl.Segmenter() : null;
const characters = (text) => (segmenter ? Array.from(segmenter.segment(text), (s) => s.segment) : [...text]);

/** A US keyboard beside its letters: code, virtual key, the character alone and with Shift. */
const US_KEYS = [
  ["Space", 32, " ", " "], ["Semicolon", 186, ";", ":"], ["Equal", 187, "=", "+"], ["Comma", 188, ",", "<"],
  ["Minus", 189, "-", "_"], ["Period", 190, ".", ">"], ["Slash", 191, "/", "?"], ["Backquote", 192, "`", "~"],
  ["BracketLeft", 219, "[", "{"], ["Backslash", 220, "\\", "|"], ["BracketRight", 221, "]", "}"], ["Quote", 222, "'", '"'],
  ...[...")!@#$%^&*("].map((shifted, n) => [`Digit${n}`, 48 + n, String(n), shifted]),
];
const SHIFT = 8;
const CONTROL = 2;

/**
 * One character as the key that types it. Real key presses, because a page that splits a code
 * into six boxes moves along on each one, and text that simply appears fills only the first.
 */
export function keyFor(ch) {
  if (ch === "\n") return { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r", modifiers: 0 };
  if (ch === "\t") return { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 0 };
  const big = ch.toUpperCase();
  if (/^[A-Z]$/.test(big)) {
    return { key: ch, code: `Key${big}`, windowsVirtualKeyCode: big.charCodeAt(0), text: ch, modifiers: ch === big ? SHIFT : 0 };
  }
  const known = US_KEYS.find(([, , plain, shifted]) => ch === plain || ch === shifted);
  if (known) return { key: ch, code: known[0], windowsVirtualKeyCode: known[1], text: ch, modifiers: ch === known[2] ? 0 : SHIFT };
  // Not on that keyboard: é, 你, an emoji. The character still types without a key to name.
  return { key: ch, text: ch, modifiers: 0 };
}

/** The text field at a point, allowing for the width of a finger. The smallest, when they nest. */
export function fieldAt(fields, p, slack = 0) {
  const inside = (by) => fields
    .filter((f) => p.x >= f.x - by && p.x <= f.x + f.w + by && p.y >= f.y - by && p.y <= f.y + f.h + by)
    .sort((a, b) => a.w * a.h - b.w * b.h)[0];
  return inside(0) ?? inside(slack) ?? null;
}

// ---------------------------------------------------------------------------------------------
// The page around it.

/** A phone or tablet, where a finger does the pointing. */
export const isTouchScreen = () => window.matchMedia("(pointer: coarse)").matches;

/**
 * Glue a box to the part of the screen that is showing. A phone's keyboard covers a page rather
 * than resizing it, and Safari also slides the page up to show what has the focus.
 */
export function pinToScreen(box) {
  const shown = window.visualViewport;
  if (!shown) return () => {};
  const place = () => {
    box.style.top = `${shown.offsetTop}px`;
    box.style.height = `${shown.height}px`;
    // A phone on its side with its keyboard up. See touch.css.
    box.classList.toggle("flat", shown.height < 240 && shown.width > shown.height * 2);
  };
  place();
  shown.addEventListener("resize", place);
  shown.addEventListener("scroll", place);
  return () => {
    shown.removeEventListener("resize", place);
    shown.removeEventListener("scroll", place);
    box.style.top = box.style.height = "";
    box.classList.remove("flat");
  };
}

const MODE_KEY = "tallylamp-touch-mode";
function savedMode() {
  try {
    const mode = localStorage.getItem(MODE_KEY);
    return mode === "pointer" || mode === "touch" ? mode : null;
  } catch {
    return null;
  }
}

/** Keep the pointer this far inside the view, so there is always something to see around it. */
const EDGE = 56;
/** A notch of a wheel, which is all Full browser can scroll by. */
const NOTCH = 100;
/** Text longer than this is put in whole. The server takes no more keys at once either. */
const TYPED_MAX = 300;
/**
 * A keyboard takes at least this much of the screen. Less is a browser's own bar moving, or the
 * small one an iPad leaves for a hidden keyboard, which Safari counts twice: 137.
 */
const KEYBOARD_MIN = 150;
/** An iPhone or iPad, whichever browser it runs: no other has this property. */
const isApple = () => CSS.supports("-webkit-touch-callout", "none");

const ICONS = {
  pointer: '<path d="M4.04 4.69a.5.5 0 0 1 .65-.65l16 6.5a.5.5 0 0 1-.07.95l-6.12 1.58a2 2 0 0 0-1.44 1.43l-1.58 6.13a.5.5 0 0 1-.95.06z"/>',
  touch: '<path d="M18 11V6a2 2 0 0 0-4 0"/><path d="M14 10V4a2 2 0 0 0-4 0v2"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/>',
  zoomIn: '<circle cx="11" cy="11" r="7"/><path d="m20.5 20.5-4.5-4.5"/><path d="M11 8v6"/><path d="M8 11h6"/>',
  zoomOut: '<circle cx="11" cy="11" r="7"/><path d="m20.5 20.5-4.5-4.5"/><path d="M8 11h6"/>',
  keyboard: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M8 12h.01M12 12h.01M16 12h.01M7 15.5h10"/>',
  help: '<circle cx="12" cy="12" r="9.5"/><path d="M9.2 9.2a2.9 2.9 0 0 1 5.6 1c0 1.9-2.8 2.6-2.8 3.8"/><path d="M12 17h.01"/>',
  paste: '<rect x="8" y="2.5" width="8" height="4" rx="1"/><path d="M8 4.5H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-13a2 2 0 0 0-2-2h-2"/>',
  next: '<path d="M3 12h13"/><path d="m11 6.5 5.5 5.5-5.5 5.5"/><path d="M20.5 5v14"/>',
  all: '<path d="M5 3.5A1.5 1.5 0 0 0 3.5 5M19 3.5A1.5 1.5 0 0 1 20.5 5M20.5 19a1.5 1.5 0 0 1-1.5 1.5M5 20.5A1.5 1.5 0 0 1 3.5 19M9 3.5h1M14 3.5h1M9 20.5h1M14 20.5h1M3.5 9v1M20.5 9v1M3.5 14v1M20.5 14v1M8 9h8M8 12h8M8 15h5"/>',
  escape: '<path d="M17.5 6.5l-11 11"/><path d="M6.5 6.5l11 11"/>',
  hide: '<path d="m6 9 6 6 6-6"/>',
};
const I_BEAM = "M8.5 3.5c2 0 3.5.8 3.5 2.2 0-1.4 1.5-2.2 3.5-2.2M8.5 20.5c2 0 3.5-.8 3.5-2.2 0 1.4 1.5 2.2 3.5 2.2M12 5.7v12.6";
const CURSORS = {
  arrow: '<path d="M3 2.2v17.1l4.5-4.1 2.9 6.4 3-1.3-2.9-6.3 6.1-.5z"/>',
  hand: '<path d="M8.6 12.9V3.7a1.75 1.75 0 0 1 3.5 0v5.5l6.2 1.3a2.6 2.6 0 0 1 2 2.9l-.6 4.6a4.5 4.5 0 0 1-4.5 3.9h-2.9a4.5 4.5 0 0 1-3.7-1.9l-3.5-4.9a1.7 1.7 0 0 1 2.5-2.2z"/>',
  text: `<path class="halo" d="${I_BEAM}"/><path class="ink" d="${I_BEAM}"/>`,
};
/** Where each shape points from, in its own 24 x 24 box. */
const HOT_SPOTS = { arrow: "3 2.2", hand: "10.35 2", text: "12 12" };

const GUIDE = {
  pointer: [
    ["Drag", "Move the pointer"],
    ["Tap", "Click where the pointer is"],
    ["Hold", "Right click. Keep dragging to drag something"],
    ["Two fingers", "Scroll. Pinch to zoom"],
  ],
  touch: [
    ["Tap", "Click what you tapped"],
    ["Drag", "Scroll"],
    ["Hold", "Right click. Keep dragging to drag something"],
    ["Pinch", "Zoom"],
  ],
};
const HINT = {
  pointer: "Drag anywhere to move the pointer. Tap to click.",
  touch: "Tap to click. Drag to scroll.",
  watch: "Drag to look around. Pinch to zoom.",
};

/** An element with its properties, and under `attrs` whatever has to be an attribute. */
function make(tag, { attrs = {}, ...props } = {}, ...kids) {
  const node = Object.assign(document.createElement(tag), props);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  node.append(...kids.filter(Boolean));
  return node;
}
function drawing(paths) {
  const holder = document.createElement("template");
  holder.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
  return holder.content.firstChild;
}
/** Leave the focus, and so the phone's keyboard, where it is when a button is pressed. */
const keepFocus = (e) => e.preventDefault();

/**
 * Put finger control on a live picture.
 *
 * stage       the box the picture sits in, and canvas the picture
 * bar         an empty element for the buttons
 * driving     false for someone who only watches: fingers then move and zoom the picture
 * desktop     Full browser, which scrolls by notches, types through X and keeps its size
 * mode        "pointer" or "touch", until the person has picked one
 * frame       the remote page's size, when it is known already
 * send        sends one viewer message, or does nothing while there is no connection
 * keyMessage  (event, up): the viewer message for a key of a real keyboard
 * ready       whether the picture is live
 * tips        sentences for the end of Help
 * onTyping    (typing): the keyboard is up, and room is short
 * notify      says something briefly over the picture
 */
export function createTouch({ stage, canvas, bar, driving, desktop = false, mode: first = "pointer", frame = null, send, keyMessage, ready = () => true, tips = [], label = "The browser's screen", onTyping = () => {}, notify = () => {} }) {
  let mode = savedMode() ?? first;
  let content = null;
  let view = null;
  let room = { width: 0, height: 0 };
  let pointer = { x: 0, y: 0 };
  let fields = [];
  let gone = false;
  // The page is being resized. A tap mapped against its old size lands somewhere else on it.
  let resizing = false;
  const direct = () => !driving || mode === "touch";
  const live = () => !gone && !resizing && view && ready();
  const still = window.matchMedia("(prefers-reduced-motion: reduce)");

  // --- the parts ---------------------------------------------------------------------------
  const cursor = make("div", { className: "touch-cursor" },
    ...Object.entries(CURSORS).map(([name, paths]) => {
      const shape = drawing(paths);
      const [x, y] = HOT_SPOTS[name].split(" ").map(Number);
      shape.dataset.shape = name;
      // Drawn at 32 px: put the point of it, not its corner, where the click goes.
      shape.style.left = `${(-x * 32) / 24}px`;
      shape.style.top = `${(-y * 32) / 24}px`;
      return shape;
    }));
  const ripple = make("div", { className: "touch-ripple" }, make("i"));
  const hint = make("p", { className: "touch-hint" });
  const typingBox = (tag) => make(tag, {
    className: "touch-typer", autocomplete: "off", autocapitalize: "off", spellcheck: false, enterKeyHint: "enter", value: TYPING_START,
    attrs: { "aria-label": "Type into the browser", autocorrect: "off", "data-1p-ignore": "", "data-lpignore": "true", "data-bwignore": "" },
  });
  const boxes = driving ? [typingBox("textarea"), typingBox("input")] : [];
  const [plainBox, secretBox] = boxes;
  // An Android keyboard suggests words, and learns them, in every box that was never a password's,
  // whatever the box asks for. This one was, for a moment. Calling it a code's box then stops the
  // phone from offering to save what is typed in it as the password of this site.
  if (secretBox) { secretBox.type = "password"; secretBox.type = "text"; secretBox.autocomplete = "one-time-code"; }
  /** The box being typed into. */
  let typer = plainBox;
  const layer = make("div", { className: "touch-layer", attrs: { role: "application", "aria-label": label } },
    driving ? cursor : null, driving ? ripple : null, hint, ...boxes);

  const paint = () => {
    if (!view) return;
    canvas.style.transform = `translate3d(${-view.x * view.scale}px, ${-view.y * view.scale}px, 0) scale(${view.scale})`;
    cursor.style.transform = ripple.style.transform =
      `translate3d(${(pointer.x - view.x) * view.scale}px, ${(pointer.y - view.y) * view.scale}px, 0)`;
  };
  const setView = (next) => {
    view = next;
    const closeUp = view.scale > fitScale(content, room) * 1.05;
    if (closeUp !== zoomedIn) { zoomedIn = closeUp; setTool(zoomTool, closeUp ? "zoomOut" : "zoomIn", closeUp ? "Show all" : "Zoom in"); }
    paint();
  };
  /** Close enough to work in. Someone who only watches sees everything first, and looks closer. */
  const opening = () => (driving ? openingScale(content, room) : fitScale(content, room));
  const openView = () => {
    layer.classList.add("ready");
    pointer = { x: content.width / 2, y: content.height / 2 };
    setView(centredOn(pointer, opening(), content, room));
  };
  /** Keep what matters in sight: the field being typed into, and otherwise the pointer. */
  const follow = () => {
    const field = writing() && fields.find((f) => f.on);
    setView(field ? revealField(view, field, pointer, EDGE, content, room) : reveal(view, pointer, EDGE, content, room));
  };
  /** The stage changed size: the phone turned, or its keyboard took or gave back half of it. */
  let screenWidth = document.documentElement.clientWidth;
  const resized = () => {
    room = { width: stage.clientWidth, height: stage.clientHeight };
    if (!room.width || !room.height) return;
    askSize();
    if (!content) return;
    const turned = screenWidth !== document.documentElement.clientWidth;
    screenWidth = document.documentElement.clientWidth;
    if (!view) openView();
    else if (turned) setView(centredOn(pointer, opening(), content, room));
    else follow();
  };

  /** The remote page's own size, which every point is measured in. */
  const setFrame = (width, height) => {
    if (!width || !height || (content && content.width === width && content.height === height)) return;
    const was = content;
    content = { width, height };
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    if (!room.width || !room.height) return;
    // Another shape is another picture. One that grew by a scrollbar is the same one.
    if (!view || Math.abs(width / was.width - 1) > 0.1 || Math.abs(height / was.height - 1) > 0.1) return openView();
    pointer = clampPoint(pointer, content);
    setView(clampView(view, content, room));
  };

  // --- the size of the page --------------------------------------------------------------------
  let asked = null;
  let sizeTimer = 0;
  let unstick = 0;
  /**
   * Ask for a page that fills this screen, once the screen has stopped changing. Not while
   * somebody types, because what the keyboard took of the screen is coming back.
   */
  const askSize = () => {
    clearTimeout(sizeTimer);
    if (!driving || desktop) return;
    sizeTimer = setTimeout(() => {
      if (covered || writing() || !room.width || !room.height) return;
      const size = pageSizeFor(room);
      if (asked && Math.abs(size.width - asked.width) < 8 && Math.abs(size.height - asked.height) < 8) return;
      asked = size;
      resizing = true;
      clearTimeout(unstick);
      unstick = setTimeout(() => { resizing = false; }, 1500);
      send({ type: "viewport", ...size });
    }, 200);
  };

  // --- the mouse it pretends to be -----------------------------------------------------------
  let held = false;
  let hoverTimer = 0;
  let restTimer = 0;
  const mouse = (event, more) => send({ type: "mouse", event, x: Math.round(pointer.x), y: Math.round(pointer.y), ...more });
  const moved = () => mouse("mouseMoved", { buttons: held ? 1 : 0 });
  const stopHover = () => { clearTimeout(hoverTimer); clearTimeout(restTimer); hoverTimer = restTimer = 0; };
  /**
   * The pointer's own travel, so what it passes over lights up and what it drags follows. Said
   * once more when it rests, because the server reads the cursor's shape no more than every 80 ms
   * and the last place is the one that counts.
   */
  const hover = () => {
    if (!hoverTimer) hoverTimer = setTimeout(() => { hoverTimer = 0; if (live()) moved(); }, desktop ? 70 : held ? 16 : 40);
    clearTimeout(restTimer);
    restTimer = setTimeout(() => { if (live()) moved(); }, 160);
  };
  const movePointer = (to) => {
    pointer = clampPoint(to, content);
    view = reveal(view, pointer, EDGE, content, room);
    paint();
    hover();
  };
  /** Answer the finger at once. The page takes a moment longer. */
  const answer = (strong = false) => ripple.firstChild.animate(
    [{ opacity: 0.9, scale: still.matches ? 1 : strong ? 0.4 : 0.3 }, { opacity: 0, scale: still.matches ? 1 : strong ? 1.5 : 1 }],
    { duration: 320, easing: "ease-out" },
  );
  const grab = (on) => layer.toggleAttribute("data-grab", on);
  /** Where and when the left button last went down. Again at once in the same place is a double click. */
  let pressed = { at: 0, count: 0, x: 0, y: 0 };
  const press = () => {
    if (held || !live()) return;
    stopHover();
    const again = performance.now() - pressed.at < 400 &&
      Math.hypot(pointer.x - pressed.x, pointer.y - pressed.y) * view.scale < 24;
    if (again) pointer = { x: pressed.x, y: pressed.y };
    pressed = { at: performance.now(), count: again ? (pressed.count % 3) + 1 : 1, ...pointer };
    mouse("mouseMoved", { buttons: 0 });
    mouse("mousePressed", { button: "left", buttons: 1, clickCount: pressed.count });
    held = true;
  };
  const release = () => {
    grab(false);
    if (!held) return;
    stopHover();
    const dragged = Math.hypot(pointer.x - pressed.x, pointer.y - pressed.y) >= 1;
    if (dragged) moved();
    held = false;
    mouse("mouseReleased", { button: "left", buttons: 0, clickCount: pressed.count });
    if (!dragged) landed();
  };
  const rightClick = () => {
    if (!live()) return;
    stopHover();
    answer(true);
    mouse("mouseMoved", { buttons: 0 });
    mouse("mousePressed", { button: "right", buttons: 2, clickCount: 1 });
    mouse("mouseReleased", { button: "right", buttons: 0, clickCount: 1 });
  };
  const click = () => { answer(); press(); release(); };
  /** A click on a text field brings up the keyboard, and one anywhere else puts it away again. */
  const landed = () => {
    const field = fieldAt(fields, pointer, 10 / view.scale);
    if (field && field.kind !== "frame") openKeyboard(field, "tap");
    // Not one that was asked for by name, and not for another site's frame inside the page,
    // whose fields are not known.
    else if (!field && openedBy === "tap") closeKeyboard();
  };

  // --- scrolling -----------------------------------------------------------------------------
  let owed = { x: 0, y: 0 };
  let scrollDue = 0;
  let notchAt = 0;
  const sendScroll = () => {
    scrollDue = 0;
    if (!live()) return;
    const at = { x: Math.round(pointer.x), y: Math.round(pointer.y) };
    if (!desktop) {
      const deltaX = Math.round(owed.x), deltaY = Math.round(owed.y);
      owed = { x: owed.x - deltaX, y: owed.y - deltaY };
      if (deltaX || deltaY) send({ type: "scroll", ...at, deltaX, deltaY });
      return;
    }
    const axis = Math.abs(owed.x) > Math.abs(owed.y) ? "x" : "y";
    const notches = clamp(Math.trunc(owed[axis] / NOTCH), -5, 5);
    if (!notches) return;
    if (performance.now() - notchAt < 70) { scrollDue = requestAnimationFrame(sendScroll); return; }
    notchAt = performance.now();
    owed[axis] -= notches * NOTCH;
    send({ type: "scroll", ...at, deltaX: axis === "x" ? notches * NOTCH : 0, deltaY: axis === "y" ? notches * NOTCH : 0 });
    if (Math.abs(owed[axis]) >= NOTCH) scrollDue = requestAnimationFrame(sendScroll);
  };
  /** How far this stroke has gone. It scrolls along one axis, the way it mostly went. */
  let stroke = { x: 0, y: 0 };
  /** Where it was over the last tenth of a second, which is how fast it is going. */
  let trail = [];
  let glide = 0;
  const stopGlide = () => { cancelAnimationFrame(glide); glide = 0; };
  /** Move the picture with the fingers, and at its edge scroll the page inside it. */
  const panOrScroll = (d) => {
    if (!live()) return;
    const { view: next, rest } = panBy(view, d, content, room);
    view = next;
    if (driving && !direct()) {
      // The pointer stays in sight, and is where the scroll lands.
      pointer = clampPoint({
        x: clamp(pointer.x, view.x + 8, view.x + room.width / view.scale - 8),
        y: clamp(pointer.y, view.y + 8, view.y + room.height / view.scale - 8),
      }, content);
    }
    paint();
    stroke = { x: stroke.x + d.x, y: stroke.y + d.y };
    if (!driving) return;
    const axis = Math.abs(stroke.x) > Math.abs(stroke.y) ? "x" : "y";
    if (!rest[axis]) return;
    owed[axis] -= rest[axis] / view.scale;
    if (!scrollDue) scrollDue = requestAnimationFrame(sendScroll);
  };
  const swipe = (d) => {
    panOrScroll(d);
    const at = performance.now();
    trail = [...trail.filter((p) => at - p.at < 100), { ...stroke, at }];
  };
  const startStroke = () => { stroke = { x: 0, y: 0 }; trail = []; owed = { x: 0, y: 0 }; };
  /** Let go while moving and it runs on, slowing down, as every list on a phone does. */
  const letGo = () => {
    const axis = Math.abs(stroke.x) > Math.abs(stroke.y) ? "x" : "y";
    // A short flick is still one notch where notches are all there is.
    if (desktop && Math.abs(owed[axis]) >= NOTCH * 0.3 && Math.abs(owed[axis]) < NOTCH) {
      owed[axis] = Math.sign(owed[axis]) * NOTCH;
      if (!scrollDue) scrollDue = requestAnimationFrame(sendScroll);
    }
    let before = performance.now();
    const first = trail[0];
    const last = trail.at(-1);
    // Not after a finger that came to rest before it lifted.
    if (still.matches || !first || before - last.at > 60) return;
    const took = Math.max(16, last.at - first.at);
    let v = { x: (last.x - first.x) / took, y: (last.y - first.y) / took };
    const run = (now) => {
      const ms = clamp(now - before, 1, 50);
      before = now;
      const slow = 0.997 ** ms;
      v = { x: v.x * slow, y: v.y * slow };
      if (Math.hypot(v.x, v.y) < 0.05 || !live()) { glide = 0; return; }
      panOrScroll({ x: v.x * ms, y: v.y * ms });
      glide = requestAnimationFrame(run);
    };
    if (Math.hypot(v.x, v.y) > 0.3) glide = requestAnimationFrame(run);
  };

  // --- typing ----------------------------------------------------------------------------------
  let typed = TYPING_START;
  let openedBy = null;
  /** The keyboard, or the tools for it, have half the screen. */
  let typing = false;
  /** Somebody is typing into a field, if only on a real keyboard, which takes no room. */
  const writing = () => typing || (openedBy !== null && document.activeElement === typer);
  const strike = ({ text, ...key }) => {
    send({ type: "key", event: text ? "keyDown" : "rawKeyDown", ...key, text });
    send({ type: "key", event: "keyUp", ...key });
  };
  /**
   * Several keys go as one message. The server types each once the page has dealt with the one
   * before, and whatever is sent next waits for the last. Full browser has a queue of its own.
   */
  const type = (...keys) => (keys.length === 1 || desktop ? keys.forEach(strike) : send({ type: "keys", keys }));
  const typeText = (text) => {
    const parts = characters(text);
    // Full browser starts a process per key, and types a whole string in one. Long text goes in
    // whole everywhere, and so does a character too long to be a key.
    if ((desktop && parts.length > 1) || parts.length > TYPED_MAX || parts.some((c) => c.length > 4)) send({ type: "paste", text });
    else type(...parts.map(keyFor));
  };
  const pasteText = (raw) => {
    // What was copied often ends in a line break, and nobody meant to press Enter.
    const text = raw.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
    if (!text) return;
    if (!text.includes("\n") && text.length <= 64) return typeText(text);
    const most = desktop ? 2048 : 16384;
    send({ type: "paste", text: text.slice(0, most) });
    if (text.length > most) notify(`Pasted the first ${most} characters.`);
  };
  const named = { Backspace: 8, Tab: 9, Escape: 27 };
  const keyNamed = (key) => ({ key, code: key, windowsVirtualKeyCode: named[key], modifiers: 0 });
  const selectAll = () => {
    const control = { key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 };
    send({ type: "key", event: "rawKeyDown", ...control, modifiers: CONTROL });
    // Named as well as pressed: a Mac's browser has no Control+A, and a linked one may be a Mac's.
    const a = { key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: CONTROL };
    send({ type: "key", event: "rawKeyDown", ...a, command: "selectAll" });
    send({ type: "key", event: "keyUp", ...a });
    send({ type: "key", event: "keyUp", ...control, modifiers: 0 });
  };
  const resetTyper = () => {
    typed = typer.value = TYPING_START;
    typer.setSelectionRange(typed.length, typed.length);
  };
  const readTyper = (composing) => {
    const { removed, added } = diffTyped(typed, typer.value);
    typed = typer.value;
    if (removed) type(...Array.from({ length: removed }, () => keyNamed("Backspace")));
    if (added) typeText(added);
    // Not in the middle of a word the keyboard is still changing: it would lose its place.
    if (!composing && (typed.length > 200 || typed.length < TYPING_START.length / 2)) resetTyper();
  };

  /** Where the page's text fields are, so a tap on one can open the keyboard by itself. */
  const setFields = (next) => {
    const before = fields.find((f) => f.on);
    fields = Array.isArray(next) ? next : [];
    const now = fields.find((f) => f.on);
    if (!writing() || !now || !view) return;
    aim(now);
    // Next field, or a page that moved on by itself: keep what is being typed into in sight.
    if (before && Math.abs(before.x - now.x) < 2 && Math.abs(before.y - now.y) < 2) return;
    follow();
  };

  /** The tallest the screen has been at this width: what there is without a keyboard. */
  const shown = window.visualViewport;
  let tallest = { width: 0, height: 0 };
  let covered = false;
  /** The last field opened without one: a real keyboard is attached, or an iPad's is hidden. */
  let spared = false;
  let waitForKeyboard = 0;
  const setTyping = (on) => {
    if (typing === on) return;
    typing = on;
    drawBar();
    onTyping(on);
  };
  const makeRoom = () => {
    spared = true;
    setTyping(false);
  };
  const screenChanged = () => {
    if (!shown) return;
    if (shown.width !== tallest.width) tallest = { width: shown.width, height: shown.height };
    tallest.height = Math.max(tallest.height, shown.height);
    const was = covered;
    covered = tallest.height - shown.height > KEYBOARD_MIN;
    if (covered) spared = false;
    if (!typer || document.activeElement !== typer) return;
    if (covered) setTyping(true);
    // The keyboard went and the focus stayed. On an iPhone or iPad somebody started to type on a
    // real one, and the focus is where those keys go. Android does this for Back, which means done.
    else if (was && isApple()) makeRoom();
    else if (was) typer.blur();
  };
  /** Put the focus in the box that suits a field. True if it was not there yet. */
  const aim = ({ kind, secret }) => {
    const box = secret ? secretBox : plainBox;
    if (box.inputMode !== kind) box.inputMode = kind;
    // Offers the code from a text message. Never a password: this page's own saved one would be
    // offered for whatever site is on the picture.
    if (!secret) box.autocomplete = kind === "numeric" ? "one-time-code" : "off";
    if (document.activeElement === box) return false;
    box.focus({ preventScroll: true });
    return true;
  };
  /** Inside the tap, or an iPhone keeps its keyboard shut. */
  const openKeyboard = (field, by) => {
    openedBy = by;
    const opened = aim(field);
    // Asked for by name, its tools come and stay, whichever keyboard there is.
    const named = by === "button";
    if (named || (opened && !spared)) setTyping(true);
    if (!named && !opened) return;
    clearTimeout(waitForKeyboard);
    if (!named) waitForKeyboard = setTimeout(() => { if (!covered) makeRoom(); }, 1200);
  };
  const closeKeyboard = () => typer?.blur();

  for (const box of boxes) {
    box.onfocus = () => { typer = box; resetTyper(); };
    box.onblur = (e) => {
      // Only from one box to the other: the keyboard stays.
      if (boxes.includes(e.relatedTarget)) return;
      clearTimeout(waitForKeyboard);
      openedBy = null;
      if (desktop) send({ type: "releaseInputs" });
      setTyping(false);
      askSize();
    };
    box.oninput = (e) => readTyper(e.isComposing);
    box.oncompositionend = () => readTyper(false);
    box.onpaste = (e) => { e.preventDefault(); pasteText(e.clipboardData?.getData("text/plain") ?? ""); };
    box.ondrop = keepFocus;
    /** Text reaches the page through the box above. What is left is the keys that type nothing. */
    const plain = (e) => {
      const command = e.ctrlKey || e.metaKey;
      if (e.isComposing || e.keyCode === 229) return true;
      if (command) return e.key.toLowerCase() === "v";
      return e.key.length === 1 || ["Backspace", "Dead", "Process", "Unidentified"].includes(e.key);
    };
    box.onkeydown = (e) => {
      e.stopPropagation();
      if (plain(e)) return;
      if (e.key === "Escape") { box.blur(); return; }
      e.preventDefault();
      send(keyMessage(e, false));
      if (e.key === "Enter") resetTyper();
    };
    box.onkeyup = (e) => {
      e.stopPropagation();
      if (!plain(e) && e.key !== "Escape") send(keyMessage(e, true));
    };
  }

  // --- the fingers -------------------------------------------------------------------------------
  /** The Click button is down, and another finger moves the pointer. */
  let buttonDown = false;
  let started = false;
  const begin = () => {
    if (started) return;
    started = true;
    hint.hidden = true;
  };
  const nudge = (d, ms) => {
    const gain = pointerGain(Math.hypot(d.x, d.y) / ms) / view.scale;
    movePointer({ x: pointer.x + d.x * gain, y: pointer.y + d.y * gain });
  };
  const jumpTo = (at) => movePointer(toRemote(view, at));
  let sliding = false;
  let watchTap = 0;
  const gestures = new TouchGestures({
    tap: (at) => {
      if (!live() || buttonDown) return;
      if (!driving) {
        // Twice in the same place looks closer, or back at the whole page.
        if (performance.now() - watchTap < 350) { pointer = clampPoint(toRemote(view, at), content); toggleZoom(); watchTap = 0; }
        else watchTap = performance.now();
        return;
      }
      if (direct()) pointer = clampPoint(toRemote(view, at), content);
      paint();
      click();
    },
    slide: (d, ms, at) => {
      if (!live()) return;
      if (!direct()) return nudge(d, ms);
      if (!sliding) {
        sliding = true;
        startStroke();
        // Scrolls whatever the finger came down on, and keeps to it.
        pointer = clampPoint(toRemote(view, { x: at.x - d.x, y: at.y - d.y }), content);
      }
      swipe(d);
    },
    slideEnd: () => {
      if (sliding) letGo();
      sliding = false;
    },
    hold: (at) => {
      if (!driving || buttonDown || !live()) return;
      if (direct()) pointer = clampPoint(toRemote(view, at), content);
      paint();
      grab(true);
      answer(true);
      navigator.vibrate?.(12);
    },
    holdTap: () => {
      if (!driving || buttonDown) return;
      grab(false);
      rightClick();
    },
    holdSlide: (d, ms, at) => {
      if (!driving) return panOrScroll(d);
      if (!live()) return;
      if (!buttonDown) press();
      if (direct()) jumpTo(at);
      else nudge(d, ms);
    },
    holdEnd: () => { if (!buttonDown) release(); },
    twoFingerTap: () => { if (driving) rightClick(); },
    pan: (d) => {
      if (!sliding) { sliding = true; startStroke(); }
      swipe(d);
    },
    pinch: (factor, at, d) => { if (live()) setView(zoomAt(panBy(view, d, content, room).view, factor, at, content, room)); },
    panEnd: () => {
      if (sliding) letGo();
      sliding = false;
    },
    cancel: () => {
      sliding = false;
      release();
    },
  });
  const at = (e) => {
    const box = layer.getBoundingClientRect();
    return { x: e.clientX - box.left, y: e.clientY - box.top };
  };
  // A mouse or a trackpad on a tablet already is a pointer, so it is passed on as one.
  const BUTTON = ["left", "middle", "right"];
  let mouseClicks = { at: 0, count: 0 };
  const byMouse = (e, event) => {
    if (!driving || !live()) return;
    layer.dataset.by = "mouse";
    pointer = clampPoint(toRemote(view, at(e)), content);
    paint();
    if (event === "mousePressed") {
      const again = performance.now() - mouseClicks.at < 400;
      mouseClicks = { at: performance.now(), count: again ? (mouseClicks.count % 3) + 1 : 1 };
      // A real keyboard comes with a real mouse, so what is clicked can be typed into.
      typer.focus({ preventScroll: true });
    }
    mouse(event, { button: BUTTON[e.button] ?? "left", buttons: e.buttons, clickCount: Math.max(1, mouseClicks.count), modifiers: 0 });
  };
  layer.onpointerdown = (e) => {
    e.preventDefault();
    stopGlide();
    begin();
    if (!live()) return;
    layer.setPointerCapture(e.pointerId);
    if (e.pointerType === "mouse") return byMouse(e, "mousePressed");
    delete layer.dataset.by;
    gestures.down(e.pointerId, at(e), e.timeStamp);
  };
  layer.onpointermove = (e) => (e.pointerType === "mouse" ? byMouse(e, "mouseMoved") : gestures.move(e.pointerId, at(e), e.timeStamp));
  layer.onpointerup = (e) => (e.pointerType === "mouse" ? byMouse(e, "mouseReleased") : gestures.up(e.pointerId, e.timeStamp));
  layer.onpointercancel = (e) => gestures.cancel(e.pointerId);
  layer.onmousedown = keepFocus;
  layer.oncontextmenu = keepFocus;
  layer.addEventListener("wheel", (e) => {
    e.preventDefault();
    if (!live()) return;
    if (e.ctrlKey) return setView(zoomAt(view, Math.exp(-e.deltaY / 200), at(e), content, room));
    pointer = clampPoint(toRemote(view, at(e)), content);
    startStroke();
    panOrScroll({ x: -e.deltaX, y: -e.deltaY });
  }, { passive: false });

  // --- the buttons -------------------------------------------------------------------------------
  let zoomedIn = null;
  const setTool = (button, icon, text) => button.replaceChildren(drawing(ICONS[icon]), make("span", { textContent: text }));
  const tool = (icon, text, onclick) => {
    const button = make("button", { type: "button", className: "touch-tool", onclick, onpointerdown: keepFocus, onmousedown: keepFocus });
    setTool(button, icon, text);
    return button;
  };
  function toggleZoom() {
    if (!live()) return;
    const fit = fitScale(content, room);
    setView(centredOn(pointer, zoomedIn ? fit : Math.max(openingScale(content, room), fit * 1.8), content, room));
  }
  const zoomTool = tool("zoomIn", "Zoom in", toggleZoom);
  const row = (name, ...kids) => make("div", { className: `touch-row ${name}` }, ...kids);
  const rows = {};
  const modes = {};
  const setMode = (next) => {
    mode = next;
    try { localStorage.setItem(MODE_KEY, next); } catch { /* private browsing: for this visit only */ }
    started = false;
    drawBar();
  };
  if (driving) {
    const left = make("button", { type: "button", className: "touch-click", textContent: "Click" });
    left.onpointerdown = (e) => {
      e.preventDefault();
      begin();
      if (!live()) return;
      left.setPointerCapture(e.pointerId);
      buttonDown = true;
      // Down now and up when it lifts, like the button of a trackpad: let go to click, or keep
      // it down and move the pointer with another finger to drag.
      answer();
      grab(true);
      press();
    };
    left.onpointerup = left.onpointercancel = () => { if (buttonDown) { buttonDown = false; release(); } };
    left.onmousedown = left.oncontextmenu = keepFocus;
    // A keyboard or a screen reader presses a button without a pointer.
    left.onclick = (e) => { if (e.detail === 0) click(); };
    const right = make("button", { type: "button", className: "touch-click", textContent: "Right click", onpointerdown: keepFocus, onmousedown: keepFocus, onclick: () => { begin(); rightClick(); } });
    rows.clicks = row("touch-clicks", left, right);
    modes.pointer = tool("pointer", "Pointer", () => setMode("pointer"));
    modes.touch = tool("touch", "Touch", () => setMode("touch"));
    rows.tools = row("touch-tools",
      make("div", { className: "touch-modes", attrs: { role: "group", "aria-label": "What a finger does" } }, modes.pointer, modes.touch),
      zoomTool,
      tool("keyboard", "Keyboard", () => { begin(); openKeyboard(fields.find((f) => f.on) ?? { kind: "text" }, "button"); }),
      tool("help", "Help", openHelp));
    rows.keys = row("touch-tools",
      tool("paste", "Paste", () => void pasteCopied()),
      tool("next", "Next field", () => { resetTyper(); strike(keyNamed("Tab")); }),
      tool("all", "Select all", selectAll),
      tool("escape", "Esc", () => strike(keyNamed("Escape"))),
      tool("hide", "Hide", closeKeyboard));
    rows.keys.lastChild.setAttribute("aria-label", "Hide keyboard");
  } else rows.tools = row("touch-tools", zoomTool);
  bar.classList.add("touch-bar");
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Controls");
  bar.replaceChildren(...Object.values(rows));
  function drawBar() {
    if (driving) {
      rows.clicks.hidden = typing || mode !== "pointer";
      rows.tools.hidden = typing;
      rows.keys.hidden = !typing;
      for (const [name, button] of Object.entries(modes)) button.setAttribute("aria-pressed", String(mode === name));
    }
    layer.dataset.mode = driving ? mode : "watch";
    hint.textContent = HINT[driving ? mode : "watch"];
    hint.hidden = started;
  }

  async function pasteCopied() {
    if (!navigator.clipboard?.readText) return notify("Pasting needs this page to be opened over https.");
    try {
      const text = await navigator.clipboard.readText();
      if (text) pasteText(text);
      else notify("There is no text to paste.");
    } catch {
      notify("Could not read what you copied. Tap Paste again and allow it.");
    }
  }

  function openHelp() {
    const sheet = make("dialog", { className: "touch-help", attrs: { "aria-label": "How to use this screen" } },
      make("h2", { textContent: "How to use this screen" }),
      make("dl", {}, ...GUIDE[mode].flatMap(([gesture, does]) => [make("dt", { textContent: gesture }), make("dd", { textContent: does })])),
      ...[
        mode === "pointer" && "To drag with two hands, hold Click and move the pointer with another finger.",
        // Fields are found in the page, and Full browser shows Chrome rather than a page.
        desktop && "To type here, click a field and then press Keyboard.",
        ...tips,
      ].filter(Boolean).map((textContent) => make("p", { textContent })),
      make("button", { type: "button", className: "touch-done", textContent: "Done", onclick: () => sheet.close() }));
    sheet.onclose = () => sheet.remove();
    sheet.onclick = (e) => { if (e.target === sheet) sheet.close(); };
    bar.after(sheet);
    sheet.showModal();
  }

  // --- putting it up, and taking it down -------------------------------------------------------
  // The layer stands in for the picture, for a screen reader and a keyboard as much as a finger.
  const canvasTab = canvas.tabIndex;
  canvas.tabIndex = -1;
  canvas.setAttribute("aria-hidden", "true");
  stage.classList.add("touched");
  stage.append(layer);
  cursor.dataset.shape = "arrow";
  drawBar();
  const observer = new ResizeObserver(resized);
  observer.observe(stage);
  shown?.addEventListener("resize", screenChanged);
  screenChanged();
  if (frame) setFrame(frame.w, frame.h);

  return {
    /** The socket is open, and bound to the turn of whoever is driving. Everything on the far side starts again. */
    connected() {
      asked = null;
      askSize();
      if (driving && !desktop) send({ type: "fields", on: true });
    },
    /** Every message from the viewer's socket. A few are for here. */
    message(msg) {
      if (msg.type === "frameMeta") setFrame(msg.width, msg.height);
      else if (msg.type === "hello") setFrame(msg.content?.width, msg.content?.height);
      else if (msg.type === "viewport") resizing = false;
      else if (msg.type === "fields") setFields(msg.fields);
      // The page's own cursor, which is how a pointer says what it is over.
      else if (msg.type === "cursor") {
        cursor.dataset.shape = msg.cursor === "pointer" ? "hand" : /text$/.test(msg.cursor) ? "text" : "arrow";
        layer.style.cursor = msg.cursor || "default";
      }
    },
    destroy() {
      if (gone) return;
      fields = [];
      closeKeyboard();
      release();
      if (driving && !desktop) send({ type: "fields", on: false });
      gone = true;
      clearTimeout(sizeTimer);
      clearTimeout(unstick);
      stopHover();
      stopGlide();
      cancelAnimationFrame(scrollDue);
      clearTimeout(waitForKeyboard);
      gestures.dispose();
      observer.disconnect();
      shown?.removeEventListener("resize", screenChanged);
      layer.remove();
      bar.replaceChildren();
      bar.parentElement?.querySelector(".touch-help")?.remove();
      stage.classList.remove("touched");
      canvas.tabIndex = canvasTab;
      canvas.removeAttribute("aria-hidden");
      canvas.style.width = canvas.style.height = canvas.style.transform = "";
    },
  };
}
