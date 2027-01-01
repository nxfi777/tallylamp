# Tallylamp 0.16.0

An agent can drag: move a slider, select text, or reorder a list in **Full browser**.

## What changes

- **`tallylamp_desktop_action` has a `drag` action.** Give it a `path` of 2 to 64
  points. It presses the button at the first, follows the rest and lets go at the
  last. `durationMs` says how long that takes, up to two seconds, and `button` picks
  another button than the left one.
- **A drag is one action, like every other.** The button is never left down between
  calls. If something goes wrong half way, or a person takes control, it is released.

## Upgrading

No schema or environment variable changes from `0.15.0`. Upgrade the main instance and
every worker together: an older worker refuses a drag. Redeploys restart running
browsers; their profiles stay on the volume.

Tallylamp Link is unchanged apart from its version number.
