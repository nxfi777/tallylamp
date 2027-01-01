/**
 * A stand-in for the page, small enough to read, that the dashboard's own functions run against.
 * Tests press the real buttons, with requests still unanswered where that matters.
 */
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { strict as assert } from "node:assert";

export const source = readFileSync(new URL("../dashboard/app.js", import.meta.url), "utf8");
export function fn(name: string) {
  const start = source.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.notEqual(start, -1, `${name} exists`);
  return source.slice(start, source.indexOf("\n}", start) + 2);
}

export class Element {
  children: Element[] = [];
  parent: Element | null = null;
  attrs: Record<string, string> = {};
  events: Record<string, (event: any) => any> = {};
  disabled = false;
  value = "";
  dataset: Record<string, string> = {};
  ownText = "";
  open = false;
  hidden = false;
  style: Record<string, string> = {};
  offsetWidth = 0;
  constructor(public tag: string, public doc: any) {}
  get childNodes() { return [...this.children]; }
  get firstChild() { return this.children[0] ?? null; }
  get tagName() { return this.tag.toUpperCase(); }
  get isConnected(): boolean { return this.parent ? this.parent.isConnected : this === this.doc.body; }
  get textContent(): string { return this.ownText + this.children.map(el => el.textContent).join(""); }
  set textContent(text: string) { this.ownText = text; this.children = []; }
  setAttribute(key: string, value: any) {
    this.attrs[key] = String(value);
    if (key === "value") this.value = String(value);
    if (key === "disabled") this.disabled = true;
    if (key === "hidden") this.hidden = true;
    if (key.startsWith("data-")) this.dataset[key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(value);
  }
  removeAttribute(key: string) { delete this.attrs[key]; }
  addEventListener(type: string, handler: any) { this.events[type] = handler; }
  contains(target: Element): boolean { return target === this || this.children.some(el => el.contains(target)); }
  closest(selector: string): Element | null { return this.matches(selector) ? this : this.parent?.closest(selector) || null; }
  append(...nodes: any[]) {
    for (const node of nodes.flat()) {
      if (node == null || node === false) continue;
      const el = node instanceof Element ? node : new Element("text", this.doc);
      if (!(node instanceof Element)) el.ownText = String(node);
      el.parent = this;
      this.children.push(el);
    }
    if (this.tag === "form") {
      for (const el of this.querySelectorAll("input, select, button")) {
        if (el.attrs.name) (this as any)[el.attrs.name] = el;
      }
    }
  }
  replaceChildren(...nodes: any[]) {
    for (const el of this.children) el.parent = null;
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter(el => el !== this);
    this.parent = null;
  }
  focus() { this.doc.activeElement = this; }
  click() { return this.events.click?.({ currentTarget: this, target: this, preventDefault() {} }); }
  get classList() {
    const names = () => (this.attrs.class || "").split(" ").filter(Boolean);
    return {
      contains: (name: string) => names().includes(name),
      toggle: (name: string, on: boolean) => { this.attrs.class = [...names().filter((n) => n !== name), ...(on ? [name] : [])].join(" "); },
    };
  }
  matches(selector: string): boolean {
    if (selector.startsWith(".")) return (this.attrs.class || "").split(" ").includes(selector.slice(1));
    const match = /^(\w*)(?:\[([^=]+)="([^"]+)"\])?$/.exec(selector);
    return !!match && (!match[1] || this.tag === match[1]) && (!match[2] || this.attrs[match[2]] === match[3]);
  }
  querySelectorAll(selector: string): Element[] {
    const selectors = selector.split(",").map(value => value.trim());
    return this.children.flatMap(el => [
      ...(selectors.some(value => el.matches(value)) ? [el] : []),
      ...el.querySelectorAll(selector),
    ]);
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] || null; }
}

/** Run these functions of the dashboard's, or `code` that has them in it, with `extra` standing in for the rest. */
export function harness(names: string[], extra: Record<string, unknown> = {}, code = names.map(fn).join("\n")) {
  const listeners = new Map<string, (event: any) => void>();
  const document: any = {
    activeElement: null,
    addEventListener: (type: string, handler: any) => listeners.set(type, handler),
    removeEventListener: (type: string) => listeners.delete(type),
    getElementById: (id: string) => id === "app" ? app : null,
    querySelector: (selector: string) => document.body.querySelector(selector),
  };
  document.body = new Element("body", document);
  const app = new Element("div", document);
  document.body.append(app);
  const h = (tag: string, attrs: Record<string, unknown> = {}, ...kids: unknown[]) => {
    const el = new Element(tag, document);
    for (const [key, value] of Object.entries(attrs)) {
      if (key.startsWith("on")) el.events[key.slice(2).toLowerCase()] = value as any;
      else if (value !== false && value != null) el.setAttribute(key, value);
    }
    el.append(...kids);
    return el;
  };
  const state = { me: { id: "operator" }, agents: [], browsers: [], seeds: [], ...extra.state as object };
  const context: any = { h, document, state, knownProjects: () => [], orb: () => h("canvas", { class: "orb" }), ...extra };
  context.state = state;
  const functions = runInNewContext(`${code}; ({${names.join(",")}})`, context);
  return { ...functions, document, state, h, app, key: (key: string) => listeners.get("keydown")?.({ key, preventDefault() {} }) };
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
