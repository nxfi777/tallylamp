import { orb } from "./vendor/orbs.js";
import { droppedFiles, sendFile, sentence, sizeText } from "./upload.js";
import { createTouch, isTouchScreen, pinToScreen } from "./shared/touch.js";

const app = document.getElementById("app");

// The live viewer owns a socket, a heartbeat, a reconnect timer and key handlers. Held here so
// every re-render can tear it down: without this, keys pressed anywhere in the dashboard kept
// being injected into the last browser you controlled — including into the login field.
let viewer = null;
let detailMetadataRefresh = null;
/** While a live view fills the screen, what puts it back in the page. True when a person asked. */
let filled = null;
/** Browsers whose full screen was closed by hand this turn, so a repaint does not reopen it. */
const keptSmall = new Set();

function teardownViewer() {
  filled?.();
  if (!viewer) return;
  viewer.cancel();
  viewer = null;
}

window.addEventListener("beforeunload", (e) => {
  // A file on its way goes with the page, so the browser asks first. The answer may be to stay,
  // and then the live view has to still be there: pagehide is the one that means leaving.
  if (uploads.some((up) => up.state === "queued" || up.state === "sending")) e.preventDefault();
  else teardownViewer();
});
window.addEventListener("pagehide", teardownViewer);

// Held in state, not only in the DOM. refresh() reports a partial failure and the render that
// immediately follows it used to rebuild the layout and throw the message away — so the messages
// this code takes care to compose were unreachable exactly when they mattered.
function flash(message, success = false) {
  // Success is said once, in a toast, and then leaves. It used to sit in this banner until the
  // next navigation, styled like the errors and pushing the page down; only an error holds the
  // banner now, because an error has to stay until it is read.
  if (success && message) { toast(message); message = ""; }
  // Nobody can see the banner behind a live view that fills the screen.
  else if (message && filled) toast(message);
  state.flash = message || "";
  state.flashSuccess = false;
  const el = document.querySelector(".flash");
  if (el) {
    el.textContent = state.flash;
    el.classList.toggle("err", !success);
    el.classList.toggle("ok", success);
    el.setAttribute("role", success ? "status" : "alert");
    el.setAttribute("aria-live", success ? "polite" : "assertive");
  }
}

/**
 * Modal shell: focus trap, Escape, backdrop click, focus restore, and `inert` on the page
 * behind. `aria-modal` on its own was a promise the dashboard did not keep — every nav link
 * behind the dialog stayed in the tab order.
 *
 * `build` receives `close(result)` and `setPending(value)`. Pending writes cannot be dismissed;
 * `onClose` gets the result, or undefined. One-time credentials require explicit acknowledgement.
 */
function openModal(title, build, onClose, { dismissible = true, className = "" } = {}) {
  const restoreFocus = document.activeElement;
  const box = h("div", { class: className ? `modal-box ${className}` : "modal-box", role: "dialog", "aria-modal": "true", "aria-label": title, tabindex: "-1" });
  const dialog = h("div", { class: "modal", onMousedown: (e) => { if (dismissible && e.target === dialog) close(); } }, box);
  let pending = false;
  let closed = false;

  function setPending(value) {
    pending = value;
    if (pending) box.setAttribute("aria-busy", "true");
    else box.removeAttribute("aria-busy");
  }

  function close(result) {
    if (pending || closed) return;
    closed = true;
    document.removeEventListener("keydown", onKey, true);
    dialog.remove();
    const app = document.getElementById("app");
    if (app) app.removeAttribute("inert");
    if (restoreFocus && restoreFocus.isConnected) restoreFocus.focus();
    if (onClose) onClose(result);
  }
  function onKey(e) {
    const active = document.activeElement;
    if (active && active.dataset && active.dataset.captureKeys === "true") {
      if (e.key === "Escape") { e.preventDefault(); active.blur(); return; }
      if (e.key === "Tab") return;
    }
    if (e.key === "Escape") { e.preventDefault(); if (dismissible) close(); return; }
    if (e.key !== "Tab") return;
    const stops = [...box.querySelectorAll("input, textarea, select, button, summary")].filter((el) => {
      const details = el.closest("details");
      return !el.disabled && (!details || details.open || el.tagName === "SUMMARY");
    });
    if (!stops.length) { e.preventDefault(); box.focus(); return; }
    const first = stops[0];
    const last = stops[stops.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  box.replaceChildren(...[].concat(build(close, setPending)).filter(Boolean));
  document.body.append(dialog);
  const app = document.getElementById("app");
  if (app) app.setAttribute("inert", "");
  document.addEventListener("keydown", onKey, true);
  return { close, box, setPending };
}

/**
 * A pressed button that is waiting on the server says so where the click landed: an orb for
 * what it is waiting on, then the words. It keeps its own colour (app.css), because the faded
 * disabled look read as switched off rather than working. `state` is an orb state from
 * vendor/orbs.js: "breathing" while Chrome itself starts or stops, "shaping" for the rest.
 * `say(label, state)` moves on to the next step; `release()` gives the button back as it was.
 */
function holdButton(button, label, state = "shaping") {
  const before = [...button.childNodes];
  const wasDisabled = button.disabled;
  // Never narrower than it was, so the button beside it does not jump.
  button.style.minWidth = `${button.offsetWidth}px`;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  const words = h("span", {}, label);
  let showing = null;
  function say(next, nextState = showing) {
    words.textContent = next;
    if (nextState === showing) return;
    const fresh = orb(nextState, 20, { ink: true });
    // Only the first orb waits a beat before it shows. A later step swaps it in place.
    if (showing) fresh.setAttribute("class", "orb orb-now");
    button.replaceChildren(fresh, words);
    showing = nextState;
  }
  say(label, state);
  return {
    say,
    release() {
      button.replaceChildren(...before);
      button.disabled = wasDisabled;
      button.removeAttribute("aria-busy");
      button.style.minWidth = "";
    },
  };
}

/**
 * Ask for a few values at once. This replaces a run of prompt() dialogs, which arrive one at a
 * time with no labels, no hint of how many are coming, and no way back to the previous answer.
 */
function askFor(title, fields, submitLabel, submit, { description } = {}) {
  return new Promise((resolve) => {
    const inputs = new Map();
    const { box } = openModal(title, (close, setPending) => {
      let submitting = false;
      const error = h("div", { class: "err", role: "alert" });
      const form = h("form", {
        onSubmit: async (e) => {
          e.preventDefault();
          if (submitting) return;
          const out = {};
          for (const [name, el] of inputs) {
            const value = el.value;
            out[name] = typeof value !== "string" || el.dataset.preserveWhitespace ? value : value.trim();
          }
          submitting = true;
          setPending(true);
          const controls = [...form.querySelectorAll("input, textarea, select, button")];
          const wasDisabled = controls.map((el) => el.disabled);
          controls.forEach((el) => { el.disabled = true; });
          const button = form.querySelector('button[type="submit"]');
          const hold = submit ? holdButton(button, submitLabel.startsWith("Create") ? "Creating…"
            : submitLabel === "Connect" ? "Connecting…"
            : submitLabel.startsWith("Replace") ? "Replacing…"
            : submitLabel.includes("sign-out") ? "Signing out…" : "Saving…") : null;
          error.textContent = "";
          try { if (submit) await submit(out); setPending(false); close(out); }
          catch (e) { error.textContent = e.message; }
          finally {
            submitting = false;
            setPending(false);
            hold?.release();
            controls.forEach((el, i) => { el.disabled = wasDisabled[i]; });
          }
        },
      });
      const advancedFields = h("div", { class: "advanced-fields" });
      const advanced = h("details", { class: "advanced-settings" }, h("summary", {}, "Advanced settings"), advancedFields);
      let advancedAdded = false;
      // Native validation must reveal a collapsed field before the browser tries to focus it.
      form.addEventListener("invalid", (e) => {
        if (advanced.contains(e.target)) advanced.open = true;
      }, true);
      for (const f of fields) {
        if (f.advanced && !advancedAdded) { form.append(advanced); advancedAdded = true; }
        const section = f.advanced ? advancedFields : form;
        const id = `field-${f.name}`;
        if (f.kind === "project" && knownProjects(f.value).length) {
          const picker = projectPicker(f, id);
          inputs.set(f.name, picker.field);
          section.append(h("label", { for: id }, f.label), picker.select, picker.text);
          if (f.hint) section.append(h("div", { class: "sub field-hint" }, f.hint));
          continue;
        }
        if (f.kind === "scopes") {
          const picker = scopePicker(f, id);
          inputs.set(f.name, picker.field);
          section.append(picker.el);
          continue;
        }
        const input = f.options ? h("select", { id, name: f.name, required: !!f.required },
          ...f.options.map(option => h("option", { value: option.value, selected: option.value === (f.value || "") }, option.label))) : h("input", {
          id, name: f.name, type: f.type || "text", value: f.value || "",
          "data-preserve-whitespace": f.preserveWhitespace ? "true" : false,
          required: !!f.required,
          placeholder: f.placeholder || "", maxlength: String(f.maxLength || 120), autocomplete: "off",
        });
        inputs.set(f.name, input);
        section.append(h("label", { for: id }, f.label), input);
        // Several hints are several separate points, each its own line, not one paragraph.
        for (const hint of [f.hint].flat().filter(Boolean)) section.append(h("div", { class: "sub field-hint" }, hint));
      }
      form.append(error, h("div", { class: "row modal-foot" },
        h("button", { class: "btn primary", type: "submit" }, submitLabel),
        h("button", { class: "btn", type: "button", onClick: () => close() }, "Cancel"),
      ));
      return [h("h2", {}, title), description ? h("p", { class: "sub" }, description) : null, form];
    }, (result) => resolve(result || null));
    const first = [...box.querySelectorAll("input, select, button, summary")].find((el) => {
      const details = el.closest("details");
      return !el.disabled && (!details || details.open || el.tagName === "SUMMARY");
    });
    if (first) first.focus();
  });
}

/** Every project already in use, on a browser or a saved profile, plus the one being edited. */
function knownProjects(current) {
  const names = new Map();
  for (const name of [...state.browsers.map(b => b.metadata?.project), ...state.seeds.map(s => s.metadata?.project), current]) {
    const clean = typeof name === "string" ? name.trim() : "";
    if (clean && !names.has(clean.toLowerCase())) names.set(clean.toLowerCase(), clean);
  }
  return [...names.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

/**
 * Pick a project that exists, or name a new one.
 *
 * A free-text box is how "Kraken", "kraken" and "Kraken trading" became three projects for one
 * account: nothing on the form showed what was already there. With no projects yet there is
 * nothing to pick from, so askFor falls back to the plain box for the first one.
 */
function projectPicker(f, id) {
  // Project names are trimmed, so a value with a leading space can never be one.
  const NEW = " new";
  const text = h("input", { class: "project-new", type: "text", hidden: true, placeholder: "New project name",
    "aria-label": "New project name", maxlength: "120", autocomplete: "off" });
  const select = h("select", { id, name: f.name,
    onChange: () => { text.hidden = select.value !== NEW; if (!text.hidden) text.focus(); } },
    h("option", { value: "", selected: !f.value }, f.emptyLabel || "No project"),
    ...knownProjects(f.value).map(name => h("option", { value: name, selected: name === f.value }, name)),
    h("option", { value: NEW }, "New project…"));
  return { select, text, field: { dataset: {}, get value() { return select.value === NEW ? text.value : select.value; } } };
}

/**
 * The permissions an agent does not get by default, as one list of boxes. Creating an agent and
 * changing one later share it, so a permission reads the same in both places, and the words come
 * from the server, so they are the OAuth consent page's words too.
 *
 * Granting one used to be possible only after the agent existed, from two separate editors, and
 * the tunnel permission had no control anywhere in the dashboard.
 */
function scopePicker(f, id) {
  const held = new Set(f.value || []);
  const boxes = state.permissions.map((p, i) => {
    const boxId = `${id}-${i}`;
    // The whole row is the label so it is easy to hit, but a screen reader should hear the
    // permission as the name and its consequence as the description, not one long name.
    const box = h("input", {
      type: "checkbox", id: boxId, value: p.scope, checked: held.has(p.scope) ? "checked" : false,
      "aria-labelledby": `${boxId}-label`, "aria-describedby": `${boxId}-detail`,
    });
    return h("li", {}, box, h("label", { for: boxId },
      h("span", { id: `${boxId}-label` }, p.label),
      h("span", { class: "sub", id: `${boxId}-detail` }, p.detail)));
  });
  return {
    el: h("fieldset", { class: "scope-picker" },
      h("legend", {}, f.label),
      f.hint ? h("div", { class: "sub field-hint" }, f.hint) : null,
      boxes.length
        ? h("ul", { class: "scope-pick" }, boxes)
        : h("p", { class: "sub" }, f.unavailable || "Permissions did not load. Reload the page to try again.")),
    field: { dataset: {}, get value() { return boxes.map((li) => li.firstChild).filter((b) => b.checked).map((b) => b.value); } },
  };
}

/**
 * The scopes to save: every scope the form does not show, kept exactly as the agent has it, plus
 * the boxes ticked. A connector can be approved with part of its browser control unticked, and
 * saving its permissions here must not quietly hand that back.
 */
function scopesWith(current, ticked) {
  const shown = new Set(state.permissions.map((p) => p.scope));
  return [...current.filter((s) => !shown.has(s)), ...ticked];
}

/**
 * Show a credential that exists exactly once. A native alert() gave the operator nothing to
 * select, nothing to copy, and no second chance if they dismissed it.
 *
 * The token and anything shown beside it get their own field and their own button. They used
 * to share one textarea, so Copy returned the credential with a sentence of English stapled to
 * it — which is not a credential any more once it is pasted into a header.
 */
// commandOnly: the token is used nowhere but inside the command, so the command is all there is to copy.
function revealToken(title, token, { note, command, commandLabel = "To point Claude Code at this deployment:", commandOnly = false, wait } = {}) {
  const status = h("span", { class: "sub", role: "status" }, "");

  const copyButton = (label, getText, primary) => h("button", {
    class: primary ? "btn primary" : "btn",
    onClick: async () => {
      const text = getText();
      try {
        await navigator.clipboard.writeText(text);
        status.textContent = `${label} copied.`;
      } catch {
        status.textContent = `Select the ${label.toLowerCase()} and press ${navigator.platform.includes("Mac") ? "Cmd" : "Ctrl"}+C.`;
      }
    },
  }, `Copy ${label.toLowerCase()}`);

  const tokenField = command && commandOnly ? null
    : h("textarea", { class: "token", readonly: "readonly", rows: "2", spellcheck: "false", "aria-label": `${title} — the token` }, token);
  const commandField = command
    ? h("textarea", { class: "token", readonly: "readonly", rows: commandOnly ? "4" : "3", spellcheck: "false", "aria-label": commandLabel.replace(/:$/, "") }, command)
    : null;
  const waiting = wait ? h("div", { class: "waiting", role: "status" },
    orb("listening", 20), h("span", {}, wait.pending)) : null;
  let done;

  openModal(title, (close) => [
    h("h2", {}, title),
    h("p", { class: "sub" }, "Tallylamp keeps only a hash of this, so it cannot show it to you again. Copy it now."),
    tokenField,
    tokenField ? h("div", { class: "row" }, copyButton("Token", () => token, true)) : null,
    command ? h("p", { class: "sub cmd-label" }, commandLabel) : null,
    commandField,
    command ? h("div", { class: "row" }, copyButton("Command", () => command, !tokenField)) : null,
    note ? h("p", { class: "sub" }, note) : null,
    waiting,
    h("div", { class: "row modal-foot" }, done = h("button", { class: "btn", onClick: () => close() }, "Done"), status),
  ], wait?.onClose, { dismissible: false });

  (tokenField || commandField).focus();
  (tokenField || commandField).select();
  if (!wait) return;
  // Watch for what the token lets in (a worker joining, a gateway connecting), so the dialog
  // ends on it arriving rather than on a promise that it will. It stops when the dialog closes.
  const tick = async () => {
    if (!waiting.isConnected) return;
    let arrived = null;
    try { arrived = await wait.check(); } catch { /* still waiting; the next look may answer */ }
    if (!waiting.isConnected) return;
    if (!arrived) { setTimeout(tick, 3000); return; }
    const [headline, detail] = wait.done(arrived);
    waiting.classList.add("arrived");
    waiting.replaceChildren(h("span", { class: "waiting-ic", "aria-hidden": "true" }, icon(ICON_CHECK)),
      h("span", {}, h("strong", {}, headline), h("span", { class: "sub" }, detail)));
    done.classList.add("primary");
  };
  setTimeout(tick, 3000);
}

/**
 * Toasts. Hovering or focusing one holds it, so an Undo is never taken away mid-reach, and the
 * bar along its foot shows how long it has left. Three at most; the oldest makes room.
 *
 * The stack is a live region that exists before anything is put in it: a region created
 * together with its first message is one most screen readers never announce.
 */
function toastStack() {
  let stack = document.querySelector(".toasts");
  if (!stack) {
    stack = h("div", { class: "toasts", role: "region", "aria-label": "Notifications" },
      h("div", { class: "toasts-live", "aria-live": "polite", "aria-atomic": "false" }));
    document.body.append(stack);
  }
  return stack.firstChild;
}

function toast(message, { detail, undo, action = undo && { label: "Undo", run: undo }, ms = action ? 8000 : 5000 } = {}) {
  const live = toastStack();
  let timer = 0;
  let left = ms;
  let started = Date.now();
  const dismiss = () => {
    clearTimeout(timer);
    if (el.classList.contains("out")) return;
    el.classList.add("out");
    setTimeout(() => el.remove(), 200);
  };
  const bar = h("span", { class: "toast-bar", "aria-hidden": "true", style: `animation-duration: ${ms}ms` });
  const el = h("div", { class: "toast" },
    h("div", { class: "toast-body" }, h("div", { class: "toast-t" }, message), detail ? h("div", { class: "toast-d" }, detail) : null),
    action ? h("button", { class: "btn sm", type: "button", onClick: () => { dismiss(); action.run(); } }, action.label) : null,
    h("button", { class: "toast-x", type: "button", "aria-label": "Dismiss", onClick: dismiss }, icon(ICON_CLOSE)),
    bar);
  const hold = () => { clearTimeout(timer); left -= Date.now() - started; bar.style.animationPlayState = "paused"; };
  const resume = () => {
    if (el.matches(":hover") || el.contains(document.activeElement)) return;
    started = Date.now();
    timer = setTimeout(dismiss, Math.max(1500, left));
    bar.style.animationPlayState = "running";
  };
  el.addEventListener("pointerenter", hold);
  el.addEventListener("pointerleave", resume);
  el.addEventListener("focusin", hold);
  el.addEventListener("focusout", () => setTimeout(resume));
  const shown = [...live.children].filter((t) => !t.classList.contains("out"));
  for (const old of shown.slice(0, Math.max(0, shown.length - 2))) old.remove();
  live.append(el);
  timer = setTimeout(dismiss, ms);
  return dismiss;
}

/**
 * The question before a consequential action, asked in the page. confirm() froze the whole tab,
 * gave the dangerous button and the safe one the same weight, and labelled them OK and Cancel,
 * so the operator had to read a paragraph to learn what OK would do. The button here says it.
 *
 * Danger moves the starting focus to Cancel, so a reflexive Enter is the safe answer. typeName
 * is for what cannot be undone: the action stays disabled until the name is typed.
 */
function confirmDialog({ title, body, action, danger = false, typeName }) {
  return new Promise((resolve) => {
    let input = null;
    let go = null;
    let cancel = null;
    openModal(title, (close) => {
      go = h("button", { class: danger ? "btn danger-solid" : "btn primary", type: "submit", disabled: Boolean(typeName) }, action);
      cancel = h("button", { class: "btn", type: "button", onClick: () => close(false) }, "Cancel");
      if (typeName) {
        input = h("input", { id: "confirm-name", type: "text", autocomplete: "off", spellcheck: "false",
          onInput: () => { go.disabled = input.value.trim() !== typeName; } });
      }
      const form = h("form", { class: "confirm-form", onSubmit: (e) => { e.preventDefault(); if (!go.disabled) close(true); } },
        typeName ? h("label", { for: "confirm-name" }, "Type ", h("code", {}, typeName), " to confirm") : null,
        input,
        h("div", { class: "row modal-foot" }, go, cancel));
      return [h("h2", {}, title), ...[body].flat().filter(Boolean).map((text) => h("p", { class: "sub" }, text)), form];
    }, (result) => resolve(result === true));
    (input || (danger ? cancel : go)).focus();
  });
}

/**
 * Tooltips for every title the dashboard already writes. The native one waits about a second,
 * cannot be styled, and never appears for the keyboard. This shows after 500ms, at once while
 * moving between neighbours, and on keyboard focus.
 *
 * The title moves to data-tip the first time it is used, so the native tooltip does not show as
 * well. What it said stays available to assistive technology: as the name of an element with
 * no text of its own, and as its description otherwise.
 */
let tipEl = null;
let tipTimer = 0;
let tipWarmUntil = 0;

function tipFor(target) {
  const el = target?.closest?.("[data-tip], [title]");
  if (!el || el.disabled) return null;
  if (el.hasAttribute("title")) {
    const text = el.getAttribute("title");
    el.removeAttribute("title");
    el.dataset.tip = text;
    if (!el.hasAttribute("aria-label")) {
      if (el.textContent.trim()) el.setAttribute("aria-description", text);
      else el.setAttribute("aria-label", text);
    }
  }
  return el.dataset.tip ? el : null;
}

function showTip(el) {
  hideTip(true);
  if (!el.isConnected) return;
  tipEl = h("div", { class: "tip", role: "tooltip" }, el.dataset.tip);
  document.body.append(tipEl);
  const r = el.getBoundingClientRect();
  const t = tipEl.getBoundingClientRect();
  let top = r.top - t.height - 8;
  if (top < 8) top = r.bottom + 8;
  const left = Math.max(8, Math.min(r.left + r.width / 2 - t.width / 2, window.innerWidth - t.width - 8));
  tipEl.style.top = `${Math.round(top)}px`;
  tipEl.style.left = `${Math.round(left)}px`;
}

function hideTip(moving = false) {
  clearTimeout(tipTimer);
  if (!tipEl) return;
  tipEl.remove();
  tipEl = null;
  if (!moving) tipWarmUntil = Date.now() + 300;
}

document.addEventListener("pointerover", (e) => {
  if (e.pointerType !== "mouse") return;
  const el = tipFor(e.target);
  if (!el) return;
  clearTimeout(tipTimer);
  if (tipEl || Date.now() < tipWarmUntil) showTip(el);
  else tipTimer = setTimeout(() => showTip(el), 500);
});
document.addEventListener("pointerout", (e) => {
  const el = e.target?.closest?.("[data-tip]");
  if (el && !el.contains(e.relatedTarget)) hideTip();
});
document.addEventListener("focusin", (e) => {
  const el = tipFor(e.target);
  if (el && el.matches(":focus-visible")) showTip(el);
});
document.addEventListener("focusout", () => hideTip());
document.addEventListener("pointerdown", () => hideTip(), true);
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && tipEl) hideTip(); }, true);
window.addEventListener("scroll", () => hideTip(), true);

/**
 * Theme. Three states, not two: light, dark, and "follow the system" — which is the default and
 * stays reachable, because an operator who never chose should keep tracking their OS.
 * `data-theme` is absent in that third state, which is what the CSS keys off.
 */
const THEMES = ["system", "light", "dark"];

function currentTheme() {
  return document.documentElement.dataset.theme || "system";
}

function applyTheme(next) {
  if (next === "system") {
    delete document.documentElement.dataset.theme;
  } else {
    document.documentElement.dataset.theme = next;
  }
  try {
    if (next === "system") localStorage.removeItem("tallylamp-theme");
    else localStorage.setItem("tallylamp-theme", next);
  } catch {
    /* storage can be unavailable; the theme still applies for this page */
  }
}

/**
 * What to do with an address bar entry that is not an address. A person typing "mobbin" means
 * "search for mobbin", and refusing them was the wrong answer — but which engine to send it to
 * is theirs to pick, not ours to assume, because the query leaves the browser either way.
 * Google first because it is what most people expect; "off" stays reachable for anyone who
 * would rather a typo went nowhere than to a search engine.
 */
const SEARCHES = [
  { id: "google", label: "Google", url: "https://www.google.com/search?q=" },
  { id: "duckduckgo", label: "DuckDuckGo", url: "https://duckduckgo.com/?q=" },
  { id: "bing", label: "Bing", url: "https://www.bing.com/search?q=" },
  { id: "brave", label: "Brave", url: "https://search.brave.com/search?q=" },
  { id: "off", label: "off", url: null },
];

function currentSearch() {
  let id = "google";
  try {
    id = localStorage.getItem("tallylamp-search") || "google";
  } catch {
    /* storage can be unavailable; the default still applies */
  }
  return SEARCHES.find((e) => e.id === id) || SEARCHES[0];
}

function setSearch(id) {
  try {
    localStorage.setItem("tallylamp-search", id);
  } catch {
    /* the choice still applies for this page */
  }
}

/** Darkness as rendered, not as chosen: "system" can be either. */
function rendersDark() {
  const t = currentTheme();
  return t === "dark" || (t === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
}

/**
 * The account menu. Theme, search engine and Log out were three buttons at the foot of the nav,
 * two of which cycled through their values on every press, so reaching DuckDuckGo meant
 * pressing a button that said "Search: Google" and reading what it changed to. Here every value
 * is listed with a tick on the current one, which is how every other app does it.
 */
function accountMenu(anchor) {
  const r = anchor.getBoundingClientRect();
  const theme = currentTheme();
  const search = currentSearch();
  showMenu(r.left, r.top, [
    { group: "Theme" },
    ...[["system", "Match the system"], ["light", "Light"], ["dark", "Dark"]]
      .map(([id, label]) => ({ label, checked: theme === id, onSelect: () => applyTheme(id) })),
    "-",
    { group: "Address bar search" },
    ...SEARCHES.map((e) => ({ label: e.id === "off" ? "Off" : e.label, checked: search.id === e.id, onSelect: () => setSearch(e.id) })),
    "-",
    { label: "Settings", kbd: "G S", onSelect: () => go("/settings") },
    { label: "Keyboard shortcuts", kbd: "?", onSelect: shortcutsDialog },
    { label: "Log out", onSelect: logout },
  ], "Account");
}

let openMenu = null;

function closeMenu() {
  if (!openMenu) return;
  openMenu.teardown();
  openMenu = null;
}

/**
 * A context menu at a point on screen.
 *
 * `items` are `{ label, onSelect, danger }`, or `"-"` for a separator. Anything falsy is
 * dropped, so callers can inline conditionals per browser state.
 *
 * Native rather than a component library: this dashboard ships as raw ES modules with no build
 * step and no client dependencies, so a React/Radix menu would mean adopting a bundler for one
 * widget.
 */
function showMenu(x, y, items, label, { align = "start", above } = {}) {
  closeMenu();
  const restoreFocus = document.activeElement;
  const entries = items.filter(Boolean);

  const menu = h("div", { class: "menu", role: "menu", "aria-label": label, tabindex: "-1" });
  const focusable = [];
  for (const it of entries) {
    if (it === "-") {
      menu.append(h("div", { class: "menu-sep", role: "separator" }));
      continue;
    }
    if (it.group) {
      menu.append(h("div", { class: "menu-group", role: "presentation" }, it.group));
      continue;
    }
    const radio = it.checked !== undefined;
    const btn = h("button", {
      class: "menu-item" + (it.danger ? " danger" : "") + (radio ? " radio" : ""),
      role: radio ? "menuitemradio" : "menuitem",
      "aria-checked": radio ? String(Boolean(it.checked)) : false,
      type: "button",
      onClick: () => { closeMenu(); it.onSelect(); },
    }, radio ? h("span", { class: "menu-check", "aria-hidden": "true" }, it.checked ? icon(ICON_CHECK) : null) : null,
      it.label, it.kbd ? kbds(it.kbd) : null);
    focusable.push(btn);
    menu.append(btn);
  }
  document.body.append(menu);

  // Measure, then keep it on screen: flip rather than let the viewport clip a Delete item.
  // Layout size, not the bounding box: the entrance animation starts it scaled to 0.97, which
  // made an end-aligned menu overhang its button by a few pixels.
  const r = { width: menu.offsetWidth, height: menu.offsetHeight };
  const pad = 8;
  // `end` hangs it from a button's right edge, for a ⋯ at the end of a row.
  const flipX = align === "end" || x + r.width + pad > window.innerWidth;
  const flipY = y + r.height + pad > window.innerHeight;
  const left = flipX ? Math.max(pad, x - r.width) : x;
  // `above` is the button's top edge. Flipping from `y`, its bottom edge, laid the menu over the
  // button that opened it.
  const top = flipY ? Math.max(pad, (above ?? y) - r.height) : y;
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  // It grows out of the corner nearest what opened it, and shrinks back into that corner.
  menu.style.transformOrigin = `${flipX ? "right" : "left"} ${flipY ? "bottom" : "top"}`;

  const onKey = (e) => {
    const i = focusable.indexOf(document.activeElement);
    if (e.key === "Escape") { e.preventDefault(); closeMenu(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); focusable[(i + 1) % focusable.length].focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); focusable[(i - 1 + focusable.length) % focusable.length].focus(); }
    else if (e.key === "Home") { e.preventDefault(); focusable[0].focus(); }
    else if (e.key === "End") { e.preventDefault(); focusable[focusable.length - 1].focus(); }
    else if (e.key === "Tab") { e.preventDefault(); closeMenu(); }
  };
  const onDown = (e) => { if (!menu.contains(e.target)) closeMenu(); };
  // A menu pinned to a viewport coordinate is wrong the moment anything moves under it.
  const onMove = () => closeMenu();

  document.addEventListener("keydown", onKey, true);
  document.addEventListener("mousedown", onDown, true);
  document.addEventListener("contextmenu", onDown, true);
  window.addEventListener("resize", onMove);
  window.addEventListener("scroll", onMove, true);

  openMenu = {
    teardown() {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("contextmenu", onDown, true);
      window.removeEventListener("resize", onMove);
      window.removeEventListener("scroll", onMove, true);
      // Out of reach at once, then out of sight: inert while it fades, so neither a click nor a
      // screen reader lands on a menu that is already closed.
      if (reducedMotion.matches) menu.remove();
      else {
        menu.inert = true;
        menu.classList.add("out");
        const gone = (e) => { if (!e || e.target === menu) menu.remove(); };
        menu.addEventListener("animationend", gone);
        setTimeout(gone, 250);
      }
      if (restoreFocus && restoreFocus.isConnected) restoreFocus.focus();
    },
  };
  if (focusable[0]) focusable[0].focus();
}

/** The actions that make sense for one browser, given what it is currently doing. */
function browserMenu(b) {
  const running = b.status === "running";
  const human = b.control?.controllerType === "human" && !guestHolds(b);
  // Nothing here can start, restart or snapshot somebody's own browser. What an operator can
  // do from this side is the two things that take access away.
  if (b.kind === "linked") {
    return [
      { label: "Watch", onSelect: () => go(`/browsers/${b.id}`) },
      "-",
      running && { label: "Hand back its shared tabs", onSelect: () => call(`/api/v1/browsers/${b.id}/stop`) },
      b.link && { label: "Revoke link…", danger: true, onSelect: () => revokeLink(b) },
      "-",
      { label: b.starred ? "Unstar" : "Star", onSelect: () => toggleStar(b) },
      { label: "Edit browser details…", onSelect: () => editBrowser(b) },
      { label: "Copy browser ID", onSelect: () => copyBrowserId(b) },
      { label: "Delete…", danger: true, onSelect: () => destroyBrowser(b.id, b.name, true) },
    ];
  }
  // A stopped browser has nothing to watch and nothing to take. A lease can outlive a stop,
  // so handing it back still makes sense.
  if (!running && ["stopped", "crashed"].includes(b.status)) {
    return [
      { label: "Start", onSelect: () => call(`/api/v1/browsers/${b.id}/start`) },
      { label: "Open", onSelect: () => go(`/browsers/${b.id}`) },
      human && { label: "Return to agent", onSelect: () => returnControl(b.id) },
      "-",
      { label: b.starred ? "Unstar" : "Star", onSelect: () => toggleStar(b) },
      { label: "Edit browser details…", onSelect: () => editBrowser(b) },
      canMove(b) && { label: "Move to…", onSelect: () => moveBrowser(b) },
      !b.worker && { label: "Save profile…", onSelect: () => saveProfileTemplate(b) },
      !b.worker && b.savedProfileId && { label: "Save as new profile…", onSelect: () => saveProfileTemplate(b, null, true) },
      { label: "Copy browser ID", onSelect: () => copyBrowserId(b) },
      { label: "Delete…", danger: true, onSelect: () => destroyBrowser(b.id, b.name) },
    ];
  }
  return [
    { label: "Watch", onSelect: () => go(`/browsers/${b.id}`) },
    human
      ? { label: "Return to agent", onSelect: () => returnControl(b.id) }
      : { label: "Take control", onSelect: () => takeControl(b.id) },
    "-",
    running
      ? { label: "Stop browser", onSelect: () => stopBrowser(b) }
      : { label: "Start", onSelect: () => call(`/api/v1/browsers/${b.id}/start`) },
    running && { label: "Restart", onSelect: () => call(`/api/v1/browsers/${b.id}/restart`) },
    "-",
    { label: b.starred ? "Unstar" : "Star", onSelect: () => toggleStar(b) },
    { label: "Edit browser details…", onSelect: () => editBrowser(b) },
    canMove(b) && { label: "Move to…", onSelect: () => moveBrowser(b) },
    !b.worker && { label: "Save profile…", onSelect: () => saveProfileTemplate(b) },
    !b.worker && b.savedProfileId && { label: "Save as new profile…", onSelect: () => saveProfileTemplate(b, null, true) },
    { label: "Copy browser ID", onSelect: () => copyBrowserId(b) },
    { label: "Delete…", danger: true, onSelect: () => destroyBrowser(b.id, b.name) },
  ];
}

/**
 * Starred browsers lead the fleet list. Not "pinned": that word already means the capacity hold
 * on the Settings tab, which can stop other browsers, and this only changes the order.
 *
 * Optimistic, because the only visible effect is where the card sits: waiting a round trip to
 * move it read as a click that did nothing. Put back if the server refuses. The card leaves the
 * spot the operator was looking at, so the toast says where it went. Keyboard focus follows it
 * to its new place: paintBrowsers carries a focused star across every repaint, including the one
 * the server's own update event triggers a moment later.
 */
async function toggleStar(b) {
  const on = !b.starred;
  const apply = (value) => {
    b.starred = value;
    for (const x of state.browsers) if (x.id === b.id) x.starred = value;
    if (browsersHost?.isConnected) paintBrowsers();
    for (const el of document.querySelectorAll(`[data-star="${b.id}"]`)) paintStar(el, b);
  };
  apply(on);
  const ok = await act(() => api(`/api/v1/browsers/${b.id}/starred`, { method: "PUT", body: { starred: on } }));
  if (!ok) return apply(!on);
  flash(on ? `${b.name} is starred and listed first.` : `${b.name} is no longer starred.`, true);
}

function paintStar(el, b) {
  el.setAttribute("aria-pressed", String(Boolean(b.starred)));
  el.title = b.starred ? "Starred: listed first. Click to unstar." : "Star: list it first";
}

/** A toggle with a fixed name; aria-pressed carries the state, the fill shows it. */
function starButton(b, extra = "") {
  const el = h("button", { type: "button", class: `star-btn ${extra}`.trim(), "data-star": b.id,
    "aria-label": `Star ${b.name}`, onClick: (e) => { e.stopPropagation(); void toggleStar(b); } }, icon(ICON_STAR));
  paintStar(el, b);
  return el;
}

/** Cut a linked browser off: its extension disconnects and every shared tab is handed back. */
async function revokeLink(b) {
  if (!(await confirmDialog({ title: `Revoke the link to ${b.name}?`, action: "Revoke link", danger: true,
    body: "Its extension is disconnected at once, its token stops working, and every shared tab is handed back. To use it again, press Connect in the extension and approve a new code." }))) return;
  await act(async () => {
    await api(`/api/v1/browsers/${b.id}/link`, { method: "DELETE" });
    await render();
  });
}

async function copyBrowserId(b) {
  try {
    await navigator.clipboard.writeText(b.id);
    flash("Browser ID copied.", true);
  } catch {
    flash(`Could not copy. Select and copy the browser ID: ${b.id}`);
  }
}

function sitePills(b, limit = 3) {
  const sites = b.signedInSites || [];
  if (!sites.length) return null;
  const shown = sites.slice(0, limit);
  return h("div", { class: "site-pills", "aria-label": "Recorded signed-in sites" },
    ...shown.map((site) => h("span", {
      class: `site-pill ${site.state}`,
      title: `${site.origin} · ${site.state.replaceAll("_", " ")}`,
    }, site.name)),
    sites.length > limit ? h("span", { class: "site-pill more-sites" }, `+${sites.length - limit}`) : null,
  );
}

/** Every action button routes through this: api() throws, and nothing used to catch it. */
async function act(fn) {
  try {
    flash("");
    await fn();
    return true;
  } catch (e) {
    flash(e.message);
    return false;
  }
}

const state = {
  me: null,
  browsers: [],
  agents: [],
  // What an agent can be granted beyond its defaults, in the operator's words, and the defaults.
  permissions: [],
  defaultScopes: [],
  seeds: [],
  status: null,
  filter: "",
  flash: "",
  flashSuccess: false,
  events: [],
  requests: [],
  workers: [],
  gateways: [],
  androidDevices: [],
  data: Object.fromEntries(["status", "browsers", "agents", "seeds", "requests", "workers", "gateways", "androidDevices"].map(name =>
    [name, { loading: false, error: "", loadedAt: null }])),
};

async function api(path, opts = {}) {
  const read = !opts.method || opts.method === "GET";
  const controller = read ? new AbortController() : null;
  const timeout = controller ? setTimeout(() => controller.abort(), 10_000) : null;
  try {
  const res = await fetch(path, {
    credentials: "same-origin",
    // Only declare a JSON body when there is one. Announcing it on GETs and on bodyless POSTs
    // is a lie some proxies and CSRF filters take seriously.
    headers: { ...(opts.body ? { "Content-Type": "application/json" } : {}), ...(opts.headers || {}) },
    ...opts,
    ...(controller ? { signal: controller.signal } : {}),
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 204) return null;
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const err = new Error(data?.error?.message || data?.error || res.statusText);
    err.status = res.status;
    throw err;
  }
  return data;
  } catch (e) {
    if (controller?.signal.aborted) throw new Error("The server took too long to respond. Try again.");
    throw e;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === "class") el.className = v;
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "html") el.innerHTML = v;
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

// The brand mark. Two bezel arcs holding a lens, drawn on a 24 grid -- see the .lamp block in
// app.css for the geometry that must not drift. h() uses createElement, which cannot make namespaced
// SVG nodes, so the markup goes in through innerHTML: the HTML parser puts <svg> in the SVG
// namespace there, and a <span> wrapper keeps the CSS sizing and colour in one place.
const LAMP_BEZEL =
  '<path d="M14.29 3.44a7.4 9 0 0 1 0 17.12"/><path d="M9.71 3.44a7.4 9 0 0 0 0 17.12"/>';
const LAMP_LENS = '<circle cx="12" cy="12" r="3.3" fill="currentColor" stroke="none"/>';
// State is a difference in mass, not in colour: an empty bezel, a filled lens, an upright caret.
// The caret is stroked at 2.8 rather than the bezel's 1.7 so that "a human has taken the browser"
// is not the faintest of the three states -- at 1.7 it carried 42% of the lens's ink, at 2.8 it
// carries 74%.
const LAMP_CORE = { idle: "", human: '<path d="M12 8.6V15.4" stroke-width="2.8"/>' };

/**
 * A stroked 24-grid icon, drawn the same way and at the same weight as the lamp mark. Text
 * glyphs were tried first and were not good enough: "⟳" renders as an unreadable dot at this
 * size, and "‹ › ⟳" have three different optical weights in the same row.
 */
function icon(paths, label) {
  return h("span", {
    class: "icon",
    html:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
      paths +
      "</svg>",
    ...(label ? { title: label } : {}),
  });
}

const ICON_BACK = '<path d="M14.5 5.5 8 12l6.5 6.5"/>';
const ICON_FORWARD = '<path d="M9.5 5.5 16 12l-6.5 6.5"/>';
const ICON_RELOAD = '<path d="M20 12a8 8 0 1 1-2.34-5.66"/><path d="M20 4.5V9h-4.5"/>';
const ICON_FULLSCREEN = '<path d="M9 3.5H3.5V9"/><path d="M15 3.5h5.5V9"/><path d="M9 20.5H3.5V15"/><path d="M15 20.5h5.5V15"/>';
const ICON_SHRINK = '<path d="M3.5 9H9V3.5"/><path d="M20.5 9H15V3.5"/><path d="M3.5 15H9v5.5"/><path d="M20.5 15H15v5.5"/>';
const ICON_PLUS = '<path d="M12 5.5v13"/><path d="M5.5 12h13"/>';
const ICON_CLOSE = '<path d="M6.5 6.5l11 11"/><path d="M17.5 6.5l-11 11"/>';
// Lucide (ISC), the set the Link panel draws from, so the dashboard and the extension read as
// one product.
const ICON_BROWSERS = '<rect x="2.5" y="4" width="19" height="16" rx="2.5"/><path d="M2.5 9h19"/><path d="M6 6.5h.01"/><path d="M9 6.5h.01"/>';
const ICON_INBOX = '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>';
const ICON_BOT = '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>';
const ICON_LAYERS = '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>';
const ICON_SERVER = '<rect width="20" height="8" x="2" y="2" rx="2"/><rect width="20" height="8" x="2" y="14" rx="2"/><path d="M6 6h.01"/><path d="M6 18h.01"/>';
const ICON_FOLDER = '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>';
const ICON_DOWNLOAD = '<path d="M12 15V3"/><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/>';
const ICON_LINK = '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>';
const ICON_TRASH = '<path d="M10 11v6"/><path d="M14 11v6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>';
const ICON_PHONE = '<rect width="14" height="20" x="5" y="2" rx="2" ry="2"/><path d="M12 18h.01"/>';
const ICON_ROUTER = '<rect width="20" height="8" x="2" y="14" rx="2"/><path d="M6.01 18H6"/><path d="M10.01 18H10"/><path d="M15 10v4"/><path d="M17.84 7.17a4 4 0 0 0-5.66 0"/><path d="M20.66 4.34a8 8 0 0 0-11.31 0"/>';
const ICON_SHIELD = '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>';
const ICON_SEARCH = '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>';
const ICON_KEYBOARD = '<path d="M10 8h.01"/><path d="M12 12h.01"/><path d="M14 8h.01"/><path d="M16 12h.01"/><path d="M18 8h.01"/><path d="M6 8h.01"/><path d="M7 16h10"/><path d="M8 12h.01"/><rect width="20" height="16" x="2" y="4" rx="2"/>';
const ICON_UPDOWN = '<path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/>';
const ICON_CHECK = '<path d="M20 6 9 17l-5-5"/>';
const ICON_GLOBE = '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>';
const ICON_COPY = '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>';
const ICON_MORE = '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>';
const ICON_CHEVRON = '<path d="m9 18 6-6-6-6"/>';
const ICON_STAR = '<path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z"/>';
const ICON_GEAR = '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>';
const ICON_SLIDERS = '<path d="M21 4h-7"/><path d="M10 4H3"/><path d="M21 12h-9"/><path d="M8 12H3"/><path d="M21 20h-5"/><path d="M12 20H3"/><path d="M14 2v4"/><path d="M8 10v4"/><path d="M16 18v4"/>';
const ICON_USER = '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>';
const ICON_ALERT = '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>';
const ICON_INFO = '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>';

/** Keys as keycaps. "G then B" is a sequence, not a chord, and says so. */
function kbds(keys) {
  return h("span", { class: "kbds", "aria-hidden": "true" },
    ...keys.split(" ").map((k) => k === "then" ? h("span", { class: "kbd-then" }, "then") : h("kbd", { class: "kbd" }, k)));
}
const MOD_KEY = /Mac|iPhone|iPad/.test(navigator.platform || "") ? "⌘" : "Ctrl";

function lamp(state) {
  const core = state in LAMP_CORE ? LAMP_CORE[state] : LAMP_LENS;
  return h("span", {
    class: state ? `lamp ${state}` : "lamp",
    html:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ' +
      'stroke-linecap="round" aria-hidden="true" focusable="false">' +
      LAMP_BEZEL + core + "</svg>",
  });
}

function route(p = location.pathname) {
  if (p.startsWith("/browsers/") && p.split("/").length >= 3) return { name: "browser", id: p.split("/")[2] };
  if (p.startsWith("/requests")) return { name: "requests" };
  if (p.startsWith("/agents")) return { name: "agents" };
  if (p.startsWith("/seeds")) return { name: "seeds" };
  if (p.startsWith("/workers")) return { name: "workers" };
  if (p.startsWith("/gateways")) return { name: "gateways" };
  if (p.startsWith("/android")) return { name: "android" };
  if (p.startsWith("/settings")) return { name: "settings", section: p.split("/")[2] || "" };
  if (p.startsWith("/security")) return { name: "settings", section: "security" };
  if (p.startsWith("/login")) return { name: "login" };
  // Where the extension sends the operator. The code rides in the query so a logged-out visit
  // survives the sign-in screen with it intact.
  if (p.startsWith("/pair")) return { name: "pair", code: new URLSearchParams(location.search).get("code") || "" };
  return { name: "home" };
}

function go(path, { preserveFlash = false } = {}) {
  if (!preserveFlash) flash("");
  history.pushState({}, "", path);
  navigate();
}

/*
 * Sense of place between the fleet and one of its browsers. Opening a card grows its picture
 * into the live view; going back shrinks the view into the same card, scrolled to where it was.
 * The operator never has to find their place again. These two routes are the only pair that
 * shares an element, so every other navigation stays the cut it was.
 */
const LIVE_NAME = "browser-live";
// A view transition holds the old page on screen while the new one is built, and the detail
// page needs a round trip first. A click that shows nothing for longer than this reads as a
// missed click, so past it the old page cross-fades into the loading screen instead, which is
// no worse than the cut this replaces.
const TRANSITION_WAIT_MS = 300;
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
// Restored by hand. The browser's own restoration runs before the page it belongs to has been
// fetched, so it applied the offset to the old page and the new one kept whatever was left.
history.scrollRestoration = "manual";
const scrolls = new Map();
let shownPath = location.pathname;
let navSeq = 0;
let onPageShown = null;
// Set from the moment the fleet is drawn for a transition until its animation ends.
let liveTransition = null;
let repaintAfterTransition = false;

/** Resolves true when layout() draws a real page rather than the loading screen, false after `ms`. */
function pageShown(ms) {
  onPageShown?.(false);
  return new Promise((resolve) => {
    const done = (shown) => {
      clearTimeout(timer);
      if (onPageShown === done) onPageShown = null;
      resolve(shown);
    };
    const timer = setTimeout(() => done(false), ms);
    onPageShown = done;
  });
}

/** What scrolls: the main column beside the sidebar, or the whole page once the two stack. */
function scroller() {
  const main = document.getElementById("main");
  return main && getComputedStyle(main).overflowY !== "visible" ? main : document.scrollingElement;
}

function onScreen(el) {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth ? el : null;
}

/** What carries across: a browser's picture on its card, or its live view on its own page. */
function sharedElement(r, id) {
  if (r.name === "home") return onScreen(document.querySelector(`.card[data-browser-id="${CSS.escape(id)}"] .thumb`));
  if (r.name === "browser" && r.id === id) return onScreen(document.querySelector("#main .stage, #main .stage-empty"));
  return null;
}

/** Every route change: go(), and the browser's own Back and Forward. */
function navigate({ restore = false, uaTransition = false } = {}) {
  const seq = ++navSeq;
  const from = route(shownPath);
  const to = route();
  scrolls.set(shownPath, scroller().scrollTop);
  shownPath = location.pathname;
  // Back and Forward land where that page was, and so does the fleet when you leave one of its
  // browsers by the breadcrumb. Anything else is a new page and starts at the top.
  const top = restore || (from.name === "browser" && to.name === "home") ? scrolls.get(location.pathname) || 0 : 0;
  const settle = (ms) => pageShown(ms).then((shown) => {
    // Asked again: layout() has just replaced the column, and the width may have changed.
    if (shown && seq === navSeq) scroller().scrollTop = top;
    return shown && seq === navSeq;
  });
  const pair = (from.name === "home" && to.name === "browser") || (from.name === "browser" && to.name === "home");
  const id = to.name === "browser" ? to.id : from.id;
  const old = pair ? sharedElement(from, id) : null;
  // uaTransition: a trackpad swipe back already animated the page itself, and a second
  // animation on top of the browser's would play the same move twice.
  if (!old || typeof document.startViewTransition !== "function" || reducedMotion.matches || uaTransition || document.visibilityState !== "visible") {
    // Listening before render(): the login screen is drawn without waiting for anything.
    void settle(10_000);
    void render();
    return;
  }
  old.style.viewTransitionName = LIVE_NAME;
  let next = null;
  const transition = document.startViewTransition(async () => {
    old.style.viewTransitionName = "";
    const started = performance.now();
    const shown = settle(TRANSITION_WAIT_MS);
    void render();
    if (!(await shown)) {
      // Ran out of time: animate into the loading screen, and still restore the scroll once the
      // page arrives.
      if (seq === navSeq) void settle(10_000);
      return;
    }
    next = sharedElement(to, id);
    if (!next) return;
    next.style.viewTransitionName = LIVE_NAME;
    if (to.name === "home") liveTransition = transition;
    // The card's picture may still be loading after a long visit. Waiting for it, inside the
    // same budget, keeps the view from shrinking into an empty frame.
    const img = to.name === "home" ? next.querySelector("img") : null;
    const left = TRANSITION_WAIT_MS - (performance.now() - started);
    if (img && !img.complete && left > 0) {
      img.loading = "eager";
      await Promise.race([img.decode().catch(() => {}), new Promise((resolve) => setTimeout(resolve, left))]);
    }
  });
  // A newer navigation skips this one; that is not an error.
  transition.ready.catch(() => {});
  const clear = () => {
    if (next) next.style.viewTransitionName = "";
    if (liveTransition !== transition) return;
    liveTransition = null;
    if (repaintAfterTransition) { repaintAfterTransition = false; paintBrowsers(); }
  };
  transition.finished.then(clear, clear);
}

/**
 * How long ago, in the coarsest unit that is still true. Requests expire, so "asked 4 minutes
 * ago" is the number that tells an operator whether this is fresh or nearly stale; a timestamp
 * would make them do that subtraction themselves.
 */
function ago(iso) {
  const secs = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (secs < 60) return "just now";
  if (secs < 3600) return `${Math.round(secs / 60)} min ago`;
  if (secs < 86400) return `${Math.round(secs / 3600)} h ago`;
  return `${Math.round(secs / 86400)} d ago`;
}

/** "admin admin" was the principal printed twice. Say it once unless the id adds something. */
function principal(type, id) {
  return id && id !== type ? `${type} ${id}` : type;
}

// Sentence case in the DOM, capitals from CSS. A screen reader spells short all-caps tokens out
// letter by letter — "L, I, V, E".
/**
 * A linked browser is somebody's own, reached through the extension. "stopped" is the wrong
 * word for it: nothing here can start it, and the question an operator has is whether it is
 * dialled in and whether anything is shared.
 */
function linkStatus(b) {
  if (!b.link) return "link revoked";
  if (!b.link.online) return "offline";
  const n = b.link.sharedTabs.length;
  return n ? `${n} tab${n === 1 ? "" : "s"} shared` : "online, nothing shared";
}

/**
 * The caption where a linked browser's live view would be. All three reasons for having no
 * frame look identical from here and only one of them is anybody's to fix, so it names which.
 * A tab shared but never used by an agent is the ordinary state between sessions -- there is no
 * runtime yet, so no thumbnail -- and saying "not shared" directly under the badge that counts
 * the shared tabs was simply wrong. The tab's own title is what the operator wants anyway.
 */
function linkedCaption(b) {
  if (!b.link?.online) return "open this browser to reconnect";
  const [tab] = b.link.sharedTabs;
  return tab ? tab.title || tab.url : "its owner has not shared a tab";
}

/** A guest link's lease: a person, but never this operator, so never "You have control". */
const guestHolds = (b) => String(b.control?.controllerId || "").startsWith("guest:");

function controllerName(b) {
  const c = b.control;
  if (guestHolds(b)) return "Guest";
  if (c?.controllerType === "human") return "Administrator";
  // Agents share a browser, so it is in the hands of all those at work in it.
  const working = atWork(b.id);
  if (working.length) return working.join(", ");
  if (!c?.controllerType || c.controllerType === "none") return "No controller";
  const agent = state.agents.find(a => a.id === c.controllerId);
  return agent ? agent.name.replace(/\s*\(connector\)$/, "") : (c.controllerId || "Agent");
}

function requestBadge() {
  const count = state.requests.length;
  const failed = state.data.requests.error;
  return h("span", { class: "nav-badge", "data-request-badge": "", hidden: !count && !failed,
    "aria-label": failed ? "Access requests could not be refreshed" : `${count} agents are waiting for access`,
    title: failed || false }, failed ? "!" : String(count));
}

/** Which server this is: its version, once status has loaded, and its host. */
function instanceLine() {
  return [state.status?.version ? `v${state.status.version}` : null, location.host].filter(Boolean).join(" · ");
}

function syncRequestBadges() {
  for (const el of document.querySelectorAll("[data-browser-count]")) el.textContent = String(state.browsers.length);
  for (const el of document.querySelectorAll("[data-instance]")) el.textContent = instanceLine();
  for (const el of document.querySelectorAll("[data-request-badge]")) {
    const count = state.requests.length;
    const failed = state.data.requests.error;
    el.hidden = !count && !failed;
    el.textContent = failed ? "!" : String(count);
    el.setAttribute("aria-label", failed ? "Access requests could not be refreshed" : `${count} agents are waiting for access`);
    el.title = failed || "";
  }
}

const wideNav = window.matchMedia("(min-width: 901px)");
wideNav.addEventListener("change", e => {
  for (const el of document.querySelectorAll(".nav-pages, .nav-options")) el.open = e.matches;
});

function badge(b) {
  if (b.control?.controllerType === "human") return h("span", { class: "badge human" }, guestHolds(b) ? "Guest" : "Human");
  if (b.kind === "linked" && b.status !== "running") return h("span", { class: "badge idle" }, linkStatus(b));
  // Running, and every page failing: its route out is a gateway that is not connected.
  if (b.status === "running" && b.gateway && !b.gateway.online) {
    return h("span", { class: "badge warn", title: `Its gateway, ${b.gateway.name}, is not connected` }, "Gateway offline");
  }
  if (b.status === "running") return h("span", { class: "badge live" }, "Live");
  if (b.status === "unhealthy") return h("span", { class: "badge warn", title: b.health?.reason || false }, "Unhealthy");
  return h("span", { class: "badge idle" }, b.status || "stopped");
}

const NAV_PAGES = [
  ["/", "home", "Browsers", ICON_BROWSERS, "G B"],
  ["/requests", "requests", "Requests", ICON_INBOX, "G R"],
  ["/agents", "agents", "Agents", ICON_BOT, "G A"],
  ["/seeds", "seeds", "Saved profiles", ICON_LAYERS, "G P"],
];
const NAV_INFRA = [
  ["/workers", "workers", "Workers", ICON_SERVER, "G W"],
  ["/gateways", "gateways", "Gateways", ICON_ROUTER],
  ["/android", "android", "Android", ICON_PHONE],
];
const NAV_SETTINGS = ["/settings", "settings", "Settings", ICON_GEAR, "G S"];

function navItem([href, name, label, paths]) {
  const r = route().name;
  const active = r === name || (name === "home" && r === "browser");
  return h("a", {
    href,
    class: "nav-item",
    // Without this the active page is signalled by background colour alone.
    "aria-current": active ? "page" : false,
    onClick: (e) => { e.preventDefault(); go(href); },
  }, icon(paths), h("span", { class: "nav-label" }, label),
  // The count of requests travels with the operator to every page: a person cannot be woken
  // by a tool result the way an owning agent can, so the number has to be wherever they are.
  name === "home" ? h("span", { class: "nav-count", "data-browser-count": "" }, String(state.browsers.length))
    : name === "requests" ? requestBadge() : null);
}

function layout(main, { placeholder = false } = {}) {
  const r = route().name;
  const current = [...NAV_PAGES, ...NAV_INFRA, NAV_SETTINGS].find(([, name]) => name === r || (name === "home" && r === "browser"));
  app.replaceChildren(
    h("div", { class: "app" },
      // Several nav links stand between a keyboard operator and the fleet, on every navigation.
      h("a", { href: "#main", class: "skip", onClick: (e) => { e.preventDefault(); const m = document.getElementById("main"); if (m) m.focus(); } }, "Skip to content"),
      h("nav", { class: "nav", "aria-label": "Main" },
        h("div", { class: "brand" },
          h("span", { class: "brand-mark" }, lamp()),
          h("div", { class: "brand-text" },
            h("div", { class: "brand-name" }, "Tallylamp"),
            h("div", { class: "brand-inst", "data-instance": "" }, instanceLine()))),
        h("button", { class: "search-btn", type: "button", onClick: openPalette, "aria-label": "Search and commands", "aria-keyshortcuts": "Meta+K Control+K" },
          icon(ICON_SEARCH), h("span", { class: "search-label" }, "Search…"), kbds(`${MOD_KEY} K`)),
        h("details", { class: "nav-pages", open: wideNav.matches },
          h("summary", {}, current ? current[2] : TITLES[r] || "Browsers", r !== "requests" ? requestBadge() : null),
          h("div", { class: "nav-links" },
            ...NAV_PAGES.map(navItem),
            h("div", { class: "nav-section", role: "presentation" }, "Infrastructure"),
            ...NAV_INFRA.map(navItem),
            h("div", { class: "nav-foot" },
              navItem(NAV_SETTINGS),
              h("button", { class: "nav-item", type: "button", onClick: shortcutsDialog },
                icon(ICON_KEYBOARD), h("span", { class: "nav-label" }, "Shortcuts"), kbds("?")),
              h("button", { class: "user-row", type: "button", "aria-haspopup": "menu", onClick: (e) => accountMenu(e.currentTarget) },
                h("span", { class: "avatar", "aria-hidden": "true" }, "A"),
                h("span", { class: "user-meta" },
                  h("span", { class: "user-name" }, "Administrator"),
                  h("span", { class: "user-sub" }, "Theme, search, log out")),
                icon(ICON_UPDOWN))))),
      ),
      // Errors were being written into a plain div, so a screen reader never heard one.
      h("main", { class: "main", id: "main", tabindex: "-1" },
        h("div", { class: "flash err", role: "alert", "aria-live": "assertive", "aria-atomic": "true" }, state.flash || ""),
        main),
    ),
  );
  if (!placeholder) onPageShown?.(true);
}

/**
 * Search and commands. Every browser, every page and the actions that otherwise live three
 * clicks deep, filtered as you type: a browser by its name, its project, its purpose or a site
 * it is signed in to. Arrow keys move, Enter runs, Escape leaves.
 */
function paletteItems() {
  const r = route();
  const here = r.name === "browser" ? state.browsers.find((b) => b.id === r.id) : null;
  const human = here?.control?.controllerType === "human" && !guestHolds(here);
  const to = (path) => () => go(path);
  return [
    ...state.requests.map((q) => ({ group: "Waiting for you", label: `${q.requester_name || q.requester_id} asks to ${(q.access || "control") === "read" ? "read" : "control"} ${q.browserName}`,
      hint: q.created_at ? ago(q.created_at) : "", keys: "request approve deny access", run: to("/requests") })),
    ...state.browsers.map((b) => ({ group: "Browsers", label: b.name, hint: b.kind === "linked" ? linkStatus(b) : b.status || "stopped",
      keys: [b.metadata?.project, b.metadata?.purpose, b.url, ...(b.signedInSites || []).map((site) => site.name)].filter(Boolean).join(" "),
      run: to(`/browsers/${b.id}`) })),
    ...[...NAV_PAGES, ...NAV_INFRA, NAV_SETTINGS].map(([path, , label, , kbd]) => ({ group: "Go to", label, kbd, keys: "page open", run: to(path) })),
    ...SETTINGS_SECTIONS.slice(1).map(([id, label]) => ({ group: "Go to", label: `Settings: ${label}`, keys: "settings", run: to(`/settings/${id}`) })),
    here && here.kind !== "linked" && (human || here.status === "running")
      ? { group: "This browser", label: human ? "Return control to the agent" : `Take control of ${here.name}`, kbd: "T",
        run: () => human ? returnControl(here.id) : takeControl(here.id) } : null,
    here ? { group: "This browser", label: "Copy browser ID", keys: "id", run: () => copyBrowserId(here) } : null,
    { group: "Actions", label: "New browser", kbd: "N", keys: "create start", run: () => act(createBrowser) },
    { group: "Actions", label: "New agent", keys: "token create connect", run: () => { go("/agents"); void createAgent(); } },
    { group: "Actions", label: "Link your own browser", keys: "extension pair chrome", run: linkBrowserHelp },
    { group: "Preferences", label: `Switch to the ${rendersDark() ? "light" : "dark"} theme`, keys: "theme appearance mode", run: () => applyTheme(rendersDark() ? "light" : "dark") },
    { group: "Preferences", label: "Keyboard shortcuts", kbd: "?", run: shortcutsDialog },
    { group: "Preferences", label: "Log out", keys: "sign out", run: logout },
  ].filter(Boolean);
}

function openPalette() {
  if (document.querySelector(".modal")) return;
  closeMenu();
  const input = h("input", { class: "palette-input", type: "text", placeholder: "Search browsers, pages and actions…",
    "aria-label": "Search browsers, pages and actions", autocomplete: "off", spellcheck: "false",
    role: "combobox", "aria-expanded": "true", "aria-controls": "palette-list", "aria-autocomplete": "list" });
  const list = h("div", { class: "palette-list", id: "palette-list", role: "listbox", "aria-label": "Results" });
  let rows = [];
  let index = 0;
  let close = () => {};
  // Every word has to appear somewhere; a match at the start of the name ranks above one in
  // the middle, which ranks above one found only in the project, purpose or sites.
  const score = (it, q) => {
    const label = it.label.toLowerCase();
    const rest = `${it.keys || ""} ${it.group}`.toLowerCase();
    if (!q.split(/\s+/).every((w) => label.includes(w) || rest.includes(w))) return 0;
    return label.startsWith(q) ? 3 : label.includes(q) ? 2 : 1;
  };
  const select = (i, scroll = true) => {
    if (!rows.length) return;
    index = (i + rows.length) % rows.length;
    rows.forEach((row, j) => row.el.setAttribute("aria-selected", String(j === index)));
    input.setAttribute("aria-activedescendant", rows[index].el.id);
    if (scroll) rows[index].el.scrollIntoView({ block: "nearest" });
  };
  const run = (it) => { close(); setTimeout(() => it.run(), 0); };
  const paint = () => {
    const q = input.value.trim().toLowerCase();
    let items = paletteItems();
    if (q) items = items.map((it) => [it, score(it, q)]).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).map(([it]) => it);
    rows = [];
    input.removeAttribute("aria-activedescendant");
    if (!items.length) {
      list.replaceChildren(h("div", { class: "palette-empty", role: "status" }, `Nothing matches “${input.value.trim()}”.`,
        h("div", { class: "sub" }, "Try a browser's name, a site it is signed in to, or a page.")));
      return;
    }
    const groups = new Map();
    for (const it of items) groups.set(it.group, [...(groups.get(it.group) || []), it]);
    const nodes = [];
    for (const [group, its] of groups) {
      nodes.push(h("div", { class: "palette-group", role: "presentation" }, group));
      for (const it of its) {
        const i = rows.length;
        const el = h("div", { class: "palette-item", role: "option", id: `palette-${i}`, "aria-selected": "false",
          onPointermove: () => { if (index !== i) select(i, false); }, onClick: () => run(it) },
        h("span", { class: "palette-label" }, it.label),
        it.kbd ? kbds(it.kbd) : it.hint ? h("span", { class: "palette-hint" }, it.hint) : null);
        rows.push({ el, it });
        nodes.push(el);
      }
    }
    list.replaceChildren(...nodes);
    select(0, false);
  };
  input.addEventListener("input", paint);
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); select(index + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); select(index - 1); }
    else if (e.key === "Home" && rows.length) { e.preventDefault(); select(0); }
    else if (e.key === "End" && rows.length) { e.preventDefault(); select(rows.length - 1); }
    else if (e.key === "Enter") { e.preventDefault(); if (rows[index]) run(rows[index].it); }
  });
  openModal("Search and commands", (c) => {
    close = c;
    return [
      h("div", { class: "palette-in" }, icon(ICON_SEARCH), input, kbds("Esc")),
      list,
      h("div", { class: "palette-foot", "aria-hidden": "true" },
        h("span", {}, kbds("↑ ↓"), "Move"), h("span", {}, kbds("↵"), "Open"), h("span", {}, kbds("Esc"), "Close")),
    ];
  }, null, { className: "palette" });
  paint();
  input.focus();
}

function shortcutsDialog() {
  if (document.querySelector(".modal")) return;
  const row = (keys, text) => h("div", { class: "shortcut" }, h("span", {}, text), kbds(keys));
  openModal("Keyboard shortcuts", (close) => [
    h("h2", {}, "Keyboard shortcuts"),
    h("div", { class: "shortcuts" },
      h("div", {}, h("h3", {}, "Anywhere"),
        row(`${MOD_KEY} K`, "Search and run commands"), row("?", "Show this list"), row("N", "New browser"),
        row("G then B", "Go to Browsers"), row("G then R", "Go to Requests"), row("G then A", "Go to Agents"),
        row("G then P", "Go to Saved profiles"), row("G then W", "Go to Workers"), row("G then S", "Go to Settings")),
      h("div", {}, h("h3", {}, "On a browser"),
        row("T", "Take or return control"), row("F", "Fill the screen"), row("Esc", "Leave full screen"),
        h("h3", {}, "On Browsers"), row("/", "Filter the browsers"))),
    h("p", { class: "sub" }, "Shortcuts are off while you type in a field and while a browser's page has the keyboard, so every key you press there reaches the page."),
    h("div", { class: "row modal-foot" }, h("button", { class: "btn primary", type: "button", onClick: () => close() }, "Close")),
  ], undefined, { className: "wide" });
}

// Single keys only act when nothing else wants them: no field has focus, no dialog or menu is
// open, and the live view does not have the keyboard -- there, every key belongs to the page.
let chordAt = 0;
document.addEventListener("keydown", (e) => {
  if (!state.me || ["login", "pair"].includes(route().name)) return;
  if (e.target?.closest?.(".stage")) return;
  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
    e.preventDefault();
    openPalette();
    return;
  }
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || openMenu || document.querySelector(".modal")) return;
  const t = e.target;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(t?.tagName || "") || t?.isContentEditable) return;
  const k = e.key.toLowerCase();
  if (chordAt && Date.now() - chordAt < 1200) {
    chordAt = 0;
    const path = { b: "/", r: "/requests", a: "/agents", p: "/seeds", w: "/workers", s: "/settings" }[k];
    if (path) { e.preventDefault(); go(path); }
    return;
  }
  chordAt = 0;
  if (k === "g") chordAt = Date.now();
  else if (e.key === "?") { e.preventDefault(); shortcutsDialog(); }
  else if (k === "n") { e.preventDefault(); void act(createBrowser); }
  else if (e.key === "/" && route().name === "home") { e.preventDefault(); document.getElementById("browser-filter")?.focus(); }
  else if (k === "t" || k === "f") {
    const el = document.querySelector(`[data-shortcut="${k}"]`);
    if (el && !el.disabled) { e.preventDefault(); el.click(); }
  }
});

async function loginView() {
  const err = h("div", { class: "err" });
  const form = h("form", {
    onSubmit: async (e) => {
      e.preventDefault();
      err.textContent = "";
      try {
        await api("/api/v1/login", { method: "POST", body: { secret: form.secret.value } });
        // An OAuth-only host sends the operator here mid-authorization; resume that flow
        // with a real navigation, because /oauth/authorize is server-rendered.
        const next = new URLSearchParams(location.search).get("next");
        if (next && next.startsWith("/oauth/authorize")) location.href = next;
        // Everyone else stays on the page they came for: the browser a notice linked to, or the
        // code an extension is waiting to have approved. The fleet would drop either.
        else if (route().name === "login") go("/");
        else void render();
      } catch (ex) {
        err.textContent = ex.message;
      }
    },
  },
    h("input", {
      type: "text", name: "username", value: "tallylamp-admin",
      autocomplete: "username", hidden: "hidden", readonly: "readonly", "aria-hidden": "true", tabindex: "-1",
    }),
    h("label", { for: "secret" }, "Administrator secret"),
    h("input", {
      id: "secret", name: "secret", type: "password",
      autocomplete: "current-password", autofocus: "autofocus", required: "required",
    }),
    h("button", { class: "btn primary", type: "submit" }, "Sign in"),
    err,
  );
  app.replaceChildren(
    h("div", { class: "login" },
      h("div", { class: "login-box" },
        h("div", { class: "brand" }, lamp(), "Tallylamp"),
        h("h1", {}, "Sign in"),
        form,
      ),
    ),
  );
}

function matches(b, q) {
  if (!q) return true;
  const blob = JSON.stringify(b).toLowerCase();
  return blob.includes(q.toLowerCase());
}

// ---------------------------------------------------------------- card thumbnails

/**
 * The thumbnail already on screen for each running browser, so a repaint can carry it across
 * instead of asking for a new one. Every SSE event repaints every card, and a card that made a
 * fresh <img> each time had the server screenshot every running browser whenever anything about
 * any browser changed -- for a linked browser, a screenshot of its owner's own tab, taken on
 * their laptop. A browser gets a new picture when it has moved on (page, title, activity) and
 * otherwise on a slow clock, and only while somebody is looking at this page.
 */
const thumbs = new Map();
const THUMB_REFRESH_MS = 20000;
let thumbTimer = 0;

function thumbnail(b) {
  const key = `${b.url}\n${b.title}\n${b.lastActivityAt}`;
  const kept = thumbs.get(b.id);
  if (kept && kept.key === key) return kept.img;
  const img = h("img", { alt: "", loading: "lazy", decoding: "async" });
  img.src = `/api/v1/browsers/${b.id}/thumbnail?t=${Date.now()}`;
  thumbs.set(b.id, { key, img });
  if (!thumbTimer) {
    thumbTimer = setInterval(() => {
      for (const [id, t] of thumbs) {
        // Its card is gone: the browser stopped, was filtered out, or this is not the home page.
        if (!t.img.isConnected) { thumbs.delete(id); continue; }
        // A hidden tab is not somebody looking.
        if (document.visibilityState === "visible") t.img.src = `/api/v1/browsers/${id}/thumbnail?t=${Date.now()}`;
      }
    }, THUMB_REFRESH_MS);
  }
  return img;
}

function card(b) {
  const md = b.metadata || {};
  // create() falls back to metadata.project when no name is given (src/browsers.ts), so for a
  // whole class of agent-made browsers the project IS the title — printing both stacks the same
  // string twice. An empty string passes metadata validation too, hence truthiness, not `in`.
  const project = md.project && md.project !== b.name ? md.project : null;
  // The badge already says the status; this caption said "not running" over a browser that was
  // starting, and over one that had simply never produced a frame.
  const caption = b.status === "moving" ? h("span", { "data-move-progress": b.id }, movingText(b))
    : b.status === "starting" ? "starting…" : b.status === "stopping" ? "stopping…"
    : b.status === "queued" ? "waiting for room on the host…"
    : b.status === "unhealthy" ? "Chrome is up but cannot load pages"
    // Nothing on this side can wake somebody's laptop, so say who can.
    : b.kind === "linked" ? linkedCaption(b)
    : "no live view";
  const thumb = h("div", { class: "thumb" }, badge(b),
    CHANGING_STATES.has(b.status) ? h("span", { class: "thumb-busy" }, orb("breathing", 20), caption) : caption);
  if (b.status === "running") {
    const img = thumbnail(b);
    // A swallowed error left a black rectangle that looked like a browser showing a black page.
    // Forgotten as well, so the next repaint tries again rather than carrying the failure over.
    img.onerror = () => { thumbs.delete(b.id); thumb.replaceChildren(badge(b), h("span", {}, "preview failed to load")); };
    thumb.replaceChildren(img, badge(b));
  }
  return h("article", {
    class: "card",
    role: "listitem",
    // How a navigation finds the card to grow out of, and to shrink back into.
    "data-browser-id": b.id,
    // Right-click anywhere on the card. The menu key and Shift+F10 raise this same event from
    // whatever has focus, so the "⋯" button below inherits the behaviour by bubbling — no extra
    // tab stop per card.
    onContextmenu: (e) => { e.preventDefault(); showMenu(e.clientX, e.clientY, browserMenu(b), `Actions for ${b.name}`); },
  },
    thumb,
    h("div", { class: "body" },
      // The project was a section heading above the card until the grid was flattened. With no
      // heading left to be filed under, it comes back here — the only other place it reaches the
      // DOM is the detail page, and a fleet card that cannot tell you whose project it is makes
      // you open it to find out. Full value in the title, because the line is clamped.
      project ? h("div", { class: "card-project", title: project }, project) : null,
      // The star sits on the title row, at the end, where the eye finishes reading the name.
      h("div", { class: "card-title" },
        h("h3", {}, b.name,
          b.kind === "linked" ? h("span", { class: "kind-tag", title: "A person's own browser, linked through the Tallylamp extension" }, "linked") : null,
          b.pinned ? h("span", { class: "kind-tag", title: "Room is held for it on this host, and it is never stopped to make room for another browser" }, "pinned") : null,
          b.worker ? h("span", { class: "kind-tag" + (b.worker.online ? "" : " warn"), title: b.worker.online ? `Its Chrome runs on the worker ${b.worker.name}` : `Its worker, ${b.worker.name}, is not answering` }, b.worker.name) : null),
        starButton(b)),
      // Six identical grey lines was most of what made this card hard to scan. Owner and
      // reported source moved to the detail page; what stays is what tells you whether to click.
      agentLine(b),
      md.task ? h("div", { class: "card-task" }, h("span", { class: "sub" }, "Reported task: "), md.task) : null,
      h("div", { class: "meta" },
        md.purpose ? h("div", { class: "purpose" }, md.purpose) : null,
        // A stopped browser has no page, and a lone dash in its place read as data.
        b.url ? h("div", { class: "mono url" }, b.url) : null,
        // Its share of the host's process ceiling, which is what decides whether the next
        // browser can start. Only where the host has a ceiling to share.
        b.threads != null && state.status?.host?.pids ? h("div", { class: "mono" }, `${b.threads} processes and threads`) : null,
      ),
      sitePills(b),
      h("div", { class: "actions" },
        // A stopped browser has nothing to watch or take, so its card offers Start instead. A
        // linked browser's status says nothing about its shared tabs, so it keeps Watch.
        // Same slots as a running card: the quiet button first, the main one second.
        b.status === "moving"
          ? [
              h("button", { class: "btn secondary", onClick: () => go(`/browsers/${b.id}`) }, "Open"),
              h("button", { class: "btn", disabled: true }, "Moving…"),
            ]
          : b.kind !== "linked" && ["stopped", "crashed", "queued"].includes(b.status)
          ? [
              h("button", { class: "btn secondary", onClick: () => go(`/browsers/${b.id}`) }, "Open"),
              h("button", { class: "btn", onClick: (e) => call(`/api/v1/browsers/${b.id}/start`, e.currentTarget) }, "Start"),
            ]
          : [
              h("button", { class: "btn secondary", onClick: () => go(`/browsers/${b.id}`) }, "Watch"),
              h("button", { class: "btn", onClick: () => takeControl(b.id) }, "Take control"),
            ],
        // Touch has no right-click, and a mouse user has no way to guess the card has a menu.
        // Same items, anchored to the button instead of the pointer.
        h("button", {
          class: "btn more",
          "aria-label": `More actions for ${b.name}`,
          "aria-haspopup": "menu",
          onClick: (e) => {
            const r = e.currentTarget.getBoundingClientRect();
            showMenu(r.left, r.bottom + 4, browserMenu(b), `Actions for ${b.name}`, { above: r.top - 4 });
          },
        }, "⋯"),
      ),
    ),
  );
}

/**
 * Fleet order. A running browser is the only one with a live view to look at, so it goes first,
 * and a crashed one is a problem that outranks a browser somebody stopped on purpose.
 *
 * `status` is an untyped string on the server (BrowserRow in src/browsers.ts), so an
 * unrecognised value has to land somewhere deterministic: a bare lookup miss returns undefined,
 * and subtracting undefined returns NaN, which leaves the whole grid silently half-sorted.
 */
const STATUS_RANK = { running: 0, unhealthy: 1, moving: 2, starting: 2, queued: 3, stopping: 4, crashed: 5, stopped: 6 };

/**
 * Rank only, no tiebreak. The API hands us created_at DESC and Array#sort is stable, so
 * newest-first survives inside each bucket for free — an alphabetical secondary would throw
 * that away and bury the browser you just made under whatever happens to be called "aaa".
 */
function byLiveFirst(a, b) {
  return (STATUS_RANK[a.status] ?? 99) - (STATUS_RANK[b.status] ?? 99);
}

let browsersHost = null;
let requestsHost = null;
let fleetCountEl = null;

const LOCAL_SLOT_STATES = new Set(["running", "unhealthy", "starting", "queued", "stopping"]);
function localSlotsUsed() {
  if (Number.isFinite(state.status?.occupiedSlots)) return state.status.occupiedSlots;
  return state.browsers.filter(b => b.kind !== "linked" && !b.worker &&
    (b.cdpBound || b.savingProfile || LOCAL_SLOT_STATES.has(b.status) || b.moving?.phase === "starting")).length;
}

function fleetMeter() {
  const running = localSlotsUsed();
  const limit = state.status?.maxBrowsers;
  const stopped = state.browsers.filter(b => b.kind !== "linked" && b.status === "stopped").length;
  const linked = state.browsers.filter(b => b.kind === "linked").length;
  const workers = state.browsers.filter(b => b.worker && b.kind !== "linked").length;
  const extras = [stopped ? `${stopped} stopped` : "", linked ? `${linked} linked` : "", workers ? `${workers} on workers` : ""].filter(Boolean);
  const unknown = state.data.status.error || state.data.browsers.error;
  const label = (unknown ? "Local capacity unavailable" : !state.data.status.loadedAt || !state.data.browsers.loadedAt ? "Loading local capacity…" :
    limit ? `${running} of ${limit} local slots in use or reserved` : `${running} local slots in use or reserved`) + (extras.length ? ` · ${extras.join(" · ")}` : "");

  const wrap = h("div", { class: "meter-wrap" });
  if (limit && !unknown && state.data.status.loadedAt && state.data.browsers.loadedAt) {
    // A count is a number you have to reason about; a row of slots is a shape you can read at
    // a glance, and it makes headroom visible without arithmetic.
    const slots = h("div", {
      class: "meter",
      role: "img",
      "aria-label": `${running} of ${limit} browser slots in use`,
    }, ...Array.from({ length: Math.min(limit, 40) }, (_, i) =>
      h("span", { class: "slot" + (i < running ? " on" : "") })));
    wrap.append(slots);
  }
  wrap.append(h("span", { class: "meter-label" }, label));
  // The ceiling that actually decides whether another browser fits on a container host.
  const host = state.status?.host;
  if (host?.pids) {
    const { max, current } = host.pids;
    const tight = max - current < (host.headroom || 0) + (host.held || 0) + 100;
    wrap.append(h("span", {
      class: "meter-label" + (tight ? " warn" : ""),
      title: "Processes and threads in use on this host, of the most it allows. Every browser shares this ceiling.",
    }, `${current} of ${max} processes${host.held ? ` · ${host.held} held` : ""}`));
  }
  return wrap;
}

/**
 * The kernel refused a process or thread in the last half hour. From Chrome's side that is
 * silent, a tab just stops loading, so this is the one place an operator hears of it.
 */
function hostRefusalBanner() {
  const r = state.status?.host?.lastRefusal;
  if (!r || Date.now() - Date.parse(r.at) > 30 * 60_000) return null;
  return h("div", { class: "banner host", role: "status" },
    h("p", {}, `At ${r.at.slice(11, 16)} UTC the host refused ${r.count} new processes and threads (${r.current} of ${r.max} in use).`),
    h("p", {}, "Tabs in any running browser may have crashed. Tallylamp restarts a browser it finds broken. Pin the browsers that must stay up, or run them on their own service."));
}

function freeSlots() {
  if (!state.data.status.loadedAt || state.data.status.error || !state.data.browsers.loadedAt || state.data.browsers.error) return 0;
  const limit = state.status?.maxBrowsers;
  return limit ? Math.max(0, limit - localSlotsUsed()) : 0;
}

/** Repaint only the results, so the filter input keeps focus and no refetch happens. */
/**
 * Requests waiting on the operator.
 *
 * At the very top of the fleet page, and rendered only when something is actually waiting.
 * Both halves are deliberate: a request expires on its own, so one buried below a grid of
 * cards expires unanswered, and a permanent empty "no requests" box on the one screen whose
 * job is fleet state would compete with the fleet for the same attention every single load.
 * Absence is the empty state here. The durable lending controls live on the browser itself,
 * next to the thing they affect.
 */
function requestsPanel() {
  const list = state.requests || [];
  const notice = dataNotice("requests", "access requests", () => loadDataset("requests").then(paintBrowsers));
  if (!list.length) return notice || null;
  const anyControl = list.some((r) => (r.access || "control") === "control");
  return h("section", { class: "banner asks", "aria-label": "Access requests" },
    h("h2", { class: "asks-h" },
      list.length === 1 ? "1 agent is waiting on a browser" : `${list.length} agents are waiting on a browser`),
    notice,
    // Said once for the panel, not repeated per row: three copies of the same warning is the
    // noise that stops any of them being read. Worded by the strongest level being asked for,
    // because the read-only case genuinely is a smaller thing and saying otherwise trains the
    // operator to skip the sentence on the day it matters.
    h("details", { class: "request-help" }, h("summary", {}, "What these permissions allow"),
    h("p", { class: "sub" }, anyControl
      ? "Control lets an agent navigate, click, type and run scripts in that browser, signed in as you. Read lets it see pages and nothing else. You can approve a control request as read instead, and revoke either at any time."
      : "Read access lets an agent see the pages in that browser, including anything you are signed in to. It cannot click, type, navigate or run scripts. You can revoke it at any time."),
    h("p", { class: "sub" }, "Ignoring a request is safe: it expires by itself and nothing is blocked meanwhile.")),
    ...list.map(askRow),
  );
}

/**
 * How long an approval lasts.
 *
 * "Until revoked" is first for a read request because that is the shape of the thing asking:
 * a daemon that reconnects after every restart and every idle reap, for which any fixed clock
 * is a grant that fails overnight. A control request defaults to a working day instead, since
 * standing permission to type in a browser signed in as you should have to be renewed.
 */
const GRANT_DURATIONS = [
  { value: "revoked", label: "Until I revoke it" },
  { value: "1800", label: "30 minutes" },
  { value: "7200", label: "2 hours" },
  { value: "28800", label: "8 hours" },
  { value: "86400", label: "24 hours" },
];

function askRow(r) {
  const asked = (r.access || "control") === "read" ? "read" : "control";
  const who = r.requester_name || r.requester_id;
  const actions = h("div", { class: "row" });
  const duration = h("select", { "aria-label": `How long to grant ${r.browserName} to ${who}` },
    ...GRANT_DURATIONS.map((d) => h("option", { value: d.value }, d.label)));
  // A read request is a standing subscription; a control request is a session. Different
  // defaults because they are different bargains, not because one is friendlier.
  duration.value = asked === "read" ? "revoked" : "28800";

  const answer = (decision, btn, label, access) =>
    act(async () => {
      // Doherty: the click has to land visibly before the round trip does, or a slow answer
      // reads as a dropped one and gets clicked again.
      for (const b of actions.querySelectorAll("button")) b.disabled = true;
      duration.disabled = true;
      const was = btn.textContent;
      btn.textContent = label;
      try {
        const body = { decision };
        if (decision === "grant") {
          body.access = access;
          if (duration.value === "revoked") body.untilRevoked = true;
          else body.durationSec = Number(duration.value);
        }
        await api(`/api/v1/requests/${r.id}/answer`, { method: "POST", body });
        await refresh();
        paintBrowsers();
        // Peak-end: say what happened, at what level, and for how long. The row vanishing on
        // its own leaves the operator guessing which way it went -- and after a downgrade,
        // guessing wrong is the whole risk.
        const how = duration.value === "revoked"
          ? "until you revoke it"
          : `for ${GRANT_DURATIONS.find((d) => d.value === duration.value).label.toLowerCase()}`;
        flash(
          decision === "grant"
            ? access === "read"
              ? `${who} can now read ${r.browserName} ${how}${asked === "control" ? ", but not control it" : ""}. Revoke it from that browser's page.`
              : `${who} can now control ${r.browserName} ${how}. Revoke it from that browser's page.`
            : `Declined ${who}.`,
          true,
        );
      } catch (e) {
        for (const b of actions.querySelectorAll("button")) b.disabled = false;
        duration.disabled = false;
        btn.textContent = was;
        throw e;
      }
    });

  // Read first when control was asked for: it is the smaller answer to the same question, and
  // an operator who has not decided should fall into the one that cannot type.
  if (asked === "control") {
    const readOnly = h("button", { class: "btn secondary", title: `Let ${who} see pages in ${r.browserName} without acting on them` }, "Approve read only");
    readOnly.addEventListener("click", () => answer("grant", readOnly, "Approving\u2026", "read"));
    actions.append(readOnly);
  }
  const grant = h("button", { class: asked === "control" ? "btn" : "btn secondary" },
    asked === "control" ? "Approve control" : "Approve read");
  grant.addEventListener("click", () => answer("grant", grant, "Approving\u2026", asked));
  const deny = h("button", { class: "btn deny" }, "Deny");
  deny.addEventListener("click", () => answer("deny", deny, "Declining\u2026"));
  actions.append(grant, deny);

  return h("div", { class: "ask" },
    h("div", { class: "ask-what" },
      h("strong", {}, who),
      asked === "read" ? " wants to read " : " wants to control ",
      h("a", { href: `/browsers/${r.browser_id}`, onClick: (e) => { e.preventDefault(); go(`/browsers/${r.browser_id}`); } }, r.browserName),
      h("div", { class: "sub" }, [
        r.reason ? `\u201c${r.reason}\u201d` : "No reason given",
        `asked ${ago(r.created_at)}`,
        asked === "read" ? "Reading only: no clicking, typing or navigating" : "Full control: clicking, typing, navigating and scripts",
      ].join(" \u00b7 ")),
    ),
    h("div", { class: "row ask-actions" }, duration, actions),
  );
}

/**
 * The top of the fleet page: capacity trouble, and a line saying who is waiting. The requests
 * themselves have their own page now, with room to explain what each grant allows; this keeps
 * one line of them where the operator lands, because a request buried a click away expires
 * unanswered just as surely as one buried under the cards did.
 */
function homeNotices() {
  const n = state.requests.length;
  return [
    dataNotice("status", "local capacity", () => retryDataset("status")),
    hostRefusalBanner(),
    n ? h("div", { class: "banner asks-callout", role: "status" },
      h("span", {}, n === 1 ? "1 agent is waiting on a browser." : `${n} agents are waiting on a browser.`),
      h("button", { class: "btn sm", type: "button", onClick: () => go("/requests") }, n === 1 ? "Review it" : "Review them")) : null,
  ].filter(Boolean);
}

let inboxHost = null;

function paintRequests() {
  if (!inboxHost?.isConnected) return;
  const panel = requestsPanel();
  inboxHost.replaceChildren(...(state.requests.length || !state.data.requests.loadedAt
    ? [panel]
    : [panel, h("div", { class: "empty" },
      h("h2", {}, "Nothing is waiting"),
      h("p", { class: "sub" }, "When an agent asks to use a browser it does not own, the request lands here and on the Requests badge. Approve it for read or control, for as long as you choose."),
      h("p", { class: "sub" }, "Ignoring one is safe: it expires by itself and nothing is blocked meanwhile."))]).filter(Boolean));
}

async function requestsView() {
  inboxHost = h("div", { class: "inbox" });
  layout([
    h("div", { class: "top" },
      h("div", {},
        h("h1", {}, "Requests"),
        h("div", { class: "sub" }, "Agents asking to use a browser they do not own."))),
    inboxHost,
  ]);
  paintRequests();
}

function paintBrowsers() {
  // The fleet's data lands a frame or two after the cards are drawn from cache, mid-way through a
  // view shrinking back into its card. Rebuilding the cards then pulls that element out from
  // under the animation and the browser abandons it, so the repaint waits the 320ms out.
  if (liveTransition) { repaintAfterTransition = true; return; }
  syncRequestBadges();
  paintRequests();
  // Repainted on the same tick as the fleet, so an SSE event lands a new request in front of
  // the operator within a second or two rather than on the next full navigation.
  if (requestsHost) requestsHost.replaceChildren(...homeNotices());
  if (!browsersHost) return;
  // These cards are about to be replaced; a menu anchored to one of them would outlive it.
  closeMenu();
  if (fleetCountEl) fleetCountEl.replaceChildren(fleetMeter());
  const q = state.filter;
  // .filter() already returns a copy, so this orders the render list and not state.browsers.
  const list = state.browsers.filter((b) => matches(b, q)).sort(byLiveFirst);
  const nodes = [];
  const notice = dataNotice("browsers", "browsers", () => loadDataset("browsers").then(paintBrowsers));
  if (notice) nodes.push(notice);
  if (list.length > 0) {
    // One grid for the fleet, not one per project. A grid per project is a separate formatting
    // context each, so three browsers in three projects rendered as three rows of one card with
    // empty track to the right of every one, and the live browser sat wherever its project fell.
    // The project moved onto the card instead; this heading keeps the outline h1 > h2 > h3
    // intact now that the per-project ones are gone, and doubles as the count while filtering.
    //
    // Starred browsers are the one exception: the operator chose them, so they get their own
    // grid at the top, in the same running-first order, with the rest under a second heading.
    // A filter applies to both, so a starred browser that does not match is not shown.
    const starred = list.filter((b) => b.starred);
    const rest = list.filter((b) => !b.starred);
    const count = (n, what) => `${n} ${what}${n === 1 ? "" : "s"}`;
    if (starred.length) {
      nodes.push(h("h2", { class: "group-h" }, `${starred.length} starred`));
      nodes.push(h("div", { class: "grid", role: "list", "aria-label": "Starred browsers, running first" }, ...starred.map(card)));
    }
    if (rest.length) {
      nodes.push(h("h2", { class: "group-h" }, count(rest.length, starred.length ? "other browser" : "browser")));
      nodes.push(h("div", { class: "grid", role: "list", "aria-label": starred.length ? "Other browsers, running first" : "Browsers, running first" },
        ...rest.map(card)));
    }
  }
  if (list.length === 0 && state.data.browsers.loadedAt) {
    // Branch on the fleet, not the filtered list: "No browsers yet" while eight are running
    // is the worst possible thing for the one screen whose job is fleet state.
    nodes.push(
      h(
        "div",
        { class: "sub" },
        state.browsers.length === 0
          ? "No browsers yet. Create one, link the browser you already use, or let an agent call tallylamp_create_browser."
          : `Nothing matches “${q}”.`,
      ),
    );
  }
  // Remaining capacity, drawn rather than described. The first one is the affordance; the rest
  // are inert and fade, so the row reads as "and this much room left" instead of as more cards.
  // Not while filtering (the row would describe capacity the filter is hiding), and not on an
  // empty fleet, where the empty state already says the same thing.
  const free = state.filter || state.browsers.length === 0 || state.data.status.error ? 0 : freeSlots();
  // Every card is about to be rebuilt. A focused star would drop focus to the page, and a star
  // is the one control here whose click moves its own card, so take focus to the new one.
  const focusedStar = browsersHost.contains(document.activeElement) ? document.activeElement.getAttribute("data-star") : null;
  if (free > 0) {
    const ghosts = [
      h("button", {
        class: "ghost ghost-new",
        onClick: () => act(createBrowser),
      }, h("span", { class: "ghost-plus", "aria-hidden": "true" }, "+"), h("span", {}, "New browser")),
      // Up to three more, so a small fleet shows its headroom exactly and a large one trails off.
      ...Array.from({ length: Math.min(free - 1, 3) }, (_, i) =>
        h("div", { class: "ghost", "aria-hidden": "true", style: `opacity:${0.55 - i * 0.15}` })),
    ];
    nodes.push(h("h2", { class: "group-h" }, free === 1 ? "1 slot free" : `${free} slots free`));
    nodes.push(h("div", { class: "grid" }, ...ghosts));
  }
  browsersHost.replaceChildren(...nodes);
  if (focusedStar) browsersHost.querySelector(`[data-star="${focusedStar}"]`)?.focus();
}

async function homeView() {
  browsersHost = h("div", {});
  requestsHost = h("div", {});
  fleetCountEl = h("div", { class: "sub" }, fleetMeter());
  layout([
    h("div", { class: "top" },
      h("div", {},
        h("h1", {}, "Browsers"),
        fleetCountEl,
      ),
      h("div", { class: "row" },
        h("input", {
          id: "browser-filter",
          "aria-label": "Filter browsers",
          "aria-keyshortcuts": "/",
          placeholder: "Filter browsers…",
          value: state.filter,
          onInput: (e) => {
            state.filter = e.target.value;
            paintBrowsers();
          },
        }),
        h("button", { class: "btn secondary", onClick: linkBrowserHelp }, "Link your own browser"),
        h("button", { class: "btn primary", onClick: () => act(createBrowser) }, "New browser"),
      ),
    ),
    // Above the fleet, not below it. A request is the only thing here with a deadline on it.
    requestsHost,
    browsersHost,
  ]);
  paintBrowsers();
}

/**
 * Who is holding this browser besides its owner, and whether it may be handed over without
 * anybody being asked.
 *
 * The toggle is the complicated half and it is not hidden, only explained: "lendable" means
 * this profile can go to a waiting agent on idleness alone, which is what makes a browser
 * recoverable when its owner crashes and also exactly what you would not want for a profile
 * holding a bank login. Stating the consequence next to the switch is cheaper than a
 * confirmation dialog and it is there before the click rather than after it.
 */
/** The agents that pass `keep`, most recently used first. */
function agentsByUse(keep) {
  return state.agents.filter(keep).sort((a, b) =>
    String(b.lastSeenAt || "").localeCompare(String(a.lastSeenAt || "")) || String(b.createdAt).localeCompare(String(a.createdAt)));
}

/**
 * Choose the agents that may use a linked browser. "Any agent" is its own box rather than a
 * list entry because it is a different promise: it covers agents connected later, and says so.
 * Most recently used first, since several connectors from one client share a name and only
 * their last use tells them apart.
 */
function agentPicker(selected, anyAgent) {
  const chosen = new Set(selected);
  const agents = agentsByUse((a) => a.enabled || chosen.has(a.id));
  // Two connectors from one app, both new and unused, would otherwise read identically.
  const repeated = new Set(agents.map((a) => a.name).filter((n, i, all) => all.indexOf(n) !== i));
  const boxes = [];
  const any = h("input", {
    type: "checkbox", id: "pick-any", checked: anyAgent ? "checked" : false,
    onChange: () => { for (const box of boxes) box.disabled = any.checked; },
  });
  const list = h("ul", { class: "agent-pick" },
    agents.map((a) => {
      const box = h("input", { type: "checkbox", id: `pick-${a.id}`, value: a.id, checked: chosen.has(a.id) ? "checked" : false, disabled: anyAgent ? "disabled" : false });
      boxes.push(box);
      return h("li", {}, box, h("label", { for: `pick-${a.id}` }, a.name,
        h("span", { class: "sub" }, `${a.lastSeenAt ? `last used ${ago(a.lastSeenAt)}` : "never used"} · added ${ago(a.createdAt)}${repeated.has(a.name) ? ` · ${a.id.slice(-4)}` : ""}${a.enabled ? "" : " · disabled"}`)));
    }));
  return {
    el: h("fieldset", { class: "agent-picker" },
      h("legend", {}, "Which agents may use it"),
      h("div", { class: "pick-any" }, any,
        h("label", { for: "pick-any" }, "Any agent on this server", h("span", { class: "sub" }, "Includes agents you connect later."))),
      agents.length ? list : h("p", { class: "sub" }, "You have no agents yet. Create one on the Agents page, or tick Any agent."),
    ),
    value: () => ({ anyAgent: any.checked, agentIds: any.checked ? [] : boxes.filter((b) => b.checked).map((b) => b.value) }),
  };
}

/** "Claude and Codex can use it", in the operator's own agent names. */
function accessSummary(access, browserName) {
  if (access.anyAgent) return `Every agent on this server can use ${browserName}, including ones you connect later.`;
  const names = access.agentIds.map((id) => state.agents.find((a) => a.id === id)?.name || id);
  if (!names.length) return `No agent can use ${browserName}, so only this dashboard can watch it.`;
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `${list} can use ${browserName}.`;
}

/** Who may use a linked browser. Only the administrator changes this; agents cannot lend it. */
function linkedAccessSection(b) {
  const host = h("div", { class: "linked-access" }, h("div", { class: "sub", role: "status" }, "Loading who can use it…"));
  api(`/api/v1/browsers/${b.id}/access`).then(({ access }) => {
    const picker = agentPicker(access.agentIds, access.anyAgent);
    const save = h("button", {
      class: "btn",
      onClick: () => act(async () => {
        const hold = holdButton(save, "Saving…");
        try {
          const out = await api(`/api/v1/browsers/${b.id}/access`, { method: "PUT", body: picker.value() });
          flash(accessSummary(out.access, b.name), true);
        } finally {
          hold.release();
        }
      }),
    }, "Save");
    host.replaceChildren(picker.el, h("div", { class: "row" }, save),
      h("p", { class: "sub" }, "Agents you tick can work in it at the same time, each in its own tabs. One you untick loses it at its next tool call. Agents cannot lend a linked browser to each other."));
  }, (e) => host.replaceChildren(h("div", { class: "err" }, e.message)));
  return host;
}

/** One setting: its name and what it is set to on the left, its single control on the right. */
function settingRow(name, status, control, nested) {
  return h("div", { class: nested ? "setting nested" : "setting" },
    h("div", { class: "setting-text" }, h("div", { class: "setting-name" }, name), h("div", { class: "sub" }, status)),
    control);
}

/** A real switch: the thumb's position carries the state, so it never rests on colour alone. */
function switchButton(label, on, { disabled, title, onToggle }) {
  const el = h("button", { class: "switch", type: "button", role: "switch", "aria-label": label,
    "aria-checked": String(Boolean(on)), disabled: Boolean(disabled), title: title || false,
    onClick: () => onToggle(!on, el) });
  return el;
}

/** What a browser uses of the host's processes and threads, and what its next start is sized at. */
function threadsStatus(b) {
  const used = b.threads != null
    ? `Using ${b.threads}${b.peakThreads ? `, and ${b.peakThreads} at most` : ""}. `
    : b.peakThreads ? `It reached ${b.peakThreads} on its last run. ` : "";
  return used + (b.launchThreads != null
    ? `Its next start needs room for about ${b.startThreads}.`
    : `Its launch is not measured yet, so its next start is assumed to need about ${b.startThreads}.`);
}

/** A titled section of a browser's page: the heading, anything that acts on the whole section, then the body. */
function pageSection(title, aside, ...body) {
  return h("section", { class: "dsec" },
    h("div", { class: "sec-h" }, h("h2", {}, title), typeof aside === "string" ? h("span", { class: "sub" }, aside) : aside),
    ...body);
}

/** A box with a heading bar, for the facts beside the live view. */
function railPanel(title, aside, ...body) {
  return h("section", { class: "panel" },
    h("div", { class: "panel-h" }, h("h2", {}, title), aside),
    h("div", { class: "panel-b" }, ...body));
}

/**
 * Proxy, gateway or neither, as one choice.
 *
 * They were two rows with a button each, and each refused while the other was set, so moving a
 * browser from a proxy to a gateway meant reading why one button was greyed out, undoing the
 * other, and then doing the thing. A browser has exactly one route out, so this is one radio
 * group, and saving does the undoing in the order the server needs.
 *
 * The server changes either only while Chrome is stopped. Saving a running browser stops it,
 * changes the route and starts it again, and the bar says so before anything is pressed.
 */
function connectionSection(b) {
  const current = b.gateway ? "gateway" : b.proxy ? "proxy" : "direct";
  let chosen = current;
  const running = ["running", "unhealthy"].includes(b.status);
  const busyWhy = b.savingProfile ? "A profile save is running. The connection unlocks when it finishes."
    : ["starting", "stopping", "moving", "queued"].includes(b.status) ? "Wait until the browser has started or stopped." : null;
  const gatewayBlocked = !b.gateway && b.worker ? "Gateways work only for browsers on the main instance. Move it there first." : null;

  const gwSelect = h("select", { "aria-label": "Gateway" });
  const gwHost = h("div", { class: "conn-fields" });
  const fillGateways = () => {
    const list = state.gateways || [];
    if (!list.length) {
      gwHost.replaceChildren(
        h("p", { class: "sub" }, "No gateways yet. A gateway is a computer of yours that this browser can reach the web from."),
        h("div", {}, h("button", { class: "btn sm", type: "button", onClick: () => go("/gateways") }, "Add a gateway")));
      return;
    }
    const keep = gwSelect.value || b.gateway?.id || "";
    gwSelect.replaceChildren(...list.map((g) => h("option", { value: g.id }, g.online ? g.name : `${g.name} · not connected`)));
    if (list.some((g) => g.id === keep)) gwSelect.value = keep;
    gwHost.replaceChildren(
      h("label", { class: "cfield" }, h("span", {}, "Gateway"), gwSelect),
      h("p", { class: "sub" }, "Sites see that computer's connection. While it is not running, this browser's pages fail. It never falls back to this host."));
  };

  const server = h("input", { type: "text", class: "mono", value: b.proxy?.server || "", placeholder: "https://proxy.example.com:8443",
    maxlength: "2048", spellcheck: "false", autocomplete: "off", autocapitalize: "off" });
  const user = h("input", { type: "text", placeholder: "Optional", maxlength: "1024", autocomplete: "off", autocapitalize: "off" });
  const pass = h("input", { type: "password", placeholder: "Optional", maxlength: "1024", autocomplete: "new-password" });
  const field = (label, input) => h("label", { class: "cfield" }, h("span", {}, label), input);
  const proxyHost = h("div", { class: "conn-fields" },
    h("div", { class: "proxy-grid" }, field("Proxy server", server), field("Username", user), field("Password", pass)),
    h("p", { class: "sub" }, b.proxy?.hasAuthentication
      ? "HTTP or HTTPS CONNECT, with no credentials in the address. Re-enter both credentials to keep authentication; they are never shown here."
      : "HTTP or HTTPS CONNECT, with no credentials in the address. SOCKS is not supported. Give both credentials or neither; they are not copied into saved profiles."));

  const cardEls = [
    ["direct", ICON_GLOBE, "This host", "Straight from the machine it runs on."],
    ["gateway", ICON_ROUTER, "A gateway", "Through a computer of yours, so sites see your connection."],
    ["proxy", ICON_SERVER, "A proxy", "Through an HTTP proxy you run or rent."],
  ].map(([value, paths, title, desc]) => {
    const blocked = busyWhy || (value === "gateway" ? gatewayBlocked : null);
    const card = h("button", { type: "button", role: "radio", class: "rcard", "aria-checked": "false",
      "aria-disabled": blocked ? "true" : false, title: blocked || false,
      onClick: () => { if (!blocked) { chosen = value; sync(); } } },
      h("span", { class: "rdot", "aria-hidden": "true" }), icon(paths),
      h("span", { class: "rcard-t" }, title), h("span", { class: "rcard-d" }, desc));
    card.dataset.value = value;
    return card;
  });
  const cards = h("div", { class: "rcards", role: "radiogroup", "aria-label": "How it reaches the web" }, ...cardEls);
  // Arrow keys move the choice, as in any radio group, and skip a card that cannot be chosen.
  cards.addEventListener("keydown", (e) => {
    const i = cardEls.indexOf(document.activeElement);
    const step = ["ArrowRight", "ArrowDown"].includes(e.key) ? 1 : ["ArrowLeft", "ArrowUp"].includes(e.key) ? -1 : 0;
    if (i < 0 || !step) return;
    e.preventDefault();
    for (let n = 1; n < cardEls.length; n++) {
      const next = cardEls[(((i + step * n) % cardEls.length) + cardEls.length) % cardEls.length];
      if (next.getAttribute("aria-disabled") === "true") continue;
      chosen = next.dataset.value;
      sync();
      next.focus();
      return;
    }
  });

  const reveal = (...kids) => h("div", { class: "reveal" }, h("div", {}, ...kids));
  const gwReveal = reveal(gwHost);
  const proxyReveal = reveal(proxyHost);
  const note = h("span", { class: "savebar-note", role: "status" });
  const cancel = h("button", { class: "btn sm", type: "button", onClick: () => reset() }, "Cancel");
  const save = h("button", { class: "btn sm primary", type: "button", onClick: () => void submit() }, running ? "Save and restart" : "Save");
  const barReveal = reveal(h("div", { class: "savebar" }, note, cancel, save));
  const show = (el, on) => { el.classList.toggle("on", on); el.inert = !on; };

  const dirty = () => chosen !== current
    || (chosen === "gateway" && Boolean(gwSelect.value) && gwSelect.value !== b.gateway?.id)
    || (chosen === "proxy" && (server.value.trim() !== (b.proxy?.server || "") || Boolean(user.value) || Boolean(pass.value)));
  const sync = () => {
    // Roving focus: the chosen card is the one Tab lands on. With nothing choosable, the first.
    const target = cardEls.find((c) => c.dataset.value === chosen) || cardEls[0];
    for (const c of cardEls) {
      c.setAttribute("aria-checked", String(c.dataset.value === chosen));
      c.tabIndex = c === target ? 0 : -1;
    }
    show(gwReveal, chosen === "gateway");
    show(proxyReveal, chosen === "proxy");
    show(barReveal, dirty());
    note.classList.remove("err");
    note.textContent = running
      ? "Saving stops this browser, changes its route and starts it again. Its logins are kept."
      : "It takes effect the next time the browser starts.";
    save.disabled = chosen === "gateway" && !(state.gateways || []).length;
  };
  const reset = () => {
    chosen = current;
    server.value = b.proxy?.server || "";
    user.value = "";
    pass.value = "";
    if (b.gateway) gwSelect.value = b.gateway.id;
    sync();
  };
  for (const input of [server, user, pass]) input.addEventListener("input", sync);
  gwSelect.addEventListener("change", sync);

  const refuse = (message) => {
    note.textContent = message;
    note.classList.add("err");
  };
  const submit = async () => {
    let proxy = null;
    if (chosen === "proxy") {
      const address = server.value.trim();
      let parsed = null;
      try { parsed = new URL(address); } catch { /* reported below */ }
      if (!address) return refuse("Enter the proxy server, or choose This host.");
      if (!parsed || !["http:", "https:"].includes(parsed.protocol)) return refuse("The proxy server needs to be an http:// or https:// address.");
      if (Boolean(user.value) !== Boolean(pass.value)) return refuse("Give both the username and the password, or neither.");
      if (b.proxy?.hasAuthentication && !user.value) {
        return refuse("Re-enter the username and password to keep authentication. To drop it, choose This host and save first.");
      }
      proxy = proxyFromFields({ proxyServer: address, proxyUsername: user.value, proxyPassword: pass.value });
    }
    const gatewayName = (state.gateways || []).find((g) => g.id === gwSelect.value)?.name;
    cancel.disabled = true;
    const hold = holdButton(save, running ? "Stopping…" : "Saving…", running ? "breathing" : "shaping");
    let error = null;
    try {
      if (running) {
        await api(`/api/v1/browsers/${b.id}/stop`, { method: "POST" });
      }
      hold.say("Saving…", "shaping");
      // One route out: the server refuses the new one until the old one is cleared.
      if (b.gateway && chosen !== "gateway") await api(`/api/v1/browsers/${b.id}/gateway`, { method: "PUT", body: { gatewayId: null } });
      if (b.proxy && chosen !== "proxy") await api(`/api/v1/browsers/${b.id}`, { method: "PATCH", body: { proxy: null } });
      if (chosen === "gateway") await api(`/api/v1/browsers/${b.id}/gateway`, { method: "PUT", body: { gatewayId: gwSelect.value } });
      if (chosen === "proxy") await api(`/api/v1/browsers/${b.id}`, { method: "PATCH", body: { proxy } });
    } catch (e) {
      error = e;
    }
    // Started again even when the change failed: the operator asked for a different route, not
    // for the browser to stay down.
    if (running) {
      hold.say("Starting…", "breathing");
      try { await api(`/api/v1/browsers/${b.id}/start`, { method: "POST" }); } catch (e) { error = error || e; }
    }
    if (error) {
      flash(error.message);
    } else {
      const route = chosen === "gateway" ? `through ${gatewayName || "the gateway"}` : chosen === "proxy" ? `via ${proxy.server}` : "from the host it runs on";
      toast(running ? `${b.name} restarted` : "Connection saved", { detail: `It reaches the web ${route}.` });
    }
    await render();
  };

  const section = h("div", { class: "panel conn" },
    h("div", { class: "panel-b" },
      busyWhy ? h("p", { class: "sub conn-note" }, busyWhy) : null,
      cards, gwReveal, proxyReveal),
    barReveal);
  // The gateway list can arrive after the page has painted.
  section.refresh = () => {
    if (gwHost.contains(document.activeElement)) return;
    fillGateways();
    sync();
  };
  fillGateways();
  sync();
  return section;
}

/**
 * Everything else a browser can be set to, in three groups: how it behaves, where it lives and
 * what it keeps, and the one irreversible action.
 *
 * Each row used to be a heading with a status sentence, a bordered button and a paragraph of
 * caveats. The warnings that matter are asked at the moment of the decision, in the confirm each
 * risky switch raises, so they do not also need to sit on the page for ever. Allow agent control
 * stays directly under Extensions because the server tells agents to send people to
 * "Extensions, Allow agent control".
 */
function settingsSections(b) {
  const id = b.id;
  const locked = !["stopped", "crashed"].includes(b.status) || b.savingProfile;
  // The display is on whichever host runs its Chrome: this instance, or its worker.
  const full = Boolean(b.worker ? b.worker.fullBrowser : state.status?.fullBrowser);
  const why = b.savingProfile ? "Wait for the profile save to finish." : locked ? "Stop the browser to change this." : false;
  const seed = b.savedProfileId ? state.seeds.find((s) => s.id === b.savedProfileId) : null;
  return [
    pageSection("Behaviour", null, h("div", { class: "settings" },
      settingRow("Pinned",
        b.worker
          ? (b.pinned
            ? "On. It skips the idle timeout. On a worker no room is held for it, and nothing is stopped to make room."
            : "Off. It shares its worker's processes with the other browsers there.")
          : b.pinned
          ? `On. Room is held for it on this host, and other browsers are stopped before it runs short.${b.peakThreads ? ` It has reached ${b.peakThreads} processes and threads.` : ""}`
          : "Off. It shares the host's processes with every other browser, and may be stopped when idle to make room.",
        switchButton("Pinned", b.pinned, {
          onToggle: (on) => act(async () => {
            if (on && !(await confirmDialog({ title: "Pin this browser?", action: "Pin browser",
              body: "When this host runs short of processes, Tallylamp will stop other browsers to keep this one running, including browsers an agent is using. Their profiles and tabs are kept." }))) return;
            await api(`/api/v1/browsers/${id}/pinned`, { method: "PUT", body: { pinned: on } });
            flash(on ? `${b.name} is pinned.` : `${b.name} is no longer pinned.`, true);
            await render();
          }) })),
      settingRow("Lend when idle",
        b.lendable ? "On. A waiting agent can borrow it after a couple of idle minutes, logins included." : "Off. It is lent only when you say so.",
        switchButton("Lend when idle", b.lendable, {
          onToggle: (on, el) => act(async () => {
            el.setAttribute("aria-checked", String(on)); // answer the click now; the server follows
            try {
              await api(`/api/v1/browsers/${id}/lendable`, { method: "POST", body: { lendable: on } });
              flash(on ? `${b.name} can now be lent out when idle.` : `${b.name} will only be lent if you say so.`, true);
              await render();
            } catch (err) {
              el.setAttribute("aria-checked", String(!on)); // put the switch back; the server did not move
              throw err;
            }
          }) })),
      h("details", { class: "setting-more" },
        h("summary", {}, "How lending works"),
        h("p", {}, "Off by default. With it on, a waiting agent gets this browser once it has sat idle for a couple of minutes, without asking you. That is what lets a browser be recovered when its owning agent crashes. The borrower gets the live logins in this profile, so leave it off for anything you would not hand over.")),
      settingRow("Extensions",
        [b.extensionsEnabled ? "On. Take control and open Full browser to install or manage them. A persistent profile keeps them."
          : full ? "Off." : "Off. This host cannot run Full browser, which extensions need.",
        locked && (full || b.extensionsEnabled) ? ` ${why}` : ""].join(""),
        switchButton("Extensions", b.extensionsEnabled, { disabled: (!full && !b.extensionsEnabled) || locked, title: why,
          onToggle: (enabled) => act(async () => {
            if (enabled && !(await confirmDialog({ title: "Enable extension support?", action: "Enable extensions",
              body: "Extensions can read signed-in pages and change proxy settings. They can keep running when you return control to an agent. Only enable this for extensions you trust." }))) return;
            await api(`/api/v1/browsers/${id}/extensions`, { method: "PUT", body: { enabled } });
            flash(enabled ? "Extension support enabled. Start the browser, take control and open Full browser." : "Extensions disabled on the next start. Their saved data has not been deleted.", true);
            await render();
          }) })),
      b.owner.type === "agent" ? settingRow("Allow agent control",
        b.agentDesktopEnabled ? "On. The owning agent can see and use Chrome's own UI, extension popups included. Taking control blocks it."
          : "Off. Turn it on to let the owning agent use extension popups and Chrome's own UI.",
        switchButton("Allow agent control", b.agentDesktopEnabled, { disabled: !full && !b.agentDesktopEnabled,
          onToggle: (enabled) => act(async () => {
            if (enabled && !(await confirmDialog({ title: "Allow agent control?", action: "Allow agent control",
              body: "This lets the owning agent see and control all of Chrome's native UI, including settings and host-file dialogs. It is broader than access to extension popups. Only allow an agent you trust with that access." }))) return;
            await api(`/api/v1/browsers/${id}/agent-desktop`, { method: "PUT", body: { enabled } });
            flash(enabled ? "Agent native control allowed. Human takeover still blocks its input." : "Agent native control blocked.", true);
            if (viewer) { viewer.cancel(true); viewer = null; }
            await render();
          }) }), true) : null,
    )),
    pageSection("Placement and storage", null, h("div", { class: "settings" },
      state.workers.length || b.worker ? settingRow("Runs on",
        b.worker
          ? `${b.worker.name}${b.worker.online ? "" : ", which is not answering"}. Its Chrome and profile are on that worker.`
          : "This instance.",
        h("button", { class: "btn", "data-move-action": "", hidden: !canMove(b), disabled: b.status === "moving" || b.savingProfile,
          onClick: () => moveBrowser(b) }, "Move…")) : null,
      settingRow("Browser data",
        [b.persistent ? "Kept when stopped. Logins, cookies and history survive restarts." : "Temporary. It may be deleted when idle.",
          b.worker ? " Saved profiles are made from browsers on the main instance."
            : seed ? ` Saves go to the profile ${seed.name}.` : b.savedProfileId ? " Saves go to its linked profile." : ""].join(""),
        b.worker ? null : h("div", { class: "row" },
          b.savedProfileId ? h("button", { class: "btn", onClick: () => saveProfileTemplate(b, null, true) }, "Save as new…") : null,
          h("button", { class: "btn", title: "Copy this browser's logins and storage into a reusable saved profile",
            onClick: () => saveProfileTemplate(b) }, b.savedProfileId ? "Update profile" : "Save as profile…"))),
      // What it is sized at decides whether its next start is admitted, and one heavy run can
      // leave it sized past what it needs. Only where a host has a ceiling to admit against.
      state.status?.host?.pids || b.worker ? settingRow("Processes and threads",
        threadsStatus(b),
        h("button", { class: "btn", "aria-label": "Reset thread counts",
          disabled: b.launchThreads == null && b.peakThreads == null,
          title: b.launchThreads == null && b.peakThreads == null ? "Nothing has been measured yet." : false,
          // No flash: render() clears it, and the row's own sentence changes to say what follows.
          onClick: () => act(async () => {
            await api(`/api/v1/browsers/${id}/threads/reset`, { method: "POST" });
            await render();
          }) }, "Reset")) : null,
    )),
    pageSection("Danger zone", null, h("div", { class: "settings danger-zone" },
      settingRow("Delete this browser",
        "Removes its profile, downloads and saved logins from this server. Saved profiles made from it are kept.",
        h("button", { class: "btn danger", onClick: () => destroyBrowser(id, b.name) }, "Delete…")))),
  ];
}

/** Somebody's own browser: the only settings are who may use it, and the two ways to let it go. */
function linkedSettingsSections(b) {
  return [
    pageSection("Who can use it", null, h("div", { class: "panel" }, h("div", { class: "panel-b" }, linkedAccessSection(b)))),
    pageSection("Danger zone", null, h("div", { class: "settings danger-zone" },
      b.link ? settingRow("Revoke the link",
        "Disconnects its extension at once and hands every shared tab back. Using it again needs a new code.",
        h("button", { class: "btn danger", onClick: () => revokeLink(b) }, "Revoke link…")) : null,
      settingRow("Delete this browser",
        "Removes it from Tallylamp. Its tabs, logins and history stay exactly as they are on its owner's computer.",
        h("button", { class: "btn danger", onClick: () => destroyBrowser(b.id, b.name, true) }, "Delete…")))),
  ];
}

/** Agents other than its owner that hold this browser right now, and the button that ends each loan. */
function loansSection(b) {
  const loans = b.lentTo || [];
  if (!loans.length) {
    return h("div", { class: "settings" }, h("div", { class: "setting" }, h("div", { class: "setting-text" },
      h("div", { class: "sub" }, `${b.owner.type === "agent" ? "Only its owner can use it." : "No agent can use it yet."} Agents you add can work here at the same time, each in its own tabs. When an agent asks for access, the request shows up in Requests.`))));
  }
  return h("div", { class: "settings" }, ...loans.map((g) => {
    const agent = (state.agents || []).find((a) => a.id === g.granteeId);
    const who = agent ? agent.name : g.granteeId;
    const level = g.access === "read" ? "read" : "control";
    // The level and the clock are the two things that decide whether this line is fine or wants
    // acting on, so neither hides behind a tooltip.
    return settingRow(who, [
      level === "read" ? "Read only — sees pages, cannot act" : "Full control — can click, type and navigate",
      g.expiresAt ? `until ${new Date(g.expiresAt).toLocaleString()}` : "until revoked",
    ].join(" · "),
    h("button", {
      class: "btn danger",
      "aria-label": `Revoke ${level} access to ${b.name} from ${who}`,
      onClick: () => act(async () => {
        await api(`/api/v1/browsers/${b.id}/grants/${g.granteeId}`, { method: "DELETE" });
        flash(`Took ${b.name} back from ${who}. Its next call fails.`, true);
        await render();
      }),
    }, "Revoke"));
  }));
}

/** Let another agent in without it having to ask, so that two can work in this browser at once. */
async function letAgentIn(b, tunnels) {
  const inside = new Set([b.owner.id, ...(b.lentTo || []).filter((g) => g.access !== "read").map((g) => g.granteeId)]);
  const agents = agentsByUse((a) => a.enabled && !inside.has(a.id));
  if (!agents.length) {
    flash(`There is no other agent to add to ${b.name}. Connect one on the Agents page first.`);
    return;
  }
  const answers = await askFor("Let an agent use this browser", [
    { name: "agentId", label: "Agent", options: agents.map((a) => ({ value: a.id, label: `${a.name}, ${a.lastSeenAt ? `last used ${ago(a.lastSeenAt)}` : "never used"}` })) },
    { name: "access", label: "It can", value: "control", options: [
      { value: "control", label: "Click, type and navigate" },
      { value: "read", label: "Only read pages" },
    ], hint: ["Every tab shares this browser's logins, so it acts as whoever is signed in here.",
      tunnels?.length ? "Letting it click also closes this browser's open tunnel, so that it cannot reach your machine." : null] },
  ], "Give access", (values) => api(`/api/v1/browsers/${b.id}/grants/${values.agentId}`, { method: "PUT", body: { access: values.access } }));
  if (!answers) return;
  await act(async () => {
    const who = agents.find((a) => a.id === answers.agentId)?.name || answers.agentId;
    flash(answers.access === "read" ? `${who} can now read ${b.name}.` : `${who} can now work in ${b.name}, alongside any other agent.`, true);
    await render();
  });
}

/** Tool calls and host events, newest first, with a filter once there is more than one kind. */
function activitySection(items) {
  if (!items.length) {
    return h("div", { class: "panel" }, h("div", { class: "panel-b empty-panel" },
      h("p", {}, "No activity yet."),
      h("p", { class: "sub" }, "Every tool call an agent makes in this browser is listed here, newest first.")));
  }
  const SYSTEM = new Set(["host", "shed", "unhealthy"]);
  const today = new Date().toDateString();
  let show = "all";
  // Older entries carry their date, which needs a wider time column than today's.
  const dated = items.some((a) => new Date(a.at).toDateString() !== today);
  const list = h("ol", { class: dated ? "timeline dated" : "timeline", "aria-label": "Activity, newest first" });
  const paint = () => list.replaceChildren(...items
    .filter((a) => show === "all" || (show === "system") === SYSTEM.has(a.kind))
    .map((a) => {
      const at = new Date(a.at);
      const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
      return h("li", { class: SYSTEM.has(a.kind) ? "tl system" : "tl" },
        h("time", { datetime: a.at, title: at.toLocaleString() },
          at.toDateString() === today ? time : `${at.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`),
        h("span", { class: "tl-node", "aria-hidden": "true" }),
        h("span", { class: "tl-body" }, h("span", { class: "mono" }, a.kind),
          a.summary && a.summary !== a.kind ? h("span", { class: "sub" }, a.summary) : null));
    }));
  paint();
  const kinds = new Set(items.map((a) => SYSTEM.has(a.kind)));
  return h("div", {},
    kinds.size > 1 ? h("div", { class: "toolbar" }, segmented("Show", [["all", "All"], ["tools", "Tool calls"], ["system", "Host events"]], show,
      (value) => { show = value; paint(); })) : null,
    h("div", { class: "panel" }, h("div", { class: "panel-b" }, list)));
}

/** A row of mutually exclusive buttons. Pressed state, not a radio group: each one acts at once. */
function segmented(label, options, selected, onSelect) {
  const buttons = options.map(([value, text]) => h("button", { type: "button", "aria-pressed": String(value === selected),
    onClick: (e) => {
      for (const other of buttons) other.setAttribute("aria-pressed", String(other === e.currentTarget));
      onSelect(value);
    } }, text));
  return h("div", { class: "seg", role: "group", "aria-label": label }, ...buttons);
}

/**
 * Files on their way from this page to a browser. Kept outside the page that shows them, which is
 * rebuilt whenever something about the browser changes and can be left while a large one is going.
 */
const uploads = [];
const UPLOADS_AT_ONCE = 3;
/** The Files tab of the browser page that is open. */
let filesPane = null;
/** What each browser's list said last, so a page that is rebuilt starts from it. */
const filesSeen = new Map();

/** Send files to a browser, a few at a time. `quiet` is for a dialog that says how it went itself. */
function addFiles(b, files, quiet = false) {
  const added = [...files].map((file) => queueUpload({ b, file, quiet, name: file.name }));
  uploads.push(...added);
  startUploads();
  return added;
}

/** Waiting its turn, the first time or once more. */
function queueUpload(up) {
  Object.assign(up, { state: "queued", share: 0, error: "", unreadable: false });
  up.settled = new Promise((resolve) => { up.settle = resolve; });
  return up;
}

function startUploads() {
  for (const up of uploads.filter((u) => u.state === "queued")) {
    if (uploads.filter((u) => u.state === "sending").length >= UPLOADS_AT_ONCE) break;
    up.state = "sending";
    const job = sendFile(up.file, {
      server: location.origin,
      open: ({ name, size }) => api(`/api/v1/browsers/${up.b.id}/files`, { method: "POST", body: { name, size } }),
      moved: (share) => { up.share = share; up.paint?.(); },
    });
    up.cancel = job.cancel;
    void job.done.then(async (name) => {
      up.name = name;
      const pane = filesPane?.id === up.b.id ? filesPane : null;
      // Its row goes once the list has the file, so nothing blinks out in between.
      await pane?.load();
      if (up.state !== "sending") return;
      endUpload(up, "sent");
      if (!up.quiet && !pane?.visible()) toast(`${name} added`, { detail: `It is in ${up.b.name}'s files.` });
    }, (e) => {
      if (up.state !== "sending") return;
      up.state = "failed";
      up.error = sentence(e.message);
      up.unreadable = e.unreadable === true;
      up.settle(up);
      if (!up.quiet && !(filesPane?.id === up.b.id && filesPane.visible())) flash(`${up.file.name} was not sent to ${up.b.name}. ${up.error}`);
      startUploads();
    });
  }
  // The rows in a dialog, which the pane behind it does not list.
  for (const up of uploads) up.paint?.();
  filesPane?.paint();
}

/** Done with, or given up on. */
function endUpload(up, state) {
  if (up.state === "sending" && state !== "sent") up.cancel();
  up.state = state;
  const at = uploads.indexOf(up);
  if (at >= 0) uploads.splice(at, 1);
  // The dialog that waits for several keeps showing the ones that have arrived.
  if (state === "sent") up.paint?.();
  else up.el?.remove();
  up.settle(up);
  startUploads();
}

/**
 * Where a file dropped on this page goes. Without one the tab opens the file, and the page, the
 * live view and the turn go with it.
 */
let dropInto = null;
let dropVeil = null;
for (const type of ["dragenter", "dragover", "dragleave", "drop"]) {
  window.addEventListener(type, (e) => {
    if (!dropInto?.el.isConnected || !e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    const dialog = document.querySelector(".modal");
    const ready = !dialog || dialog.contains(dropInto.el);
    if (!ready) e.dataTransfer.dropEffect = "none";
    const over = ready && type !== "drop" && !(type === "dragleave" && !e.relatedTarget);
    dropVeil ??= h("div", { class: "drop-veil", "aria-hidden": "true" }, h("p"));
    dropVeil.firstChild.textContent = dropInto.label;
    if (!over) dropVeil.remove();
    else if (!dropVeil.isConnected) document.body.append(dropVeil);
    const files = ready && type === "drop" ? droppedFiles(e.dataTransfer) : [];
    if (files.length) dropInto.take(files);
  });
}

/** Give an element these children, and the keyboard back to the control that had it. */
function swapChildren(el, kids) {
  if (kids.length === el.childNodes.length && kids.every((kid, i) => kid === el.childNodes[i])) return;
  const key = el.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  el.replaceChildren(...kids);
  if (key && !el.contains(document.activeElement)) el.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus();
}

/** A day is only worth saying when it is not today. */
function untilWhen(iso) {
  const at = new Date(iso);
  const time = { hour: "2-digit", minute: "2-digit" };
  return at.toDateString() === new Date().toDateString()
    ? at.toLocaleTimeString([], time)
    : at.toLocaleString([], { month: "short", day: "numeric", ...time });
}

const FILES_SHOWN = 50;
const FILES_POLL_MS = 5_000;

/**
 * A browser's files: what its pages downloaded, and what people and agents put there. On a linked
 * browser, what was sent to that computer and what its owner sent back.
 */
function filesPanel(b, { human, onCount, show }) {
  const linked = b.kind === "linked";
  const gone = linked && !b.link;
  const picker = h("input", { type: "file", multiple: true, onChange: () => { addFiles(b, picker.files); picker.value = ""; } });
  const add = gone ? null : h("button", { class: "btn sm", type: "button", onClick: () => picker.click() }, linked ? "Send files…" : "Add files…");
  const list = h("div", { class: "settings files" });
  const host = h("div", {});
  const loading = h("div", { role: "status", class: "data-notice sub" }, "Loading files…");
  const failure = h("p", {});
  const failed = h("div", { role: "alert", class: "data-notice err" }, failure,
    h("button", { class: "btn", type: "button", "data-key": "retry", onClick: () => void load() }, "Retry"));
  const empty = h("div", { class: "panel" }, h("div", { class: "panel-b empty-panel" },
    h("p", {}, "No files yet."),
    h("p", { class: "sub" }, linked
      ? "What you or an agent send, and what its owner sends back from the extension, is listed here for a week."
      : "Press Add files, or drop some anywhere on this page.")));
  const rest = h("button", { class: "btn sm", type: "button", "data-key": "rest", onClick: () => { everything = true; paint(); } });
  const older = h("span", {});
  const foot = h("div", { class: "row files-foot sub" }, rest, older);
  const rows = new Map();
  let everything = false;
  let problem = "";
  let busy = null;
  let again = false;

  const row = (f) => {
    const said = JSON.stringify(f);
    let kept = rows.get(f.id);
    if (kept?.said !== said) rows.set(f.id, kept = { said, ...fileRow(b, f) });
    kept.tick();
    return kept.el;
  };

  const paint = () => {
    const seen = filesSeen.get(b.id);
    const files = seen?.files || [];
    const more = seen?.more || 0;
    const shown = everything ? files : files.slice(0, FILES_SHOWN);
    // A dialog that is waiting on its own uploads shows them itself.
    const sending = uploads.filter((u) => u.b.id === b.id && !u.quiet);
    onCount(files.length + more);
    swapChildren(list, [...sending.map(uploadRow), ...shown.map(row)]);
    for (const id of rows.keys()) if (!shown.some((f) => f.id === id)) rows.delete(id);
    failure.textContent = `The files could not be read. ${problem}`;
    rest.hidden = shown.length === files.length;
    rest.textContent = `Show all ${files.length}`;
    older.textContent = more ? `${more} older ${more === 1 ? "file is" : "files are"} not listed.` : "";
    swapChildren(host, [
      problem ? failed : null,
      list.children.length ? list : seen ? empty : problem ? null : loading,
      rest.hidden && !more ? null : foot,
    ].filter(Boolean));
  };

  const read = async () => {
    const before = filesSeen.get(b.id);
    try {
      const now = await api(`/api/v1/browsers/${b.id}/files`);
      filesSeen.set(b.id, { ...now, readAt: Date.now() });
      problem = "";
      // The live view cannot show Chrome's own word that a download has landed, so the person who
      // started it is told here.
      const had = new Set(before?.files.map((f) => f.id));
      const fresh = before && Date.now() - before.readAt < 3 * FILES_POLL_MS;
      const landed = human && fresh && !visible() ? now.files.filter((f) => f.from.type === "page" && !f.partial && !had.has(f.id)) : [];
      if (landed.length) {
        toast(landed.length === 1 ? `${landed[0].name} downloaded` : `${landed.length} files downloaded`,
          { detail: "To this browser's files, not to your computer yet.", action: { label: "Show", run: show } });
      }
    } catch (e) {
      problem = sentence(e.message);
    }
    paint();
  };

  /** One at a time, and once more when something changed while it was asking. */
  const load = () => {
    if (busy) { again = true; return busy; }
    busy = (async () => {
      do { again = false; await read(); } while (again);
    })().finally(() => { busy = null; });
    return busy;
  };

  // No heading: the tab above already says Files.
  const computer = b.link?.deviceName || "that computer";
  const el = h("div", { class: "dsections" }, h("section", { class: "dsec", "aria-label": "Files" },
    h("div", { class: "sec-h files-h" }, h("p", { class: "sub" }, gone ? "This browser's link was revoked, so files cannot reach it."
      : !linked ? "Downloads land here. Add a file, and you or an agent can attach it to a page."
      : b.link.takesFiles === false ? h("span", { class: "warn" }, `Tallylamp Link on ${computer} is too old to show files. What you send waits until it is updated.`)
      : `Files you send wait in Tallylamp Link on ${computer} until they are saved there, for up to a week.`), add),
    host));
  const visible = () => el.isConnected && !el.hidden && !document.hidden;

  const pane = {
    id: b.id, el, load, paint, visible,
    /** Called once the page is up: nothing here can tell whether it is still open before that. */
    start() {
      filesPane = pane;
      if (!gone) dropInto = { el, label: linked ? `Drop to send to ${b.name}` : `Drop to add to ${b.name}`, take: (files) => { addFiles(b, files); show(); } };
      paint();
      const tick = async () => {
        if (!el.isConnected) return;
        if (!document.hidden) await load();
        setTimeout(tick, FILES_POLL_MS);
      };
      void tick();
    },
    /** Somewhere for the keyboard when the row it was on has been rebuilt, or has gone. */
    focus(key) {
      if (document.activeElement === document.body) (el.querySelector(`[data-key="${CSS.escape(key || "")}"]`) || add)?.focus();
    },
  };
  return pane;
}

function fileRow(b, f) {
  const at = `/api/v1/browsers/${b.id}/files/${encodeURIComponent(f.id)}`;
  const when = h("span", { title: new Date(f.at).toLocaleString() });
  // What a download is called until Chrome gives it its name (folder.ts).
  const nameless = f.partial && /^Unconfirmed \w+$/.test(f.name);
  const name = !nameless ? f.name : f.partial === "downloading" ? "Download in progress" : "Unfinished download";
  const size = sizeText(f.size);
  const facts = f.partial === "downloading" ? [`${size} so far`]
    : f.partial ? [`${size}. It stopped before the end, or Chrome is asking what to do with it. Full browser shows the question.`]
    : [size,
        f.delivery ? { waiting: "Waiting to be saved", saved: "Saved", dismissed: "Dismissed" }[f.delivery] : null,
        f.from.type === "page" ? "From a page" : f.from.type === "admin" ? "From the dashboard" : `From ${f.from.name || (f.from.type === "agent" ? "an agent" : "its owner")}`,
        when,
        f.link ? `Link on until ${untilWhen(f.link.expiresAt)}` : null].filter(Boolean);
  const el = h("div", { class: "setting file" },
    h("div", { class: "setting-text" },
      h("div", { class: "setting-name" }, name),
      h("div", { class: "sub" }, facts.flatMap((fact, i) => (i ? [" · ", fact] : [fact])))),
    f.partial ? null : h("a", { class: "btn", href: `${at}/content`, download: "", "aria-label": `Download ${f.name}`, "data-key": `get ${f.id}` },
      icon(ICON_DOWNLOAD), h("span", {}, "Download")),
    f.partial ? null : h("button", { class: "btn", type: "button", "aria-label": `Get link to ${f.name}`, "data-key": `link ${f.id}`, onClick: () => linkDialog(b, f) },
      icon(ICON_LINK), h("span", {}, "Get link")),
    f.partial === "downloading" ? null : h("button", { class: "btn icon-only quiet", type: "button", title: "Delete", "aria-label": `Delete ${f.name}`, "data-key": `delete ${f.id}`, onClick: () => void deleteFile(b, f) },
      icon(ICON_TRASH)));
  return { el, tick() { when.textContent = ago(f.at); } };
}

/** One file on its way. Updated in place: it moves many times a second. */
function uploadRow(up) {
  if (up.el) { up.paint(); return up.el; }
  const size = sizeText(up.file.size);
  const sub = h("div", { class: "sub" });
  const error = h("div", { class: "err", role: "alert" });
  const fill = h("i");
  const bar = h("div", { class: "file-bar", role: "progressbar", "aria-label": `Sending ${up.file.name}`, "aria-valuemin": "0", "aria-valuemax": "100" }, fill);
  const retry = h("button", { class: "btn words", type: "button", onClick: () => { queueUpload(up); startUploads(); end.focus(); } }, "Try again");
  const end = h("button", { class: "btn icon-only quiet", type: "button", onClick: () => {
    const dialog = up.el.closest(".modal-box");
    endUpload(up, "ended");
    if (dialog) dialog.querySelector("button")?.focus();
    else filesPane?.focus();
  } }, icon(ICON_CLOSE));
  up.paint = () => {
    const failed = up.state === "failed";
    const sent = up.state === "sent";
    const percent = Math.floor(up.share * 100);
    sub.textContent = failed ? "" : sent ? `${size} · Sent` : up.state === "queued" ? `${size} · Waiting its turn` : percent < 100 ? `${percent}% of ${size}` : `${size} · Finishing…`;
    if (error.textContent !== up.error) error.textContent = up.error;
    bar.hidden = failed || sent;
    end.hidden = sent;
    bar.setAttribute("aria-valuenow", String(percent));
    fill.style.transform = `scaleX(${up.share})`;
    retry.hidden = !failed || up.unreadable;
    end.setAttribute("aria-label", failed ? `Dismiss ${up.file.name}` : `Cancel sending ${up.file.name}`);
  };
  up.el = h("div", { class: "setting file" },
    h("div", { class: "setting-text" }, h("div", { class: "setting-name" }, up.file.name), sub, error), retry, end, bar);
  up.paint();
  return up.el;
}

async function deleteFile(b, f) {
  const body = f.partial ? "What arrived of it is deleted."
    : f.from.type === "computer" ? "It is deleted here. The original stays on that computer."
    : f.delivery === "waiting" ? "It has not been saved on that computer yet, and then it cannot be."
    : f.delivery ? "It is deleted here. A copy saved on that computer stays there."
    : "It is deleted from this browser for good.";
  if (!(await confirmDialog({ title: `Delete ${f.partial ? "this unfinished download" : f.name}?`, action: "Delete", danger: true,
    body: f.link ? `${body} Its link stops working.` : body }))) return;
  await act(() => api(`/api/v1/browsers/${b.id}/files/${encodeURIComponent(f.id)}`, { method: "DELETE" }));
  await filesPane?.load();
  filesPane?.focus();
}

const LINK_LASTS = [[1, "1 hour"], [24, "1 day"], [168, "1 week"], [720, "30 days"]];

/**
 * A link that downloads one file, for somebody with no account here. Opening this makes the link
 * and copies it, which is all that most people come for; the rest is how long it lasts.
 */
function linkDialog(b, f) {
  const at = `/api/v1/browsers/${b.id}/files/${encodeURIComponent(f.id)}/link`;
  const field = h("input", { class: "mono", readonly: true, "aria-label": "Link", value: f.link?.url || "", placeholder: "Making the link…", onFocus: () => field.select() });
  const copied = h("span", {}, "Copy");
  const copy = h("button", { class: "btn primary", type: "button", disabled: true, onClick: () => void toClipboard(true) }, icon(ICON_COPY), copied);
  const until = h("p", { class: "sub", role: "status" });
  const problem = h("p", { class: "err", role: "alert" });
  const off = h("button", { class: "btn danger", type: "button", disabled: true }, "Turn off link");
  const lasts = h("div", {});
  let link = f.link;
  let hours = link ? null : 24;
  let timer = 0;

  const toClipboard = async (asked) => {
    try {
      await navigator.clipboard.writeText(link.url);
      copied.textContent = "Copied";
      clearTimeout(timer);
      timer = setTimeout(() => { copied.textContent = "Copy"; }, 2_500);
    } catch {
      // Copying by itself is a favour a browser may refuse. Asked for, it says what to do instead.
      if (asked) { field.focus(); problem.textContent = "This browser would not copy it. The link is selected, so copy it by hand."; }
    }
  };
  const show = () => {
    field.value = link.url;
    copy.disabled = off.disabled = false;
    const times = link.opened === 1 ? "once" : link.opened === 2 ? "twice" : `${link.opened} times`;
    until.textContent = `Works until ${untilWhen(link.expiresAt)}. ${link.opened ? `Downloaded ${times}, last ${ago(link.lastOpenedAt)}.` : "Not downloaded yet."}`;
  };
  const make = async (next) => {
    problem.textContent = "";
    try {
      link = (await api(at, { method: "POST", body: { hours: next } })).link;
      hours = next;
      show();
      void filesPane?.load();
      return true;
    } catch (e) {
      problem.textContent = link ? `It lasts as long as before. ${sentence(e.message)}` : `There is no link yet. ${sentence(e.message)}`;
      pickLasts();
      if (!link) field.placeholder = "";
      return false;
    }
  };

  const pickLasts = () => lasts.replaceChildren(segmented("How long the link lasts", LINK_LASTS, hours, (next) => void make(next)));
  pickLasts();

  openModal(`Link to ${f.name}`, (close) => {
    off.addEventListener("click", async () => {
      problem.textContent = "";
      try {
        await api(at, { method: "DELETE" });
        close();
        toast("Link turned off", { detail: `${f.name} can no longer be downloaded with it.` });
        void filesPane?.load();
      } catch (e) {
        problem.textContent = `The link is still on. ${sentence(e.message)}`;
      }
    });
    return [
      h("h2", {}, `Link to ${f.name}`),
      h("p", { class: "sub" }, "Anyone with this link can download the file, without signing in."),
      h("div", { class: "link-row" }, field, copy),
      h("div", { class: "link-lasts" }, h("span", { class: "sub" }, "Lasts"), lasts),
      until, problem,
      h("div", { class: "row modal-foot" }, h("button", { class: "btn", type: "button", onClick: () => close() }, "Done"), off),
    ];
  }, () => { clearTimeout(timer); filesPane?.focus(`link ${f.id}`); });
  void (async () => {
    if (link) show();
    else if (!(await make(24))) return;
    copy.focus();
    await toClipboard(false);
  })();
}

const PICKER_TYPES = {
  "image/*": ["images", /\.(png|jpe?g|gif|webp|avif|svg|heic|bmp|tiff?)$/i],
  "video/*": ["videos", /\.(mp4|m4v|mov|webm|mkv|avi)$/i],
  "audio/*": ["audio", /\.(mp3|m4a|aac|wav|ogg|flac)$/i],
  "image/jpeg": [".jpg", /\.jpe?g$/i],
  "image/png": [".png"], "image/gif": [".gif"], "image/webp": [".webp"],
  "application/pdf": [".pdf"], "application/zip": [".zip"], "text/plain": [".txt"], "text/csv": [".csv"],
};

/**
 * What a page's file picker takes: in words, and as a check on a name. A page may name a type
 * this does not know, and then it says nothing and lets everything through: the page decides.
 */
function pickerTakes(accept) {
  const wanted = accept.split(",").map((type) => type.trim().toLowerCase()).filter(Boolean)
    .map((type) => (/^\.[a-z0-9]+$/.test(type) ? [type] : PICKER_TYPES[type]));
  if (!wanted.length || wanted.includes(undefined)) return { words: "", fits: () => true };
  const words = [...new Set(wanted.map(([word]) => word))];
  return {
    words: words.length > 6 ? "" : `It takes ${new Intl.ListFormat("en").format(words)}.`,
    fits: (name) => wanted.some(([word, like]) => (like ? like.test(name) : name.toLowerCase().endsWith(word))),
  };
}

/**
 * A page in the live view has opened its file picker. The one Chrome would show is on the machine
 * Chrome runs on, where nobody can see it, so the choice is made here: something from this
 * computer, which goes into the browser's files first, or something already in them.
 *
 * `answer` gets the names, none of them for "cancelled". `gone()` is for when the page can no
 * longer be answered.
 */
function fileChooser(b, ask, answer) {
  const title = ask.multiple ? "This page is asking for files" : "This page is asking for a file";
  const picker = h("input", { type: "file", accept: ask.accept || false, multiple: ask.multiple, onChange: () => void take(picker.files) });
  const body = h("div", {});
  const problem = h("p", { class: "err", role: "alert" });
  const takes = pickerTakes(ask.accept || "");
  const ticked = new Set();
  let sending = [];
  let answered = false;

  const done = (names) => { answered = true; answer(names); dialog.close(); };

  const choose = () => {
    const mine = h("button", { class: "btn primary", type: "button", onClick: () => picker.click() }, "Choose from this computer");
    const use = h("button", { class: "btn primary", type: "button", hidden: true, onClick: () => done([...ticked]) });
    const tick = (id, on) => {
      if (on) ticked.add(id); else ticked.delete(id);
      use.hidden = !ticked.size;
      use.textContent = `Use ${ticked.size} ${ticked.size === 1 ? "file" : "files"}`;
      mine.classList.toggle("primary", !ticked.size);
    };
    const files = (filesSeen.get(b.id)?.files || []).filter((f) => !f.partial && takes.fits(f.name));
    const about = (f) => [h("span", { class: "setting-name" }, f.name), h("span", { class: "sub" }, `${sizeText(f.size)} · ${ago(f.at)}`)];
    ticked.clear();
    body.replaceChildren(...[
      takes.words ? h("p", { class: "sub" }, takes.words) : null,
      problem,
      h("div", { class: "row picks-do" }, mine, use),
      files.length ? h("h3", { class: "picks-h" }, ask.multiple ? "Or some of this browser's files" : "Or one of this browser's files") : null,
      files.length ? h("div", { class: "picks" }, ...files.map((f) => (ask.multiple
        ? h("label", { class: "pick" }, h("input", { type: "checkbox", onChange: (e) => tick(f.id, e.currentTarget.checked) }), h("span", { class: "pick-t" }, about(f)))
        : h("button", { class: "pick", type: "button", onClick: () => done([f.id]) }, h("span", { class: "pick-t" }, about(f)))))) : null,
    ].filter(Boolean));
    return mine;
  };

  const take = async (picked) => {
    problem.textContent = "";
    const more = addFiles(b, [...picked].slice(0, ask.multiple ? undefined : 1), true);
    picker.value = "";
    if (!more.length) return;
    // A drop works while others are on their way. They go together, unless the page takes only one.
    if (!ask.multiple) for (const up of sending) endUpload(up, "ended");
    sending = [...(ask.multiple ? sending : []), ...more];
    body.replaceChildren(h("div", { class: "settings files" }, ...sending.map(uploadRow)),
      h("p", { class: "sub", role: "status" }, `The page gets ${sending.length === 1 ? "it" : "them"} as soon as ${sending.length === 1 ? "it is" : "they are all"} here. ${sending.length === 1 ? "It stays" : "They stay"} in ${b.name}'s files.`));
    const batch = sending;
    // More than once around when one that failed is tried again before the last has arrived.
    do await Promise.all(batch.map((up) => up.settled));
    while (batch.some((up) => up.state === "queued" || up.state === "sending"));
    if (answered || batch !== sending) return;
    const failed = batch.filter((up) => up.state === "failed");
    const sent = batch.filter((up) => up.state === "sent");
    sending = [];
    for (const up of failed) endUpload(up, "ended");
    if (!failed.length && sent.length) return done(sent.map((up) => up.name));
    if (failed.length) problem.textContent = failed.map((up) => `${up.file.name} was not sent. ${up.error}`).join(" ");
    await filesPane?.load();
    if (!answered) choose().focus();
  };

  const before = dropInto;
  const dialog = openModal(title, (close) => [
    h("h2", {}, title), body,
    h("div", { class: "row modal-foot" }, h("button", { class: "btn", type: "button", onClick: () => close() }, "Cancel")),
  ], () => {
    dropInto = before;
    if (answered) return;
    answered = true;
    for (const up of sending.filter((u) => u.state !== "sent")) endUpload(up, "ended");
    answer([]);
  });
  dropInto = { el: dialog.box, label: "Drop to use it in the page", take };
  choose().focus();
  // What the list says may be seconds old, and the file wanted is often the one that just landed.
  const shown = () => JSON.stringify(filesSeen.get(b.id)?.files.map((f) => f.id));
  const was = shown();
  void filesPane?.load().then(() => {
    if (answered || sending.length || ticked.size || shown() === was) return;
    const held = body.contains(document.activeElement);
    const first = choose();
    if (held) first.focus();
  });
  return {
    close: () => dialog.close(),
    gone() {
      if (answered) return;
      // What is on its way still arrives: it is only the page that stopped waiting.
      for (const up of sending) up.quiet = false;
      answered = true;
      dialog.close();
      toast("The page stopped waiting for a file", { detail: "The live view had to reconnect. Click the page's upload button again. What you sent is in this browser's files.", ms: 10_000 });
    },
  };
}

function siteAccessSection(b) {
  const sites = b.signedInSites || [];
  return h("div", { class: "site-access" },
    h("div", { class: "settings" },
      sites.length
        ? sites.map((site) => settingRow(site.name,
            [h("span", { class: "mono" }, site.origin), " · ",
              site.state === "confirmed"
                ? `${site.reportedBy?.type === "system" ? "Detected" : "Confirmed"} ${site.lastConfirmedAt ? ago(site.lastConfirmedAt) : "recently"}`
                : site.state === "needs_sign_in"
                  ? h("span", { class: "warn" }, "Sign-in needed")
                  : `Copied from a saved profile, not yet checked${site.lastConfirmedAt ? `. Last confirmed ${ago(site.lastConfirmedAt)}` : ""}`],
            h("div", { class: "row site-actions" },
              site.state !== "confirmed"
                ? h("button", { class: "btn", onClick: () => setSiteState(b, site, "confirmed") }, "Confirm")
                : h("button", { class: "btn", onClick: () => setSiteState(b, site, "needs_sign_in") }, "Needs sign-in"),
              h("button", { class: "btn danger", "aria-label": `Remove ${site.name}`, onClick: () => removeSite(b, site) }, "Remove"))))
        : h("div", { class: "setting" }, h("div", { class: "setting-text" }, h("div", { class: "sub" },
            "No sign-ins recorded yet. The browser may still hold logins. If detection misses a site, record it.")))),
    // Read once, then in the way on every visit after.
    h("details", { class: "setting-more plain" },
      h("summary", {}, "How sign-in records work"),
      h("p", {}, "Recording a site adds an inventory note for agents. It does not sign you in or save a copy of your logins."),
      h("p", {}, "Detection uses visible sign-out or supported account controls, not cookies or tokens. It can miss sites; you can correct the list. Sessions may expire.")),
  );
}

/**
 * Guest links: let one more person watch this browser, and take control if allowed, without the
 * admin secret. The link works only for this browser and can be revoked at any time.
 */
function guestSection(b, guests) {
  const live = guests.filter((g) => g.active);
  const when = (iso) => new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  return [
    h("div", { class: "settings" },
      live.length
        ? live.map((g) => settingRow(g.label,
            g.controlling
              ? h("span", { class: "warn" }, "In control now")
              : `${g.modes.includes("control") ? "Can watch and take control" : "Can watch"} · ${g.openedAt ? "opened" : "not opened yet"} · until ${when(g.expiresAt)}`,
            h("button", {
              class: "btn danger",
              "aria-label": `Revoke ${g.label}'s link`,
              onClick: () => act(async () => {
                await api(`/api/v1/browsers/${b.id}/guests/${g.id}`, { method: "DELETE" });
                flash(`Revoked ${g.label}'s link. Their view closed and control went back.`, true);
                await render();
              }),
            }, "Revoke")))
        : h("div", { class: "setting" }, h("div", { class: "setting-text" }, h("div", { class: "sub" },
            "No guest links. Share one to let someone else sign in or clear a 2FA prompt here.")))),
    h("p", { class: "sub sec-foot" },
      "A guest can use every login saved in this browser, not just the site you send them to. Use a browser that holds only what they need."),
  ];
}

async function shareWithGuest(b) {
  let created = null;
  const answers = await askFor("Share this browser with a person", [
    { name: "label", label: "Who is it for?", required: true, maxLength: 80, placeholder: "Sam, finance", hint: "Shown to them, and in the audit log against everything they do." },
    { name: "access", label: "They can", value: "control", options: [
      { value: "control", label: "Watch and take control" },
      { value: "watch", label: "Watch only" },
    ] },
    { name: "ttl", label: "Link expires in", value: "3600", options: [
      { value: "900", label: "15 minutes" },
      { value: "3600", label: "1 hour" },
      { value: "14400", label: "4 hours" },
      { value: "86400", label: "24 hours" },
    ] },
    { name: "hosts", label: "Address bar and tabs", placeholder: "None", maxLength: 400,
      hint: "Leave empty to keep them on the page you show them. List host names (example.com, accounts.example.com) to let them open those, or * for anywhere. Links on a page still go wherever they point." },
  ], "Create link", async (values) => {
    const hosts = values.hosts ? values.hosts.split(/[\s,]+/).filter(Boolean) : [];
    created = await api(`/api/v1/browsers/${b.id}/guests`, {
      method: "POST",
      body: {
        label: values.label,
        modes: values.access === "control" ? ["watch", "control"] : ["watch"],
        expiresInSec: Number(values.ttl),
        allowedHosts: hosts,
      },
    });
  });
  if (!answers || !created) return;
  revealToken("Guest link", created.url, {
    note: `Send this to ${created.guest.label} privately. It works once: the first browser to open it can ${answers.access === "control" ? "watch and control" : "watch"} ${b.name} until the link expires or you revoke it. If someone else opens it first, revoke it and make a new one.`,
  });
  await render();
}

/**
 * Live loopback tunnels: what this browser is allowed to reach on somebody's private
 * network, and whether anything is on the other end.
 *
 * Read-and-revoke only, deliberately. Creating one mints a token that belongs on the machine
 * being reached, and putting that in a web page would be the one place it should never be --
 * so the create path is the CLI, run there. What the operator needs here is the opposite:
 * to see that a hole exists at all, and to close it.
 */
function tunnelSection(tunnels) {
  const live = tunnels || [];
  return [
    h("div", { class: "settings" },
      live.length
        ? live.map((t) => settingRow(h("span", { class: "mono" }, t.authority),
            h("span", { class: t.connected ? "ok" : "warn" }, t.connected ? "Connected" : "Not connected"),
            h("button", {
              class: "btn danger",
              "aria-label": `Close the tunnel to ${t.authority}`,
              onClick: () => act(async () => {
                await api(`/api/v1/tunnels/${t.id}`, { method: "DELETE" });
                flash(`Closed the tunnel to ${t.authority}.`, true);
                await render();
              }),
            }, "Close")))
        : h("div", { class: "setting" }, h("div", { class: "setting-text" }, h("div", { class: "sub" },
            "No tunnels. This browser can reach the public internet only — private and loopback addresses are refused.")))),
    live.length ? h("p", { class: "sub sec-foot" },
      "While a tunnel is open, any page loaded in this browser can reach that address — that is what it is for. Close it when the job is done.") : null,
  ];
}

/** Starting, stopping, moving or queued: the states that end by themselves, shown with the orb. */
const CHANGING_STATES = new Set(["starting", "stopping", "moving", "queued"]);

/**
 * Which agents are acting in each browser right now. Holding control says nothing about that: an
 * agent can hold a browser for an hour and make one call in it. While its calls keep coming the
 * server sends a beat every few seconds (browser.agent_active), and an agent counts as working for
 * 15 s after its last one, which spans a model's pause between calls without lingering once it
 * has stopped. Several can work in one browser, so each has a clock of its own.
 */
const AGENT_BUSY_MS = 15_000;
const agentBusy = new Map();

function markAgentBusy(id, payload) {
  if (!id) return;
  const known = state.agents.find((a) => a.id === payload?.agentId)?.name || payload?.agent;
  const name = known ? known.replace(/\s*\(connector\)$/, "") : "An agent";
  const who = payload?.agentId || "";
  if (!agentBusy.has(id)) agentBusy.set(id, new Map());
  const here = agentBusy.get(id);
  const prev = here.get(who);
  clearTimeout(prev?.timer);
  const timer = setTimeout(() => {
    here.delete(who);
    if (!here.size) agentBusy.delete(id);
    repaintAgentBusy(id);
  }, AGENT_BUSY_MS);
  here.set(who, { name, timer });
  if (prev?.name !== name) repaintAgentBusy(id);
}

/** The agents at work in a browser now, each named once. */
function atWork(id) {
  return [...new Set([...(agentBusy.get(id)?.values() || [])].map((a) => a.name))];
}

/** "Claude and Codex are working", or null. A card has room for two names. */
function whoIsWorking(id) {
  const names = atWork(id);
  if (!names.length) return null;
  if (names.length > 2) return `${names.length} agents are working`;
  return `${names.join(" and ")} ${names.length > 1 ? "are" : "is"} working`;
}

function repaintAgentBusy(id) {
  for (const el of document.querySelectorAll(`[data-agent-busy="${CSS.escape(id)}"]`)) el.repaint?.();
}

/** Text about who has a browser, in an element that keeps up as agents come and go. */
function controllerLabel(tag, b, text = controllerName) {
  const el = h(tag, { "data-agent-busy": b.id });
  el.repaint = () => { el.textContent = text(b); };
  el.repaint();
  return el;
}

/** A card's line about who has the browser, which says so while an agent is working in it. */
function agentLine(b) {
  const el = h("div", { class: "who", "data-agent-busy": b.id });
  el.repaint = () => {
    const working = whoIsWorking(b.id);
    el.classList.toggle("busy", Boolean(working));
    el.replaceChildren(...(working ? [orb("working", 20), working]
      : [b.control?.controllerType && b.control.controllerType !== "none" ? `${controllerName(b)} has control` : "No controller"]));
  };
  el.repaint();
  return el;
}

/** The same, beside the name on a browser's own page. Absent while nobody is working in it. */
function agentPill(b) {
  const el = h("span", { class: "pill agent", "data-agent-busy": b.id });
  el.repaint = () => {
    const working = whoIsWorking(b.id);
    el.hidden = !working;
    el.replaceChildren(...(working ? [orb("working", 20), working] : []));
  };
  el.repaint();
  return el;
}

/** The state beside a browser's name: the facts of the card badge, in the page's own colours. */
function statusPill(b) {
  const mine = b.control?.controllerId && b.control.controllerId === state.me?.id;
  const [tone, text, tip] = b.control?.controllerType === "human"
    ? ["human", guestHolds(b) ? "Guest in control" : mine ? "You have control" : "A person has control"]
    : b.kind === "linked" && b.status !== "running" ? ["idle", linkStatus(b)]
    : b.status === "running" && b.gateway && !b.gateway.online ? ["warn", "Gateway offline", `Its gateway, ${b.gateway.name}, is not connected`]
    : b.status === "running" ? ["live", "Live"]
    : b.status === "unhealthy" ? ["warn", "Unhealthy", b.health?.reason]
    : b.status === "crashed" ? ["danger", "Crashed"]
    : ["idle", b.status || "stopped"];
  return h("span", { class: `pill ${tone}`, title: tip || false },
    h("span", { class: "pill-dot", "aria-hidden": "true" }), text.replace(/^./, (c) => c.toUpperCase()));
}

/**
 * Rename where the name is. It is the page's heading, so editing it there keeps the eye where it
 * already was; a dialog for one field was a detour. Enter or leaving the field saves, Escape puts
 * the old name back, and a refusal keeps what was typed.
 */
function renameInPlace(button, b, onRenamed) {
  const before = b.name;
  const input = h("input", { class: "rename", value: before, maxlength: "80", "aria-label": "Browser name",
    spellcheck: "false", autocomplete: "off" });
  input.style.width = `${Math.round(Math.max(240, button.getBoundingClientRect().width + 40))}px`;
  button.replaceWith(input);
  input.focus();
  input.select();
  let finished = false;
  let saving = false;
  const close = () => {
    finished = true;
    if (input.isConnected) input.replaceWith(button);
    button.focus();
  };
  const apply = (name) => {
    b.name = name;
    onRenamed(name);
  };
  const done = async (save) => {
    // Enter saves and then removes the field, and removing a focused field fires blur: once only.
    if (finished || saving) return;
    const name = input.value.trim();
    if (!save || !name || name === before) return close();
    saving = true;
    input.readOnly = true;
    try {
      await api(`/api/v1/browsers/${b.id}`, { method: "PATCH", body: { name } });
    } catch (e) {
      saving = false;
      input.readOnly = false;
      flash(e.message);
      input.focus();
      return;
    }
    apply(name);
    close();
    button.classList.remove("renamed");
    void button.offsetWidth;
    button.classList.add("renamed");
    toast("Renamed", { detail: `${before} is now ${name}.`, undo: () => act(async () => {
      await api(`/api/v1/browsers/${b.id}`, { method: "PATCH", body: { name: before } });
      apply(before);
    }) });
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); void done(true); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); void done(false); }
  });
  input.addEventListener("blur", () => void done(true));
}

/**
 * Tabs with an underline that slides to the one chosen. Arrow keys move along them and choose as
 * they go: every panel is already built, so there is nothing to wait for.
 */
function tabBar(label, items, selected, onSelect) {
  const ink = h("span", { class: "tab-ink", "aria-hidden": "true" });
  const buttons = items.map(([value, text, count]) => {
    const button = h("button", { type: "button", role: "tab", id: `dtab-${value}`, "aria-controls": `dpanel-${value}`,
      "aria-selected": String(value === selected), tabindex: value === selected ? "0" : "-1",
      onClick: () => pick(value, false) },
      text, h("span", { class: "tab-count", hidden: !count }, String(count || 0)));
    button.dataset.value = value;
    return button;
  });
  const bar = h("div", { class: "dtabs", role: "tablist", "aria-label": label }, ...buttons, ink);
  const place = (animate) => {
    const current = buttons.find((x) => x.getAttribute("aria-selected") === "true");
    if (!current || !current.offsetWidth) return;
    if (!animate) ink.style.transition = "none";
    ink.style.width = `${current.offsetWidth}px`;
    ink.style.transform = `translateX(${current.offsetLeft}px)`;
    if (!animate) {
      void ink.offsetWidth;
      ink.style.transition = "";
    }
  };
  const pick = (value, focus) => {
    for (const x of buttons) {
      const on = x.dataset.value === value;
      x.setAttribute("aria-selected", String(on));
      x.tabIndex = on ? 0 : -1;
      if (on && focus) x.focus();
    }
    place(true);
    onSelect(value);
  };
  bar.addEventListener("keydown", (e) => {
    const i = buttons.indexOf(document.activeElement);
    if (i < 0) return;
    const n = e.key === "ArrowRight" ? (i + 1) % buttons.length
      : e.key === "ArrowLeft" ? (i - 1 + buttons.length) % buttons.length
      : e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : -1;
    if (n < 0) return;
    e.preventDefault();
    pick(buttons[n].dataset.value, true);
  });
  requestAnimationFrame(() => place(false));
  void document.fonts?.ready.then(() => place(false));
  bar.select = (value) => pick(value, false);
  bar.setCount = (value, count) => {
    const badge = buttons.find((x) => x.dataset.value === value)?.querySelector(".tab-count");
    if (!badge) return;
    badge.hidden = !count;
    badge.textContent = String(count);
    place(false);
  };
  return bar;
}

/** As long as AWAY_HOLD_MS in src/browsers.ts. */
const AWAY_NOTE = "Your turn is kept for 5 minutes while you are in another app.";

/** Which tab each browser's page was left on, so an action that repaints the page stays there. */
const detailTabs = new Map();
const viewerSurfaces = new Map();
/**
 * The card's last picture, shown in the stage until the first live frame lands. Opening a card
 * grows that picture into this spot, and without it the picture dissolved into an empty stage
 * and the page came back a moment later. A copy, so the card's own image and its refresh timer
 * are left alone; the same URL is already decoded, so the copy paints at once. Dimmed by CSS,
 * because it is not live.
 */
function stagePoster(id) {
  const kept = thumbs.get(id);
  if (!kept || !kept.img.complete || !kept.img.naturalWidth) return null;
  const poster = kept.img.cloneNode();
  poster.className = "poster";
  poster.loading = "eager";
  poster.decoding = "sync";
  poster.setAttribute("aria-hidden", "true");
  return poster;
}

/**
 * The live view over the whole screen. On a phone or tablet a browser is driven here and not in
 * the page, which has no room for it and needs the same swipes to scroll. It is not the browser's
 * own full screen: Safari on an iPhone keeps that for videos, and everywhere else it would take a
 * second tap. The rest of the page waits behind it, out of reach of the keyboard and VoiceOver.
 */
function fillScreen(box, onLeave) {
  const unpin = pinToScreen(box);
  const behind = [];
  for (let node = box; node.parentElement && node !== app; node = node.parentElement) {
    for (const other of node.parentElement.children) if (other !== node && !other.inert) behind.push(other);
  }
  for (const other of behind) other.inert = true;
  box.classList.add("fill");
  document.documentElement.classList.add("filled");
  filled = (byHand = false) => {
    filled = null;
    unpin();
    for (const other of behind) other.inert = false;
    box.classList.remove("fill", "typing");
    document.documentElement.classList.remove("filled");
    onLeave(byHand);
  };
}

async function browserView(id, seq, pending) {
  let data;
  try {
    data = await (pending || api(`/api/v1/browsers/${id}`));
  } catch (e) {
    if (seq !== undefined && seq !== renderSeq) return;
    layout([h("h1", {}, "Browser unavailable"), h("div", { class: "err", role: "alert" }, e.message),
      h("button", { class: "btn", onClick: () => void render() }, "Retry browser")]);
    return;
  }
  // Second gate: this fetch is the slow one, and painting after it would both replace a newer
  // page and open a viewer socket for a browser the operator has left.
  if (seq !== undefined && seq !== renderSeq) return;
  const b = data.browser;
  const md = b.metadata || {};
  // Somebody's own browser: no profile on this disk, no launch flags, no lending.
  const linked = b.kind === "linked";
  // The operator's own lease. A guest's is a person too, but driving with it would be refused.
  const human = b.control?.controllerType === "human" && !guestHolds(b);
  const stoppedish = ["stopped", "crashed"].includes(b.status);
  let guests = [];
  let tabs = null;
  const guestHost = h("div", { class: "guest-host" });
  const guestControllerLabel = h("span", {}, "A guest");
  const loadGuests = async () => {
    const retry = h("button", { class: "btn", onClick: () => void loadGuests() }, "Retry guest links");
    guestHost.replaceChildren(h("div", { role: "status", class: "data-notice sub" }, "Loading guest links…"));
    try {
      const result = await api(`/api/v1/browsers/${id}/guests`);
      if (!guestHost.isConnected) return;
      guests = result.guests || [];
      guestHost.replaceChildren(...guestSection(b, guests));
      guestControllerLabel.textContent = guests.find(g => g.controlling)?.label || "A guest";
      tabs?.setCount("access", (b.lentTo || []).length + guests.filter((g) => g.active).length);
    } catch (e) {
      if (!guestHost.isConnected) return;
      guestHost.replaceChildren(h("div", { role: "alert", class: "data-notice" },
        h("p", {}, `Guest links unavailable: ${e.message}. Their access has not changed.`), retry));
    }
  };
  // Full browser shows the display of whichever host runs its Chrome: this instance, or its worker.
  const fullHere = Boolean(b.worker ? b.worker.fullBrowser : state.status?.fullBrowser);
  const surface = fullHere && viewerSurfaces.get(id) === "desktop" ? "desktop" : "tab";
  const switchSurface = async (next) => {
    if (next === surface) return;
    if (next === "desktop" && !(await confirmDialog({ title: "Open full browser?", action: "Open full browser",
      body: "Full browser lets you use Chrome's toolbar and extension popups. It also gives access to Chrome settings and files on the host. Only install extensions you trust." }))) return;
    viewerSurfaces.set(id, next);
    if (viewer) { viewer.cancel(true); viewer = null; }
    void render();
  };
  // Served by /api/v1/status so the copy cannot drift from TALLYLAMP_HUMAN_LEASE_TTL_SEC.
  const leaseSeconds = state.status?.humanLeaseTtlSec ?? 90;
  // In the page the picture is a preview there, and a tap on it opens it to be used.
  const fingers = isTouchScreen();
  document.title = `${b.name} · Tallylamp`;
  const stage = h("div", { class: "stage" });
  const sitesPanel = h("div", { id: "profile-sites", "data-browser-id": id }, siteAccessSection(b));
  // A canvas, not an <img>. Swapping an <img>'s src decodes the JPEG on the main thread, which
  // is the same thread that has to forward this operator's mouse and key events; passing the
  // bytes to createImageBitmap instead moves the decode off it entirely. It also ends the
  // blob-URL churn, which was allocating and revoking a couple of megabytes a second.
  const img = h("canvas", {
    // In control mode the stage is a live surface the operator types into, so it takes focus
    // and announces itself as one. Watch mode is a picture.
    "aria-label": human ? `Live view of ${b.name}. Click to put your keyboard into this browser.` : `Live view of ${b.name}`,
    tabindex: human ? "0" : false,
    role: human ? "application" : "img",
  });
  const status = h("div", { class: "stage-status", role: "status" }, "Connecting to the live browser…");
  // Read-only has to be obvious where the pointer is, not only on a label at the bottom of a
  // stage tall enough to put it below the fold. It never takes pointer events, so the bar's
  // Take control button underneath it stays reachable.
  //
  // Guarded, not a `human ? null :` argument to append below. `stage.append` is the DOM
  // method, not h(): h() skips null and false children, append stringifies anything that is
  // not a Node, so that branch printed the literal word "null" into the corner of the stage.
  if (!human) {
    stage.classList.add("watching");
    stage.append(h("div", { class: "watchmark" }, h("span", {}, "Watching · read only")));
  }
  stage.append(
    // Bottom, not top. Now that the frame fills the stage at 1:1 this bar sits on live page
    // pixels, and page content is top-aligned far more often than it is bottom-aligned.
    h("div", { class: "bar" },
      h("div", { class: "bar-left" },
        h("span", { class: "mode" }, fingers ? (human ? "Tap to use the browser" : "Tap for full screen")
          : human ? "You have control" : "Watching · read only"),
        human && fingers ? null : human
          // Escape releases the keyboard back to the dashboard, so the remote page needs its
          // own way to receive one.
          ? h("button", {
              class: "btn tiny",
              title: "Send an Escape keypress to the remote page",
              onClick: () => viewer && viewer.sendKey("Escape", "Escape"),
            }, "Send Esc")
          // The way out of read-only, next to the label that says you are in it. The page's
          // own Take control button is at the top, which a tall stage puts off screen, so a
          // watcher could read "nothing you type reaches this browser" with no remedy in view.
          : h("button", {
              class: "btn tiny",
              title: "Take the keyboard. In Full browser this also fits Chrome to the display.",
              onClick: () => takeControl(id),
            }, "Take control"),
      ),
    ),
    status,
    img,
    ...(fingers ? [h("button", { class: "stage-open", type: "button", onClick: () => openFull(),
      "aria-label": human ? `Use ${b.name} full screen` : `Watch ${b.name} full screen` })] : []),
  );
  // Only the tab view: Full browser shows Chrome's whole display, which the card never pictured.
  const poster = b.status === "running" && surface === "tab" ? stagePoster(id) : null;
  if (poster) stage.append(poster);

  // Chrome's own tab strip is browser UI, and Page.startScreencast only ever captures page
  // content — so the tabs were not hidden by a layout bug, they were never in the stream at
  // all. The strip below is the dashboard's own, driven by the target list.
  const tabstrip = h("div", { class: "tabstrip", role: "tablist", "aria-label": "Tabs in this browser" });
  const panelId = `browser-panel-${id}`;
  stage.id = panelId;
  stage.setAttribute("role", "tabpanel");
  stage.setAttribute("aria-label", "Active browser tab");
  // An address bar, not a label. Chrome's own is browser UI and can never be in the stream, so
  // without this there is no way for the operator to go anywhere they were not already taken.
  const urlInput = h("input", {
    class: "mono urlinput",
    type: "text",
    spellcheck: "false",
    autocomplete: "off",
    autocapitalize: "off",
    autocorrect: "off",
    enterkeyhint: "go",
    "aria-label": "Address",
    placeholder: human ? "Enter an address or a search" : "Take control to navigate",
    readonly: human ? false : true,
    value: b.url || "",
  });
  const navBtn = (paths, label) =>
    h("button", { class: "btn tiny navbtn", title: label, "aria-label": label, disabled: human ? false : true },
      icon(paths));
  const backBtn = navBtn(ICON_BACK, "Back");
  const fwdBtn = navBtn(ICON_FORWARD, "Forward");
  const reloadBtn = navBtn(ICON_RELOAD, "Reload");
  const fsBtn = h("button", {
    class: "btn tiny navbtn",
    title: "Fill the screen with this browser (Esc to leave)",
    "aria-label": "Toggle full screen",
    "data-shortcut": "f",
    "aria-keyshortcuts": "F",
  }, icon(ICON_FULLSCREEN));
  const newTabBtn = h("button", {
    class: "tab-new",
    title: "New tab",
    "aria-label": "New tab",
    disabled: human ? false : true,
  }, icon(ICON_PLUS));
  const touchBar = fingers ? h("div", {}) : null;
  const stagewrap = h("div", { class: "stagewrap" },
    fingers ? h("div", { class: "fill-head" },
      h("button", { class: "btn icon-only", type: "button", title: "Exit full screen", "aria-label": "Exit full screen", onClick: () => filled?.(true) }, icon(ICON_SHRINK)),
      h("div", { class: "fill-name" }, h("b", {}, b.name), h("span", {}, human ? "You have control" : "Watching")),
      human ? h("button", { class: "btn ok", type: "button", onClick: () => returnControl(id) }, "Return to agent")
        : h("button", { class: "btn human", type: "button", onClick: () => takeControl(id) }, "Take control")) : null,
    h("div", { class: "row viewer-surfaces", role: "group", "aria-label": "Browser view" },
      h("button", { class: "btn tiny", "aria-pressed": String(surface === "tab"), onClick: () => switchSurface("tab") }, "Tab"),
      h("button", { class: "btn tiny", "data-full-browser": "", "aria-pressed": String(surface === "desktop"), disabled: !fullHere,
        title: fullHere ? "Show Chrome’s toolbar, popups and dialogs" : "Full browser needs a dedicated Xvfb display on the host",
        onClick: () => switchSurface("desktop") }, "Full browser"),
      surface === "desktop" && human ? h("button", { class: "btn tiny", onClick: () => viewer?.openExtensions() }, "Manage extensions") : null,
      surface === "desktop" && human ? h("button", { class: "btn tiny",
        title: "Chrome is fitted to the display when this view opens. Use this if a dialog or an extension has moved it since.",
        onClick: () => viewer?.fitBrowser() }, "Refit Chrome window") : null,
    ),
    h("div", { class: fingers ? "tabrow one-tab" : "tabrow" }, tabstrip, newTabBtn),
    h("div", { class: "urlrow" }, backBtn, fwdBtn, reloadBtn, urlInput, fsBtn),
    // This view hides the dashboard's own address bar and tab strip because Chrome's are in
    // the picture. Without a line saying so, an operator looks for a field to type in, finds
    // none, and concludes the view is read-only.
    surface === "desktop"
      ? h("div", { class: "sub desktop-hint" }, human
          ? "Chrome's own address bar and tabs are in the view below — this view has none of its own. Click where you want to type, and keep the pointer there."
          : "Watching only. Chrome's own address bar and tabs are in the picture, and nothing you click or type reaches them until you take control.")
      : null,
    stage,
    touchBar,
  );
  if (surface === "desktop") {
    tabstrip.parentElement.hidden = true;
    for (const el of [backBtn, fwdBtn, reloadBtn, urlInput]) el.hidden = true;
  }
  const openFull = () => {
    keptSmall.delete(id);
    fillScreen(stagewrap, (byHand) => {
      if (byHand) keptSmall.add(id);
      viewer?.setTouch(false);
    });
    viewer?.setTouch(fingers);
  };
  fsBtn.onclick = () => {
    tabs?.select("live"); // F works from any tab, and full screen of a hidden panel is nothing
    if (filled) filled(true);
    else if (fingers || !stagewrap.requestFullscreen) openFull();
    else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else stagewrap.requestFullscreen().catch(() => {});
  };

  // The facts beside the live view. The settings that used to fill this column have their own
  // tab now, so what stays is what an operator glances at while watching.
  const rail = h("aside", { class: "rail", "aria-label": "About this browser" });
  const renderRail = () => rail.replaceChildren(...[
    ...["status", "agents", "seeds", "workers"].map(name => dataNotice(name, name === "status" ? "server settings" : name)),
    railPanel("Details", null, h("dl", { class: "kv" },
      h("dt", {}, "Browser ID"), h("dd", { class: "browser-id" },
        h("span", { class: "mono" }, b.id),
        h("button", { class: "btn icon-only xs", "aria-label": "Copy browser ID", title: "Copy browser ID", onClick: () => copyBrowserId(b) }, icon(ICON_COPY))),
      h("dt", {}, "In control"), controllerLabel("dd", b),
      h("dt", {}, "MCP attached"), h("dd", {}, typeof b.mcpAttached === "boolean" ? (b.mcpAttached ? "Yes" : "No") : String(b.mcpAttached ?? 0)),
      h("dt", {}, "Watching"), h("dd", {}, String(b.viewers ?? 0)),
      h("dt", {}, "Browser data"), h("dd", {}, linked ? "On its owner's computer" : b.persistent ? "Kept when stopped" : "Temporary · may be deleted when idle"),
      h("dt", {}, "Chrome"), h("dd", { class: "mono" }, b.chromeVersion || "—"),
      linked ? null : [h("dt", {}, "Sandbox"), h("dd", { class: b.sandboxStatus === "sandboxed" ? "" : "warn" }, b.sandboxStatus || "unknown"),
        h("dt", {}, "GPU"), h("dd", {}, b.gpuStatus || "unknown")],
    )),
    railPanel("About", h("button", { class: "btn sm", onClick: () => editBrowser(b) }, "Edit"),
      h("dl", { class: "kv" },
        h("dt", {}, "Project"), h("dd", {}, md.project || "—"),
        h("dt", {}, "What it’s for"), h("dd", {}, md.purpose || "—"),
        h("dt", {}, "Created by"), h("dd", {}, `${principal(b.provenance.createdByType, b.owner.id)} via ${b.provenance.createdVia}`),
        h("dt", {}, "Reported source"), h("dd", {}, md.source || "—"),
        h("dt", {}, "Reported client"), h("dd", {}, b.reportedClient ? `${b.reportedClient.name} ${b.reportedClient.version || ""}` : "—"),
      ),
      h("p", { class: "sub caption" }, "Tallylamp records who created it. The rows marked Reported come from the client and are not verified.")),
    // Reported by the agent for the session it is in, so there is no row to fill in by hand and
    // nothing to show until an agent says something.
    md.task ? railPanel("Agent’s task", h("span", { class: "tag", title: "Reported by the agent, not verified" }, "Reported"),
      h("p", { class: "task" }, md.task)) : null,
    railPanel("Signed-in sites", h("button", { class: "btn sm", onClick: () => tabs?.select("access") }, "Manage"),
      sitePills(b, 8) || h("p", { class: "sub" }, "None recorded yet.")),
  ].filter(Boolean));
  sitesPanel.updateSites = (sites) => {
    if (JSON.stringify(sites) === JSON.stringify(b.signedInSites)) return;
    b.signedInSites = sites;
    sitesPanel.replaceChildren(siteAccessSection(b));
    renderRail();
  };

  // Three short lines, not one dense block. The old banner was a 74-word paragraph that said
  // everything at once and so got read as nothing: what you can do, what the agent can do,
  // what happens to your logins, and how long you have, with no gap between them.
  const controlBanner = b.status === "running" ? h("div", { class: human ? "banner control" : "banner watch" },
    ...(human
      ? [
          "You have control. Agents with read access can still see this page, but their changes are blocked until you return control.",
          `This browser belongs to ${principal(b.provenance.createdByType, b.owner.id)}. Taking control preserves its current sign-ins; actions on websites can change them.`,
          // The lease was the fact nobody had: it is 90 seconds by default and this tab is
          // what renews it, so closing the tab hands the keyboard back on a timer the
          // operator had no way to know about.
          fingers ? `${AWAY_NOTE} Closing the tab hands the browser back.`
            : `Your turn lasts ${leaseSeconds} seconds, and this tab keeps renewing it. Closing the tab lets that control turn expire.`,
        ]
      : [
          "Watching only. Nothing you click or type reaches this browser.",
          guestHolds(b)
            ? [guestControllerLabel, " has control through a guest link. Take control to cut them off, or revoke the link under Access."]
            : [controllerLabel("span", b, () => whoIsWorking(id)
                || (b.control?.controllerType === "agent" ? `${controllerName(b)} has control` : "Nothing has control right now")),
              ". Press Take control when you need the keyboard."],
        ]
    ).map((line) => h("p", {}, line)),
  ) : null;

  const settingsRest = h("div", { class: "dsections" });
  const connection = linked ? null : connectionSection(b);
  const paintSettings = () => {
    if (linked || settingsRest.contains(document.activeElement)) return;
    settingsRest.replaceChildren(...settingsSections(b));
    connection.refresh();
  };
  const loans = b.lentTo || [];
  const files = filesPanel(b, {
    human,
    onCount: (n) => tabs?.setCount("files", n),
    show: () => tabs?.select("files"),
  });
  const panels = {
    // Full browser streams a whole 2560-wide desktop into this box and letterboxes it to fit,
    // so Chrome's own toolbar and tab strip are drawn at whatever fraction of their real size
    // the stage leaves them. Give that view the rail's width and let the facts sit below it.
    live: h("div", {}, controlBanner, h("div", { class: surface === "desktop" ? "detail desktop" : "detail" }, stagewrap, rail)),
    files: files.el,
    settings: h("div", { class: "dsections" }, linked
      ? linkedSettingsSections(b)
      : [pageSection("Connection", "A browser has one route to the web", connection), settingsRest]),
    // On the browser itself, not on a settings page: these controls are only ever meaningful
    // next to the thing they hand over.
    access: h("div", { class: "dsections" },
      linked ? null : pageSection("Agents with access",
        h("button", { class: "btn sm", onClick: () => letAgentIn(b, data.tunnels) }, "Add an agent…"), loansSection(b)),
      linked ? null : pageSection("Guest links",
        h("button", { class: "btn sm", disabled: b.savingProfile, onClick: () => shareWithGuest(b) }, "Share with a person…"), guestHost),
      pageSection("Signed-in sites", h("button", { class: "btn sm", onClick: () => addSite(b) }, "Record a site…"), sitesPanel),
      linked ? null : pageSection("Loopback tunnels", null, tunnelSection(data.tunnels))),
    activity: h("div", { class: "dsections" }, activitySection(data.activity || [])),
  };
  const tab = panels[detailTabs.get(id)] ? detailTabs.get(id) : "live";
  for (const [key, el] of Object.entries(panels)) {
    el.id = `dpanel-${key}`;
    el.classList.add("dpanel");
    el.setAttribute("role", "tabpanel");
    el.setAttribute("aria-labelledby", `dtab-${key}`);
    el.hidden = key !== tab;
  }
  tabs = tabBar("Browser sections", [
    ["live", "Live"],
    ["files", "Files"],
    ["settings", "Settings"],
    ["access", "Access", linked ? 0 : loans.length],
    ["activity", "Activity", (data.activity || []).length],
  ], tab, (value) => {
    detailTabs.set(id, value);
    for (const [key, el] of Object.entries(panels)) el.hidden = key !== value;
  });

  // One filled button, and it is the thing to do next: start it, take the keyboard, or give it
  // back. Everything else is either Stop, which is common enough to sit beside it, or in the menu.
  const primary = b.status === "moving"
    ? h("button", { class: "btn", disabled: true }, "Moving…")
    : linked && b.status !== "running" ? null
    : stoppedish
    ? h("button", { class: "btn primary", onClick: (e) => call(`/api/v1/browsers/${id}/start`, e.currentTarget) }, "Start")
    : human
    ? h("button", { class: "btn ok", "data-shortcut": "t", "aria-keyshortcuts": "T", onClick: () => returnControl(id) }, "Return to agent")
    : b.status === "queued" ? null
    : h("button", { class: "btn human", "data-shortcut": "t", "aria-keyshortcuts": "T",
        onClick: () => { tabs.select("live"); void takeControl(id); } }, "Take control");
  const stop = linked || stoppedish || b.status === "moving" ? null
    : h("button", { class: "btn", title: b.persistent ? "Stop Chrome. Its logins and data are kept." : false,
        onClick: (e) => stopBrowser(b, e.currentTarget) }, "Stop");
  const inHeader = new Set(["Watch", "Open", "Start", "Stop browser", "Take control", "Star", "Unstar", human && !stoppedish ? "Return to agent" : null]);
  const more = h("button", {
    class: "btn icon-only", "aria-label": `More actions for ${b.name}`, title: "More actions", "aria-haspopup": "menu",
    onClick: (e) => {
      const items = browserMenu(b).filter((it) => it && (it === "-" || !inHeader.has(it.label)));
      const tidy = items.filter((it, i) => it !== "-" || (i > 0 && i < items.length - 1 && items[i - 1] !== "-"));
      const r = e.currentTarget.getBoundingClientRect();
      showMenu(Math.round(r.right), Math.round(r.bottom + 4), tidy, `Actions for ${b.name}`, { align: "end", above: Math.round(r.top - 4) });
    },
  }, icon(ICON_MORE));
  const crumbName = h("span", { "aria-current": "page" }, b.name);
  const nameButton = h("button", { type: "button", class: "dname", title: "Rename",
    onClick: () => renameInPlace(nameButton, b, (name) => {
      nameButton.textContent = name;
      crumbName.textContent = name;
      document.title = `${name} · Tallylamp`;
    }) }, b.name);
  const meta = [
    md.project ? h("span", { class: "chip" }, icon(ICON_LAYERS), md.project) : null,
    h("span", { title: b.provenance.createdAt ? new Date(b.provenance.createdAt).toLocaleString() : false },
      `Created by ${principal(b.provenance.createdByType, b.owner.id)}${b.provenance.createdAt ? ` ${ago(b.provenance.createdAt)}` : ""}`),
    state.workers.length || b.worker ? h("span", {}, b.worker ? `On ${b.worker.name}` : "On this instance") : null,
    b.gateway ? h("span", {}, `Through ${b.gateway.name}`) : b.proxy ? h("span", {}, `Via ${b.proxy.server}`) : null,
  ].filter(Boolean);

  detailMetadataRefresh = () => {
    if (!rail.isConnected) return;
    renderRail();
    paintSettings();
    repaintAgentBusy(b.id);
    const fullButton = document.querySelector("[data-full-browser]");
    if (fullButton) {
      fullButton.disabled = !Boolean(b.worker ? b.worker.fullBrowser : state.status?.fullBrowser);
      fullButton.title = fullButton.disabled ? "Full browser needs a dedicated Xvfb display on the host" : "Show Chrome’s toolbar, popups and dialogs";
    }
  };
  layout([
    h("header", { class: "dhead" },
      h("nav", { class: "crumbs", "aria-label": "Breadcrumb" },
        h("a", { href: "/", onClick: (e) => { e.preventDefault(); go("/"); } }, "Browsers"),
        icon(ICON_CHEVRON), crumbName),
      h("div", { class: "dhead-row" },
        h("div", { class: "dhead-main" },
          h("div", { class: "dtitle" }, h("h1", {}, nameButton), starButton(b, "in-title"), statusPill(b), agentPill(b)),
          h("div", { class: "dmeta" }, ...meta)),
        h("div", { class: "dactions" }, stop, more, primary))),
    b.status === "running" && b.gateway && !b.gateway.online ? h("div", { class: "banner gateway", role: "status" },
      h("p", {}, `Pages will not load: this browser reaches the web through ${b.gateway.name}, which is not connected.`),
      h("p", {}, "Start the gateway on that computer and reload the page. It never falls back to this host's connection. ",
        h("a", { href: "/gateways", onClick: (e) => { e.preventDefault(); go("/gateways"); } }, "Open Gateways"))) : null,
    tabs,
    ...Object.values(panels),
  ]);
  detailMetadataRefresh();
  files.start();
  if (!linked) void loadGuests();
  if (b.status !== "running") {
    // It said "stopped" over a browser that was starting. No Start button of its own: the
    // filled one in the header sits directly above this at every width, and a second copy of
    // the same choice split the eye between them.
    stagewrap.replaceChildren(h("div", { class: "stage-empty", role: "status" },
      // Moving only while something is: a stopped or crashed browser keeps the still lamp.
      CHANGING_STATES.has(b.status) ? orb("breathing", 64) : lamp("idle"),
      h("p", {}, b.status === "starting" ? "Chrome is starting…"
        : b.status === "stopping" ? "Chrome is stopping…"
        : b.status === "moving" ? h("span", { "data-move-progress": b.id }, movingText(b))
        : b.status === "crashed" ? "Chrome crashed. Its logins and data are kept."
        : b.status === "queued" ? "Waiting for room on the host to start. It starts on its own when another browser stops."
        : b.status === "unhealthy" ? `Chrome is up but broken: ${b.health?.reason || "it cannot load pages"}. It has been restarted too often to try again by itself; Restart it once something else has stopped.`
        : linked ? "Nothing to show. Its owner has not shared a tab, or the browser is offline."
        : b.persistent ? "Browser stopped. Its logins and data are kept."
        : "Browser stopped. This temporary profile may be deleted when idle. Save it as a profile to keep a reusable copy.")));
    return;
  }
  let choosing = null;
  void connectViewer(id, human ? "control" : "watch", img, b.control?.leaseToken, status, {
    surface,
    onChooser: (ask) => {
      choosing?.close();
      choosing = fileChooser(b, ask, (names) => viewer?.chooseFiles(ask.id, names));
    },
    // Left, or handed back: there is nothing to explain. A connection that dropped needs a word.
    onChooserGone: (dropped) => (dropped ? choosing?.gone() : choosing?.close()),
    onActiveTab: (tab) => { b.url = tab?.url || ""; b.title = tab?.title || ""; },
    touch: fingers ? {
      bar: touchBar,
      label: `Live view of ${b.name}`,
      tips: human ? [`${AWAY_NOTE} Closing the tab hands the browser back.`] : [],
      onTyping: (on) => stagewrap.classList.toggle("typing", on),
    } : null,
    stage,
    panelId,
    onControlLost: () => {
      if (!stage.isConnected || (seq !== undefined && seq !== renderSeq)) return;
      if (viewer) { viewer.cancel(true); viewer = null; }
      flash("Your control turn ended.", true);
      void render();
    },
    tabstrip,
    urlInput,
    newTabBtn,
    backBtn,
    fwdBtn,
    reloadBtn,
  });
  if (fingers && human && tab === "live" && !keptSmall.has(id)) openFull();
}

/**
 * Map a pointer event onto remote pixels. `object-fit: contain` letterboxes the frame, so the
 * drawn area is smaller than the element and offset inside it. Measuring against the element
 * rect put every click in the wrong place as soon as the remote aspect ratio stopped matching
 * the stage's.
 *
 * Two coordinate spaces, not one. `naturalWidth` is the JPEG Chrome sent, which it is free to
 * downscale; `deviceWidth` from the frame metadata is the CSS viewport, which is what
 * Input.dispatchMouseEvent wants. They are equal only while the screencast clamp happens to
 * match the window, so the final term converts between them rather than assuming.
 */
function framePoint(img, e, frame) {
  const r = img.getBoundingClientRect();
  // The canvas backing store is sized to the frame, so this is the frame's pixel size.
  const nw = img.width;
  const nh = img.height;
  if (!nw || !nh || !r.width || !r.height) return null;
  const scale = Math.min(r.width / nw, r.height / nh);
  const fx = (e.clientX - r.left - (r.width - nw * scale) / 2) / scale;
  const fy = (e.clientY - r.top - (r.height - nh * scale) / 2) / scale;
  // Outside the drawn frame is letterbox, not page. Sending it would click a coordinate the
  // remote page does not have.
  if (fx < 0 || fy < 0 || fx > nw || fy > nh) return null;
  const dw = (frame && frame.w) || nw;
  const dh = (frame && frame.h) || nh;
  return { x: Math.round((fx * dw) / nw), y: Math.round((fy * dh) / nh) };
}

const CDP_BUTTON = ["left", "middle", "right"];

/** CDP modifier bitmask: Alt 1, Ctrl 2, Meta 4, Shift 8. */
const mouseMods = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);

/**
 * CDP needs a Windows virtual key code for every key. It must come from `e.code` — the
 * PHYSICAL key — and never from the character produced.
 *
 * The old code fell back to `key.toUpperCase().charCodeAt(0)`, which is right for A-Z and 0-9
 * and catastrophically wrong for everything else, because those code points collide with the
 * navigation block: "." is 46, which is VK_DELETE, so typing a period in an email field
 * deleted the character in front of the caret instead. "-" is 45 (VK_INSERT), "'" is 39
 * (VK_RIGHT), "," is 44 (VK_SNAPSHOT), "[" is 91 (VK_LWIN). Shifted digits were wrong too:
 * "@" gave 64 rather than Digit2's 50. An operator could not type an email address.
 */
const CODE_VKEY = {
  Backspace: 8, Tab: 9, NumpadEnter: 13, Enter: 13,
  ShiftLeft: 16, ShiftRight: 16, ControlLeft: 17, ControlRight: 17,
  AltLeft: 18, AltRight: 18, Pause: 19, CapsLock: 20, Escape: 27, Space: 32,
  PageUp: 33, PageDown: 34, End: 35, Home: 36,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  PrintScreen: 44, Insert: 45, Delete: 46,
  MetaLeft: 91, MetaRight: 92, ContextMenu: 93,
  NumpadMultiply: 106, NumpadAdd: 107, NumpadSubtract: 109, NumpadDecimal: 110, NumpadDivide: 111,
  NumLock: 144, ScrollLock: 145,
  // The OEM block. Every one of these was previously sent as some other key entirely.
  Semicolon: 186, Equal: 187, Comma: 188, Minus: 189, Period: 190, Slash: 191, Backquote: 192,
  BracketLeft: 219, Backslash: 220, BracketRight: 221, Quote: 222, IntlBackslash: 226,
  IntlRo: 193, IntlYen: 255,
};

function vkeyFor(e) {
  const c = e.code || "";
  if (c in CODE_VKEY) return CODE_VKEY[c];
  if (/^Key[A-Z]$/.test(c)) return c.charCodeAt(3);
  if (/^Digit[0-9]$/.test(c)) return c.charCodeAt(5);
  if (/^Numpad[0-9]$/.test(c)) return 96 + Number(c.slice(6));
  const fn = /^F([1-9]|1[0-9]|2[0-4])$/.exec(c);
  if (fn) return 111 + Number(fn[1]);
  // No usable code: an IME, an on-screen keyboard, or a synthetic event. Only the two ranges
  // where character and virtual key genuinely coincide are safe to guess.
  const k = e.key || "";
  if (/^[a-zA-Z0-9]$/.test(k)) return k.toUpperCase().charCodeAt(0);
  return undefined;
}

function keyMessage(e, up) {
  // Ctrl/Meta chords are commands, not text. Sending text with them made Ctrl+A type "a".
  const command = e.ctrlKey || e.metaKey;
  const text = command ? undefined : e.key === "Enter" ? "\r" : e.key.length === 1 ? e.key : undefined;
  return {
    type: "key",
    // Puppeteer's rule: a keypress that produces text is a keyDown, one that does not is a
    // rawKeyDown. Sending keyDown for both makes Chrome swallow the non-text ones.
    event: up ? "keyUp" : text ? "keyDown" : "rawKeyDown",
    key: e.key,
    code: e.code,
    windowsVirtualKeyCode: vkeyFor(e),
    location: e.location || undefined,
    isKeypad: e.location === 3 || undefined,
    modifiers: (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0),
    text: up ? undefined : text,
  };
}

/**
 * Open the screencast and, in control mode, wire input to it.
 *
 * Two things this has to get right that the first version did not. The stream can die — the
 * lease can expire, the browser can stop, the socket can drop — and the operator has to be
 * told, because a frozen last frame under a bar reading CONTROLLING is indistinguishable from
 * a live one. And keys must reach the remote page *only*: forwarding them from `window`
 * without preventDefault meant every keystroke also drove the dashboard, where Enter on a
 * focused Stop button killed the very session the operator had taken over to rescue.
 */
async function connectViewer(id, mode, img, leaseToken, status, ui) {
  let stopped = false;
  // stagePoster's stand-in. Gone with the first real frame, and on a failure, where a picture of
  // the page under an error would read as the page still being there.
  let poster = ui?.stage?.querySelector(":scope > .poster") || null;
  const dropPoster = () => { if (poster) { poster.remove(); poster = null; } };
  let ws = null;
  let beat = 0;
  let retry = 0;
  let attempt = 0;
  let live = false;
  // The CSS size of the frame Chrome is actually producing, from screencast metadata. Clicks
  // are mapped through this, never through the <img>'s decoded size, which lags a resize by a
  // whole decode and would silently scale every coordinate in the meantime.
  let frameSize = null;
  const sized = (w, hh) => {
    frameSize = { w, h: hh };
    ui?.stage?.style.setProperty("--shape", String(w / hh));
  };
  let tabs = [];
  let activeTargetId = null;
  let wantTargetId = null;

  // --- 1:1 sizing ---------------------------------------------------------------------
  // The stage asks Chrome for a content area its own size, so one remote CSS pixel is one
  // dashboard CSS pixel and object-fit has nothing left to scale. Everything here exists to
  // stop that request from oscillating: measuring the stage changes the layout that the stage
  // is measured in, which is a feedback loop with a live browser on the other end of it.
  let sentSize = null;
  let resizePending = false;
  let unstick = 0;
  let sizeDebounce = 0;
  let sendTimes = [];
  // Not on a phone either: finger control asks for its own size, and the picture in the page is a
  // preview of whatever that was.
  let sizingOff = mode !== "control" || ui?.surface === "desktop" || Boolean(ui?.touch);
  let observer = null;
  // Fingers in place of the mouse handlers below, while the view fills a phone's screen.
  let touch = null;

  const sendJson = (obj) => ws && ws.readyState === 1 && ws.send(JSON.stringify(obj));

  const measure = (force) => {
    if (sizingOff || !ui || !ui.stage) return;
    const r = ui.stage.getBoundingClientRect();
    const w = Math.round(r.width);
    const hh = Math.round(r.height);
    if (w < 320 || hh < 240) return;
    // A dead band wider than a scrollbar. Exact equality is unreachable: the rect is
    // fractional and the request is an integer.
    if (!force && sentSize && Math.abs(w - sentSize.w) < 8 && Math.abs(hh - sentSize.h) < 8) return;
    const now = Date.now();
    sendTimes = sendTimes.filter((t) => now - t < 3000);
    if (sendTimes.length >= 5) {
      // Something about this layout will not settle. Stop asking rather than resize a real
      // browser twice a second for the life of the page.
      sizingOff = true;
      return;
    }
    sendTimes.push(now);
    sentSize = { w, h: hh };
    resizePending = true;
    clearTimeout(unstick);
    unstick = setTimeout(() => { resizePending = false; }, 1500);
    sendJson({ type: "viewport", width: w, height: hh });
  };

  const scheduleMeasure = () => {
    clearTimeout(sizeDebounce);
    sizeDebounce = setTimeout(() => measure(false), 200);
  };

  // ResizeObserver on the stage, not a window resize listener: .main owns the page overflow,
  // so window resize does not fire when its scrollbar appears — which is exactly the event
  // that changes the stage's width.
  if (ui && ui.stage && typeof ResizeObserver === "function") {
    observer = new ResizeObserver(scheduleMeasure);
    observer.observe(ui.stage);
  }

  let focusedTargetId = null;
  const renderTabs = () => {
    if (!ui?.tabstrip) return;
    ui.tabstrip.parentElement?.classList.toggle("one-tab", tabs.length < 2);
    const hadFocus = ui.tabstrip.contains(document.activeElement);
    const wasClose = hadFocus && document.activeElement.classList.contains("tab-x");
    if (!tabs.some(t => t.targetId === focusedTargetId)) focusedTargetId = activeTargetId || tabs[0]?.targetId;
    const kids = tabs.map((t, index) => {
      const on = t.targetId === activeTargetId;
      const label = t.title || t.url || "New tab";
      const wrap = h("div", {
        class: (on ? "tab on" : "tab") + (mode === "control" ? " live" : ""),
        id: `remote-tab-${id}-${encodeURIComponent(t.targetId)}`,
        "data-target-id": t.targetId,
        role: "tab", "aria-selected": String(on),
        "aria-controls": ui.panelId,
        "aria-disabled": mode === "control" ? false : "true",
        tabindex: mode === "control" ? (t.targetId === focusedTargetId ? "0" : "-1") : false,
        title: t.url || label,
      }, h("span", { class: "tab-name" }, label));
      if (mode === "control") {
        wrap.onfocus = () => {
          focusedTargetId = t.targetId;
          for (const el of ui.tabstrip.children) el.tabIndex = el === wrap ? 0 : -1;
        };
        wrap.onkeydown = e => {
          if (e.target !== wrap) return;
          const next = e.key === "ArrowRight" ? (index + 1) % tabs.length
            : e.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length
            : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : null;
          if (next !== null) {
            e.preventDefault();
            ui.tabstrip.children[next].focus();
          } else if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            wrap.click();
          }
        };
        wrap.onclick = () => {
          focusedTargetId = t.targetId;
          if (t.targetId === activeTargetId) { wrap.focus(); return; }
          wantTargetId = t.targetId;
          activeTargetId = t.targetId;
          renderTabs();
          [...ui.tabstrip.children].find(el => el.dataset.targetId === t.targetId)?.focus();
          sendJson({ type: "selectTab", targetId: t.targetId });
        };
        if (tabs.length > 1) {
          const x = h("button", { class: "tab-x", onFocus: () => { focusedTargetId = t.targetId; }, title: "Close tab", "aria-label": `Close ${label}` }, icon(ICON_CLOSE));
          x.onclick = e => {
            e.stopPropagation();
            sendJson({ type: "closeTab", targetId: t.targetId });
          };
          wrap.append(x);
        }
      }
      return wrap;
    });
    ui.tabstrip.replaceChildren(...kids);
    if (hadFocus && mode === "control") {
      const el = kids.find(el => el.dataset.targetId === focusedTargetId);
      (wasClose ? el?.querySelector(".tab-x") || el : el)?.focus();
    }
    const active = tabs.find(t => t.targetId === activeTargetId);
    const selected = kids.find(el => el.dataset.targetId === activeTargetId);
    if (selected && ui.stage) ui.stage.setAttribute("aria-labelledby", selected.id);
    ui.onActiveTab?.(active);
    if (ui.urlInput && document.activeElement !== ui.urlInput) ui.urlInput.value = active?.url || "";
  };

  /**
   * What an address bar does with what people actually type. A bare host becomes https; a
   * scheme we cannot open is rejected here rather than silently doing nothing, and the server
   * checks it again because that is where the security decision belongs.
   */
  const toUrl = (raw) => {
    const text = String(raw || "").trim();
    if (!text) return null;
    // "localhost:3000" and "example.com:8080" match the scheme pattern too, and passing them
    // through as schemes meant a host:port could never be typed — the digits after the colon
    // are the tell.
    const looksLikeHostPort = /^[a-zA-Z0-9.-]+:\d+(?:[/?#]|$)/.test(text);
    if (!looksLikeHostPort && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)) return text;
    // No scheme. A host goes straight there; anything else is a search phrase.
    if (/^[^\s/?#]+\.[^\s/?#]+/.test(text) || /^localhost(?::\d+)?(?:[/?#]|$)/.test(text)) return "https://" + text;
    const engine = currentSearch();
    if (!engine.url) return null;
    return engine.url + encodeURIComponent(text);
  };

  let terminal = false;
  let noticeTimer = 0;
  let noticeText = "";
  /**
   * A transient message over the stage. It must never write over a terminal failure, because
   * that overlay carries the Reconnect button and there would be nothing left to press; and it
   * clears only its own text, because the 4s timer would otherwise wipe whatever had replaced
   * it in the meantime.
   */
  const notify = (text) => {
    if (terminal) return;
    noticeText = text;
    setStatus(text, "toast");
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      if (!terminal && live && noticeText === text) setStatus("");
    }, 4000);
  };
  const setStatus = (text, kind) => {
    status.hidden = !text;
    status.className = "stage-status" + (kind ? " " + kind : "");
    // A toast is a chip near the bottom, not a full-stage wall: `.stage-status` covers the
    // whole frame, so a notice used to black out the browser and swallow every click in it
    // for four seconds -- which is worse than the thing it was reporting.
    status.replaceChildren(...(!text ? []
      : kind === "toast" ? [h("span", { class: "toast-chip" }, text)]
      : kind === "connecting" ? [h("div", { class: "stage-status-inner" }, orb("connecting", 64), h("div", {}, text))]
      : [text]));
  };

  const fail = (text, retryable) => {
    live = false;
    // A non-retryable failure is terminal until the operator acts. Without this the very next
    // screencast frame cleared the overlay: releasing the lease restarts the stream server
    // side, so "your control lease expired" was painted and erased within a frame.
    if (!retryable) terminal = true;
    dropPoster();
    img.classList.add("stale");
    const kids = [h("div", {}, text)];
    if (retryable) {
      kids.push(h("button", { class: "btn", onClick: () => { attempt = 0; terminal = false; void open(); } }, "Reconnect"));
    }
    status.hidden = false;
    status.className = "stage-status err";
    status.replaceChildren(h("div", { class: "stage-status-inner" }, ...kids));
  };

  // --- painting ------------------------------------------------------------------------
  // Frames arrive whenever the network delivers them, which is not when the screen is ready to
  // show one. Holding the newest and painting it on the next animation frame means at most one
  // swap per repaint, and a burst that arrives late shows its newest frame rather than
  // replaying every stale one behind it.
  let nextFrame = null;
  let lastFrame = null;
  let decoding = false;
  // alpha:false lets the browser skip blending a layer that is never transparent. Not
  // desynchronized: Chrome does not say when such a canvas has lost its picture. See redraw.
  const ctx = img.getContext("2d", { alpha: false });

  const paint = () => {
    if (decoding || !nextFrame) return;
    const buf = nextFrame;
    nextFrame = null;
    decoding = true;
    // The frames are jpeg, except the sharper still that arrives when the page settles, which
    // is webp. createImageBitmap sniffs the container, so neither needs declaring.
    createImageBitmap(new Blob([buf]))
      .then((bitmap) => {
        decoding = false;
        if (stopped) { bitmap.close(); return; }
        if (img.width !== bitmap.width || img.height !== bitmap.height) {
          img.width = bitmap.width;
          img.height = bitmap.height;
        }
        ctx.drawImage(bitmap, 0, 0);
        lastFrame = buf;
        dropPoster();
        // Explicit: an ImageBitmap holds decoded pixels, and at 15fps waiting for the collector
        // is megabytes of garbage a second.
        bitmap.close();
        // A frame that arrived mid-decode is still waiting.
        if (nextFrame) requestAnimationFrame(paint);
      })
      .catch(() => {
        decoding = false;
      });
  };
  // A device short of memory ends the process that keeps the picture, and so does a graphics
  // driver that resets. The canvas comes back empty, and a page that stands still sends no
  // other frame, so the last one is drawn again.
  const redraw = () => {
    nextFrame ??= lastFrame;
    paint();
  };
  img.addEventListener("contextrestored", redraw);

  const showFrame = (buf) => {
    // Latest wins. A burst that arrives late shows its newest frame rather than replaying
    // every stale one behind it.
    nextFrame = buf;
    if (!terminal) {
      img.classList.remove("stale");
      live = true;
      setStatus("");
    }
    if (!decoding) requestAnimationFrame(paint);
  };

  const setTouch = (on) => {
    touch?.destroy();
    touch = on && ui?.touch ? createTouch({
      ...ui.touch, stage: ui.stage, canvas: img, frame: frameSize, driving: mode === "control", desktop: ui.surface === "desktop",
      send: sendJson, keyMessage, notify, ready: () => live,
    }) : null;
    touch?.connected();
  };

  const schedule = () => {
    if (stopped || attempt >= 6) {
      if (!stopped) fail("Lost the live view and could not get it back.", true);
      return;
    }
    // Exponential backoff with jitter, so a restarting browser is not hammered.
    const wait = Math.min(1000 * 2 ** attempt, 15000) * (0.5 + Math.random());
    attempt += 1;
    retry = setTimeout(() => void open(), wait);
  };

  const open = async () => {
    if (stopped) return;
    clearTimeout(retry);
    setStatus(attempt ? "Reconnecting to the live browser…" : "Connecting to the live browser…", "connecting");
    let ticket;
    try {
      // Tickets are single use and expire in a minute, so every reconnect mints a new one.
      ({ ticket } = await api(`/api/v1/browsers/${id}/viewer-ticket`, { method: "POST", body: { mode } }));
    } catch (e) {
      if (stopped) return;
      if (e.status === 401 || e.status === 403 || e.status === 404) {
        fail(`Cannot open the viewer: ${e.message}`, false);
        return;
      }
      schedule();
      return;
    }
    if (stopped) return;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    // The desktop is streamed no wider than this stage can show, in device pixels: a retina
    // stage gets the display's full width and sharp text, a small one does not pay for pixels
    // it would throw away. Read once per connection; reconnecting picks up a resized stage.
    // A phone zooms in on it, so it always gets the whole of it.
    const stagePx = ui?.stage && !ui.touch ? Math.ceil(ui.stage.getBoundingClientRect().width * (window.devicePixelRatio || 1)) : 0;
    const surfaceQuery = ui?.surface === "desktop" ? `desktop${stagePx ? `&width=${stagePx}` : ""}` : "tab";
    ws = new WebSocket(`${proto}://${location.host}/api/v1/browsers/${id}/view?ticket=${encodeURIComponent(ticket)}&surface=${surfaceQuery}`);

    ws.binaryType = "arraybuffer";
    ws.addEventListener("message", (ev) => {
      // Pictures arrive as binary and control messages as JSON. Base64 in JSON cost a third
      // more bytes on the wire and made this thread parse a 190 KB string fifteen times a
      // second, which is most of what "glitchy" was.
      if (typeof ev.data !== "string") {
        showFrame(ev.data);
        return;
      }
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return; // a frame we cannot read is not worth tearing the viewer down for
      }
      touch?.message(msg);
      if (msg.type === "frameMeta") {
        // The encoded frame can be smaller than the remote viewport, so this is the size clicks
        // are mapped through. It arrives only when it changes.
        sized(msg.width, msg.height);
        return;
      }
      if (msg.type === "hello") {
        if (msg.content && msg.content.width) sized(msg.content.width, msg.content.height);
        // Opened in a background tab: nobody is watching yet, so do not hold the browser up.
        if (document.visibilityState !== "visible") sendJson({ type: "visibility", visible: false });
        return;
      }
      if (msg.type === "tabs") {
        tabs = Array.isArray(msg.tabs) ? msg.tabs : [];
        // The server is authoritative: a tab we optimistically selected may have been closed
        // while the socket was down.
        activeTargetId = msg.activeTargetId || null;
        if (wantTargetId && !tabs.some((t) => t.targetId === wantTargetId)) wantTargetId = null;
        renderTabs();
        return;
      }
      if (msg.type === "viewport") {
        // The size Chrome actually granted, which may be smaller than asked for if the request
        // hit the screen. Record it so we letterbox honestly instead of pretending.
        sentSize = { w: msg.width, h: msg.height };
        resizePending = false;
        clearTimeout(unstick);
        return;
      }
      if (msg.type === "notice") {
        notify(String(msg.message || ""));
        return;
      }
      if (msg.type === "chooser") {
        ui?.onChooser?.(msg);
        return;
      }
      if (msg.type === "cursor") {
        // Without this the pointer stays an arrow over every link, and a click that lands
        // nowhere is indistinguishable from a click that landed on the wrong pixel.
        img.style.cursor = msg.cursor || "default";
        return;
      }
      // The server says "lease expired" here and the old client dropped it on the floor, so
      // the bar kept claiming CONTROLLING while the agent had already resumed.
      if (msg.type === "error") {
        if (msg.message === "lease expired" && mode === "control" && ui?.onControlLost) {
          terminal = true;
          ui.onControlLost();
          return;
        }
        fail(msg.message === "lease expired"
          ? "Your turn ran out and the agent has the browser again. Take control to carry on."
          : `The live view reported: ${msg.message}`, false);
      }
    });

    ws.addEventListener("open", () => {
      // A socket that opens but never delivers a frame used to burn the whole retry budget in
      // about 45 seconds, because only a frame reset the counter.
      attempt = 0;
      if (mode !== "control") return;
      // Order is load-bearing and TCP guarantees it on one socket. The heartbeat binds this
      // socket to the lease and nothing else is accepted until it lands; the server rebuilds
      // its target and screencast size from scratch on every socket, so both have to be
      // restated or a reconnect silently reverts them.
      sendJson({ type: "heartbeat", leaseToken, touch: Boolean(touch) });
      sentSize = null;
      sendTimes = [];
      measure(true);
      touch?.connected();
      if (wantTargetId) sendJson({ type: "selectTab", targetId: wantTargetId });
    });

    ws.addEventListener("close", (ev) => {
      clearInterval(beat);
      if (stopped) return;
      ui?.onChooserGone?.(true);
      if (ev.code === 1008) {
        if (!terminal) fail("Full browser is unavailable. Switch to Tab view or close the other full-browser viewer.", false);
        return;
      }
      if (ev.code === 1000) return; // a clean close is us navigating away
      if (live) setStatus("The live view dropped. Reconnecting…", "connecting");
      img.classList.add("stale");
      live = false;
      schedule();
    });

    ws.addEventListener("error", () => { /* close fires next and owns the retry */ });

    clearInterval(beat);
    // Watch mode has nothing to renew -- the server ignores a heartbeat that is not binding a
    // lease -- and it used to be the thing that kept a forgotten tab's browser alive forever.
    // A hidden tab is not a human watching, whatever the page inside is doing: a looping
    // video, a spinner or a polling SPA all produce frames with nobody in front of them, so
    // what the page is up to can never answer this. Visibility can.
    if (mode === "control") {
      beat = setInterval(() => {
        if (ws && ws.readyState === 1 && document.visibilityState === "visible") {
          ws.send(JSON.stringify({ type: "heartbeat", leaseToken }));
        }
      }, 15000);
    }

    if (mode !== "control") return;

    const send = sendJson;
    // A click dropped during a resize is recoverable. A click mapped against the size the
    // window used to be is not: it lands somewhere else on a live page.
    const at = (e) => (resizePending ? null : framePoint(img, e, frameSize));

    if (ui) {
      if (ui.urlInput) {
        ui.urlInput.onkeydown = (e) => {
          // The stage forwards keys to the remote page. This input must keep its own.
          e.stopPropagation();
          if (e.key === "Escape") { ui.urlInput.blur(); return; }
          if (e.key !== "Enter") return;
          const url = toUrl(ui.urlInput.value);
          if (!url) {
            notify(
              currentSearch().url
                ? "That is not an address."
                : "That is not an address, and search is off. Turn it on in the sidebar.",
            );
            return;
          }
          send({ type: "navigate", url });
          ui.urlInput.blur();
        };
        ui.urlInput.onfocus = () => ui.urlInput.select();
      }
      if (ui.backBtn) ui.backBtn.onclick = () => send({ type: "historyGo", delta: -1 });
      if (ui.fwdBtn) ui.fwdBtn.onclick = () => send({ type: "historyGo", delta: 1 });
      if (ui.reloadBtn) ui.reloadBtn.onclick = () => send({ type: "reload" });
      if (ui.newTabBtn) ui.newTabBtn.onclick = () => send({ type: "newTab" });
    }

    // `buttons` is the real mouse's state, so a hover reaches the page as a hover and a drag as a drag.
    img.onmousemove = (e) => { const p = at(e); if (p) send({ type: "mouse", event: "mouseMoved", buttons: e.buttons, ...p }); };
    img.onmousedown = (e) => {
      const p = at(e);
      if (!p) return;
      e.preventDefault();
      // Scrolling the picture into view here moves it under the mouse, and the release lands elsewhere.
      img.focus({ preventScroll: true });
      send({ type: "mouse", event: "mousePressed", button: CDP_BUTTON[e.button] || "left", buttons: e.buttons, clickCount: e.detail || 1, modifiers: mouseMods(e), ...p });
    };
    img.onmouseup = (e) => {
      const p = at(e);
      if (!p) return;
      send({ type: "mouse", event: "mouseReleased", button: CDP_BUTTON[e.button] || "left", buttons: e.buttons, clickCount: e.detail || 1, modifiers: mouseMods(e), ...p });
    };
    // Right-click belongs to the remote page, not to the dashboard's context menu.
    img.oncontextmenu = (e) => e.preventDefault();
    // The server has handled `scroll` all along; nothing was sending it, so an operator could
    // not reach an Allow button below the fold on the consent screen they took over for.
    img.onwheel = (e) => {
      const p = at(e);
      if (!p) return;
      e.preventDefault();
      send({ type: "scroll", ...p, deltaX: e.deltaX, deltaY: e.deltaY });
    };
  };

  const onKeyDown = (e) => {
    // Escape is the way out. Forwarding it and every other key from `window` is what let a
    // keystroke meant for the remote page activate a dashboard button instead.
    if (e.key === "Escape") { img.blur(); return; }
    // Paste is the one chord we must NOT swallow. preventDefault here would stop the browser
    // ever producing the `paste` event that carries the clipboard, and forwarding the
    // keystroke on its own is useless: the remote Chrome has its own empty clipboard.
    if ((e.ctrlKey || e.metaKey) && (e.key === "v" || e.key === "V")) return;
    e.preventDefault();
    e.stopPropagation();
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(keyMessage(e, false)));
  };
  const onKeyUp = (e) => {
    if (e.key === "Escape") return;
    if ((e.ctrlKey || e.metaKey) && (e.key === "v" || e.key === "V")) return;
    e.preventDefault();
    e.stopPropagation();
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(keyMessage(e, true)));
  };
  const releaseDesktopInput = () => { if (ui?.surface === "desktop") sendJson({ type: "releaseInputs" }); };

  /**
   * Paste. The remote Chrome has its own clipboard and it is empty, so forwarding Cmd+V would
   * paste nothing. The text comes off the local clipboard here and is typed into whatever has
   * focus over there.
   *
   * Read from the event rather than `navigator.clipboard.readText()`: the async clipboard API
   * needs a secure context, so it is simply absent when the dashboard is served over plain
   * http on anything but localhost, and it prompts for a permission this does not need.
   */
  const onPaste = (e) => {
    const text = e.clipboardData && e.clipboardData.getData("text/plain");
    if (!text) return;
    e.preventDefault();
    e.stopPropagation();
    if (!ws || ws.readyState !== 1) return;
    // Matches the server's cap, which differs by surface: the desktop types the text through
    // xdotool and stops at 2,048, the tab injects it and stops at 16,384. Send more and the
    // server rejects the whole paste, so nothing arrives at all. Truncating silently would be
    // worse than saying so.
    const limit = ui?.surface === "desktop" ? 2048 : 16384;
    const capped = text.length > limit ? text.slice(0, limit) : text;
    ws.send(JSON.stringify({ type: "paste", text: capped }));
    if (capped.length < text.length) notify(`Pasted the first ${capped.length} characters.`);
  };

  if (mode === "control") {
    // Scoped to the stage, so keys only leave the dashboard when the operator has deliberately
    // put focus on the browser they are driving.
    img.addEventListener("keydown", onKeyDown);
    img.addEventListener("keyup", onKeyUp);
    img.addEventListener("paste", onPaste);
    img.addEventListener("blur", releaseDesktopInput);
    img.addEventListener("mouseleave", releaseDesktopInput);
  }

  // Hidden tabs get their timers throttled to about once a minute, so coming back to the tab
  // could otherwise sit up to a minute short of the next beat with a 90-second lease running
  // down. Beat immediately on the way back in: if the lease is still alive this renews it, and
  // if it lapsed while you were away the server says so and the bar explains it.
  //
  // Watching or controlling, the server also hears which way it went: a hidden tab is not
  // someone watching, so it stops counting as attachment and the browser gets the short idle TTL.
  const onVisible = () => {
    if (stopped) return;
    const visible = document.visibilityState === "visible";
    // A phone leaves the page for the app with the code in it, so its turn is kept a while.
    sendJson({ type: "visibility", visible, ...(!visible && ui?.touch ? { hold: true } : {}) });
    if (!visible || mode !== "control") return;
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "heartbeat", leaseToken }));
  };
  document.addEventListener("visibilitychange", onVisible);

  viewer = {
    setTouch,
    cancel(keepControl = false) {
      setTouch(false);
      stopped = true;
      ui?.onChooserGone?.(false);
      document.removeEventListener("visibilitychange", onVisible);
      clearTimeout(retry);
      clearTimeout(unstick);
      clearTimeout(noticeTimer);
      clearTimeout(sizeDebounce);
      nextFrame = null;
      clearInterval(beat);
      if (observer) observer.disconnect();
      img.removeEventListener("contextrestored", redraw);
      img.removeEventListener("keydown", onKeyDown);
      img.removeEventListener("keyup", onKeyUp);
      img.removeEventListener("paste", onPaste);
      img.removeEventListener("blur", releaseDesktopInput);
      img.removeEventListener("mouseleave", releaseDesktopInput);
      try { ws && ws.close(keepControl ? 4000 : 1000, keepControl ? "switching view" : "navigated away"); } catch { /* already gone */ }
    },
    openExtensions() { sendJson({ type: "extensions" }); },
    /** What to give the page that asked with this id. No names is its picker being cancelled. */
    chooseFiles(asked, names) { sendJson({ type: "chooseFiles", id: asked, files: names }); },
    fitBrowser() { sendJson({ type: "fitBrowser" }); },
    /** Send one key to the remote page that the stage itself reserves. */
    sendKey(key, code) {
      if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: "key", event: "keyDown", key, code }));
        ws.send(JSON.stringify({ type: "key", event: "keyUp", key, code }));
      }
    },
  };

  await open();
}

/**
 * What can reach my browsers right now, and should it? That is the only question this page is
 * open for, and the table used to make the reader derive the answer: a revoked agent carried a
 * full-weight row -- same ink, same buttons -- so twelve rows read as twelve live credentials
 * until you scanned a Status column to find out otherwise. Live agents are the table now;
 * revoked ones fold away behind their own count, reachable but not counted as inventory.
 */
/** A ⋯ button that opens a row's actions, hung from its right edge. */
function moreButton(label, items) {
  return h("button", {
    class: "btn icon-only xs row-more", type: "button", "aria-label": label, "aria-haspopup": "menu", title: label,
    onClick: (e) => {
      e.stopPropagation();
      const r = e.currentTarget.getBoundingClientRect();
      showMenu(r.right, r.bottom + 4, items(), label, { align: "end", above: r.top - 4 });
    },
  }, icon(ICON_MORE));
}

async function copyValue(text, what) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${what} copied`, { detail: text });
  } catch {
    flash(`Could not copy. Select it and copy it by hand: ${text}`);
  }
}

/** The empty state for a whole page: what the page is for, and the one action that starts it. */
function emptyState(title, text, action, glyph) {
  return h("div", { class: "empty boxed" },
    glyph ? h("span", { class: "tile" }, icon(glyph)) : null,
    h("h2", {}, title),
    ...[text].flat().map((line) => h("p", { class: "sub" }, line)),
    action ? h("div", { class: "empty-actions" }, action) : null);
}

function initial(name) {
  return (name.trim()[0] || "?").toUpperCase();
}

async function agentsView() {
  // created_at DESC is the server's order and it is not the order anyone triages in. Five
  // connectors called "OpenCode" on 127.0.0.1 are one list item repeated five times until
  // recency separates them, so the most recently used comes first and never-used sinks.
  const seen = (a) => (a.lastSeenAt ? Date.parse(a.lastSeenAt) : 0);
  const byRecency = (x, y) => seen(y) - seen(x);
  const active = state.agents.filter((a) => a.enabled).sort(byRecency);
  const revoked = state.agents.filter((a) => !a.enabled).sort(byRecency);

  // The server names an OAuth agent "<client> (connector)", so with a Kind column the word
  // landed twice in every row. The kind belongs under the name, next to the host it came from.
  const isConnector = (a) => a.labels?.kind === "connector";
  const displayName = (a) => (isConnector(a) ? a.name.replace(/\s*\(connector\)$/, "") : a.name);
  const origin = (a) => (isConnector(a) ? `OAuth connector · ${a.labels.client_host || "unknown host"}` : "Token agent");
  const owned = (a) => state.browsers.filter((b) => b.owner?.type === "agent" && b.owner.id === a.id).length;

  // What it may do beyond its own browsers, by name. A count of scopes answered nothing: the
  // question on this page is whether an agent can copy logins or open tunnels, not how many
  // strings its token carries.
  const extras = (a) => {
    const held = state.permissions.filter((p) => a.scopes.includes(p.scope)).map((p) => p.label);
    if (!held.length) return h("span", { class: "sub" }, "Its own browsers only");
    const shown = held.slice(0, 2);
    return h("div", { class: "chips" },
      ...shown.map((label) => h("span", { class: "chip" }, label)),
      held.length > shown.length ? h("span", { class: "chip", title: held.slice(2).join(", ") }, `+${held.length - shown.length}`) : null);
  };

  const row = (a) => {
    const name = displayName(a);
    // Active within the last five minutes: a session that is plainly in use right now.
    const live = a.enabled && a.lastSeenAt && Date.now() - Date.parse(a.lastSeenAt) < 5 * 60e3;
    const cap = a.maxBrowsers > 0 ? h("span", { class: "sub" }, ` of ${a.maxBrowsers}`) : null;
    return h("tr", {
      class: a.enabled ? "click-row" : "revoked-row",
      // The name is the keyboard's way in; the row is a bigger target for the pointer.
      onClick: (e) => { if (a.enabled && !e.target.closest("button, a")) void editPermissions(a); },
    },
      h("td", {}, h("div", { class: "cell-main" },
        h("span", { class: "avatar sq", "aria-hidden": "true" }, initial(name)),
        h("div", { class: "cell-text" },
          a.enabled
            ? h("button", { class: "cell-t linklike", type: "button", onClick: () => editPermissions(a) }, name)
            : h("span", { class: "cell-t" }, name),
          h("div", { class: "cell-d" }, origin(a))))),
      h("td", {}, extras(a)),
      h("td", { class: "num" }, String(owned(a)), cap),
      // A raw ISO timestamp made the reader subtract dates to answer "is this one still in
      // use?". The exact value stays on the title for when it is actually wanted.
      h("td", { title: a.lastSeenAt || false },
        h("span", { class: "seen" }, h("span", { class: `seen-dot${live ? " live" : ""}`, "aria-hidden": "true" }),
          a.lastSeenAt ? ago(a.lastSeenAt) : "Never used")),
      h("td", { class: "r" }, a.enabled
        ? moreButton(`More actions for ${name}`, () => [
            { label: "Permissions…", onSelect: () => editPermissions(a) },
            // A connector has no dashboard token to rotate; its credentials come from the grant.
            isConnector(a) ? null : { label: "Replace token…", onSelect: () => rotate(a.id) },
            { label: "Copy agent ID", onSelect: () => copyValue(a.id, "Agent ID") },
            "-",
            { label: "Revoke…", danger: true, onSelect: () => toggleAgent(a) },
          ])
        // "Enable" read as an undo for Revoke. It is not: the token is gone for good.
        : h("button", { class: "btn sm", type: "button", onClick: () => toggleAgent(a) }, "Re-enable")),
    );
  };

  const table = (list, label) =>
    h("div", { class: "table-wrap panel", tabindex: "0", role: "region", "aria-label": label },
      h("table", { class: "table rows" },
        h("thead", {}, h("tr", {},
          h("th", { scope: "col" }, "Agent"),
          h("th", { scope: "col" }, "Also allowed"),
          h("th", { scope: "col", class: "num" }, "Browsers"),
          h("th", { scope: "col" }, "Last seen"),
          // An unlabelled column reads as nothing at all in a screen reader's table summary.
          h("th", { scope: "col", class: "r" }, h("span", { class: "visually-hidden" }, "Actions")))),
        h("tbody", {}, ...list.map(row))));

  const loaded = Boolean(state.data.agents.loadedAt);
  layout([
    h("div", { class: "top" },
      h("div", {},
        h("h1", {}, "Agents"),
        h("div", { class: "sub" }, "MCP clients and OAuth connectors that can drive browsers here.")),
      loaded && state.agents.length === 0 ? null
        : h("button", { class: "btn primary", disabled: !loaded, onClick: createAgent }, "New agent")),
    dataNotice("agents", "agents"),
    active.length
      ? table(active, "Active agents")
      : !loaded ? null
        : state.agents.length === 0
          ? emptyState("No agents yet", [
              "Create an agent to give an MCP client such as Claude Code or Codex a token.",
              "OAuth connectors such as claude.ai appear here by themselves once you approve them."],
              h("button", { class: "btn primary", type: "button", onClick: createAgent }, "New agent"), ICON_BOT)
          : emptyState("Nothing can reach your browsers", "Every agent here has been revoked. Re-enable one below, or create a new one.", null, ICON_BOT),
    // Closed by default: these are history. The count is on the summary so the page never hides
    // the fact that they exist.
    revoked.length
      ? h("details", { class: "setting-more plain revoked" },
          h("summary", {}, `Revoked · ${revoked.length}`),
          h("p", {}, "These stop at their next request. Re-enabling brings the row back but not the token: a plain agent then needs a new token, and a connector has to authorize again."),
          table(revoked, "Revoked agents"))
      : null,
    // Five lines of token policy sat above the table and answered nothing anyone arrives with.
    // A rule you read once belongs at the foot of the page.
    active.length ? h("p", { class: "sub sec-foot" },
      "A token is shown once, when you create or replace it, because the server keeps only its hash. Revoking stops the agent at its next request.") : null,
  ]);
}

async function seedsView() {
  const canUpdate = eligibleProfileBrowsers().length > 0 && !state.data.browsers.error;
  const siteTag = (site) => site.state === "needs_sign_in"
    ? h("span", { class: "tag warn" }, "Sign-in needed")
    : site.lastConfirmedAt
      ? h("span", { class: "tag ok", title: `Last confirmed ${ago(site.lastConfirmedAt)}, before the profile was saved` }, "Confirmed")
      : h("span", { class: "tag", title: site.state === "expected" ? "Copied from another profile and never confirmed" : "Recorded by hand and never observed" }, "Not checked");

  const card = (s) => {
    const sites = s.signedInSites || [];
    const shown = sites.slice(0, 4);
    const meta = [s.metadata?.project, s.metadata?.purpose].filter(Boolean).join(" · ");
    const saved = s.updated_at || s.created_at;
    return h("article", { class: "ocard" },
      h("div", { class: "ocard-h" },
        h("div", { class: "ocard-title" }, h("h2", {}, s.name), meta ? h("div", { class: "sub" }, meta) : null),
        moreButton(`More actions for ${s.name}`, () => [
          { label: "Edit recorded sites…", onSelect: () => editSeedSites(s) },
          canUpdate ? { label: "Update from a browser…", onSelect: () => saveProfileTemplate(null, s) } : null,
          "-",
          { label: "Delete…", danger: true, onSelect: () => deleteSavedProfile(s) },
        ])),
      sites.length
        ? h("ul", { class: "ocard-rows", "aria-label": `Sites recorded in ${s.name}` },
            ...shown.map((site) => h("li", {},
              h("span", { class: "ocard-row-t" }, site.name, h("span", { class: "mono sub" }, site.origin.replace(/^https?:\/\//, ""))),
              siteTag(site))),
            sites.length > shown.length ? h("li", { class: "sub" },
              h("button", { class: "linklike", type: "button", onClick: () => editSeedSites(s) }, `and ${sites.length - shown.length} more`)) : null)
        : h("div", { class: "ocard-none sub" }, "No sites recorded. It may still hold logins. ",
            h("button", { class: "linklike", type: "button", onClick: () => editSeedSites(s) }, "Record one")),
      h("div", { class: "ocard-foot" },
        saved ? h("span", { title: saved }, `Saved ${ago(saved)}`) : h("span", {}),
        h("button", { class: "btn sm", type: "button", "aria-label": `Create browser from ${s.name}`, onClick: () => createFromTemplate(s) },
          icon(ICON_PLUS), "Create browser")));
  };

  const loaded = Boolean(state.data.seeds.loadedAt);
  layout([
    h("div", { class: "top" },
      h("div", {},
        h("h1", {}, "Saved profiles"),
        h("div", { class: "sub" }, "Logins you can start new browsers from. Each new browser gets its own copy; nothing flows back unless you update the profile."))),
    dataNotice("seeds", "saved profiles"),
    dataNotice("browsers", "profile sources"),
    state.seeds.length
      ? h("div", { class: "ogrid" }, ...state.seeds.map(card))
      : !loaded ? null
        : emptyState("No saved profiles yet", [
            "Open a browser and sign in to the sites you need. Then, on its Settings tab, choose Save as profile. You do not need to stop it first."],
            h("button", { class: "btn", type: "button", onClick: () => go("/") }, "Go to browsers"), ICON_LAYERS),
    state.seeds.length ? h("p", { class: "sub sec-foot" },
      "Recorded sites are sign-ins that were detected or reported, not every saved login. A missing site does not mean a login was lost.") : null,
    state.seeds.length && !canUpdate && state.data.browsers.loadedAt ? h("p", { class: "sub sec-foot" },
      "Updating a saved profile needs a browser on this instance. Linked browsers and worker browsers cannot be profile sources.") : null,
  ]);
}

/**
 * Correct what a saved profile says it carries.
 *
 * Detection runs in a browser, and a saved profile is a directory: whatever the source missed at
 * snapshot time was missed for every copy made afterwards. The only fix was Update saved profile,
 * which republishes the entire snapshot from a live browser to correct one name — so in practice
 * the list stayed wrong, and agents picked profiles from it.
 *
 * Each change posts on its own and the list repaints from the server, because a form with a Save
 * button would let an operator remove three sites, hit Escape, and not know which of those stuck.
 */
function editSeedSites(seed) {
  let sites = [...(seed.signedInSites || [])];
  let touched = false;
  const body = h("div", { class: "site-access" });
  const error = h("div", { class: "err", role: "alert" });

  async function run(fn, focusAdd = false) {
    error.textContent = "";
    try {
      await fn();
      touched = true;
      paint(focusAdd);
    } catch (e) {
      error.textContent = e.message;
    }
  }

  const save = (site, focusAdd = false) => run(async () => {
    const result = await api(`/api/v1/seeds/${seed.id}/sites`, { method: "POST", body: site });
    sites = result.seed?.signedInSites || sites;
  }, focusAdd);

  const drop = (site) => run(async () => {
    await api(`/api/v1/seeds/${seed.id}/sites`, { method: "DELETE", body: { origin: site.origin } });
    sites = sites.filter((entry) => entry.origin !== site.origin);
  });

  function paint(focusAdd = false) {
    const origin = h("input", { id: "seed-site-origin", type: "text", placeholder: "mobbin.com", maxlength: "2048", autocomplete: "off" });
    const name = h("input", { id: "seed-site-name", type: "text", placeholder: "Optional — defaults to the hostname", maxlength: "80", autocomplete: "off" });
    body.replaceChildren(
      sites.length
        ? h("ul", { class: "site-list" }, ...sites.map((site) => h("li", {},
            h("div", { class: "site-main" },
              h("strong", {}, site.name),
              h("span", { class: "mono" }, site.origin),
              // Four provenances, and only one of them is an observation. A hand-written entry
              // never gets a timestamp, so it must never borrow the sentence that has one.
              h("span", { class: "sub" },
                site.state === "needs_sign_in"
                  ? "Sign-in needed"
                  : site.lastConfirmedAt
                    ? `Last confirmed ${ago(site.lastConfirmedAt)}, before this profile was saved`
                    : site.state === "expected"
                      ? "Copied from another profile · never confirmed"
                      : "Recorded here · never observed"),
            ),
            h("div", { class: "row site-actions" },
              site.state === "needs_sign_in"
                ? h("button", { class: "btn tiny", onClick: () => save({ origin: site.origin, name: site.name, state: "confirmed" }) }, "Signed in")
                : h("button", { class: "btn tiny", onClick: () => save({ origin: site.origin, name: site.name, state: "needs_sign_in" }) }, "Needs sign-in"),
              h("button", { class: "btn tiny danger", "aria-label": `Remove ${site.name}`, onClick: () => drop(site) }, "Remove"),
            ),
          )))
        : h("div", { class: "sub" }, "Nothing recorded. The snapshot may still carry logins; this list is only what was noticed when it was saved."),
      h("form", { class: "seed-site-add", onSubmit: (e) => { e.preventDefault(); save({ origin: origin.value.trim(), name: name.value.trim() || undefined, state: "confirmed" }, true); } },
        h("label", { for: "seed-site-origin" }, "Website"),
        origin,
        h("label", { for: "seed-site-name" }, "Service name"),
        name,
        h("button", { class: "btn", type: "submit" }, "Record site")),
    );
    if (focusAdd) origin.focus();
  }

  paint();
  openModal(`Recorded sites · ${seed.name}`, (close) => [
    h("h2", {}, "Recorded sites"),
    h("p", { class: "sub" }, `What ${seed.name} claims to carry. Agents read this list to choose a profile, and a new browser starts from it with every site marked not yet checked. Editing it changes no stored login and copies no cookies.`),
    body,
    error,
    h("div", { class: "row modal-foot" }, h("button", { class: "btn primary", type: "button", onClick: () => close() }, "Done")),
  ], () => { if (touched) void render(); });
}

/**
 * Everything an agent may do beyond its own browsers, in one editor. Saved profiles and lending
 * used to be two editors with their own wording, and the tunnel permission had none.
 *
 * Neither lending permission is needed to ask YOU for one of your browsers: that goes through
 * the requests panel on Browsers and an approval there is the whole permission. They are about
 * agents lending to each other behind your back, so they stay off unless you say otherwise.
 */
async function editPermissions(agent) {
  if (!state.permissions.length) { flash("Permissions did not load. Reload the page and try again."); return; }
  // The legend reads straight into each box: "Also allow it to / Load saved profiles".
  const answers = await askFor(`Permissions · ${agent.name}`, [
    { name: "scopes", kind: "scopes", label: "Also allow it to", value: agent.scopes },
  ], "Save permissions", async (values) => {
    await api(`/api/v1/agents/${agent.id}`, { method: "PATCH", body: { scopes: scopesWith(agent.scopes, values.scopes) } });
  });
  // A live session re-reads its scopes on every request (mcp.ts), so nothing has to reconnect --
  // which is the first thing to wonder after taking a permission away from a running agent.
  if (answers) { await render(); flash(`Permissions saved for ${agent.name}. They apply from its next request, with the same token.`, true); }
}

async function deleteSavedProfile(profile) {
  if (!(await confirmDialog({ title: `Delete ${profile.name}?`, action: "Delete saved profile", danger: true, typeName: profile.name,
    body: ["This removes the reusable snapshot and its metadata. Existing browsers and their logins stay unchanged. You will no longer be able to create browsers from this saved profile.", "This cannot be undone."] }))) return;
  await act(async () => {
    const result = await api(`/api/v1/seeds/${profile.id}`, { method: "DELETE", body: { confirmName: profile.name } });
    await render();
    flash(result.cleanupPending
      ? `${profile.name} removed from saved profiles. Disk cleanup is pending and will retry automatically. Existing browsers were not changed.`
      : `${profile.name} deleted. Existing browsers and their logins were not changed.`, !result.cleanupPending);
  });
}

async function createFromTemplate(template) {
  return createBrowser(template.id);
}

/**
 * Workers: other services running this image, which run browsers for this instance.
 *
 * One page, because there is one thing to decide here and it is rare: whether this instance
 * needs another host. The day-to-day question, which host a browser is on, is answered on
 * the browser itself.
 */
async function workersView() {
  const workers = state.workers || [];
  const status = (w) => w.problem
    ? [h("span", { class: "pill warn" }, h("span", { class: "pill-dot" }), w.online ? "Wrong release" : "Not answering"),
        h("div", { class: "cell-d" }, w.problem)]
    : h("span", { class: "pill ok" }, h("span", { class: "pill-dot" }), "Online");
  const processes = (w) => w.pids
    ? h("div", { class: "meterline-wrap" },
        h("span", { class: `meterline${w.pids.current / w.pids.max > 0.85 ? " warn" : ""}`, "aria-hidden": "true" },
          h("i", { style: `width:${Math.min(100, (w.pids.current / w.pids.max) * 100).toFixed(1)}%` })),
        h("span", { class: "num sub" }, `${w.pids.current.toLocaleString()} of ${w.pids.max.toLocaleString()}`))
    : h("span", { class: "sub" }, "No limit");
  const row = (w) => h("tr", {},
    h("td", {}, h("div", { class: "cell-main" },
      h("span", { class: "tile", "aria-hidden": "true" }, icon(ICON_SERVER)),
      h("div", { class: "cell-text" },
        h("span", { class: "cell-t" }, w.name),
        h("div", { class: "cell-d mono" }, `${w.version || "unknown release"} · ${w.url}`)))),
    h("td", {}, status(w)),
    h("td", {}, processes(w)),
    h("td", { class: "num" }, String(w.browsers), h("div", { class: "cell-d" }, `${w.running} running`)),
    h("td", { class: "r" },
      h("button", { class: "btn sm", type: "button", disabled: w.browsers > 0,
        title: w.browsers > 0 ? "Move or delete its browsers first" : false,
        onClick: () => act(() => removeWorker(w)) }, "Remove")),
  );
  const loaded = Boolean(state.data.workers.loadedAt);
  layout([
    h("div", { class: "top" },
      h("div", {},
        h("h1", {}, "Workers"),
        h("div", { class: "sub" }, "Other services that run browsers for this instance, each within its own process limit.")),
      loaded && !workers.length ? null
        : h("button", { class: "btn primary", type: "button", disabled: !loaded, onClick: () => act(addWorker) }, "Add worker")),
    dataNotice("workers", "workers"),
    workers.length
      ? h("div", { class: "table-wrap panel", tabindex: "0", role: "region", "aria-label": "Workers" },
          h("table", { class: "table rows" },
            h("thead", {}, h("tr", {},
              h("th", { scope: "col" }, "Worker"),
              h("th", { scope: "col" }, "Status"),
              h("th", { scope: "col" }, "Processes"),
              h("th", { scope: "col", class: "num" }, "Browsers"),
              h("th", { scope: "col", class: "r" }, h("span", { class: "visually-hidden" }, "Actions")))),
            h("tbody", {}, ...workers.map(row))))
      : !loaded ? null
        : emptyState("This instance runs every browser itself", [
            "Add a worker when the host’s process limit is what stops another browser from starting.",
            ["A worker is this same image with ", h("code", {}, "TALLYLAMP_JOIN"), " set, in the same Railway project."]],
            h("button", { class: "btn primary", type: "button", onClick: () => act(addWorker) }, "Add worker"), ICON_SERVER),
    h("details", { class: "setting-more plain" },
      h("summary", {}, "How a worker fits in"),
      h("p", {}, "A worker runs this same image with one setting, TALLYLAMP_JOIN. It has no dashboard and no agents of its own. This instance starts, drives and stops its browsers over your project’s private network, so both must be in the same Railway project and on the same release."),
      h("p", {}, "A new browser stays on this instance while it has room, and goes to a worker when it has not. To move one, open its Settings tab and choose Move… beside Runs on. A running browser stops for the copy and starts again on the new host. Everything works there as it does here, apart from saving it as a saved profile.")),
  ]);
}

async function addWorker() {
  const made = await api("/api/v1/workers/join-tokens", { method: "POST" });
  const before = new Set((state.workers || []).map((w) => w.id));
  revealToken("Add a worker", made.token, {
    note: "In this same Railway project, choose New, then Template, and pick Tallylamp Worker. Paste this token as TALLYLAMP_JOIN. The token adds one worker and expires in an hour.",
    wait: {
      pending: "Listening for the new worker. This updates by itself.",
      check: async () => {
        await loadDataset("workers");
        return (state.workers || []).find((w) => !before.has(w.id)) || null;
      },
      done: (w) => [`${w.name} joined`, "New browsers go to it once this instance is full."],
      onClose: () => { if (route().name === "workers") void workersView(); },
    },
  });
}

async function removeWorker(w) {
  if (!(await confirmDialog({ title: `Remove ${w.name}?`, action: "Remove worker", danger: true,
    body: "It stops answering to this instance. Delete its Railway service as well, or it will keep running and keep failing to start." }))) return;
  await api(`/api/v1/workers/${w.id}`, { method: "DELETE" });
  flash(`${w.name} removed.`, true);
  await refresh();
  void workersView();
}

/**
 * Gateways: computers of the operator's that browsers can reach the web from.
 *
 * Some sites refuse a datacenter address before anyone touches the page, and accept the same
 * browser arriving from a home connection. Adding a gateway is rare and deliberate, so this is a
 * set of cards and one button. Which browser uses which gateway is set on the browser.
 */
async function gatewaysView() {
  const gateways = state.gateways || [];
  const where = (g) => [g.remoteAddress ? `Connected from ${g.remoteAddress}` : "Connected", g.client?.hostname].filter(Boolean).join(" · ");
  const card = (g) => h("article", { class: "ocard" },
    h("div", { class: "ocard-h" },
      h("span", { class: `tile${g.online ? " ok" : ""}`, "aria-hidden": "true" }, icon(ICON_ROUTER)),
      h("div", { class: "ocard-title" },
        h("h2", {}, g.name),
        h("div", { class: "sub" }, g.online ? where(g)
          : g.lastSeenAt ? `Last seen ${ago(g.lastSeenAt)}` : "Never connected. Run its command on that computer.")),
      g.online
        ? h("span", { class: "pill ok" }, h("span", { class: "pill-dot live" }), "Connected")
        : h("span", { class: "pill warn" }, h("span", { class: "pill-dot" }), "Not connected")),
    // Traffic means nothing until the computer has connected once.
    g.online || g.lastSeenAt ? h("div", { class: "ocard-stat" },
      h("div", { class: "sub" }, "Received"),
      h("div", { class: "stat num" }, megabytes(g.bytesDown)),
      h("div", { class: "sub" }, `${megabytes(g.bytesUp)} sent`)) : null,
    h("div", { class: "ocard-foot" },
      h("span", {}, g.browsers.length ? `Used by ${g.browsers.map((b) => b.name).join(", ")}` : "No browser uses it yet"),
      h("button", { class: "btn sm", type: "button", disabled: g.browsers.length > 0,
        title: g.browsers.length > 0 ? "Switch its browsers to another connection first" : false,
        onClick: () => act(() => removeGatewayUi(g)) }, "Remove")));
  const loaded = Boolean(state.data.gateways.loadedAt);
  layout([
    h("div", { class: "top" },
      h("div", {},
        h("h1", {}, "Gateways"),
        h("div", { class: "sub" }, "Computers of yours that browsers can reach the web from, so sites see your connection instead of this host’s.")),
      loaded && !gateways.length ? null
        : h("button", { class: "btn primary", type: "button", disabled: !loaded, onClick: () => act(addGatewayUi) }, "Add gateway")),
    dataNotice("gateways", "gateways"),
    gateways.length
      ? h("div", { class: "ogrid" }, ...gateways.map(card))
      : !loaded ? null
        : emptyState("No gateways yet", [
            "Some sites judge the address a browser comes from before anyone touches the page. From a datacenter, Cloudflare can show a check that a person at the viewer cannot pass, and a signed-in ChatGPT can refuse to load. Through a gateway, the same browser arrives from your own connection."],
            h("button", { class: "btn primary", type: "button", onClick: () => act(addGatewayUi) }, "Add gateway"), ICON_ROUTER),
    h("div", { class: "callout" }, icon(ICON_SHIELD),
      h("div", {},
        h("p", {}, h("strong", {}, "What a gateway can reach. "),
          "Tallylamp checks every address first and hands the gateway only public ones. The gateway refuses its own network on top: your router, your other devices, and anything on a VPN or Tailscale. HTTPS stays encrypted from the browser to the site, so the gateway passes on bytes it cannot read. It does see which sites are visited, and when."),
        h("p", {}, "A browser on a gateway works only while that computer is awake and running the command. It never falls back to this host’s connection. Pages load at your connection’s upload speed. Gateways work for browsers on the main instance, not on workers."))),
  ]);
}

/**
 * Settings: this dashboard's preferences, and how this instance is set up. Theme and search used
 * to live only in the account menu, and Security was a page of its own that could change
 * nothing. They sit together here, where every admin tool keeps them.
 */
const SETTINGS_SECTIONS = [
  ["preferences", "Preferences", ICON_SLIDERS],
  ["security", "Security", ICON_SHIELD],
  ["files", "Files", ICON_FOLDER],
  ["instance", "Instance", ICON_SERVER],
  ["account", "Account", ICON_USER],
];

function settingsSection() {
  const wanted = route().section;
  return SETTINGS_SECTIONS.some(([id]) => id === wanted) ? wanted : "preferences";
}

async function settingsView() {
  // The old address keeps working, and lands on the section that replaced it.
  if (location.pathname.startsWith("/security")) history.replaceState({}, "", "/settings/security");
  const section = settingsSection();
  // A section that does not exist shows Preferences, so the address should say that too.
  const shown = section === "preferences" ? "/settings" : `/settings/${section}`;
  if (location.pathname !== shown && location.pathname !== "/settings/preferences") history.replaceState({}, "", shown);
  const label = SETTINGS_SECTIONS.find(([id]) => id === section)[1];
  document.title = `${label} · Settings · Tallylamp`;
  const body = { preferences: preferencesSection, security: securitySection, files: filesSection, instance: instanceSection, account: accountSection }[section]();
  layout([
    h("div", { class: "top" },
      h("div", {},
        h("h1", {}, "Settings"),
        h("div", { class: "sub" }, "Preferences for this dashboard, and how this instance is set up."))),
    h("div", { class: "settings-page" },
      h("nav", { class: "subnav", "aria-label": "Settings" },
        ...SETTINGS_SECTIONS.map(([id, name, paths]) => h("a", {
          href: `/settings/${id}`, class: "subnav-item", "aria-current": id === section ? "page" : false,
          // A section switch needs no fresh data, so it skips the full reload a route change does.
          onClick: (e) => {
            e.preventDefault();
            if (id === section) return;
            history.pushState({}, "", `/settings/${id}`);
            void settingsView();
            // The whole page was rebuilt; keep the keyboard on the item it just chose.
            document.querySelector('.subnav-item[aria-current="page"]')?.focus();
          },
        }, icon(paths), h("span", {}, name)))),
      h("div", { class: "settings-body" }, ...[body].flat().filter(Boolean))),
  ]);
}

function preferencesSection() {
  const theme = currentTheme();
  const options = [["system", "Match the system"], ["light", "Light"], ["dark", "Dark"]];
  // Radio cards with a roving tab stop: one Tab reaches the group, arrows choose, as in the
  // browser page's Connection choice.
  const cards = options.map(([id, name]) => h("button", {
    type: "button", class: "theme-card", role: "radio", "aria-checked": String(theme === id),
    tabindex: theme === id ? "0" : "-1", "data-theme-id": id,
    onClick: () => choose(id),
  }, h("span", { class: `theme-prev ${id}`, "aria-hidden": "true" }, h("i"), h("b")), h("span", { class: "theme-name" }, name)));
  const group = h("div", { class: "theme-cards", role: "radiogroup", "aria-label": "Theme",
    onKeydown: (e) => {
      const i = cards.indexOf(document.activeElement);
      if (i < 0) return;
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      if (!step) return;
      e.preventDefault();
      const next = cards[(i + step + cards.length) % cards.length];
      next.focus();
      choose(next.dataset.themeId);
    } }, ...cards);
  function choose(id) {
    applyTheme(id);
    for (const c of cards) {
      const on = c.dataset.themeId === id;
      c.setAttribute("aria-checked", String(on));
      c.tabIndex = on ? 0 : -1;
    }
  }

  const search = currentSearch();
  const engines = h("div", { class: "settings", role: "radiogroup", "aria-label": "Address bar search" },
    ...SEARCHES.map((engine) => {
      const input = h("input", { type: "radio", name: "search-engine", value: engine.id, checked: engine.id === search.id ? "checked" : false,
        onChange: () => {
          setSearch(engine.id);
          toast("Address bar search changed", { detail: engine.id === "off" ? "Typing a phrase will no longer search." : `Phrases you type go to ${engine.label}.` });
        } });
      return h("label", { class: "setting radio-row" }, input,
        h("span", { class: "setting-name" }, engine.id === "off" ? "Off" : engine.label),
        engine.id === "off" ? h("span", { class: "sub" }, "The address bar takes only addresses") : null);
    }));

  return [
    pageSection("Appearance", null, group),
    pageSection("Address bar search", "When you have control and type a phrase", engines),
    pageSection("Keyboard", null, h("div", { class: "settings" },
      settingRow("Shortcuts", `Press ? anywhere for the list. G then a letter goes to a page; ${MOD_KEY} K searches.`,
        h("button", { class: "btn", type: "button", onClick: shortcutsDialog }, "Show shortcuts")))),
  ];
}

function securitySection() {
  // refresh() uses allSettled, so a failed /status leaves state.status null while every other
  // view still renders. Falling through to the falsy branches printed "Private network:
  // blocked" and "OAuth connectors: turned off" as fact, from no data at all. On the one page
  // an operator opens to check a containment property before trusting it with a bank login,
  // an unknown must never render as the safe answer.
  if (!state.status) return dataNotice("status", "security state") || h("p", { class: "sub" }, "Loading…");
  const s = state.status;
  const unknown = ["warn", "Unknown"];
  const item = ([tone, value], title, text) => h("div", { class: "setting status-row" },
    h("span", { class: `status-ic ${tone}`, "aria-hidden": "true" }, icon(tone === "ok" ? ICON_SHIELD : tone === "warn" ? ICON_ALERT : ICON_INFO)),
    h("div", { class: "setting-text" },
      h("div", { class: "setting-name" }, title, h("span", { class: `pill ${tone}` }, value)),
      h("div", { class: "sub" }, text)));
  return [
    pageSection("Containment", "Read-only. Set by environment variables.", h("div", { class: "settings" },
      // auto falls back to no sandbox on a host without user namespaces, so it is not the safe answer.
      item(s.sandbox === undefined ? unknown : { on: ["ok", "Required"], off: ["warn", "Off"] }[s.sandbox] || ["idle", "Automatic"], "Chrome sandbox",
        s.sandbox === "off" ? "Chrome's renderer sandbox is turned off on this host."
          : s.sandbox === "on" ? "Chrome runs its renderers in its own sandbox, and a browser will not start without one."
            : "Chrome runs its renderers in its own sandbox where the host allows it. A browser's Details panel shows whether it got one."),
      item(s.allowPrivateNetwork === undefined ? unknown : s.allowPrivateNetwork ? ["warn", "Allowed"] : ["ok", "Blocked"], "Private network",
        "Outbound traffic goes through a proxy that resolves DNS first, then refuses private, link-local and metadata addresses."),
      item(["ok", "Loopback only"], "DevTools port",
        "Chrome's debugging port listens on 127.0.0.1, so nothing outside this container can drive it directly."),
      item(["ok", "Single use · 60 s"], "Viewer tickets",
        "The live view is served on this same public origin. What guards it is the ticket, and each one works once, for one browser, for sixty seconds."),
      item(["ok", "Kept out"], "Secrets in Chrome",
        "Chrome starts from an allowlisted environment, so ADMIN_SECRET and agent tokens are not in the process it runs as."),
      item(s.oauth === undefined ? unknown : s.oauth ? ["idle", "Accepted"] : ["ok", "Refused"], "OAuth connectors",
        s.oauth ? "Anyone who can reach this address can ask to connect. You approve each one on a consent page." : "Clients such as claude.ai cannot connect. Agents use tokens you create."),
      item(["ok", "Recorded"], "Takeovers",
        "Every takeover is written to the audit log, and a forced one records who was displaced."))),
    h("div", { class: "callout" }, icon(ICON_INFO),
      h("p", {}, h("strong", {}, "What this does not cover. "),
        "None of this limits what an agent does once it is inside a session you signed in to. Give control to agents you trust with those accounts.")),
  ];
}

function instanceSection() {
  if (!state.status) return dataNotice("status", "instance details") || h("p", { class: "sub" }, "Loading…");
  const s = state.status;
  const pids = s.host?.pids;
  const kv = (...pairs) => h("dl", { class: "kv" }, ...pairs.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));
  return [
    pageSection("This instance", null, h("div", { class: "panel panel-b" }, kv(
      ["Version", h("span", { class: "inline" }, h("span", { class: "mono" }, s.version ? `v${s.version}` : "Unknown"))],
      ["Address", h("span", { class: "inline" }, h("span", { class: "mono" }, location.origin),
        h("button", { class: "btn icon-only xs", type: "button", "aria-label": "Copy address", title: "Copy address", onClick: () => copyValue(location.origin, "Address") }, icon(ICON_COPY)))],
      ["Browsers", s.running === undefined ? "Unknown"
        : s.maxBrowsers ? `${s.running} running · ${s.occupiedSlots ?? s.running} of ${s.maxBrowsers} slots in use` : `${s.running} running · no cap`],
      ["Processes", pids
        ? h("span", { class: "meterline-wrap" },
            h("span", { class: `meterline${pids.current / pids.max > 0.85 ? " warn" : ""}`, "aria-hidden": "true" },
              h("i", { style: `width:${Math.min(100, (pids.current / pids.max) * 100).toFixed(1)}%` })),
            h("span", { class: "num" }, `${pids.current.toLocaleString()} of ${pids.max.toLocaleString()}`))
        : "No limit set by the host"],
      ["Display", s.xvfb === undefined ? "Unknown" : s.xvfb ? "Virtual display (Xvfb)" : "Host display"],
      ["GPU", s.gpu === undefined ? "Unknown" : { auto: "Automatic", software: "Software rendering", hardware: "Hardware" }[s.gpu] || s.gpu],
      ["Full browser view", s.fullBrowser ? "Available" : "Not on this host"],
      ["Human control", s.humanLeaseTtlSec ? `${s.humanLeaseTtlSec} s at a time, renewed while you watch` : "Unknown"],
    ))),
    h("p", { class: "sub sec-foot" }, "These come from the service's environment variables. Change them there and redeploy."),
  ];
}

function accountSection() {
  return pageSection("Account", null, h("div", { class: "settings" },
    settingRow("Signed in as Administrator", "With the administrator secret. Signing out ends this dashboard session only.",
      h("button", { class: "btn", type: "button", onClick: logout }, "Log out")),
    settingRow("Administrator secret", "Set by ADMIN_SECRET on the service. Changing it signs out every dashboard session and disconnects OAuth connectors and linked browsers. Agent tokens keep working.", null)));
}

/** Somewhere else to keep shared files: what it is called here, and what connecting one asks for. */
const STORAGE_KINDS = [
  {
    kind: "bucket", name: "A bucket", button: "Connect bucket…", title: "Connect a bucket",
    about: "Cloudflare R2, a Railway bucket, or anything else that speaks S3. Downloads come from it and not from this host.",
    fields: [
      { name: "endpoint", label: "S3 address", placeholder: "https://ACCOUNT_ID.r2.cloudflarestorage.com", required: true, maxLength: 400,
        hint: "Cloudflare calls it S3 API, Railway calls it the endpoint." },
      { name: "name", label: "Bucket name", maxLength: 80, hint: "Leave it empty if the address ends with it." },
      { name: "accessKeyId", label: "Access key ID", required: true, maxLength: 400 },
      { name: "secretAccessKey", label: "Secret access key", type: "password", required: true, maxLength: 400,
        hint: "The key has to be able to read, write and delete objects in this bucket. It is kept on this instance and not shown again." },
    ],
  },
  {
    kind: "transfer.sh", name: "A transfer.sh server", button: "Connect server…", title: "Connect a transfer.sh server",
    about: "One you host yourself. Downloads come from it and count as its traffic.",
    fields: [
      { name: "url", label: "Address", placeholder: "https://files.example.com", required: true, maxLength: 400 },
      { name: "user", label: "User name", maxLength: 200, hint: "Leave both empty if it takes files from anyone." },
      { name: "password", label: "Password", type: "password", maxLength: 400, hint: "It is kept on this instance and not shown again." },
    ],
  },
];
const FILES_GUIDE = "https://github.com/nxfi777/tallylamp/blob/main/docs/files.md";
/** What lets a web page send a file to a bucket. Every upload address is signed, so the origin adds nothing. */
const BUCKET_CORS = JSON.stringify([{ AllowedOrigins: ["*"], AllowedMethods: ["PUT"], AllowedHeaders: ["content-type"], MaxAgeSeconds: 3600 }], null, 2);

/** Asked from here, since whoever opens a link is outside the host too. An answer of any kind will do. */
const opensFromHere = (url) => fetch(url, { mode: "no-cors", cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(10_000) }).then(() => true, () => false);
/** The type is one a browser asks the bucket about first, as it will for most files. */
const takesUploadsFromPages = (url) => fetch(url, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: new Blob([]), signal: AbortSignal.timeout(10_000) }).then((res) => res.ok, () => false);

function filesSection() {
  const host = h("div", {});
  void paintStorage(host);
  return [pageSection("Where links download from", null, host)];
}

async function paintStorage(host, answer) {
  if (!answer) {
    host.replaceChildren(h("div", { role: "status", class: "data-notice sub" }, "Loading file storage…"));
    try {
      answer = await api("/api/v1/storage");
    } catch (e) {
      host.replaceChildren(h("div", { role: "alert", class: "data-notice err" }, h("p", {}, `File storage could not be read. ${sentence(e.message)}`),
        h("button", { class: "btn", type: "button", onClick: () => void paintStorage(host) }, "Retry")));
      return;
    }
  }
  const { storage: s, probe } = answer;
  if (!s) {
    host.replaceChildren(
      h("div", { class: "settings" },
        settingRow("This instance", "Every download leaves from here, and your host may charge for that. Connect one of these to have them leave from there.", h("span", { class: "tag" }, "In use")),
        ...STORAGE_KINDS.map((k) => settingRow(k.name, k.about, h("button", { class: "btn", type: "button", onClick: () => void connectStorageUi(host, k) }, k.button)))));
    return;
  }
  const bucket = s.kind === "bucket";
  const uploads = h("div", { class: "sub" }, "Checking whether web pages may upload to it…");
  const rule = h("button", { class: "btn", type: "button", hidden: true, onClick: () => void copyValue(BUCKET_CORS, "Rule") }, "Copy rule");
  const check = h("button", { class: "btn", type: "button", onClick: async () => {
    const hold = holdButton(check, "Checking…");
    await act(async () => { await paintStorage(host, await api("/api/v1/storage/check", { method: "POST" })); });
    if (check.isConnected) hold.release();
  } }, "Check again");
  host.replaceChildren(
    h("div", { class: "settings" },
      settingRow(bucket ? s.name : s.host,
        s.working
          ? `${bucket ? `Bucket at ${s.host}` : "transfer.sh server"}. The first download of a link puts a copy there, and the copy goes when the link ends.`
          : h("span", { class: "err" }, `${s.error || "It does not answer."} Links download from this instance until it works.`),
        h("div", { class: "row" },
          s.working ? null : check,
          s.source === "environment" ? h("span", { class: "tag", title: "Change the TALLYLAMP_S3_ variables on the service" }, "Set by environment")
            : h("button", { class: "btn", type: "button", onClick: () => void disconnectStorageUi(host, s) }, "Disconnect"))),
      bucket && s.working ? h("div", { class: "setting" },
        h("div", { class: "setting-text" }, h("div", { class: "setting-name" }, "Files for linked browsers"), uploads), rule) : null));
  if (!bucket || !s.working || !probe?.upload) return;
  const direct = await takesUploadsFromPages(probe.upload);
  uploads.textContent = direct
    ? "They go straight to the bucket and never pass through this instance."
    : "They pass through this instance, because the bucket takes no uploads from web pages. Add this rule to its CORS policy and they go straight to the bucket.";
  rule.hidden = direct;
}

async function connectStorageUi(host, kind) {
  let made = null;
  const answers = await askFor(kind.title, kind.fields, "Connect", async (values) => {
    made = null;
    const now = await api("/api/v1/storage", { method: "PUT", body: { kind: kind.kind, ...values } });
    // Tallylamp can use an address that only exists inside its host's network, and links to it would be dead.
    if (!(await opensFromHere(now.probe.reach))) {
      await api("/api/v1/storage", { method: "DELETE" });
      throw new Error(`Tallylamp can use ${now.storage.host}, but this computer cannot reach it, so its links would not open. Use the address it has on the internet.`);
    }
    made = now;
  }, { description: ["It is tried out before anything is saved. ", h("a", { href: FILES_GUIDE, target: "_blank", rel: "noreferrer" }, "Where to find these")] });
  if (!answers || !made) return;
  toast(`${kind.kind === "bucket" ? made.storage.name : made.storage.host} connected`, { detail: "New links download from there." });
  await paintStorage(host, made);
}

async function disconnectStorageUi(host, s) {
  const name = s.name || s.host;
  if (!(await confirmDialog({ title: `Disconnect ${name}?`, action: "Disconnect", danger: true,
    body: ["Links keep working and download from this instance again.",
      s.kind === "bucket" ? "Files that are waiting there for linked browsers, or came from them, are deleted." : null] }))) return;
  await act(async () => {
    const now = await api("/api/v1/storage", { method: "DELETE" });
    toast(`${name} disconnected`, now.left ? { detail: `${now.left} ${now.left === 1 ? "file" : "files"} could not be deleted from it. ${s.kind === "bucket" ? "Look under tallylamp/ there." : "It removes them when it purges old files."}`, ms: 10_000 } : {});
    await paintStorage(host, now);
  });
}

async function addGatewayUi() {
  let made = null;
  const answers = await askFor("Add a gateway", [
    { name: "name", label: "Computer name", placeholder: "Studio Mac", required: true, maxLength: 60,
      hint: "Name it after the computer it will run on. Browsers show this name as their connection." },
  ], "Continue", async (values) => {
    made = await api("/api/v1/gateways", { method: "POST", body: { name: values.name } });
  });
  if (!answers || !made) return;
  await loadDataset("gateways");
  void gatewaysView();
  const id = made.gateway.id;
  revealToken(`Run ${made.gateway.name}`, made.token, {
    command: made.command,
    commandOnly: true,
    commandLabel: "Run this in a terminal on that computer. It needs Node 22 or newer:",
    note: "It keeps running, reconnects on its own and, on a Mac, keeps the computer from idling to sleep. Ctrl-C stops it.",
    // The dialog ends on the computer arriving, not on a promise that it will.
    wait: {
      pending: `Waiting for ${made.gateway.name} to connect. This updates by itself.`,
      check: async () => {
        await loadDataset("gateways");
        return (state.gateways || []).find((g) => g.id === id && g.online) || null;
      },
      done: (g) => [`${g.name} is connected`,
        `${g.remoteAddress ? `From ${g.remoteAddress}. ` : ""}Choose it in a browser’s Settings tab, under Connection.`],
      onClose: () => { if (route().name === "gateways") void gatewaysView(); },
    },
  });
}


async function androidView() {
  const devices = state.androidDevices || [];
  const subtitle = (d) => {
    const specs = [d.model, d.androidVersion ? `Android ${d.androidVersion}` : null, d.width && d.height ? `${d.width}×${d.height}` : null].filter(Boolean).join(" · ");
    if (d.online) return [specs || "Connected", d.remoteAddress ? `from ${d.remoteAddress}` : null].filter(Boolean).join(" · ");
    if (d.lastSeenAt) return [specs, `Last seen ${ago(d.lastSeenAt)}`].filter(Boolean).join(" · ");
    return "Never connected. Run its command on the device host.";
  };
  const card = (d) => {
    const agents = d.agents || [];
    const pill = !d.online
      ? h("span", { class: "pill warn" }, h("span", { class: "pill-dot" }), "Offline")
      : d.humanControlling
        ? h("span", { class: "pill warn" }, h("span", { class: "pill-dot live" }), "In control")
        : h("span", { class: "pill ok" }, h("span", { class: "pill-dot live" }), "Connected");
    return h("article", { class: "ocard" },
      h("div", { class: "ocard-h" },
        h("span", { class: `tile${d.online ? " ok" : ""}`, "aria-hidden": "true" }, icon(ICON_PHONE)),
        h("div", { class: "ocard-title" },
          h("h2", {}, d.name),
          h("div", { class: "sub" }, subtitle(d))),
        pill),
      h("div", { class: "ocard-foot" },
        h("span", {}, agents.length ? `Agents: ${agents.map((a) => `${a.agentName} (${a.access})`).join(", ")}` : "No agents granted yet"),
        h("div", { class: "ocard-actions" },
          d.online ? h("button", { class: "btn sm", type: "button", onClick: () => act(() => openAndroidViewer(d, "watch")) }, "Watch") : null,
          d.online ? h("button", { class: "btn sm primary", type: "button", onClick: () => act(() => openAndroidViewer(d, "control")) }, d.humanControlling ? "Open control" : "Take control") : null,
          h("button", { class: "btn sm", type: "button", onClick: () => act(() => androidAgentsDialog(d)) }, "Agents"),
          h("button", { class: "btn sm", type: "button", onClick: () => act(() => removeAndroidDeviceUi(d)) }, "Remove"))));
  };
  const loaded = Boolean(state.data.androidDevices.loadedAt);
  layout([
    h("div", { class: "top" },
      h("div", {},
        h("h1", {}, "Android"),
        h("div", { class: "sub" }, "Redroid containers, AVDs, or USB Android phones bridged over an outbound connection with live view and human takeover.")),
      loaded && !devices.length ? null
        : h("button", { class: "btn primary", type: "button", disabled: !loaded, onClick: () => act(addAndroidDeviceUi) }, "Add device")),
    dataNotice("androidDevices", "Android devices"),
    devices.length
      ? h("div", { class: "ogrid" }, ...devices.map(card))
      : !loaded ? null
        : emptyState("No Android devices yet", [
            "Bridge a Redroid container, Android emulator, or USB phone without opening inbound ports. Agents only see devices you grant them access to, and you can take control any time for sign-ins or 2FA."],
            h("button", { class: "btn primary", type: "button", onClick: () => act(addAndroidDeviceUi) }, "Add device"), ICON_PHONE),
  ]);
}

async function addAndroidDeviceUi() {
  let made = null;
  const answers = await askFor("Add an Android device", [
    { name: "name", label: "Device name", placeholder: "IG Pixel 7", required: true, maxLength: 60,
      hint: "Shown in the dashboard and to agents granted access to this device." },
  ], "Continue", async (values) => {
    made = await api("/api/v1/android-devices", { method: "POST", body: { name: values.name } });
  });
  if (!answers || !made) return;
  await loadDataset("androidDevices");
  void androidView();
  const id = made.device.id;
  revealToken(`Connect ${made.device.name}`, made.token, {
    command: made.command,
    commandOnly: true,
    commandLabel: "Run this on the host where ADB can reach the Android device (needs Node 22+ and adb):",
    note: "Pass --serial SERIAL if multiple ADB devices are attached. It reconnects on its own; Ctrl-C stops it.",
    wait: {
      pending: `Waiting for ${made.device.name} to connect. This updates by itself.`,
      check: async () => {
        await loadDataset("androidDevices");
        return (state.androidDevices || []).find((d) => d.id === id && d.online) || null;
      },
      done: (d) => [`${d.name} is connected`,
        `${[d.model, d.width && d.height ? `${d.width}×${d.height}` : null].filter(Boolean).join(" · ") || "Ready"}. Use Agents on its card to grant an agent access.`],
      onClose: () => { if (route().name === "android") void androidView(); },
    },
  });
}

async function removeAndroidDeviceUi(d) {
  if (!(await confirmDialog({ title: `Remove ${d.name}?`, action: "Remove device", danger: true,
    body: "Its bridge disconnects and its token stops working immediately." }))) return;
  await api(`/api/v1/android-devices/${d.id}`, { method: "DELETE" });
  flash(`${d.name} removed.`, true);
  await loadDataset("androidDevices");
  void androidView();
}

async function androidAgentsDialog(d) {
  await Promise.all([loadDataset("agents"), loadDataset("androidDevices")]);
  const fresh = (state.androidDevices || []).find((x) => x.id === d.id) || d;
  const agents = state.agents || [];
  const current = new Map((fresh.agents || []).map((a) => [a.agentId, a.access]));
  openModal(`Agent access — ${fresh.name}`, (close) => {
    const rows = agents.length
      ? agents.map((ag) => {
          const sel = h("select", {
            "aria-label": `Access for ${ag.name}`,
            onChange: () => act(async () => {
              const val = sel.value;
              if (val === "none") {
                await api(`/api/v1/android-devices/${fresh.id}/agents/${ag.id}`, { method: "DELETE" });
              } else {
                await api(`/api/v1/android-devices/${fresh.id}/agents/${ag.id}`, { method: "PUT", body: { access: val } });
              }
              await loadDataset("androidDevices");
              flash(`Updated ${ag.name} access.`, true);
            }),
          },
          h("option", { value: "none", selected: !current.has(ag.id) }, "No access"),
          h("option", { value: "read", selected: current.get(ag.id) === "read" }, "Read only"),
          h("option", { value: "control", selected: current.get(ag.id) === "control" }, "Control"));
          return h("div", { class: "android-agent-row" },
            h("div", {}, h("strong", {}, ag.name), h("div", { class: "sub" }, ag.id)),
            sel);
        })
      : [h("p", { class: "sub" }, "No agents exist yet. Create an agent first.")];
    return [
      h("h2", {}, `Agent access — ${fresh.name}`),
      h("p", { class: "sub" }, "Choose which agents can see or control this Android device over MCP."),
      h("div", { style: "margin-top:12px" }, ...rows),
      h("div", { class: "row modal-foot" },
        h("button", { class: "btn primary", type: "button", onClick: () => close() }, "Done")),
    ];
  }, () => { if (route().name === "android") void androidView(); });
}

async function openAndroidViewer(device, mode) {
  let leaseToken = null;
  let heartbeat = null;
  let ws = null;
  let released = false;
  let nativeW = device.width || 1080;
  let nativeH = device.height || 2400;

  if (mode === "control") {
    const ctrl = await api(`/api/v1/android-devices/${device.id}/control`, { method: "POST" });
    leaseToken = ctrl.control?.leaseToken || null;
  }
  const ticketRes = await api(`/api/v1/android-devices/${device.id}/viewer-ticket`, { method: "POST", body: { mode } });
  const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${wsProto}//${location.host}/api/v1/android-devices/${device.id}/view?ticket=${encodeURIComponent(ticketRes.ticket)}`;

  let textBuf = "";
  let textTimer = null;
  let feedbackTimer = null;
  let wheelAt = 0;

  const flushText = () => {
    if (textTimer) { clearTimeout(textTimer); textTimer = null; }
    if (!textBuf) return;
    const chunk = textBuf;
    textBuf = "";
    if (mode === "control" && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "action", action: "text", text: chunk }));
    }
  };

  const release = async () => {
    flushText();
    clearInterval(heartbeat);
    clearTimeout(feedbackTimer);
    heartbeat = null;
    try { ws?.close(); } catch {}
    ws = null;
    if (mode === "control" && !released) {
      released = true;
      await api(`/api/v1/android-devices/${device.id}/control`, { method: "DELETE" }).catch(() => {});
      await loadDataset("androidDevices");
    }
  };

  if (mode === "control" && leaseToken) {
    heartbeat = setInterval(() => {
      void api(`/api/v1/android-devices/${device.id}/control/heartbeat`, { method: "POST", body: { leaseToken } }).catch(() => {});
    }, 30_000);
  }

  openModal(`${device.name} — ${mode === "control" ? "Control" : "Watch"}`, (close) => {
    const modePill = mode === "control"
      ? h("span", { class: "pill warn" }, h("span", { class: "pill-dot live" }), "In control")
      : h("span", { class: "pill" }, h("span", { class: "pill-dot" }), "Watching");
    const statusEl = h("div", { class: "sub android-status", role: "status", "aria-live": "polite" }, "Connecting to device stream…");
    const loadingEl = h("div", { class: "android-loading" }, "Connecting to device…");
    const img = h("img", { class: "android-frame", alt: `Live screen of ${device.name}`, draggable: "false", hidden: true });
    const stage = h("div", {
      class: `android-stage${mode === "control" ? " control" : ""}`,
      ...(mode === "control" ? {
        tabindex: "0",
        "data-capture-keys": "true",
        role: "application",
        "aria-label": `${device.name} screen. Click to tap, drag or scroll to swipe, type or paste directly.`,
      } : {}),
    }, loadingEl, img);

    const kbdDot = h("span", { class: "android-kbd-dot", "aria-hidden": "true" });
    const kbdText = h("span", {}, "Click screen to type or paste");
    const kbdBtn = mode === "control"
      ? h("button", {
          class: "android-kbd-pill",
          type: "button",
          onClick: () => stage.focus({ preventScroll: true }),
        }, icon(ICON_KEYBOARD), kbdDot, kbdText)
      : null;

    let baseStatus = mode === "control"
      ? "Click to tap, drag or scroll to swipe. Type or paste directly."
      : "Read-only live view.";

    const flashStatus = (msg) => {
      statusEl.textContent = msg;
      clearTimeout(feedbackTimer);
      feedbackTimer = setTimeout(() => { statusEl.textContent = baseStatus; }, 1800);
    };

    const syncFocusUi = () => {
      if (!kbdBtn) return;
      const focused = document.activeElement === stage;
      stage.classList.toggle("is-focused", focused);
      kbdBtn.classList.toggle("is-active", focused);
      kbdText.textContent = focused
        ? "Keyboard active — type or paste (⌘V)"
        : "Click screen to type or paste";
    };

    const showRipple = (clientX, clientY) => {
      const sRect = stage.getBoundingClientRect();
      const dot = h("span", {
        class: "android-tap-ripple",
        style: `left:${Math.round(clientX - sRect.left)}px;top:${Math.round(clientY - sRect.top)}px`,
        "aria-hidden": "true",
      });
      stage.append(dot);
      setTimeout(() => dot.remove(), 420);
    };

    const sendAction = (payload) => {
      if (mode !== "control" || !ws || ws.readyState !== WebSocket.OPEN) return;
      if (payload.action !== "text") flushText();
      ws.send(JSON.stringify({ type: "action", ...payload }));
    };

    const queueText = (ch) => {
      textBuf += ch;
      if (textBuf.length >= 32) {
        flushText();
        return;
      }
      clearTimeout(textTimer);
      textTimer = setTimeout(flushText, 85);
    };

    const KEY_MAP = {
      Enter: "ENTER",
      Backspace: "DEL",
      Tab: "TAB",
      ArrowUp: "DPAD_UP",
      ArrowDown: "DPAD_DOWN",
      ArrowLeft: "DPAD_LEFT",
      ArrowRight: "DPAD_RIGHT",
    };

    if (mode === "control") {
      let down = null;
      const toNative = (ev) => {
        const rect = img.getBoundingClientRect();
        if (!rect.width || !rect.height) return null;
        const x = Math.max(0, Math.min(nativeW - 1, Math.round(((ev.clientX - rect.left) / rect.width) * nativeW)));
        const y = Math.max(0, Math.min(nativeH - 1, Math.round(((ev.clientY - rect.top) / rect.height) * nativeH)));
        return { x, y, t: performance.now(), cx: ev.clientX, cy: ev.clientY };
      };
      stage.addEventListener("focus", syncFocusUi);
      stage.addEventListener("blur", () => { flushText(); syncFocusUi(); });

      img.addEventListener("pointerdown", (ev) => {
        ev.preventDefault();
        stage.focus({ preventScroll: true });
        syncFocusUi();
        img.setPointerCapture?.(ev.pointerId);
        down = toNative(ev);
      });
      img.addEventListener("pointerup", (ev) => {
        if (!down) return;
        const up = toNative(ev);
        const start = down;
        down = null;
        if (!up) return;
        const dist = Math.hypot(up.cx - start.cx, up.cy - start.cy);
        if (dist < 14) {
          showRipple(up.cx, up.cy);
          sendAction({ action: "tap", x: up.x, y: up.y });
        } else {
          showRipple(up.cx, up.cy);
          const durationMs = Math.max(80, Math.min(1500, Math.round(up.t - start.t) || 300));
          sendAction({ action: "swipe", x1: start.x, y1: start.y, x2: up.x, y2: up.y, durationMs });
        }
      });
      img.addEventListener("contextmenu", (ev) => ev.preventDefault());

      stage.addEventListener("wheel", (ev) => {
        const p = toNative(ev);
        if (!p) return;
        ev.preventDefault();
        const now = performance.now();
        if (now - wheelAt < 220) return;
        wheelAt = now;
        const delta = Math.round(Math.max(-nativeH * 0.42, Math.min(nativeH * 0.42, -ev.deltaY * 1.4)));
        if (Math.abs(delta) < 16) return;
        const y1 = Math.max(40, Math.min(nativeH - 40, p.y));
        const y2 = Math.max(40, Math.min(nativeH - 40, y1 + delta));
        sendAction({ action: "swipe", x1: p.x, y1, x2: p.x, y2, durationMs: 220 });
      }, { passive: false });

      stage.addEventListener("keydown", (ev) => {
        if ((ev.ctrlKey || ev.metaKey) && (ev.key === "v" || ev.key === "V")) return;
        if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
        if (ev.key === "Escape") { ev.preventDefault(); stage.blur(); return; }
        const mapped = KEY_MAP[ev.key];
        if (mapped) {
          ev.preventDefault();
          ev.stopPropagation();
          sendAction({ action: "keyevent", keyevent: mapped });
          return;
        }
        if (ev.key.length === 1 && !/[ -]/.test(ev.key)) {
          ev.preventDefault();
          ev.stopPropagation();
          queueText(ev.key);
        }
      });

      stage.addEventListener("paste", (ev) => {
        const raw = ev.clipboardData && ev.clipboardData.getData("text/plain");
        if (!raw) return;
        ev.preventDefault();
        ev.stopPropagation();
        const clean = raw.replace(/[ -]+/g, "");
        if (!clean) return;
        const capped = clean.slice(0, 500);
        flushText();
        sendAction({ action: "text", text: capped });
        flashStatus(capped.length < clean.length ? "Pasted first 500 characters." : `Pasted ${capped.length} characters.`);
      });
    }

    const textInput = mode === "control"
      ? h("input", { type: "text", placeholder: "Fallback: send text manually…", "aria-label": "Send text manually to device" })
      : null;
    const sendText = () => {
      if (!textInput || !textInput.value) return;
      const clean = textInput.value.replace(/[ -]+/g, "").slice(0, 500);
      if (!clean) return;
      sendAction({ action: "text", text: clean });
      textInput.value = "";
      flashStatus("Sent text to device.");
      stage.focus({ preventScroll: true });
    };

    const openAppDrawer = () => {
      const cx = Math.round(nativeW / 2);
      sendAction({
        action: "swipe",
        x1: cx,
        y1: Math.round(nativeH * 0.90),
        x2: cx,
        y2: Math.round(nativeH * 0.25),
        durationMs: 280,
      });
      flashStatus("Swiped up for App drawer.");
      stage.focus({ preventScroll: true });
    };

    ws = new WebSocket(wsUrl);
    ws.onmessage = (ev) => {
      try {
        const m = JSON.parse(ev.data);
        if (m.type === "ready") {
          if (m.width) nativeW = m.width;
          if (m.height) nativeH = m.height;
          baseStatus = mode === "control"
            ? `${nativeW}×${nativeH} · Agent actions pause until you return control.`
            : `${nativeW}×${nativeH} · Read-only stream.`;
          statusEl.textContent = baseStatus;
          if (mode === "control") {
            requestAnimationFrame(() => { stage.focus({ preventScroll: true }); syncFocusUi(); });
          }
        } else if (m.type === "frame") {
          if (m.width) nativeW = m.width;
          if (m.height) nativeH = m.height;
          if (img.hidden) { img.hidden = false; loadingEl.hidden = true; }
          img.src = `data:${m.mimeType || "image/png"};base64,${m.data}`;
        } else if (m.type === "error") {
          statusEl.textContent = m.message || "Device viewer error.";
          loadingEl.textContent = m.message || "Device viewer error.";
        }
      } catch {}
    };
    ws.onclose = () => {
      statusEl.textContent = "Stream closed.";
      if (img.hidden) loadingEl.textContent = "Stream closed.";
    };

    const navBtn = (svgInner, label, onClick) => h("button", {
      class: "android-nav-btn",
      type: "button",
      onClick: () => { onClick(); stage.focus({ preventScroll: true }); },
    }, icon(svgInner), h("span", {}, label));

    const ICON_ANDROID_HOME = '<circle cx="12" cy="12" r="7"/>';
    const ICON_ANDROID_RECENTS = '<rect x="5" y="5" width="14" height="14" rx="2.5"/>';
    const ICON_ANDROID_DRAWER = '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/>';

    const hardwareBar = mode === "control"
      ? h("div", { class: "android-nav-bar", role: "toolbar", "aria-label": "Android navigation" },
          navBtn(ICON_BACK, "Back", () => sendAction({ action: "keyevent", keyevent: "BACK" })),
          navBtn(ICON_ANDROID_HOME, "Home", () => sendAction({ action: "keyevent", keyevent: "HOME" })),
          navBtn(ICON_ANDROID_RECENTS, "Recents", () => sendAction({ action: "keyevent", keyevent: "APP_SWITCH" })),
          navBtn(ICON_ANDROID_DRAWER, "App drawer", openAppDrawer))
      : null;

    const deviceShell = h("div", { class: "android-device-shell" }, stage, hardwareBar);

    const manualFallback = mode === "control"
      ? h("details", { class: "android-manual-text" },
          h("summary", {}, "Manual text box"),
          h("form", { class: "android-text-bar", onSubmit: (e) => { e.preventDefault(); sendText(); } },
            textInput,
            h("button", { class: "btn sm", type: "submit" }, "Send")))
      : null;

    return [
      h("div", { class: "android-modal-head" },
        h("div", { class: "android-modal-title" },
          h("h2", {}, device.name),
          statusEl),
        modePill),
      mode === "control" ? h("div", { class: "android-kbd-row" }, kbdBtn) : null,
      deviceShell,
      manualFallback,
      h("div", { class: "row modal-foot android-modal-foot" },
        h("button", { class: "btn primary", type: "button", onClick: () => close() }, mode === "control" ? "Return control" : "Close")),
    ];
  }, () => {
    void release().then(() => { if (route().name === "android") void androidView(); });
  }, { className: "android-viewer-modal" });
}
async function removeGatewayUi(g) {
  if (!(await confirmDialog({ title: `Remove ${g.name}?`, action: "Remove gateway", danger: true,
    body: "Its command stops on that computer, and its token stops working." }))) return;
  await api(`/api/v1/gateways/${g.id}`, { method: "DELETE" });
  flash(`${g.name} removed.`, true);
  await loadDataset("gateways");
  void gatewaysView();
}

async function chooseGateway(b) {
  await loadDataset("gateways");
  const gateways = state.gateways || [];
  if (!gateways.length) {
    if (await confirmDialog({ title: "No gateways yet", action: "Open Gateways",
      body: "A gateway is a computer of yours that this browser can reach the web from. Add one, then choose it here." })) go("/gateways");
    return;
  }
  const answers = await askFor("Choose how it connects", [
    { name: "gatewayId", label: "Reach the web from", value: b.gateway?.id || "",
      options: [{ value: "", label: "This host" },
        ...gateways.map((g) => ({ value: g.id, label: g.online ? g.name : `${g.name} (not connected)` }))],
      hint: "Through a gateway, sites see that computer's connection. While it is not running, this browser's pages fail. It never falls back to this host." },
  ], "Save", async (values) => {
    await api(`/api/v1/browsers/${b.id}/gateway`, { method: "PUT", body: { gatewayId: values.gatewayId || null } });
  });
  if (!answers) return;
  flash(answers.gatewayId ? "Gateway saved. Start the browser to use it." : "Saved. It reaches the web from this host when it starts.", true);
  await render();
}

/** Somewhere else to put it: a managed browser, and at least one host besides its own. */
function canMove(b) {
  return b.kind !== "linked" && (state.workers.length > 0 || Boolean(b.worker));
}

function megabytes(bytes) {
  return bytes < 1e6 ? "Less than 1 MB" : `${Math.round(bytes / 1e6).toLocaleString()} MB`;
}

/** One line for a browser in the middle of a move, from its `moving` field or a progress event. */
function movingText(b) {
  const m = b.moving || {};
  if (m.phase === "stopping") return `Stopping it to move it to ${m.to}…`;
  if (m.phase === "starting") return `Starting it on ${m.to}…`;
  return `Moving to ${m.to || "another host"}. ${m.copied ? `${megabytes(m.copied)} copied so far.` : "Copying its profile…"}`;
}

/**
 * Move a browser to another host in one go. The dialog asks only where; the rest runs in the
 * background, with progress on its card and page, so nobody sits in front of a frozen dialog
 * while a profile crosses the network.
 */
/** Browsers this tab is moving right now (moveBrowser); see the live update in listen(). */
const movesFromHere = new Set();

async function moveBrowser(b) {
  const here = b.worker ? b.worker.id : "local";
  const free = (pids) => (pids ? pids.max - pids.current : null);
  const hosts = [
    { id: "local", name: "the main instance", label: "Main instance", pids: state.status?.host?.pids || null, ok: true },
    ...state.workers.map((w) => ({ id: w.id, name: w.name, label: w.name, pids: w.pids, ok: w.online && !w.problem })),
  ].filter((x) => x.id !== here);
  if (!hosts.length) {
    flash("There is no other host to move it to. Add a worker first, from Workers.");
    return;
  }
  // The usable host with the most room, as the one most likely to be wanted.
  const best = [...hosts].sort((x, y) => (y.ok - x.ok) || ((free(y.pids) ?? Infinity) - (free(x.pids) ?? Infinity)))[0];
  const running = ["running", "unhealthy"].includes(b.status);
  const answers = await askFor(`Move ${b.name}`, [
    { name: "host", label: "Move to", value: best.id,
      options: hosts.map((x) => ({ value: x.id, label: x.ok
        ? `${x.label}${x.pids ? ` · ${free(x.pids).toLocaleString()} of ${x.pids.max.toLocaleString()} free` : ""}`
        : `${x.label} (not answering)` })),
      hint: [
        running
          ? "It stops, its profile is copied across with its logins and tabs, and it starts again there. An agent using it waits; anyone watching loses the live view until then."
          : "Its profile is copied across with its logins and tabs. It stays stopped.",
        "On a worker everything works as it does here, apart from saving it as a saved profile.",
      ] },
  ], "Move browser");
  if (!answers || answers.host === here) return;
  const target = hosts.find((x) => x.id === answers.host);
  // This page redraws and says how the move went itself, so the live update leaves it be.
  movesFromHere.add(b.id);
  const moving = api(`/api/v1/browsers/${b.id}/move`, { method: "POST", body: { workerId: answers.host === "local" ? null : answers.host } });
  await render();
  flash(`Moving ${b.name} to ${target.name}…`, true);
  let message;
  let ok = true;
  try {
    const result = await moving;
    message = result.restarted
      ? `${b.name} now runs on ${target.name}, and has started again there.`
      : `${b.name} now lives on ${target.name}. It stays stopped until something starts it.`;
  } catch (e) {
    message = e.message;
    ok = false;
  }
  await render();
  movesFromHere.delete(b.id);
  flash(message, ok);
}

async function createBrowser(seedId = "") {
  if (typeof seedId !== "string") seedId = "";
  let created;
  const pendingAnswers = askFor("New browser", [
    { name: "name", label: "Name", placeholder: "Leave blank and one will be generated", hint: "How it appears in the fleet." },
    { name: "seedId", label: "Use saved profile", value: seedId, options: [{ value: "", label: "Start fresh" }, ...state.seeds.map(s => ({ value: s.id, label: s.name }))],
      hint: "Copies every saved login and its metadata into an independent browser. Sites may ask you to sign in again." },
    { name: "project", label: "Project", kind: "project", emptyLabel: "Same as the saved profile, if any", placeholder: "Use saved profile's project, if any", hint: "Leave it and the saved profile's project is kept." },
    { name: "purpose", label: "What is it for?", placeholder: "Use saved profile's purpose, if any", maxLength: 200 },
    ...(state.workers.length ? [{ name: "host", label: "Runs on", advanced: true, value: seedId ? "local" : "",
      options: [{ value: "", label: "Automatic: here while there is room" }, { value: "local", label: "This instance" },
        ...state.workers.map((w) => ({ value: w.id, label: w.online ? w.name : `${w.name} (not answering)` }))],
      hint: "A browser made from a saved profile starts on this instance, and only a browser here can be saved as a saved profile." }] : []),
    ...proxyFields().map(f => ({ ...f, advanced: true })),
  ], "Create browser", async (values) => {
    const { name, project, purpose } = values;
    if (values.seedId && values.host && values.host !== "local") throw new Error("Saved profiles can only start on this instance. Change Runs on to This instance.");
    created = await api("/api/v1/browsers", {
      method: "POST",
      body: {
        name: name || undefined,
        persistent: true,
        seedId: values.seedId || undefined,
        proxy: proxyFromFields(values),
        // Left out, the server decides: here while there is room, a worker when there is not.
        ...(values.seedId ? { workerId: null } : values.host ? { workerId: values.host === "local" ? null : values.host } : {}),
        metadata: {
          source: "dashboard",
          ...(project ? { project } : {}),
          ...(purpose ? { purpose } : {}),
        },
      },
    });
  });
  const profileInput = document.querySelector('.modal [name="seedId"]');
  const hostInput = document.querySelector('.modal [name="host"]');
  const syncHost = () => {
    if (!hostInput) return;
    if (profileInput.value) hostInput.value = "local";
    hostInput.disabled = Boolean(profileInput.value);
  };
  profileInput?.addEventListener("change", syncHost);
  syncHost();
  if (profileInput && (!state.data.seeds.loadedAt || state.data.seeds.error)) {
    const notice = h("div", { class: "sub", role: "status" });
    profileInput.after(notice);
    const updateProfiles = async () => {
      notice.textContent = "Loading saved profiles… You can still start fresh.";
      await loadDataset("seeds");
      if (!profileInput.isConnected) return;
      if (state.data.seeds.error) {
        notice.replaceChildren("Saved profiles could not be loaded. ", h("button", {
          type: "button", class: "btn tiny", onClick: () => void updateProfiles(),
        }, "Retry profiles"));
      } else {
        const selected = profileInput.value;
        profileInput.replaceChildren(h("option", { value: "" }, "Start fresh"),
          ...state.seeds.map(s => h("option", { value: s.id }, s.name)));
        profileInput.value = selected;
        notice.remove();
      }
    };
    void updateProfiles();
  }
  const answers = await pendingAnswers;
  if (answers) go(`/browsers/${created.browser.id}`);
}

function proxyFields(proxy) {
  return [
    { name: "proxyServer", label: "Proxy server (optional)", value: proxy?.server || "", placeholder: "https://proxy.example.com:8443", maxLength: 2048,
      hint: "HTTP or HTTPS CONNECT proxy. Leave blank for direct access. No credentials in this URL; SOCKS is not supported." },
    { name: "proxyUsername", label: "Proxy username", placeholder: "Optional", maxLength: 1024, preserveWhitespace: true },
    { name: "proxyPassword", label: "Proxy password", type: "password", maxLength: 1024, preserveWhitespace: true,
      hint: proxy?.hasAuthentication ? "Re-enter both credentials to keep authentication. They are never shown here." : "Supply both credentials, or leave both blank. Stored in the service database; not copied into saved profiles." },
  ];
}

function proxyFromFields(values) {
  if (!values.proxyServer) {
    if (values.proxyUsername || values.proxyPassword) throw new Error("Enter a proxy server, or clear its credentials for direct access.");
    return null;
  }
  return { server: values.proxyServer, ...(values.proxyUsername || values.proxyPassword ? { username: values.proxyUsername, password: values.proxyPassword } : {}) };
}

async function editProxy(b) {
  const answers = await askFor("Configure proxy", proxyFields(b.proxy), "Save proxy", async (values) => {
    if (b.proxy?.hasAuthentication && values.proxyServer && !values.proxyUsername && !values.proxyPassword) {
      throw new Error("Re-enter the proxy credentials. To remove authentication, clear the server and save, then configure it without credentials.");
    }
    await api(`/api/v1/browsers/${b.id}`, { method: "PATCH", body: { proxy: proxyFromFields(values) } });
  });
  if (answers) {
    flash("Proxy settings saved. Start the browser to use them.", true);
    await render();
  }
}

async function editBrowser(b) {
  const md = b.metadata || {};
  const answers = await askFor("Edit browser details", [
    { name: "name", label: "Browser name", value: b.name, hint: "Changes this browser’s name and metadata, not a saved profile. The browser ID stays the same." },
    { name: "project", label: "Project", kind: "project", value: md.project || "", placeholder: "Optional" },
    { name: "purpose", label: "What is it for?", value: md.purpose || "", placeholder: "Optional", maxLength: 200 },
  ], "Save changes", async (values) => {
    const metadata = { ...md };
    if (values.project) metadata.project = values.project;
    else delete metadata.project;
    if (values.purpose) metadata.purpose = values.purpose;
    else delete metadata.purpose;
    await api(`/api/v1/browsers/${b.id}`, {
      method: "PATCH",
      body: { name: values.name, metadata },
    });
  });
  if (!answers) return;
  await act(async () => {
    flash(`Saved ${answers.name}.`, true);
    await render();
  });
}

function currentOrigin(b) {
  try {
    const url = new URL(b.url || "");
    return ["http:", "https:"].includes(url.protocol) ? url.origin : "";
  } catch {
    return "";
  }
}

async function addSite(b) {
  const origin = currentOrigin(b);
  let result;
  const answers = await askFor("Record signed-in site", [
    {
      name: "origin",
      label: "Website",
      value: origin,
      placeholder: "mobbin.com",
      hint: "Only record a site after you can see that this browser is signed in. This adds an inventory note, not a copy of its cookies or logins.",
    },
    { name: "name", label: "Service name", value: origin ? new URL(origin).hostname.replace(/^www\./, "") : "", placeholder: "Optional — defaults to the hostname" },
  ], "Record site", async (values) => {
    result = await api(`/api/v1/browsers/${b.id}/sites`, {
      method: "POST",
      body: { origin: values.origin, name: values.name || undefined, state: "confirmed" },
    });
  });
  if (!answers) return;
  await act(async () => {
    flash(`${result.site.name} recorded. Agents can now find this browser by ${new URL(result.site.origin).hostname}.`, true);
    await render();
  });
}

async function setSiteState(b, site, stateName) {
  await act(async () => {
    await api(`/api/v1/browsers/${b.id}/sites`, {
      method: "POST",
      body: { origin: site.origin, name: site.name, state: stateName },
    });
    flash(stateName === "confirmed" ? `${site.name} confirmed.` : `${site.name} marked as needing sign-in.`, true);
    await render();
  });
}

async function removeSite(b, site) {
  await act(async () => {
    await api(`/api/v1/browsers/${b.id}/sites/${site.id}`, { method: "DELETE" });
    flash(`${site.name} removed from the profile inventory. Its website session was not changed.`, true);
    await render();
  });
}

function eligibleProfileBrowsers() {
  return state.browsers.filter((b) => b.kind !== "linked" && !b.worker);
}

async function saveProfileTemplate(b, saved = null, asNew = false) {
  const eligible = eligibleProfileBrowsers();
  if (b && (b.kind === "linked" || b.worker)) {
    flash("Save a profile from a hosted browser on this instance. Linked browsers and browsers on workers cannot supply a saved profile.");
    return;
  }
  if (!b && !eligible.length) {
    flash("Create a hosted browser on this instance, or move one here from a worker, before updating a saved profile.");
    return;
  }
  if (b?.savedProfileId && !saved && !asNew) {
    saved = state.seeds.find(s => s.id === b.savedProfileId);
    if (!saved) { flash("The linked saved profile is unavailable. Reload to retry, or choose Save as new profile."); return; }
  }
  const md = saved?.metadata || b?.metadata || {};
  let result;
  const answers = await askFor(saved ? "Update saved profile" : asNew ? "Save as new profile" : "Save profile", [
    ...(!b ? [{ name: "browserId", label: "Copy from browser", value: eligible.some(browser => browser.id === saved?.created_from_browser_id) ? saved.created_from_browser_id : "", required: true,
      options: [{ value: "", label: "Choose a browser" }, ...eligible.map(browser => ({ value: browser.id, label: browser.name }))],
      hint: "Only hosted browsers on this instance can provide a saved profile." }] : []),
    { name: "name", label: "Saved profile name", value: saved?.name || (asNew ? `${b?.name || "Profile"} copy`.slice(0, 80) : b?.name) || "", required: true, maxLength: 80,
      hint: saved ? "Updates the linked saved profile. Existing browsers stay unchanged. Every login in this browser is copied." : asNew ? "Creates a separate saved profile and makes it this browser's save target. The original stays unchanged." : "Copies every login into a reusable profile. Other browsers can use it immediately." },
    { name: "project", label: "Project", kind: "project", value: md.project || "" },
    { name: "purpose", label: "What is it for?", value: md.purpose || "", maxLength: 200,
      hint: "If the source is running, saving briefly pauses Chrome, then resumes it. Unsaved page edits may be lost." },
  ], saved ? "Update saved profile" : asNew ? "Save as new profile" : "Save profile", async (values) => {
    if (!b && !eligibleProfileBrowsers().some(browser => browser.id === values.browserId)) {
      throw new Error("Choose a hosted browser on this instance. The selected source is no longer available for saving.");
    }
    const metadata = { ...md };
    for (const key of ["project", "purpose"]) {
      if (values[key]) metadata[key] = values[key]; else delete metadata[key];
    }
    // A task is what an agent was doing in one session. A saved profile outlives the session
    // and is reused for others, so a task copied into it is stale from the first reuse.
    delete metadata.task;
    result = await api(saved ? `/api/v1/seeds/${saved.id}` : "/api/v1/seeds", {
      method: saved ? "PUT" : "POST", body: { browserId: b?.id || values.browserId, name: values.name, metadata },
    });
  });
  if (!answers) return;
  await act(async () => {
    // Saving restarts Chrome but leaves the lease alone. A plain teardown closes with 1000,
    // which the server reads as the operator leaving and hands control back to the agent.
    if (viewer) { viewer.cancel(true); viewer = null; }
    await render();
    flash(result.seed.resumeError
      ? `${answers.name} saved, but the source could not resume: ${result.seed.resumeError}. Press Start to retry.`
      : `${answers.name} saved. Choose it under New browser → Use saved profile.${result.seed.resumed ? " The source browser has resumed." : ""}`, !result.seed.resumeError);
  });
}

/**
 * Name the agent and choose what it may do, in one form. Permissions used to wait until the agent
 * existed, so an agent meant to load saved profiles took a create, a token, a trip back to its row
 * and a second form. The request runs inside the form, so a failure leaves the boxes ticked.
 */
async function createAgent() {
  let created = null;
  const answers = await askFor("New agent", [
    { name: "name", label: "Name", value: "Development Agent", required: true, hint: "Shown wherever this agent's browsers appear." },
    { name: "scopes", kind: "scopes", label: "Permissions", value: [],
      hint: "It can always create, start, stop and drive browsers of its own. Tick anything else it needs.",
      unavailable: "Permissions did not load. Reload to choose them now, or create the agent and add them later from its row." },
  ], "Create agent", async (values) => {
    // `required` lets a name of only spaces through, and it trims to nothing.
    if (!values.name) throw new Error("Give the agent a name.");
    // `scopes` replaces the defaults on the server rather than adding to them.
    created = await api("/api/v1/agents", { method: "POST", body: { name: values.name, scopes: scopesWith(state.defaultScopes, values.scopes) } });
  });
  if (!answers || !created) return;
  void render();
  const granted = state.permissions.filter((p) => answers.scopes.includes(p.scope)).map((p) => p.label);
  revealToken(`Token for ${answers.name}`, created.token, {
    command: `claude mcp add --transport http tallylamp ${location.origin}/mcp --header "Authorization: Bearer ${created.token}"`,
    note: granted.length ? `Also allowed: ${granted.join(", ")}. Change this any time from Permissions on its row.` : undefined,
  });
}

async function rotate(id) {
  const agent = state.agents.find(a => a.id === id);
  let result;
  const answers = await askFor(`Replace token${agent ? ` for ${agent.name}` : ""}`, [], "Replace token", async () => {
    result = await api(`/api/v1/agents/${id}/rotate`, { method: "POST" });
  }, {
    description: `The current token will stop working immediately. Any client using ${agent ? `${agent.name}’s` : "this agent’s"} token will lose access until you update it with the replacement. The new token is shown once, so copy it before closing.`,
  });
  if (!answers || !result) return;
  revealToken(`New token${agent ? ` for ${agent.name}` : ""}`, result.token, { note: "Update every client using the previous token. It no longer works." });
}

async function toggleAgent(a) {
  if (
    a.enabled &&
    !(await confirmDialog({ title: `Revoke ${a.name}?`, action: "Revoke agent", danger: true,
      body: "Its token stops working immediately and anything using it is disconnected. You can enable it again, but the same token will not come back." }))
  ) return;
  await act(async () => {
    await api(`/api/v1/agents/${a.id}`, { method: "PATCH", body: { enabled: !a.enabled } });
    await render();
  });
}

async function takeControl(id) {
  await act(async () => {
    // This always sent force:true, which silently cuts off whoever is holding the lease. Taking
    // it from an agent is the point of the button; taking it from another person is not.
    let held = null;
    try {
      held = (await api(`/api/v1/browsers/${id}`)).browser.control;
    } catch { /* let the POST below report the real failure */ }
    if (
      held?.controllerType === "human" &&
      held.controllerId &&
      held.controllerId !== state.me?.id &&
      !(await confirmDialog({ title: "Someone else has control", action: "Take control anyway", danger: true,
        body: "Another person is controlling this browser right now. Taking it cuts them off part-way through whatever they are doing." }))
    ) return;
    await api(`/api/v1/browsers/${id}/control`, { method: "POST", body: { force: true } });
    keptSmall.delete(id);
    detailTabs.delete(id);
    // Always go to the viewer. The lease is short and only the detail page's socket heartbeat
    // renews it, so "take control" from the grid used to hand back a browser after 90 seconds
    // without the operator touching anything or being told.
    go(`/browsers/${id}`);
  });
}

async function returnControl(id) {
  await act(async () => {
    await api(`/api/v1/browsers/${id}/control`, { method: "DELETE" });
    go(`/browsers/${id}`);
  });
}

const PENDING = { start: "Starting…", stop: "Stopping…", restart: "Restarting…" };

/**
 * Starting Chrome takes seconds, and nothing on the page moved until it had finished, so a
 * pressed Start looked ignored and got pressed again. The button that was pressed says what
 * is happening, at once. A successful call repaints; a failed one gets its button back.
 */
async function call(path, button) {
  const pending = PENDING[path.split("/").pop()];
  const hold = button ? holdButton(button, pending || button.textContent, pending ? "breathing" : "shaping") : null;
  try {
    return await act(async () => {
      await api(path, { method: "POST" });
      await render();
    });
  } finally {
    if (button?.isConnected) hold.release();
  }
}

/**
 * Stopping a persistent browser keeps its logins, data and tabs, so it runs at once and offers
 * Undo instead of asking first. A temporary browser makes no such promise and gets no Undo.
 */
async function stopBrowser(b, button) {
  if (!(await call(`/api/v1/browsers/${b.id}/stop`, button))) return;
  toast(`${b.name} stopped`, b.persistent
    ? { detail: "Its logins and data are kept.", undo: () => call(`/api/v1/browsers/${b.id}/start`) }
    : {});
}

async function destroyBrowser(id, name, linked = false) {
  // A linked browser's profile lives on its owner's machine and is not touched. Promising
  // that logins will be lost would be untrue, and would scare people off a harmless cleanup.
  if (linked) {
    if (!(await confirmDialog({ title: `Delete ${name}?`, action: "Delete", danger: true,
      body: "This removes it from Tallylamp and revokes its link. Nothing in the browser itself changes: its tabs, logins and history stay exactly as they are." }))) return;
    return act(async () => {
      await api(`/api/v1/browsers/${id}`, { method: "DELETE" });
      go("/");
    });
  }
  // Name the browser, and say what actually goes: browsers.ts removes the profile directory AND
  // the download directory, which the old wording never mentioned.
  if (!(await confirmDialog({ title: `Delete ${name}?`, action: "Delete browser", danger: true, typeName: name,
    body: ["Its profile and its downloaded files are removed, and its saved logins go with them. You will have to sign in to those sites again.", "This cannot be undone."] }))) return;
  await act(async () => {
    await api(`/api/v1/browsers/${id}`, { method: "DELETE" });
    go("/");
  });
}

async function logout() {
  if (state.signingOut) return;
  state.signingOut = true;
  const button = document.querySelector(".logout");
  const hold = button ? holdButton(button, "Signing out…") : null;
  try {
    try {
      await api("/api/v1/logout", { method: "POST" });
    } catch (e) {
      flash(`Sign-out failed: ${e.message}. The server has not confirmed that your session ended.`);
      const retry = await askFor("Sign-out failed", [], "Retry sign-out", async () => {
        await api("/api/v1/logout", { method: "POST" });
      }, { description: "The server has not confirmed sign-out. Your session may still be active. Retry to end it; closing this dialog keeps the current page." });
      if (!retry) return;
    }
    state.me = null;
    go("/login");
  } finally {
    state.signingOut = false;
    hold?.release();
  }
}

const DATA_PATHS = { ...Object.fromEntries(["status", "browsers", "agents", "seeds", "requests", "workers", "gateways"].map(name => [name, `/api/v1/${name}`])), androidDevices: "/api/v1/android-devices" };
const dataLoads = new Map();

async function retryDataset(name) {
  await loadDataset(name);
  syncRequestBadges();
  const current = route().name;
  if (current === "home") paintBrowsers();
  else if (current === "agents") void agentsView();
  else if (current === "seeds") void seedsView();
  else if (current === "workers") void workersView();
  else if (current === "gateways") void gatewaysView();
  else if (current === "android") void androidView();
  else if (current === "settings") void settingsView();
  else if (current === "browser") detailMetadataRefresh?.();
}

function dataNotice(name, label, retry = () => retryDataset(name)) {
  const data = (state.data[name] ??= { loading: false, error: "", loadedAt: null });
  if (data.loading && !data.loadedAt) return h("div", { class: "data-notice sub", role: "status" }, `Loading ${label}…`);
  if (!data.error) return null;
  return h("div", { class: "data-notice err", role: "alert" },
    h("div", {}, `Could not refresh ${label}. ${data.error}`),
    data.loadedAt ? h("div", { class: "sub" }, `Showing the last successful update from ${new Date(data.loadedAt).toLocaleTimeString()}.`) : null,
    h("button", { class: "btn", disabled: data.loading, onClick: (e) => {
      const button = e.currentTarget;
      const hold = holdButton(button, "Retrying…");
      void act(async () => {
        try { await retry(); }
        finally {
          if (button.isConnected) hold.release();
        }
      });
    } }, data.loading ? "Retrying…" : "Retry"));
}

function loadDataset(name) {
  if (dataLoads.has(name)) return dataLoads.get(name);
  const data = state.data[name];
  data.loading = true;
  const adminOnly = ["agents", "seeds", "workers", "gateways", "androidDevices"].includes(name);
  const pending = (adminOnly && state.me?.type !== "admin" ? Promise.resolve({ [name]: [] }) : api(DATA_PATHS[name]))
    .then(value => {
      state[name] = name === "status" ? value : name === "androidDevices" ? (value.devices || []) : value[name];
      if (name === "agents") {
        state.permissions = value.permissions || [];
        state.defaultScopes = value.defaultScopes || [];
      }
      data.loadedAt = new Date().toISOString();
      data.error = "";
    }).catch(error => { data.error = error.message; })
    .finally(() => { data.loading = false; dataLoads.delete(name); });
  dataLoads.set(name, pending);
  return pending;
}

async function refresh({ onAuthenticated, onData } = {}) {
  try {
    state.me = (await api("/api/v1/me")).principal;
  } catch (e) {
    // Only "not authenticated" means log out. Anything else is a broken request, and
    // sending the operator to the password box mid-incident loses their place.
    if (e.status === 401 || e.status === 403) {
      state.me = null;
      return false;
    }
    flash(`Cannot reach Tallylamp: ${e.message}`);
    return null;
  }
  const tasks = Object.keys(DATA_PATHS).map(name => loadDataset(name).then(() => onData?.(name)));
  onAuthenticated?.();
  await Promise.all(tasks);
  return true;
}

let busyTimer = 0;

/** Show a progress bar only if the work outlasts the ~400ms people notice. */
function busy(on) {
  clearTimeout(busyTimer);
  if (on) {
    busyTimer = setTimeout(() => document.body.classList.add("busy"), 150);
  } else {
    document.body.classList.remove("busy");
  }
}

/**
 * How to link a browser. There is nothing to configure on this side: the extension starts the
 * pairing and the approval lands at /pair. So this is three steps and the one value the
 * person has to carry across, with a button to copy it.
 */
// Attached to every release under this one name by the release workflow, so "latest" always
// resolves. The dashboard cannot build a versioned link: config.version is not the release.
const LINK_EXTENSION_ZIP = "https://github.com/nxfi777/tallylamp/releases/latest/download/tallylamp-link.zip";

function linkBrowserHelp() {
  const address = location.host;
  openModal("Link your own browser", (close) => [
    h("h2", {}, "Link your own browser"),
    h("p", { class: "sub" }, "Let an agent use a tab in the browser you already have open, with the logins it already has. You pick each tab, and you can take it back at any time."),
    h("ol", { class: "steps" },
      h("li", {}, h("a", { href: LINK_EXTENSION_ZIP, rel: "noopener" }, "Download Tallylamp Link"), " and unzip it somewhere it can stay. Chrome reads that folder every time it starts, so not your Downloads folder."),
      h("li", {}, "In Chrome, Edge, Brave or another Chromium browser, open ", h("code", {}, "chrome://extensions"), ", turn on Developer mode, press Load unpacked and choose the ", h("code", {}, "tallylamp-link"), " folder."),
      h("li", {}, "Click its toolbar icon and enter this server's address:",
        h("div", { class: "copyrow" },
          h("code", {}, address),
          h("button", { class: "btn secondary", onClick: async (e) => { await navigator.clipboard.writeText(address); e.currentTarget.textContent = "Copied"; } }, "Copy"),
        )),
      h("li", {}, "Approve the code it shows you. That page opens by itself."),
    ),
    h("p", { class: "sub" }, "Firefox and Safari can't be linked. They give extensions no way to drive a tab."),
    h("div", { class: "row modal-foot" }, h("button", { class: "btn primary", onClick: () => close() }, "Done")),
  ]);
}

/**
 * Approve or deny a browser that asked to be linked. The decision being made is "may this
 * agent act as me in that browser", so the page puts those two facts next to each other and
 * keeps everything else out of the way.
 */
async function pairView(code) {
  const say = (...kids) => layout(h("div", { class: "pair" }, ...kids));
  if (!code) {
    return say(h("h1", {}, "Link a browser"),
      h("p", { class: "sub" }, "This page approves a code from the Tallylamp Link extension. Open the extension in the browser you want to link and press Connect. It brings you back here with the code filled in."),
      h("div", { class: "row" }, h("button", { class: "btn secondary", onClick: () => go("/") }, "Back to browsers")));
  }
  let pairing;
  try {
    ({ pairing } = await api(`/api/v1/links/pair/${encodeURIComponent(code)}`));
  } catch (e) {
    return say(h("h1", {}, "That code isn't waiting for approval"),
      h("p", { class: "sub" }, e.status === 404
        ? "Codes last 10 minutes and work once, so this one has expired or was already used. Press Connect in the extension again to get a new one."
        : e.message),
      h("div", { class: "row" }, h("button", { class: "btn secondary", onClick: () => go("/") }, "Back to browsers")));
  }
  if (pairing.state !== "pending") {
    return say(h("h1", {}, pairing.state === "denied" ? "This request was denied" : "This browser is already linked"),
      h("p", { class: "sub" }, pairing.state === "denied" ? "Nothing was linked. Press Connect in the extension to ask again." : "Nothing more to do here. Share a tab from the extension when you want an agent to use it."),
      h("div", { class: "row" }, h("button", { class: "btn primary", onClick: () => go("/") }, "Go to browsers")));
  }

  // Nothing is ticked unless there is exactly one agent. "Who may act as me in my own
  // browser" is a commitment, and a default would make it for the operator.
  const enabled = state.agents.filter((a) => a.enabled);
  const picker = agentPicker(enabled.length === 1 ? [enabled[0].id] : [], false);
  const err = h("div", { class: "err", role: "alert" });
  let pending = false;
  let hold = null;
  function setPending(value, decision) {
    pending = value;
    hold?.release();
    hold = null;
    form.approve.disabled = value;
    form.deny.disabled = value;
    if (value) hold = decision === "approve" ? holdButton(form.approve, "Linking…") : holdButton(form.deny, "Denying…");
    if (value) form.setAttribute("aria-busy", "true");
    else form.removeAttribute("aria-busy");
  }
  const form = h("form", {
    class: "pair-form",
    onSubmit: async (e) => {
      e.preventDefault();
      if (pending) return;
      err.textContent = "";
      setPending(true, "approve");
      try {
        const chosen = picker.value();
        const out = await api(`/api/v1/links/pair/${encodeURIComponent(pairing.userCode)}/approve`, {
          method: "POST", body: { ...chosen, name: form.browserName.value },
        });
        const nobody = !chosen.anyAgent && !chosen.agentIds.length;
        say(h("h1", {}, `${out.browser.name} is linked`),
          h("p", { class: "sub" }, "Go back to that browser. The extension now says Connected. Open the tab you want to hand over and press Share this tab."),
          h("p", { class: "sub" }, accessSummary(chosen, `“${out.browser.name}”`), " ",
            nobody ? "Tick agents on its page when you want one to drive it." : "No agent can do anything there until a tab is shared."),
          h("div", { class: "row" }, h("button", { class: "btn primary", onClick: () => go("/") }, "Back to browsers")));
      } catch (ex) {
        err.textContent = `Could not link this browser: ${ex.message}. Try again.`;
      } finally { setPending(false); }
    },
  },
    h("label", { for: "pair-name" }, "Name it"),
    h("input", { id: "pair-name", name: "browserName", value: pairing.deviceName, maxlength: "60", required: "required" }),
    picker.el,
    h("p", { class: "sub" }, "Leave everything unticked to watch it from this dashboard only. You can change this later on the browser's page."),
    err,
    h("div", { class: "row pair-actions" },
      h("button", { class: "btn primary", name: "approve", type: "submit" }, "Approve and link"),
      h("button", {
        class: "btn secondary", name: "deny", type: "button",
        onClick: async () => {
          if (pending) return;
          err.textContent = "";
          setPending(true, "deny");
          try {
            await api(`/api/v1/links/pair/${encodeURIComponent(pairing.userCode)}/deny`, { method: "POST" });
            say(h("h1", {}, "Request denied"), h("p", { class: "sub" }, "Nothing was linked, and the extension has been told."),
              h("div", { class: "row" }, h("button", { class: "btn secondary", onClick: () => go("/") }, "Back to browsers")));
          } catch (ex) {
            err.textContent = `Could not confirm denial: ${ex.message}. Check the code and press Deny to retry.`;
          } finally { setPending(false); }
        },
      }, "Deny"),
    ),
  );

  say(
    h("h1", {}, "Link this browser?"),
    h("p", { class: "sub" }, "Check this code matches the one in the extension. If you didn't just press Connect there, deny it."),
    h("div", { class: "pair-code", "aria-label": `Pairing code ${pairing.userCode.split("").join(" ")}` }, pairing.userCode),
    h("dl", { class: "kv" },
      h("dt", {}, "Browser"), h("dd", {}, pairing.deviceName),
      h("dt", {}, "Asking from"), h("dd", { class: "mono" }, pairing.remoteAddr || "unknown address"),
      h("dt", {}, "Asked"), h("dd", {}, ago(pairing.createdAt)),
    ),
    h("div", { class: "pair-grant" },
      h("h2", {}, "What linking allows"),
      h("p", {}, "The agents you tick can see and control tabs that are shared from the extension. In those tabs they act as whoever that browser is signed in as."),
      h("p", {}, "They cannot reach tabs that were not shared, read the browser's cookie jar, upload files from that computer, lend the browser to another agent, or start anything while it is closed. You can change who can use it, or revoke the link, from this dashboard at any time."),
    ),
    form,
  );
}

const TITLES = { pair: "Link a browser", home: "Browsers", requests: "Requests", agents: "Agents", seeds: "Saved profiles", workers: "Workers", gateways: "Gateways", android: "Android", settings: "Settings", login: "Sign in" };

let renderSeq = 0;

async function render() {
  // A slow browserView used to paint its detail page over whatever route the operator had since
  // navigated to — and then open a viewer socket for a browser they had already left.
  const seq = ++renderSeq;
  teardownViewer();
  detailMetadataRefresh = null;
  closeMenu();
  const r = route();
  // Every route used to read "Tallylamp", so a row of pinned tabs was indistinguishable and
  // browser history was useless.
  document.title = r.name === "browser" ? "Browser · Tallylamp" : `${TITLES[r.name] || "Tallylamp"} · Tallylamp`;
  if (r.name === "login") return loginView();
  layout([h("h1", {}, TITLES[r.name] || "Browser"),
    h("div", { class: "data-notice sub", role: "status" }, "Loading your dashboard…")], { placeholder: true });
  // Asked for alongside /me rather than after it. On the way into a browser it was the second of
  // two round trips between the click and the page, and the page is what a transition waits for.
  const detail = r.name === "browser" ? api(`/api/v1/browsers/${r.id}`) : null;
  // Read by browserView, which reports its own failures; this only keeps a request nobody reads,
  // because /me said to log in, from surfacing as an unhandled rejection.
  detail?.catch(() => {});
  busy(true);
  let ok;
  let detailStarted = false;
  let homePaint = 0;
  const showRoute = (name) => {
    if (seq !== renderSeq) return;
    syncRequestBadges();
    if (r.name === "home") {
      if (!name) homeView();
      // The six parallel datasets often finish in one frame. Rebuilding every card
      // for each response multiplies DOM work without showing an intermediate frame.
      else if (!homePaint) homePaint = requestAnimationFrame(() => {
        homePaint = 0;
        if (seq === renderSeq) paintBrowsers();
      });
    } else if (r.name === "browser") {
      if (!detailStarted) {
        detailStarted = true;
        void browserView(r.id, seq, detail);
      } else detailMetadataRefresh?.();
    } else if (r.name === "pair") {
      if (!detailStarted && !state.data.agents.loading) { detailStarted = true; void pairView(r.code); }
    } else if (r.name === "requests") {
      if (!name) void requestsView();
      else paintRequests();
    } else if (r.name === "agents" && (!name || name === "agents")) void agentsView();
    else if (r.name === "seeds" && (!name || ["seeds", "browsers"].includes(name))) void seedsView();
    else if (r.name === "workers" && (!name || name === "workers")) void workersView();
    else if (r.name === "gateways" && (!name || name === "gateways")) void gatewaysView();
    else if (r.name === "android" && (!name || ["androidDevices", "agents"].includes(name))) void androidView();
    // Only Security and Instance read /status; repainting Preferences on it would drop focus.
    else if (r.name === "settings" && (!name || (name === "status" && ["security", "instance"].includes(settingsSection())))) void settingsView();
  };
  try {
    ok = await refresh({ onAuthenticated: () => { startEvents(); showRoute(); }, onData: showRoute });
  } finally {
    busy(false);
  }
  if (seq !== renderSeq) return; // the operator navigated while refresh() was in flight
  if (ok === false) return loginView();
  if (ok === null) layout([h("h1", {}, "Dashboard unavailable"),
    h("p", {}, "Your session has not been signed out. Retry when the server is available."),
    h("button", { class: "btn primary", onClick: () => void render() }, "Retry")]);
}

window.addEventListener("popstate", (e) => {
  // Back leaves full screen before it leaves the page, and so keeps the turn. On a phone it is a
  // swipe from the edge, and the pointer is moved by swiping too.
  if (filled) {
    history.pushState({}, "", shownPath);
    filled(true);
    return;
  }
  navigate({ restore: true, uaTransition: e.hasUAVisualTransition });
});
void render();

// /api/v1/events is admin-guarded. This used to run at module load, which on a cold visit is
// the login screen, so it 401'd and gave up — and nothing on the dashboard was live for the rest
// of the session. Started after authentication instead, and only once.
let eventsStarted = false;
function startEvents() {
  if (eventsStarted || !window.EventSource) return;
  eventsStarted = true;
  // The host's process count moves with no event to say so. Status only, not the fleet: a full
  // refresh also re-requests every running browser's thumbnail.
  setInterval(async () => {
    if (route().name !== "home" || document.hidden) return;
    await loadDataset("status");
    if (fleetCountEl) fleetCountEl.replaceChildren(fleetMeter());
    if (requestsHost) requestsHost.replaceChildren(...homeNotices());
  }, 15_000);
  let timer = 0;
  let backoff = 1000;
  let lastRepaint = -Infinity;
  let dirty = false;
  // The first change after an idle period is visible immediately. During a burst retain
  // the 1.5-second request ceiling, without a trailing debounce that can starve updates.
  const repaint = () => {
    timer = 0;
    if (document.hidden) return;
    // A repaint replaces the cards, which closes any menu open on them. Hold it until the
    // menu is gone, rather than pull a menu out from under the pointer.
    if (openMenu) {
      timer = setTimeout(repaint, 1500);
      return;
    }
    dirty = false;
    lastRepaint = performance.now();
    void refresh().then(() => {
        // Repaint the cards, not the page. This used to call homeView(), which rebuilds the
        // whole layout — so an operator typing in the filter lost focus to <body> and had the
        // caret sent back to the start, roughly every time any agent touched any browser.
        syncRequestBadges();
        if (route().name === "home") paintBrowsers();
        if (route().name === "requests") paintRequests();
        // A worker joining or dropping off is an event too. Not while a dialog is open: the
        // join token is shown once, and the page behind it can wait.
        if (route().name === "workers" && !document.querySelector(".modal")) void workersView();
        // A gateway connecting or dropping is what that page is for.
        if (route().name === "gateways" && !document.querySelector(".modal")) void gatewaysView();
        if (route().name === "android" && !document.querySelector(".modal")) void androidView();
        const sitesPanel = document.getElementById("profile-sites");
        const current = sitesPanel && state.browsers.find(b => b.id === sitesPanel.dataset.browserId);
        if (current) sitesPanel.updateSites(current.signedInSites || []);
    });
  };
  const queueRepaint = () => {
    dirty = true;
    if (!timer && !document.hidden) timer = setTimeout(repaint, Math.max(0, 1500 - (performance.now() - lastRepaint)));
  };
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && dirty) queueRepaint();
  });
  const listen = () => {
    let es;
    try {
      es = new EventSource("/api/v1/events");
    } catch {
      return;
    }
    es.onopen = () => { backoff = 1000; };
    es.onmessage = (msg) => {
      // A move's progress goes straight into its card and its page, every second, with no
      // refetch and no repaint in between.
      try {
        const ev = JSON.parse(msg.data);
        // A beat, not a change: nothing to refetch, only the "is working" lines to light.
        if (ev.type === "browser.agent_active") {
          markAgentBusy(ev.browserId, ev.payload);
          return;
        }
        if (ev.type === "browser.files") {
          if (filesPane?.id === ev.browserId && !document.hidden) void filesPane.load();
          return;
        }
        if (ev.type === "browser.moving") {
          for (const el of document.querySelectorAll(`[data-move-progress="${ev.browserId}"]`)) el.textContent = movingText({ moving: ev.payload });
        }
        // A browser's page redrew itself only after a move it started. One started anywhere
        // else -- another tab, the API -- left it naming the old host and holding a Full
        // browser view of a Chrome that had stopped, until the page was reloaded.
        const r = route();
        if (ev.type === "browser.moved" && r.name === "browser" && r.id === ev.browserId && !movesFromHere.has(ev.browserId) &&
            !openMenu && !document.querySelector(".modal")) {
          void render();
        }
      } catch { /* not every message is an event */ }
      queueRepaint();
    };
    es.onerror = () => {
      // EventSource retries by itself only while the connection is merely dropped. A closed
      // stream stays closed, and the fleet then silently stops updating.
      if (es.readyState !== EventSource.CLOSED) return;
      setTimeout(listen, backoff);
      backoff = Math.min(backoff * 2, 30000);
    };
  };
  listen();
}
