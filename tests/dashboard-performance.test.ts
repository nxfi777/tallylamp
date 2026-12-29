import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';
const source = readFileSync(new URL('../dashboard/app.js', import.meta.url), 'utf8');
const fn = (name: string) => {
  const start = source.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.ok(start >= 0);
  return source.slice(start, source.indexOf('\n}', start) + 2);
};
test('a lifecycle action does one refresh and keeps its pending state until rendering finishes', async () => {
  let requests = 0, renders = 0, finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const call = runInNewContext(`const PENDING={start:'Starting…'};${fn('call')};call`, {
    act: (cb: () => Promise<void>) => cb(), api: async () => { requests++; },
    refresh: () => { throw new Error('redundant refresh'); },
    render: async () => { renders++; await pending; },
    // Chrome starting is the breathing orb's meaning; the stand-in records which orb was asked for.
    holdButton: (b: any, label: string, state: string) => {
      orbs.push(state);
      const before = b.textContent;
      b.disabled = true; b.textContent = label;
      return { release() { b.disabled = false; b.textContent = before; } };
    },
  });
  const orbs: string[] = [];
  const button = { textContent: 'Start', isConnected: true, disabled: false };
  const task = call('/api/v1/browsers/example/start', button);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 1); assert.equal(renders, 1);
  assert.equal(button.disabled, true); assert.equal(button.textContent, 'Starting…');
  assert.deepEqual(orbs, ['breathing']);
  finish(); await task;
  assert.equal(button.disabled, false); assert.equal(button.textContent, 'Start');
});
test('parallel data completions share a paint and a stale frame cannot overwrite another route', async () => {
  const frames: Array<() => void> = [];
  let paintCount = 0, current = 'home';
  const noop = () => {};
  const render = runInNewContext(`let renderSeq=0,detailMetadataRefresh=null;const TITLES={};${fn('render')};render`, {
    document: {}, route: () => ({ name: current }), layout: noop, h: noop, busy: noop,
    teardownViewer: noop, closeMenu: noop, syncRequestBadges: noop, startEvents: noop,
    homeView: noop, loginView: noop, paintBrowsers: () => paintCount++,
    requestAnimationFrame: (cb: () => void) => { frames.push(cb); return frames.length; },
    refresh: async ({ onAuthenticated, onData }: any) => {
      onAuthenticated(); for (const name of ['browsers', 'agents', 'status', 'workers', 'seeds', 'requests']) onData(name);
      return true;
    },
  });
  await render(); assert.equal(frames.length, 1); frames[0](); assert.equal(paintCount, 1);
  await render(); current = 'login'; await render(); frames[1](); assert.equal(paintCount, 1);
});

test('live changes refresh immediately after idle, rate-limit bursts, and wait while hidden or a menu is open', async () => {
  let now = 0, nextId = 0, refreshes = 0, source: any;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const listeners: Record<string, () => void> = {};
  const document = { hidden: false, addEventListener: (type: string, cb: () => void) => { listeners[type] = cb; },
    querySelector: () => null, querySelectorAll: () => [], getElementById: () => null };
  class EventSource { static CLOSED = 2; constructor() { source = this; } }
  const env = runInNewContext(`let eventsStarted=false,openMenu=null;${fn('startEvents')};({startEvents,setMenu:value=>{openMenu=value;}})`, {
    window: { EventSource }, EventSource, document, performance: { now: () => now },
    setInterval: () => {}, setTimeout: (callback: () => void, delay: number) => { const id = ++nextId; timers.set(id, { at: now + delay, callback }); return id; },
    refresh: async () => { refreshes++; }, route: () => ({ name: 'home' }), paintBrowsers: () => {},
    syncRequestBadges: () => {}, paintRequests: () => {},
  });
  const runDue = async () => {
    for (const [id, task] of [...timers]) if (task.at <= now) { timers.delete(id); task.callback(); }
    await new Promise(resolve => setImmediate(resolve));
  };
  env.startEvents();
  const event = () => source.onmessage({ data: JSON.stringify({ type: 'browser.updated' }) });
  event(); await runDue(); assert.equal(refreshes, 1);
  for (let i = 0; i < 25; i++) event();
  assert.equal(timers.size, 1); now = 1499; await runDue(); assert.equal(refreshes, 1);
  now = 1500; await runDue(); assert.equal(refreshes, 2);
  document.hidden = true; now = 5000;
  for (let i = 0; i < 25; i++) event();
  assert.equal(timers.size, 0); assert.equal(refreshes, 2);
  document.hidden = false; listeners.visibilitychange(); await runDue(); assert.equal(refreshes, 3);
  now = 7000; env.setMenu({}); event(); await runDue(); assert.equal(refreshes, 3);
  env.setMenu(null); now = 8500; await runDue(); assert.equal(refreshes, 4);
});
test('an agent beat lights its browser once, clears itself, and refetches nothing', () => {
  const timers: Array<() => void> = [];
  let repaints = 0;
  const ctx = {
    state: { agents: [{ id: 'a1', name: 'Claude (connector)' }] },
    agentBusy: new Map<string, Map<string, { name: string }>>(), AGENT_BUSY_MS: 15_000,
    setTimeout: (cb: () => void) => { timers.push(cb); return timers.length; }, clearTimeout: () => {},
    document: { querySelectorAll: () => [{ repaint: () => { repaints++; } }] },
    CSS: { escape: (s: string) => s },
  };
  const mark = runInNewContext(`${fn('markAgentBusy')};${fn('repaintAgentBusy')};markAgentBusy`, ctx);
  mark('b1', { agentId: 'a1', agent: 'Old name (connector)' });
  mark('b1', { agentId: 'a1' });
  assert.equal(repaints, 1, 'a second beat from the same agent repaints nothing');
  assert.equal(ctx.agentBusy.get('b1')!.get('a1')!.name, 'Claude', 'the current name, without the connector suffix');
  timers.at(-1)!();
  assert.equal(ctx.agentBusy.has('b1'), false);
  assert.equal(repaints, 2, 'going quiet repaints the line back');
  const handler = source.slice(source.indexOf('if (ev.type === "browser.agent_active")'), source.indexOf('if (ev.type === "browser.moving")'));
  assert.match(handler, /markAgentBusy\(ev\.browserId, ev\.payload\);\s*return;/, 'a beat must not queue the fleet refetch');
});
test('two agents at work in one browser are both named, and each goes quiet on its own', () => {
  const timers: Array<() => void> = [];
  const { mark, who, inControl } = runInNewContext(`${['markAgentBusy', 'atWork', 'whoIsWorking', 'repaintAgentBusy', 'controllerName'].map(fn).join(';')};
    ({ mark: markAgentBusy, who: whoIsWorking, inControl: controllerName })`, {
    state: { agents: [{ id: 'a1', name: 'Claude (connector)' }, { id: 'a2', name: 'Codex' }, { id: 'a3', name: 'Cursor' }] },
    agentBusy: new Map(), AGENT_BUSY_MS: 15_000,
    setTimeout: (cb: () => void) => timers.push(cb), clearTimeout: () => {},
    document: { querySelectorAll: () => [] }, CSS: { escape: (s: string) => s }, guestHolds: () => false,
  });
  // The first to connect holds the lease. It never meant the other one could not act.
  const browser = { id: 'b1', control: { controllerType: 'agent', controllerId: 'a1' } };
  assert.equal(who('b1'), null);
  assert.equal(inControl(browser), 'Claude');
  mark('b1', { agentId: 'a1' });
  assert.equal(who('b1'), 'Claude is working');
  mark('b1', { agentId: 'a2' });
  assert.equal(who('b1'), 'Claude and Codex are working');
  assert.equal(inControl(browser), 'Claude, Codex');
  assert.equal(inControl({ ...browser, control: { controllerType: 'human', controllerId: 'admin' } }), 'Administrator', 'a person has it alone');
  assert.equal(who('b2'), null, 'only in the browser they are in');
  mark('b1', { agentId: 'a3' });
  assert.equal(who('b1'), '3 agents are working');
  timers[0]!(); timers[2]!();
  assert.equal(who('b1'), 'Codex is working');
});
