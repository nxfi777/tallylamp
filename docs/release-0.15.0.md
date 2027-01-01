# Tallylamp 0.15.0

Get files out of a browser, put files in, and share one with a link. This covers
browsers Tallylamp runs and [linked browsers](linked-browsers.md).

## What changes

- **Every browser has a Files tab.** What its pages download appears there, and
  **Download** saves it to your computer. To give a page something to upload, press
  **Add files…** or drop files anywhere on the browser's page. Until now a download
  stayed on the server, where nobody could reach it.
- **Share a file with a link.** Anyone with the link can download that one file, with
  no account. It lasts a day unless you choose an hour, a week or 30 days, and you can
  turn it off at any time.
- **A page that asks for a file asks you.** When you have control in **Tab** view,
  choose one from your own computer or one that is already in the browser. Chrome's own
  window for this opened on the server, out of sight.
- **Files go both ways with a linked browser.** What you or an agent send waits in the
  Tallylamp Link panel until the person there saves or dismisses it, and they can send
  files back. Only files they choose ever leave their computer.
- **Agents have three new tools:** `tallylamp_list_files`, `tallylamp_get_file` and
  `tallylamp_send_file`. `upload_file` also takes the name of one of the browser's
  files, and now works in linked browsers.
- **Downloads can stay off your host's bill.** Most hosts charge for what leaves them.
  Connect a Cloudflare R2 or Railway bucket, any other storage that speaks S3, or a
  transfer.sh server you host, under **Settings → Files**. A shared file then leaves
  your host once, however often it is downloaded. Everything works without this too.
- **An agent's clicks are no longer lost while somebody watches.** With a browser open
  in **Tab** view and nobody in control, Chrome dropped what the agent clicked and
  typed, and its tools still reported success.
- **The first click lands where you aimed.** In a live view that was only partly on
  screen, the page could scroll under the mouse and the click hit something else.

## Limits

- A file can be up to 5 GB, and a link lasts 30 days at most. Files for a linked
  browser are kept for 7 days.
- A few sites open files in a newer way that only works in **Full browser**. Tallylamp
  tells you when you meet one.
- Guests cannot list, download or send files.

See [files](files.md) for the rest, and for how to connect a bucket.

## Upgrading

Upgrade the main instance and every worker together. Redeploys restart running
browsers; their profiles stay on the volume. Nothing has to be configured. Four new
variables, `TALLYLAMP_S3_*`, are optional and connect a bucket without the dashboard.

What a browser downloaded before appears on its Files tab after its next start. A saved
profile made before this release still contains its browser's downloads, but a browser
created from it does not get them. Save the profile again to remove them.

Update Tallylamp Link too. An older one keeps working, but without files.

The database gets three new tables. Earlier releases ignore them, so you can go back.
If you are coming from `0.13.5`, read the [0.14.0](release-0.14.0.md) and
[0.14.1](release-0.14.1.md) notes too.
