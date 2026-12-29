# Tallylamp 0.14.0

> If one of your programs opens several connections with the same agent token, use
> [0.14.1](release-0.14.1.md). This release keeps them out of each other's tabs.

Two or more agents can work in one browser at the same time, each in its own tab.
This covers browsers Tallylamp runs and [linked browsers](linked-browsers.md).

## What changes

- **Several agents in one browser.** The first agent to click, type, navigate or
  run a script in a tab has it until it leaves the tab alone for three minutes or
  disconnects. Anyone else who acts there gets a `tab_in_use` error naming that
  agent. Every agent can still read every tab. Before this release, a second agent
  was refused with `already_controlled` until the first one's 90-second lease ran
  out, and then nothing kept the two apart.
- **Add an agent yourself.** On a browser's **Access** tab, choose **Add an
  agent…**, then whether it can click and type or only read. It needs no extra
  scope and lasts until you revoke it. For a linked browser, tick both agents
  under **Who can use it**. The new API call is
  `PUT /api/v1/browsers/{id}/grants/{agentId}`, administrator only.
- **Agents know about each other.** `list_pages` marks the tabs other agents are
  using, and `new_page` opens in the background while someone else is working. The
  dashboard names every agent at work. **Take control** still pauses all of them.
- **What affects the whole browser waits its turn.** While another agent is
  working, an agent cannot stop, delete, save or resize the browser and gets
  `others_at_work`. `tallylamp_desktop_action` asks for a new screenshot if
  someone else has changed what is in front.
- **A second agent can act in a linked browser.** Its clicks and scripts used to
  time out. Frames from other sites that were on a page before an agent connected
  now reach it too.
- **Each agent has its own screen recording**, up to four at once in a browser.
- **A held-up browser says why.** If a page is waiting for a site that never
  answers, or has an `alert`, `confirm` or `prompt` open, an agent that connects
  gets a `browser_unavailable` error after 30 seconds and can retry. It used to get
  an internal error after a minute, and what it had asked for could run later.
- **Audits and performance traces need control.** `lighthouse_audit` and
  `performance_start_trace` reload the page, so an agent that may only read can no
  longer run them, and no agent can while a person has control.

## Limits

- Every tab shares the browser's logins. If one agent signs out of a site, all of
  them are signed out.
- Agents that share one MCP session, such as subagents, count as one. Only the
  `pageId` each passes keeps them apart.
- Letting another agent click and type in a browser closes its loopback tunnels.
  No new one can be opened until you revoke that access.

See [several agents in one browser](mcp-compatibility.md#several-agents-in-one-browser)
for the rest.

## Upgrading

No schema or environment variable changes from `0.13.5`. Upgrade the main instance
and every worker together. While they run different releases, the main instance
starts nothing on a worker, and a linked browser connected through an older worker
does not keep agents out of each other's tabs. Redeploys restart running browsers;
their profiles stay on the volume.

Tallylamp Link is unchanged apart from its version number.
