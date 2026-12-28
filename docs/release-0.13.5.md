# Tallylamp 0.13.5

Clicks show up quickly on pages that used to take seconds to redraw.

## What changes

- **Pages draw faster on servers without a graphics card.** Chrome was drawing
  whole pages through SwiftShader, which stands in for a graphics card in
  software. It now uses SwiftShader for WebGL only and draws everything else with
  its own software renderer. On Meta's Business login page, with Chrome on four
  CPUs, a click took about 7 seconds to show and now takes about 0.1 seconds, and
  the page uses about 1 CPU core instead of 3 to 4. Going from that page to
  Instagram's login page took 6 to 9 seconds and now takes about half a second.
- **`tallylamp_desktop_action` returns about 80 ms sooner after a single click.**
  It used to wait after the click for no reason. Double clicks keep their pause.

WebGL still works, and sites see the same WebGL renderer, limits and extensions.
Browsers on a host with a graphics card, or with `TALLYLAMP_GPU=hardware`, are
unchanged.

## Upgrading

No schema or environment variable changes from `0.13.4`. Upgrade the main
instance and every worker together to keep releases aligned. Redeploys restart
running browsers; their profiles stay on the volume.

A 2D canvas now comes out slightly different, so a site that fingerprints browsers
that way sees one change after the upgrade and may ask a saved login to verify
again.
