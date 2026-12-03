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
- `tallylamp_android_action` — runs strictly validated atomic actions (`tap`, `swipe`, `text`, `keyevent`, `open_url`, `open_app`). Raw `adb shell` strings are never exposed.
