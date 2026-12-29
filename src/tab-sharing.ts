/**
 * Several agents in one browser at once.
 *
 * Every MCP session drives Chrome through a bridge of its own, so two of them can work side by
 * side already. What they cannot do is share a tab: one navigates while the other is halfway
 * through a form. The control lease used to prevent that by shutting the second agent out of the
 * whole browser. This gives the same protection one tab at a time.
 *
 * The first agent to act in a tab has it, until it has left that tab alone for TAB_HOLD_MS.
 * Looking reserves nothing, and anyone may look at any tab. An agent's tabs go when it does.
 *
 * Who is one agent here depends on how it signed in. An app a person connected (Claude, Codex,
 * ChatGPT) has a session for each chat, so each of its sessions is an agent of its own. An agent
 * token belongs to one program, which may hold several connections that take turns in one tab:
 * one reads the page, another fills it in. So all the sessions of a token are one agent, and
 * nothing here ever comes between them.
 *
 * Subagents that share one MCP connection are one session here and cannot be told apart. They
 * are kept apart by passing their own pageId, which every page tool requires.
 *
 * In memory, because the sessions are.
 */
export const TAB_HOLD_MS = 3 * 60_000;

/** The part of an MCP session that decides whose work is whose. */
export type AgentSession = {
  id: string;
  openedAt: number;
  principal: { type: string; id: string; name: string; labels?: Record<string, string> };
};

const account = ({ principal }: AgentSession): string => `${principal.type}:${principal.id}`;
const sameAccount = (a: AgentSession, b: AgentSession): boolean => account(a) === account(b);

/** Who a session is: a chat of its own, or the one program behind every session with its token. */
export const whoIs = (session: AgentSession): string =>
  session.principal.labels?.kind === "connector" ? session.id : account(session);

type Use = { calledAt: number; seenAt: number };

/** One session's place in one browser. It lives exactly as long as that session's bridge. */
export class Seat {
  /** When its latest call began, and the latest moment it was known to be busy. */
  calledAt: number;
  seenAt: number;
  /** A reader has no tabs, blocks nobody and is not counted as working. */
  acts = false;
  /** Whose seat it is (whoIs). */
  readonly who: string;
  /** By the tab's own id, which is the same through every bridge. Page numbers are not. */
  readonly tabs: Map<string, Use>;
  /** The accounts this one has already been told about. */
  readonly met: Set<string>;

  /** `mate` is another seat of the same agent's in this browser. What is one's is the other's. */
  constructor(readonly session: AgentSession, mate?: Seat, now = Date.now()) {
    this.calledAt = this.seenAt = now;
    this.who = whoIs(session);
    this.tabs = mate?.tabs ?? new Map();
    this.met = mate?.met ?? new Set();
  }
}

type Room = {
  seats: Set<Seat>;
  /** Who last changed what is in front, and when each agent last looked at the window. */
  front?: { by: AgentSession; at: number };
  looked: Map<string, number>;
};

export class TabSharing {
  private readonly rooms = new Map<string, Room>();

  /** `mayAct`: whether that session can still act in the browser, since a grant can be taken back. */
  constructor(private readonly mayAct: (browserId: string, session: AgentSession) => boolean = () => true) {}

  join(browserId: string, session: AgentSession, now = Date.now()): Seat {
    let room = this.rooms.get(browserId);
    if (!room) this.rooms.set(browserId, (room = { seats: new Set(), looked: new Map() }));
    const who = whoIs(session);
    const seat = new Seat(session, [...room.seats].find((s) => s.who === who), now);
    room.seats.add(seat);
    return seat;
  }

  leave(browserId: string, seat: Seat): void {
    const room = this.rooms.get(browserId);
    if (!room) return;
    room.seats.delete(seat);
    if (![...room.seats].some((s) => s.who === seat.who)) room.looked.delete(seat.who);
    if (!room.seats.size) this.rooms.delete(browserId);
  }

  /**
   * Whether something `other` did at `calledAt` still counts against `me`.
   *
   * A chat that loses its connection comes back as a new session with the same credentials,
   * and its old session stays open until it is reaped. The old one never calls again, so work
   * of the same app's from before this session opened is this session's own.
   */
  private counts(other: AgentSession, me: AgentSession, use: Use, now: number): boolean {
    if (now - use.seenAt >= TAB_HOLD_MS) return false;
    return !sameAccount(other, me) || use.calledAt > me.openedAt;
  }

  /** Everyone else who can act here, each as the seat they used last. */
  private rivals(browserId: string, me: AgentSession): Seat[] {
    const mine = whoIs(me);
    const latest = new Map<string, Seat>();
    for (const s of this.rooms.get(browserId)?.seats ?? []) {
      if (!s.acts || s.who === mine || !this.mayAct(browserId, s.session)) continue;
      const known = latest.get(s.who);
      if (!known || s.seenAt > known.seenAt) latest.set(s.who, s);
    }
    return [...latest.values()];
  }

  /** Everyone else at work in this browser now. */
  others(browserId: string, me: AgentSession, now = Date.now()): Seat[] {
    return this.rivals(browserId, me).filter((s) => this.counts(s.session, me, s, now));
  }

  /** Whether anyone else has a seat here at all, working or idle. */
  shared(browserId: string, me: AgentSession): boolean {
    return this.rivals(browserId, me).length > 0;
  }

  /** Whoever else has this tab now, if anyone does. */
  holder(browserId: string, tab: string, me: AgentSession, now = Date.now()): Seat | null {
    return this.rivals(browserId, me).find((s) => {
      const use = s.tabs.get(tab);
      return use && this.counts(s.session, me, use, now);
    }) ?? null;
  }

  /** Act in a tab: take it, or get back whoever has it. */
  take(browserId: string, tab: string, seat: Seat, now = Date.now()): Seat | null {
    const other = this.holder(browserId, tab, seat.session, now);
    if (other) return other;
    // It changed hands, so whoever had it before must not get it back by looking at it.
    for (const s of this.rooms.get(browserId)?.seats ?? []) if (s.who !== seat.who) s.tabs.delete(tab);
    seat.tabs.set(tab, { calledAt: now, seenAt: now });
    return null;
  }

  /** Look at a tab. Keeps it if it is this agent's already, and never takes it. */
  look(tab: string, seat: Seat, now = Date.now()): void {
    if (seat.tabs.has(tab)) seat.tabs.set(tab, { calledAt: now, seenAt: now });
  }

  /** A call has finished. A long one keeps its tab for the full time after it ends. */
  done(tab: string | null, seat: Seat, now = Date.now()): void {
    seat.seenAt = now;
    const use = tab === null ? undefined : seat.tabs.get(tab);
    if (use) use.seenAt = now;
  }

  /** What list_pages says about a tab somebody else uses or has used, or null. */
  mark(browserId: string, tab: string, me: AgentSession, now = Date.now()): string | null {
    const other = this.holder(browserId, tab, me, now);
    if (other) return `in use by ${called(other.session, me)}`;
    const last = this.rivals(browserId, me).find((s) => s.tabs.has(tab) && !sameAccount(s.session, me));
    return last ? `last used by ${called(last.session, me)} ${ago(now - last.tabs.get(tab)!.seenAt)}` : null;
  }

  /** The others this agent has not been told about yet. Once for each, however often they reconnect. */
  meet(browserId: string, seat: Seat, now = Date.now()): Seat[] {
    const fresh = this.others(browserId, seat.session, now).filter((s) => !seat.met.has(account(s.session)));
    for (const s of fresh) seat.met.add(account(s.session));
    return fresh;
  }

  /**
   * Native input goes to whatever is in front, so it has to know when another agent changed that.
   * `looked` is an agent seeing the whole window; `blindTo` is who has moved it since.
   */
  changedFront(browserId: string, by: AgentSession, now = Date.now()): void {
    const room = this.rooms.get(browserId);
    if (room) room.front = { by, at: now };
  }

  looked(browserId: string, me: AgentSession, now = Date.now()): void {
    this.rooms.get(browserId)?.looked.set(whoIs(me), now);
  }

  blindTo(browserId: string, me: AgentSession): AgentSession | null {
    const room = this.rooms.get(browserId);
    const mine = whoIs(me);
    if (!room?.front || whoIs(room.front.by) === mine) return null;
    return (room.looked.get(mine) ?? 0) <= room.front.at ? room.front.by : null;
  }
}

/** How one session refers to another when talking to its agent. */
export function called(other: AgentSession, me: AgentSession): string {
  if (sameAccount(other, me)) return "another session of yours";
  return other.principal.name.replace(/\s*\(connector\)$/, "") || "another agent";
}

export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 90 ? `${s} s ago` : `${Math.round(s / 60)} min ago`;
}
