/**
 * Several agents in one browser at once.
 *
 * Every MCP session drives Chrome through a bridge of its own, so two of them can work side by
 * side already. What they cannot do is share a tab: one navigates while the other is halfway
 * through a form. The control lease used to prevent that by shutting the second agent out of the
 * whole browser. This gives the same protection one tab at a time.
 *
 * The first session to act in a tab has it, until it has left that tab alone for TAB_HOLD_MS.
 * Looking reserves nothing, and anyone may look at any tab. A session's tabs go when it does.
 *
 * Subagents that share one MCP connection are one session here and cannot be told apart. They
 * are kept apart by passing their own pageId, which every page tool requires.
 *
 * In memory, because the sessions are.
 */
export const TAB_HOLD_MS = 3 * 60_000;

/** The part of an MCP session that decides whose work is whose. */
export type AgentSession = { id: string; openedAt: number; principal: { type: string; id: string; name: string } };

type Use = { calledAt: number; seenAt: number };

/** One session's place in one browser. It lives exactly as long as that session's bridge. */
export class Seat {
  /** When its latest call began, and the latest moment it was known to be busy. */
  calledAt: number;
  seenAt: number;
  /** A reader has no tabs, blocks nobody and is not counted as working. */
  acts = false;
  /** By the tab's own id, which is the same through every bridge. Page numbers are not. */
  readonly tabs = new Map<string, Use>();
  /** Sessions this one has already been told about. */
  readonly met = new Set<string>();

  constructor(readonly session: AgentSession, now = Date.now()) {
    this.calledAt = this.seenAt = now;
  }
}

type Room = {
  seats: Set<Seat>;
  /** Who last changed what is in front, and when each session last looked at the window. */
  front?: { by: AgentSession; at: number };
  looked: Map<string, number>;
};

const sameAgent = (a: AgentSession, b: AgentSession) => a.principal.type === b.principal.type && a.principal.id === b.principal.id;

export class TabSharing {
  private readonly rooms = new Map<string, Room>();

  /** `mayAct`: whether that session can still act in the browser, since a grant can be taken back. */
  constructor(private readonly mayAct: (browserId: string, session: AgentSession) => boolean = () => true) {}

  join(browserId: string, session: AgentSession, now = Date.now()): Seat {
    let room = this.rooms.get(browserId);
    if (!room) this.rooms.set(browserId, (room = { seats: new Set(), looked: new Map() }));
    const seat = new Seat(session, now);
    room.seats.add(seat);
    return seat;
  }

  leave(browserId: string, seat: Seat): void {
    const room = this.rooms.get(browserId);
    room?.seats.delete(seat);
    room?.looked.delete(seat.session.id);
    if (room && !room.seats.size) this.rooms.delete(browserId);
  }

  /**
   * Whether something `other` did at `calledAt` still counts against `me`.
   *
   * A client that loses its connection comes back as a new session with the same credentials,
   * and its old session stays open until it is reaped. The old one never calls again, so work
   * of the same agent's from before this session opened is this session's own.
   */
  private counts(other: AgentSession, me: AgentSession, use: Use, now: number): boolean {
    if (other.id === me.id || now - use.seenAt >= TAB_HOLD_MS) return false;
    return !sameAgent(other, me) || use.calledAt > me.openedAt;
  }

  private rivals(browserId: string, me: AgentSession): Seat[] {
    const seats = [...(this.rooms.get(browserId)?.seats ?? [])];
    return seats.filter((s) => s.acts && s.session.id !== me.id && this.mayAct(browserId, s.session));
  }

  /** The other sessions working in this browser now. */
  others(browserId: string, me: AgentSession, now = Date.now()): Seat[] {
    return this.rivals(browserId, me).filter((s) => this.counts(s.session, me, s, now));
  }

  /** Whether another agent has a seat here at all, working or idle. */
  shared(browserId: string, me: AgentSession): boolean {
    return this.rivals(browserId, me).length > 0;
  }

  /** The other session that has this tab now, if one does. */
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
    for (const s of this.rooms.get(browserId)?.seats ?? []) if (s !== seat) s.tabs.delete(tab);
    seat.tabs.set(tab, { calledAt: now, seenAt: now });
    return null;
  }

  /** Look at a tab. Keeps it if it is this session's already, and never takes it. */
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
    const last = this.rivals(browserId, me).find((s) => s.tabs.has(tab) && !sameAgent(s.session, me));
    return last ? `last used by ${called(last.session, me)} ${ago(now - last.tabs.get(tab)!.seenAt)}` : null;
  }

  /** The others this session has not been told about yet. Each is returned once. */
  meet(browserId: string, seat: Seat, now = Date.now()): Seat[] {
    const fresh = this.others(browserId, seat.session, now).filter((s) => !seat.met.has(s.session.id));
    for (const s of fresh) seat.met.add(s.session.id);
    return fresh;
  }

  /**
   * Native input goes to whatever is in front, so it has to know when another agent changed that.
   * `looked` is a session seeing the whole window; `blindTo` is who has moved it since.
   */
  changedFront(browserId: string, by: AgentSession, now = Date.now()): void {
    const room = this.rooms.get(browserId);
    if (room) room.front = { by, at: now };
  }

  looked(browserId: string, me: AgentSession, now = Date.now()): void {
    this.rooms.get(browserId)?.looked.set(me.id, now);
  }

  blindTo(browserId: string, me: AgentSession): AgentSession | null {
    const room = this.rooms.get(browserId);
    if (!room?.front || room.front.by.id === me.id) return null;
    return (room.looked.get(me.id) ?? 0) <= room.front.at ? room.front.by : null;
  }
}

/** How one session refers to another when talking to its agent. */
export function called(other: AgentSession, me: AgentSession): string {
  if (sameAgent(other, me)) return "another session of yours";
  return other.principal.name.replace(/\s*\(connector\)$/, "") || "another agent";
}

export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 90 ? `${s} s ago` : `${Math.round(s / 60)} min ago`;
}
