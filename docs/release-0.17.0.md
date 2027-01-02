# Tallylamp 0.17.0

Control a live browser from your phone. Click, type, scroll, drag and right-click by
finger, in the dashboard, on a guest link and in **Full browser**.

## What changes

- **Take control fills the screen on a phone or tablet.** The page takes your screen's
  shape, and a bar below it sets what a finger does. **Pointer** gives you a pointer
  that moves like one on a trackpad. **Touch** clicks what you tap. Until now a finger
  could only click.
- **Hold for a right click, or hold and move to drag something.** Pinch to zoom.
- **Tap a text field and your keyboard opens,** with digits for a code and @ for an
  email address. **Paste**, **Next field**, **Select all** and **Esc** are in the bar.
- **Your turn is kept while you fetch a code.** Switch to another app and the browser
  stays yours for five minutes, not 90 seconds. The agent waits for that long. Close
  the tab to hand the browser back at once.
- **The agent gets its own window size back after every handoff.** It could stay as
  narrow as your phone while somebody was still watching.
- **What you watch is up to date.** When a page changed only once, people watching
  could be left looking at the old one.
- **The live picture comes back** when your device's graphics restart. It stayed blank.
- **Signing in opens the page you asked for,** not the list of browsers.
- **A new guest link opens in a tab that still had an old one.**

See [on a phone or tablet](usage.md#on-a-phone-or-tablet) for every gesture.

## Limits

- Tallylamp cannot see the text fields in another site's frame or in **Full browser**.
  Click one there, then press **Keyboard**.
- **Paste** needs the dashboard to be on HTTPS.

## Upgrading

No schema or environment variable changes from `0.16.0`. Upgrade the main instance and
every worker together. Redeploys restart running browsers; their profiles stay on the
volume.

Tallylamp Link is unchanged apart from its version number.
