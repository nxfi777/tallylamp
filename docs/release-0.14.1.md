# Tallylamp 0.14.1

A program that opens several connections with one agent token can use them all in one
tab again, as it could before `0.14.0`.

## What changes

- **One agent token is one agent.** `0.14.0` kept every connection out of the tabs
  of every other, even within one program. If one connection read a page and another
  filled it in, the second could get `tab_in_use` for three minutes. Stopping their
  browser could be refused with `others_at_work`. Connections with the same token now
  share their tabs, and nothing is refused or announced because of one another.
- **Everybody else is still kept apart.** That includes two chats in the same app,
  if you signed the app in, as you do with Claude, Codex or ChatGPT.
- **A recording can be collected on another connection** with the same token, even
  after the one that started it has closed.
- **An agent hears about each other agent once**, not every time that one reconnects.

If two programs should stay out of each other's tabs, give each its own token. See
[several agents in one browser](mcp-compatibility.md#several-agents-in-one-browser).

## Upgrading

No schema or environment variable changes from `0.13.5` or `0.14.0`. Upgrade the main
instance and every worker together. Redeploys restart running browsers; their
profiles stay on the volume.

If you are coming from `0.13.5`, read the [0.14.0 notes](release-0.14.0.md) too.
Tallylamp Link is unchanged apart from its version number.
