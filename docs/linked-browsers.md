# Linked browsers

A linked browser is the browser you already use, on your own machine, driven by an agent through Tallylamp. Every other browser in the fleet is a Chrome that Tallylamp launched in a container. A linked one is your own Chrome, Edge, Brave, Vivaldi, Opera or Arc, with the logins it already has. The agent gets the tabs you hand it and nothing else.

It exists for the jobs a container is bad at. Dribbble serves Tallylamp's hosted Chrome a "confirm you are human" page and loads normally in a laptop browser, because the difference is the datacenter IP. Some accounts are enrolled to one device and you would rather not enrol a second. And sometimes the page you want the agent to look at is already open in front of you.

## What you need

A Tallylamp server new enough to show a **Link your own browser** button on the Browsers page, and a Chromium browser at version 125 or later.

Firefox and Safari cannot be linked. Neither gives extensions a debugger API, so there is nothing for the extension to attach with. Mobile browsers are out for the same reason.

## Link a browser

1. Download [`tallylamp-link.zip`](https://github.com/nxfi777/tallylamp/releases/latest/download/tallylamp-link.zip) from the latest release and unzip it somewhere it can stay. Chrome reads an unpacked extension from its folder every time it starts, so a folder in Downloads that later gets cleared takes the extension with it.
2. Open `chrome://extensions`, turn on Developer mode, press **Load unpacked** and choose the `tallylamp-link` folder. The extension is not in the Chrome Web Store yet.
3. Click the Tallylamp Link icon. It opens as a side panel, which stays open while you switch tabs. A browser without side panels shows the same thing as a popup. Enter your server's address. `tallylamp.example.com` is enough. Plain `http://` is only accepted for a server on the same computer.
4. Press **Connect**. The panel shows a code such as `KXQ7-M2PD`, and the approval page opens in a new tab. Sign in to the dashboard if it asks.
5. Check the code on the page matches the panel. Tick the agents that may use this browser, then press **Approve and link**. **Any agent on this server** covers every agent, including ones you connect later. Leave everything unticked to watch it from the dashboard only.

The panel now says Connected. Nothing is shared yet.

The code lasts 10 minutes and works once. It is safe to read aloud, because all it does is name a request, and only somebody signed in to your dashboard can approve one. If a code appears that you did not ask for, press **Deny**.

## Share a tab

Open the tab you want to hand over, click the extension icon and press **Share this tab**. Chrome puts a bar across every window that says Tallylamp Link started debugging this browser. Chrome draws that bar and no extension can remove it. Pressing Cancel on it stops all sharing, the same as pressing Stop in the panel.

Shared tabs are collected into a tab group called Tallylamp where the browser has tab groups. Arc and Vivaldi do not. Dragging another tab into that group shares it too, kept to its site the way the keyboard shortcut does; turn this off with **Share tabs dragged into the group** in the panel's ⋯ menu. Only a drag counts: a tab a shared page opens is moved out of the group rather than shared, so a page can't use the group to give the agent a tab on another site. Tabs left in the group when a Reload, an update or a browser restart ends their sharing are moved out too. A dragged tab that can't be shared, such as a `chrome://` page or one dragged in while the server is unreachable, is put back out of the group with a note saying why. The red number on the toolbar icon is how many tabs are shared right now, and it is there in every Chromium browser. It turns into an amber **!** while the server is unreachable and those tabs are about to be handed back.

Before sharing you choose how far the agent may take the tab. **Only** the tab's own site is chosen by default. With it, the agent cannot navigate the tab to another site, and if the tab leaves that site for any other reason (a link, a redirect, you) sharing stops. Subdomains count as the same site. Choose **Any site** for work that has to roam, such as following search results or an OAuth sign-in that bounces through another domain.

While a tab is shared the panel shows it in red, with how long it has been shared, how far the agent may take it, the name your agent knows the browser by, and the last few things done in it: pages opened, clicks, scrolling, keys pressed and how many characters were typed. What was typed is never kept, and none of it leaves the browser. A person taking over in the dashboard comes through the same way as the agent, so the panel calls it activity through Tallylamp rather than the agent's.

**Alt+Shift+S** (⌥⇧S on a Mac) shares the tab in front, limited to its site, or stops sharing it, with the panel open or shut. Change or clear it at `chrome://extensions/shortcuts`. When the tab can't be shared, the panel opens to say why.

To take a tab back, press **Stop sharing this tab**, use the shortcut, close the tab, or press Cancel on Chrome's bar. Stop works at once and offers **Undo** for a few seconds, which shares the tab again with the same limit (Chrome shows its bar again). If your server is unreachable for a full minute, every shared tab is handed back without you doing anything. Whenever a tab is handed back, the panel says why and, where it makes sense, offers to take you back to it.

Some ordinary sites still refuse to share because of another extension. Password managers and similar extensions put their own frame inside pages with forms, and Chrome will not let one extension debug a page that holds another extension's frame. It refuses the tab, or stops sharing it the moment such a frame appears. The panel says so and lists the steps. When only one extension has a frame open, **Show that extension** opens its settings. Set its site access to "On click", or turn it off for that site, then press **Reload and share**, which reloads the page and shares it again with the same limit. **Why, and other fixes** opens [a guide](https://tallylamp.dev/guides/another-extension-blocks-sharing) with the other options. It also covers the Chrome flag that lifts the rule, and why it is risky: with it on, any extension that may debug tabs can read other extensions' frames. Tallylamp Link can't see Chrome's flags, so with that one on the tab simply shares. When another extension's frame turns up, the extension detaches from it before the agent can use it, and the panel says the flag is probably on.

## What the agent can do, and what it cannot

Inside a shared tab the agent is you. It can click, type, read the page, run JavaScript, take screenshots, watch network traffic and record a performance trace. If that tab is signed in to your email, the agent can read your email. With the site limit off it can also take the tab to any other site you are signed in to. Share tabs the way you would hand somebody your unlocked laptop with one window open.

What it cannot do is reach past the tab. The Chrome DevTools Protocol was written for a developer debugging their own browser, so many of its methods are browser-wide, and the extension refuses those before they reach Chrome:

- reading or clearing the whole browser's cookies (`Storage.getCookies`, `Network.getAllCookies` and their relatives). `Network.getCookies` still works, with its `urls` argument removed so it can only answer for the page in the tab
- listing, attaching to or opening other tabs through the `Target` domain
- uploading files from your disk (`DOM.setFileInputFiles`), choosing where downloads are written, or opening `file://`, `chrome://` and `javascript:` addresses
- reading another site's localStorage, IndexedDB or cache by naming its origin
- closing a tab it did not open, and closing or resizing your window. `resize_page` has no effect here. Use `emulate` to change the viewport
- your Tallylamp dashboard. It is where you approve what agents ask for, and an agent in it would be signed in as you, one click from approving itself. The panel will not share it, the agent cannot navigate there, and a shared tab that ends up there anyway (a link, a redirect, a script) is handed back as the page loads

These rules live in [`extension/guard.js`](../extension/guard.js) and are tested in `tests/linked-guard.test.ts`. They run in the extension on purpose. The server is the party being limited, so a server that did its own checking would be marking its own homework.

The agent can open new tabs once at least one tab is shared. Those tabs are shared from the start, marked "opened by agent" in the panel, and held to the same site limit as the tabs you shared.

## Send files back and forth

The agent cannot reach your disk, so files go through the panel. Press **Send a file to your agent**, or drop files on the panel, and your server gets only those. A file an agent or the dashboard sends you appears under **Sent to you** until you save or dismiss it, for up to a week, and the toolbar icon counts them in green while no tab is shared.

An agent can attach a file that was sent to you to a page in a shared tab, such as a CV to an application form. It cannot attach anything that is only on your computer. The browser's **Files** tab in the dashboard lists what went each way. See [files](files.md#linked-browsers).

## What is different from a managed browser

Tallylamp did not launch a linked browser and does not hold its profile, so anything that depends on either is refused with an error that says why:

- saving the profile, proxies, tunnels, native desktop access and extensions, both installing them and the agent's extension tools. The extensions in your browser are yours, not part of the tab you shared
- lending. No agent can lend a linked browser or borrow one, whether by asking or by the idle rule
- the fleet cap. It runs on your machine, so it does not use a slot

## Change who can use it

The administrator owns every linked browser. The agents you ticked are on a list beside it, so they can use its shared tabs but cannot delete it, lend it or change who else gets in. They can work in it at the same time, each in a tab of its own: [one agent cannot act in a tab another is using](mcp-compatibility.md#several-agents-in-one-browser), but both can read it. To change the list, open the browser in the dashboard and, on its **Settings** tab, edit **Who can use it**. An agent you untick loses the browser at its next tool call, even mid-task.

Each client that connects over OAuth gets its own agent, so one app can appear several times, such as three **OpenCode (connector)** entries. The list shows when each was last used, most recent first.

Linked browsers from 0.6.0 were owned by the one agent picked at approval. Upgrading to 0.6.1 moves them to the administrator and puts that agent on the list, so nothing loses access.

Start and restart mean nothing for it, and it is never stopped for being idle. **Hand back its shared tabs** in the dashboard menu stops the agent and detaches from every tab. **Revoke link** disconnects the extension at once and kills its token. Deleting it from Tallylamp changes nothing in the browser itself.

Watching it from the dashboard works like any other browser. The live view shows the shared tab at whatever size your real window is.

## How it works

The extension dials out to `wss://<server>/api/v1/links/connect` and sends its token in the first message, so the token never appears in a URL or an access log. That socket carries six calls from the server (`cdp`, `tabs.create`, `tabs.close`, `tabs.activate`, `window.get`, `unshare.all`) and tab and debugger events back. For files, the server says which are waiting, and the extension asks where to send one (`files.send`) or fetch one (`files.save`) and reports one dismissed (`files.dismiss`). The bytes never go over the socket: they use an address made for that one file, on the server or in its bucket.

`upload_file` cannot hand a linked browser a path, because the file is not on that computer and the extension refuses `DOM.setFileInputFiles`. The shim reads the file here, passes its contents to the page as script over the shared tab's debugger, and sets the input's files from that.

On the server, `src/linked-cdp.ts` opens a loopback CDP endpoint for each linked browser that is online. The chrome-devtools-mcp bridge, the viewer and the thumbnailer all connect to it the way they connect to a container's Chrome. It invents the browser-level half of the protocol that `chrome.debugger` does not have. Puppeteer attaches to `tab` targets and then to the page beneath each one, so every shared tab gets a synthetic tab target wrapped round its real page target. Each client gets its own session id on top of one shared debugger attachment. A tab is announced only after the extension has attached to it, because Puppeteer's `connect()` waits on every target it is told about.

The extension holds one debugger attachment per tab for however many clients are looking, so what Chrome would keep for each client is kept by the shim. It remembers which CDP domains each session turned on, and sends a session only the events it asked for. Chrome lists a page's scripting contexts and scripts once per attachment, so the shim repeats them to a client that joins later. Without the contexts, a second agent on a tab could read the page but its clicks and scripts timed out.

A domain is turned off when the last client using it disconnects, and so is auto-attaching to new children. Chrome cannot do this itself, because a client's socket dying detaches nothing. Without it a tab whose agent finished an hour ago keeps pushing `Network` and `Page` events up the link for nobody, and a left-behind `Fetch.enable` holds every request in that tab waiting on a handler that has gone. Stopping the browser does not come through here, because that hands every tab back and the domains go with the attachment.

Pairing, the link token and the socket are in `src/linked.ts`. The token (`tl_ln_…`) is minted when the extension collects an approved pairing, so it exists in plaintext only in that one response and in the extension's storage. It is refused everywhere except the link socket. Rotating `ADMIN_SECRET` revokes every link.

Set `TALLYLAMP_LINK_TRACE=1` to log every CDP method crossing the shim. When a client hangs while connecting, that log shows which message it is waiting for.

## Worker offloading

When workers are connected, each new MCP control bridge automatically runs on
an available worker. This offloads its Node process and threads; Chrome stays
on your machine, and the extension connection stays on the main instance.
The linked browser is never moved to a worker. Existing bridges are placed
again when their connections are recreated. With no worker available, the main instance
runs the bridge if it has room. `TALLYLAMP_PLACEMENT=local` disables offloading.
Update workers together with the main instance: a bridge on an older worker cannot say
which tab is which, so agents are not kept out of each other's tabs there.
See [workers](workers.md#what-works-on-a-worker) for placement and recovery.

## Working on the extension

Load the `extension` folder of this repo instead of the release zip, and press the reload arrow on its card at `chrome://extensions` after each change. If your checkout is on an external drive, run `make extension` and load the copy it puts in `~/Desktop/tallylamp-link` instead. Chrome drops an unpacked extension whose folder is missing when it starts. Run `make extension` again after pulling changes.

`extension/manifest.json` carries the same version as `package.json`, and a test fails when they differ. The side panel says what it sends before anything is shared, and the privacy page at tallylamp.dev/privacy says it in full. Change both if the extension starts sending something new. The release workflow zips the folder and attaches it to each GitHub release as `tallylamp-link.zip`, after the image has passed its checks.

## Testing it

`npm test` covers pairing, the socket, the shim and the guard rules. One of those tests runs the real chrome-devtools-mcp binary against the shim with a scripted extension on the other side.

`node scripts/linked-e2e.mjs` goes further. It loads the real extension into a real headless Chrome, pairs it with a local server, shares a tab and drives it over MCP: snapshot, click, script, screenshot, navigation, files both ways, the site limit, a new tab, and Stop. It needs Chrome installed, so it is not part of `npm test`. Run it after changing anything under `extension/` or `src/linked*.ts`. The first time it ran, it found that Chrome lets an extension debug its own pages. The extension's own page had just been shared with the agent, along with everything the extension itself is allowed to do. The worker now refuses anything that is not an ordinary web page.

## Things that go wrong

**The dashboard says offline.** The browser is closed, the laptop is asleep, or the extension lost its link. Open the browser and look at the panel. A connection or DNS interruption is retried automatically. During recovery, the extension can still hold your shared tabs, but the agent cannot use them until the panel says Connected. Reconnecting sends their list again; you do not need to stop sharing and reshare. If the server stays unreachable for a minute, the tabs are handed back, even if Chrome restarts the extension's background worker. If the panel asks you to connect again, the link was revoked or the server's admin secret changed.

**The agent says no tab is shared.** Check that the extension says Connected and lists the tab as shared. If it says Reconnecting or Offline, wait for recovery before asking the agent to retry. Nothing on the server can share a tab for you.

**Another tool is already debugging this tab.** Some other extension holds the debugger on that tab. Chrome's own DevTools window does not cause this.

**Sharing stopped by itself.** The panel says why when you next open it: the tab left its site, somebody pressed Cancel on Chrome's bar, the server was unreachable for a minute, or sharing was stopped from the dashboard.

## Not done yet

The extension is not in the Chrome Web Store yet. Everything a submission needs is ready: `make store` builds the zip, and [chrome-web-store.md](chrome-web-store.md) has the listing, the images, the privacy answers and the reviewer instructions. What it still needs is a server for the reviewers to pair with. The `debugger` permission may get a longer manual review, and whether the listing is accepted as it stands is an open question. Microsoft's Playwright extension and Anthropic's Claude in Chrome both ship with the same permission, so it is possible.

There are no per-action approvals. Claude in Chrome can ask before each action on a new site. Here the controls are which tabs you share, the site limit and Stop. For an agent you do not fully trust, in a browser signed in to things that matter, that may not be enough. A container browser with a fresh profile is the safer tool.
