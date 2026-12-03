# Tallylamp 0.13.1

Improves the Android live viewer modal with direct keyboard/paste input,
mouse-wheel scrolling, clearer hardware navigation controls, and responsive
mobile layout.

## What changes

- **Direct keyboard, paste, and scroll on the Android screen.** Clicking the
  live screen in **Take control** mode focuses it for direct typing, `Cmd/Ctrl+V`
  paste, navigation keys (`Enter`, `Backspace`, `Tab`, arrow keys), and
  mouse-wheel scrolling. Pressing `Esc` once releases keyboard capture without
  ending the control lease.
- **Clearer navigation controls and tap feedback.** Replaces the mislabeled
  `Apps` (`APP_SWITCH`) button with a 4-button bar inside the device frame:
  **Back**, **Home**, **Recents**, and **App drawer** (vertical swipe-up), plus
  instant tap-ripple feedback and a live keyboard focus indicator.
- **Responsive layout and fallback text input.** Moves the manual text input
  into a collapsed disclosure, fixes the inline **Send** button alignment, and
  eliminates modal overflow across desktop (`1440px`), tablet (`768px`), and
  mobile (`375px`) viewports.

## Upgrading

No schema or environment variable changes from `0.13.0`. Upgrade the main
instance and every worker together to keep releases aligned.
