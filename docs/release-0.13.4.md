# Tallylamp 0.13.4

Lets an agent put a picture into an app's share screen on an Android device, and
fixes `open_app` on devices with no physical keys.

## What changes

- **`share_media` and `cleanup_media`** (`tallylamp_android_action`).
  `share_media` puts a JPEG or PNG of at most 700 KB into the device gallery and
  opens one of two fixed share screens: Instagram's story editor or TikTok's
  share screen. It grants the app the permissions it needs for that.
  `cleanup_media` takes the permissions back and deletes the picture. It refuses
  to delete a picture `share_media` did not make. Both are for agents only; the
  dashboard's viewer rejects them.
- **`tap` can press a key right after.** The optional `thenKeyevent` and
  `thenDelayMs` run in the same device command, for screens where two separate
  calls are too slow.
- **`open_app` works on devices with no physical keys**, such as Redroid and most
  emulators. It also returns an error when the app did not start, instead of
  reporting success.

See [Android devices](android.md) for the limits and the exact rules.

## Upgrading

No schema or environment variable changes from `0.13.3`. Upgrade the main
instance and every worker together to keep releases aligned.

**Update the Android bridge too.** An older bridge rejects the new actions and
ignores `thenKeyevent`. Download `/tallylamp.mjs` again from the updated server
and restart the bridge.
