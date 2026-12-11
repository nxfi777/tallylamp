# Tallylamp 0.13.2

Makes agent desktop screenshots faster and stops them refusing agent input.

## What changes

- **Faster `tallylamp_desktop_screenshot`.** Each call used to start its own
  ffmpeg, and starting it was nearly all of the call: 122 ms to the first byte at
  p50 on a production worker with a 2560x1600 display. Screenshots now come from
  one capture per browser that runs at 30 fps while they are being asked for and
  stops 5 seconds after the last one. A call to a running capture waits 33 to
  66 ms. The capture costs about half of one CPU core while it runs (measured
  47% at 30 fps).
- **A screenshot still shows the screen after the call.** The next frame out of a
  running capture may have been grabbed before the call, so a call waits for the
  frame after it. A click followed by a screenshot never shows the screen from
  before the click.
- **Screenshots no longer refuse or block input.** A screenshot only reads the
  display, so it no longer takes the one-native-operation lock. A click or key
  sent while a screenshot is running now runs instead of failing with "another
  native browser operation is in progress". Input still runs one operation at a
  time.
- **Human takeover and revoked permission stop the capture**, not only the
  waiting call.

## Upgrading

No schema or environment variable changes from `0.13.1`, and workers accept the
new capture without an update: its ffmpeg arguments were already on their
allowlist. Upgrade the main instance and every worker together anyway to keep
releases aligned.
