/**
 * Where a page's text fields are, for somebody driving it from a phone.
 *
 * A phone opens its keyboard only while a tap is being handled, so it has to know what is under
 * the finger already: there is no time to ask the page. This is that map, boxes and which
 * keyboard suits each. Never a value, a name or a label. `on` is the one with the focus, and
 * `secret` one for a password, which a keyboard must not learn from.
 */
export type PageField = { x: number; y: number; w: number; h: number; kind: string; on?: true; secret?: true };

/** A form with more fields than this on one screen still has the Keyboard button. */
const FIELDS_MAX = 100;
/** `inputmode`'s own values, and "frame" for another site's frame, whose inside cannot be read. */
const KINDS = new Set(["text", "decimal", "numeric", "tel", "search", "email", "url", "frame"]);

/** The page is not trusted, and what it says decides what a phone shows. Numbers and known words only. */
export function safeFields(raw: unknown): PageField[] {
  if (!Array.isArray(raw)) return [];
  const fields: PageField[] = [];
  for (const item of raw.slice(0, FIELDS_MAX)) {
    const { x, y, w, h, kind, on, secret } = (item ?? {}) as Record<string, unknown>;
    if (![x, y, w, h].every((n) => typeof n === "number" && Number.isFinite(n))) continue;
    if (typeof kind !== "string" || !KINDS.has(kind)) continue;
    fields.push({ x, y, w, h, kind, ...(on === true ? { on } : {}), ...(secret === true ? { secret } : {}) } as PageField);
  }
  return fields;
}

/** Runs in the page, in a world of its own, and only reads. */
export const FIELD_PROBE = `(function() {
  const KEYBOARDS = {
    text: "text", search: "search", email: "email", url: "url", tel: "tel", password: "text", number: "decimal",
    date: "numeric", month: "numeric", week: "numeric", time: "numeric", "datetime-local": "numeric",
  };
  const found = [];
  const isFrame = (el) => el.tagName === "IFRAME" || el.tagName === "FRAME";
  const inside = (el) => {
    if (!isFrame(el)) return el.shadowRoot;
    try { return el.contentDocument; } catch { return null; }
  };

  // The one with the focus, however deep.
  let focused = document.activeElement;
  for (let depth = 0; focused && depth < 8; depth++) {
    const inner = inside(focused)?.activeElement;
    if (!inner) break;
    focused = inner;
  }

  // What a click at a point of the window lands on, however deep.
  const at = (x, y) => {
    let root = document, el = null;
    for (let depth = 0; root && depth < 8; depth++) {
      const hit = root.elementFromPoint(x, y);
      if (!hit || hit === el) break;
      el = hit;
      root = inside(hit);
      if (root && isFrame(hit)) {
        const r = hit.getBoundingClientRect();
        x -= r.left + hit.clientLeft;
        y -= r.top + hit.clientTop;
      }
    }
    return el;
  };

  // Does a click in the middle of it reach it? A dialog or a menu may be on top. A wrapper that
  // hugs the field counts as the field: a label or a placeholder often lies over the box itself.
  const reached = (el, size, x, y) => {
    let box = el;
    for (let up = 0; up < 3 && box.parentElement; up++) {
      const r = box.parentElement.getBoundingClientRect();
      if (r.width > size.width + 48 || r.height > size.height + 32) break;
      box = box.parentElement;
    }
    let hit = at(x, y);
    if (hit && hit.closest("label")?.control === el) return true;
    while (hit && !box.contains(hit)) hit = hit.getRootNode().host;
    return Boolean(hit);
  };

  const keyboardFor = (el) => {
    if (el.matches(":disabled") || el.readOnly || el.inputMode === "none") return null;
    let kind = "text";
    if (el.tagName === "INPUT") {
      kind = KEYBOARDS[el.type];
      // A phone's number pad has no minus.
      if (el.type === "number" && Number(el.min) < 0) kind = "text";
    } else if (el.tagName !== "TEXTAREA" && (!el.isContentEditable || el.parentElement?.isContentEditable)) return null;
    if (!kind) return null;
    return el.inputMode || (el.autocomplete === "one-time-code" ? "numeric" : kind);
  };

  const look = (el, dx, dy, clip, depth) => {
    const frame = isFrame(el);
    const kind = frame ? "frame" : keyboardFor(el);
    if (!kind) return;
    const r = el.getBoundingClientRect();
    const left = Math.max(r.left + dx, clip.left), top = Math.max(r.top + dy, clip.top);
    const right = Math.min(r.right + dx, clip.right), bottom = Math.min(r.bottom + dy, clip.bottom);
    if (right - left < 8 || bottom - top < 8 || getComputedStyle(el).visibility !== "visible") return;
    const inner = frame && inside(el);
    if (inner) return visit(inner, r.left + dx + el.clientLeft, r.top + dy + el.clientTop, { left, top, right, bottom }, depth + 1);
    if (!reached(el, r, (left + right) / 2, (top + bottom) / 2)) return;
    found.push({
      x: Math.round(left), y: Math.round(top), w: Math.round(right - left), h: Math.round(bottom - top), kind,
      on: el === focused, secret: el.type === "password" || /password/.test(el.autocomplete),
    });
  };

  // Fields first, which the browser finds by itself. Then every element, since any may hide more
  // in a shadow root, up to a number a large page cannot turn into a stutter.
  let walked = 0;
  const visit = (root, dx, dy, clip, depth) => {
    for (const el of root.querySelectorAll("input, textarea, [contenteditable], iframe, frame")) {
      if (found.length >= ${FIELDS_MAX}) return;
      look(el, dx, dy, clip, depth);
    }
    if (depth >= 8) return;
    for (const el of root.querySelectorAll("*")) {
      if (++walked > 20000) return;
      if (el.shadowRoot) visit(el.shadowRoot, dx, dy, clip, depth + 1);
    }
  };
  visit(document, 0, 0, { left: 0, top: 0, right: innerWidth, bottom: innerHeight }, 0);
  return found;
})`;
