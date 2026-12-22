# Android devices

Tallylamp can bridge Android devices — a Redroid Docker container on a Linux host, an Android emulator (AVD), or a physical USB Android phone — over an outbound WebSocket without opening inbound ports on the device host.

## Quick start

1. In the Tallylamp dashboard, open **Android** and press **Add device**.
2. Copy the command shown once and run it on the host where `adb` can reach the device (needs Node 22+ and `adb` in `PATH`):

```bash
curl -fsSLo tallylamp.mjs https://YOUR_HOST/tallylamp.mjs && \
  TALLYLAMP_URL=https://YOUR_HOST TALLYLAMP_ANDROID_TOKEN=tl_ad_... \
  node tallylamp.mjs android
```

Pass `--serial SERIAL` (or set `TALLYLAMP_ANDROID_SERIAL`) when more than one ADB device is attached, or `--adb /path/to/adb` if `adb` is not on `PATH`. On macOS, pass `--allow-sleep` to opt out of `caffeinate`.

3. Press **Agents** on the device card to grant specific agents `read` or `control` access. Existing agent bearer tokens work immediately without rotation.
4. Press **Watch** to view the live screen or **Take control** to tap, swipe, type, and complete sign-ins / 2FA. While you hold control, mutating MCP actions fail with retryable `human_controlling_device`, while read-only screenshots and UI-tree dumps continue working.

## Redroid on a Linux VPS

Railway containers do not expose KVM, Docker sockets, or Android kernel modules (`binder_linux`), so Redroid runs on a separate Linux host (with `binder_linux` loaded) and dials out to Tallylamp:

```bash
docker run -d --name redroid --privileged \
  -p 127.0.0.1:5555:5555 \
  -v redroid-data:/data \
  redroid/redroid:14.0.0-latest
adb connect 127.0.0.1:5555
```

Then run `node tallylamp.mjs android --serial 127.0.0.1:5555` on the same host. For residential IP egress on a VPS, route the container through a residential proxy or WireGuard/Tailscale exit node — or connect a USB Android phone on residential Wi-Fi/LTE directly.

## MCP tools

- `tallylamp_list_android_devices` — lists devices granted to the calling agent (`id`, `name`, `online`, `width`, `height`, `density`, `model`, `androidVersion`, `access`, `humanControlling`, `control`, `lastSeenAt`, `metadata`).
- `tallylamp_android_screenshot` — captures a lossless native-resolution PNG (`content[0]` JSON metadata + `content[1]` `image/png`).
- `tallylamp_android_ui_tree` — runs `uiautomator dump` and returns parsed `nodes[]` with `text`, `contentDesc`, `resourceId`, `clickable`, `scrollable`, and `bounds` (`left`, `top`, `right`, `bottom`, `cx`, `cy`), plus optional `includeXml: true` and `interactiveOnly: true`.
- `tallylamp_android_action` — runs strictly validated atomic actions (`tap`, `swipe`, `text`, `keyevent`, `open_url`, `open_app`, `share_media`, `cleanup_media`). Raw `adb shell` strings are never exposed.

### Tap, then press a key

`tap` takes optional `thenKeyevent` (any key in the keyevent allowlist: `BACK`, `HOME`, `ENTER`, `DEL`, `TAB`, `ESCAPE`, `APP_SWITCH`, `DPAD_*`, `WAKEUP`, `SLEEP`, `VOLUME_UP`, `VOLUME_DOWN`) and `thenDelayMs` (integer 0–2000, default 400 when `thenKeyevent` is set; `thenDelayMs` alone is rejected). The bridge runs it as one device shell command, `input tap X Y; sleep S; input keyevent KEYCODE_K`, so the key lands a fixed time after the tap. Two separate calls are too slow for flows such as pressing HOME 0.4 s after Instagram's "Your story" button. The human viewer cannot use these options.

### Sharing a picture into an app

`share_media` puts a picture into the device gallery and opens a fixed app's share screen for it.

- `target`: `instagram_story` or `tiktok_share`. Nothing else is accepted; the package, activity and permissions are fixed in the bridge:

  | target | app | activity | permissions granted |
  | --- | --- | --- | --- |
  | `instagram_story` | `com.instagram.android` | `StoryShareHandlerActivity` | `READ_MEDIA_IMAGES`, `CAMERA`, `RECORD_AUDIO` (Instagram asks for camera and microphone once the editor opens; pre-granting skips the dialogs) |
  | `tiktok_share` | `com.zhiliaoapp.musically` | `SystemShareActivity` | `READ_MEDIA_IMAGES` |

- `imageBase64`: a JPEG or PNG, at most 700 KB decoded (its base64 has to fit, with the rest of the MCP request, under the server's 1 MB JSON body limit; a 1080x1920 JPEG at quality 90 is about 250 KB). The server and the bridge both check the magic bytes (JPEG `FF D8 FF`, PNG `89 50 4E 47 0D 0A 1A 0A`).
- The bridge writes a temp file on its own host, pushes it to `/sdcard/Pictures/tallylamp-share/tl-<16 hex>.<jpg|png>`, triggers a media scan, waits up to 6 s for the MediaStore row, runs `pm grant` for each permission and starts an `ACTION_SEND` intent for the `content://` URI. It deletes its temp file afterwards. If any step after the push fails, it removes the row and file and revokes the grants before returning the error.
- The result includes `mediaId` (the MediaStore `_id`, digits) and `target`. The call can take up to 90 s; other calls to the same device wait behind it.

`cleanup_media` takes the same `target` and an optional `mediaId`. It revokes the target's permissions (a permission that was never granted is not an error) and, when `mediaId` is given, deletes that MediaStore row and its file. It first runs a content query and refuses (changing nothing) unless the row's `relative_path` is `Pictures/tallylamp-share/` and its `_display_name` matches `^tl-[0-9a-f]{16}\.(jpg|png)$`. If the row no longer exists, the call still succeeds (the bridge reports nothing deleted).

**Revoking kills the app.** `pm revoke` of a runtime permission kills that app's process, so Instagram restarts cold afterwards. Call `cleanup_media` only once the app is done with the picture.

`share_media`, `cleanup_media` and the tap `then*` options are available to agents through MCP only; the dashboard's human viewer rejects them.

**Deploy the server and the bridge together.** An older bridge rejects the new actions as unknown, and an older bridge would silently ignore `thenKeyevent` on `tap`. Download `/tallylamp.mjs` again from the updated server and restart the bridge.

