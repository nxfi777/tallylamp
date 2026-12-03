# Tallylamp 0.13.0

Tallylamp now supports Android devices over an outbound ADB bridge, with live
watch-and-takeover in the dashboard and four MCP tools for agents. Tallylamp
Link also keeps the orange tab group strictly to shared tabs.

## What changes

- **Android devices over an outbound ADB bridge.** Connect a Redroid container,
  Android emulator, or USB-attached phone by running `tallylamp android` on the
  host where `adb` lives — no inbound ADB port is exposed to the server. Devices
  appear on the new **Android** page in the dashboard with live **Watch** and
  **Take control** views (tap, drag-swipe, navigation keys, and text input) and
  per-device agent access (`read` or `control`).
- **Four Android MCP tools.** Agents with access to a device can call
  `tallylamp_list_android_devices`, `tallylamp_android_screenshot` (lossless
  PNG), `tallylamp_android_ui_tree` (parsed `uiautomator` hierarchy with element
  bounds and centers), and `tallylamp_android_action` (`tap`, `swipe`, `text`,
  `keyevent`, `open_url`, and `open_app`). When a human takes control of a
  device, agent control calls return `human_controlling_device` until the lease
  is released. See [Android devices](android.md) for setup details.
- **Tallylamp Link keeps its tab group to shared tabs.** Tabs opened by a shared
  page are moved back out of the Tallylamp tab group rather than looking shared,
  and startup cleans up any leftover grouped tabs after a reload or browser
  restart.

## Upgrading

Version 0.13.0 adds four additive SQLite tables (`android_devices`,
`android_device_access`, `android_control_leases`, `android_viewer_tickets`) and
requires no new environment variables. Older releases ignore these tables if you
roll back.

Upgrade the main instance and every worker together: while they run different
releases, the main instance starts nothing on a worker. Redeploys restart running
browsers; their profiles remain on the persistent volume.

See the [Railway upgrade instructions](railway.md#releasing-and-upgrading) for
backups and deployment settings.
