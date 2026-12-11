# Tallylamp 0.13.3

Adds a live stream of an agent's browser display, so a client can show it live
without calling `tallylamp_desktop_screenshot` for every frame.

## What changes

- **`GET /mcp/desktop-stream?browserId=…&fps=…`.** It returns one long response
  (`multipart/x-mixed-replace`, MJPEG) with a JPEG part each time the display
  changes. The default is 15 frames a second, and `fps` accepts up to 30.
  - **Authentication** uses the same bearer token and audience as `/mcp`.
  - **Permission** is the same as `tallylamp_desktop_screenshot`: an owned
    browser with Allow agent control turned on. It is checked again on every
    browser event and every 250 ms, so a human taking over or the permission
    being turned off ends the stream and stops the capture.
  - **Rate limit:** opening the stream counts once against the agent's MCP call
    limit, however long it runs. Polling screenshots counted once per frame,
    and the limit of 240 calls a minute ran out after about a minute at five
    frames a second.
- **Each part says where Chrome is.** Every part carries:
  - `X-Screen`: the display size.
  - `X-Window`: the area all of Chrome's windows cover, popups included, read
    from CDP every 500 ms.

  A client can crop to Chrome without its own calls to measure the windows.
  When a window opens, closes or moves, the current picture is sent again with
  the new area.
- **Only changed frames are sent.** They come from the capture that
  screenshots already share. A slow reader gets the newest frame when it
  catches up, never a backlog. An empty `text/plain` part is sent every
  5 seconds while nothing changes, and the response ends after 15 minutes, so
  readers reconnect.

## Upgrading

No schema or environment variable changes from `0.13.2`. The stream uses the
ffmpeg arguments that workers already allow. Upgrade the main instance and
every worker together to keep releases aligned.
