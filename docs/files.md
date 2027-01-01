# Files

Every browser has a **Files** tab. What its pages download lands there. You and your
agents can add files for its pages to upload, and share any file there with a link.

It works without setting anything up: files are kept on Tallylamp's own disk, and
downloads come from there. Most hosts charge for what leaves them. If you share large
files, or share often, [connect a bucket](#keep-downloads-off-your-hosts-bill) and
downloads come from that instead.

## Get a file out

Downloads from a page appear on the **Files** tab by themselves. From there:

- **Download** saves the file to your computer. You have to be signed in.
- **Get link** makes a link and copies it. Anyone with the link can download that one
  file until the link expires, with no account. It lasts a day unless you choose an
  hour, a week or 30 days. **Turn off link** ends it at once.

The link opens a page with the file's name and a Download button. A program that
follows the same link, such as `curl -OJL`, gets the file itself.

An agent uses `tallylamp_list_files` and `tallylamp_get_file`, which returns a link
and the command that saves the file on the agent's machine. Small text files and
images can come back in the answer instead.

## Put a file in

Press **Add files…**, or drop files anywhere on the browser's page. From then on they
are in the browser's files, and you or an agent can attach them to a page.

When you have control in **Tab** view and a page asks for a file, Tallylamp asks you
instead of Chrome. Choose one from your computer, or one that is already in the
browser. A few sites open files in a newer way that only works in **Full browser**.
Tallylamp tells you when you meet one.

An agent sends a file with `tallylamp_send_file`, which returns a command to run on its
machine, and then passes the file's name to `upload_file`. An agent with no shell can
send up to 700 KB of content in the call itself.

## Linked browsers

A [linked browser](linked-browsers.md) is on somebody's own computer, and nothing here
can reach its disk. Its **Files** tab is for passing files to and from the person there:

- A file you send with **Send files…**, or an agent sends, waits in the Tallylamp Link
  panel on that computer. The person saves or dismisses it, and the Files tab says
  which.
- An agent can also attach a file that was sent there to a page in a shared tab, up to
  100 MB.
- The person can press **Send a file to your agent** in the panel, or drop files on it,
  while the panel says Connected.

Files for linked browsers are kept for 7 days. What the browser downloads stays on that
computer and is not listed.

The extension has to be as new as the server. With an older one the Files tab says so,
and what you send waits until it is updated.

## Keep downloads off your host's bill

A download from Tallylamp leaves your host, and most hosts charge for that. Railway
charged US$0.05 per GB in January 2027. Connect storage of your own in
**Settings → Files**, and downloads come from there:

| Downloads come from | What a shared file costs |
| --- | --- |
| This instance (no setup) | Every download leaves your host |
| A bucket | One copy leaves your host at the first download. After that, what the bucket charges: nothing for downloads on Cloudflare R2 or a Railway bucket |
| A transfer.sh server you host | One copy leaves your host at the first download. After that, what that server's host charges |

Files sent *to* Tallylamp cost nothing on most hosts, Railway included.

Tallylamp puts a file in your storage when its link is first used, so the first download
can take a little longer, and deletes it there when the link ends. The storage is tried
out before it is saved. If it stops answering later, links download from this instance
until it is back.

### A bucket

Any storage that speaks S3 works. You need its address, the bucket's name, and a key that
can read, write and delete objects. Tallylamp finds out the region by itself.

**Cloudflare R2**

1. Create a bucket. It does not need a public address.
2. On the **Overview** page of **R2 object storage**, press **Manage** next to
   **API Tokens** and create a token with **Object Read & Write**, limited to that bucket.
   Its access key ID and secret access key are shown once.
3. In Tallylamp, press **Connect bucket…** and fill in both keys. For **S3 address**, copy
   **S3 API** from the bucket's own **Settings**. It ends with the bucket's name, so
   **Bucket name** can stay empty.

**A Railway bucket**

1. Press **Create** on the project canvas and choose **Bucket**.
2. Open its **Credentials** tab and copy the endpoint, bucket name, access key ID and
   secret access key into **Connect bucket…**.

Give Tallylamp a bucket it does not share with anything else, or at least a key of its own.
Everything it stores there is under `tallylamp/`.

To set the bucket from outside, for a template or for several instances, use these four
variables. They win over the dashboard, which then shows the bucket but cannot change it:

| Variable | Value | With a Railway bucket |
| --- | --- | --- |
| `TALLYLAMP_S3_ENDPOINT` | The S3 address | `${{Bucket.ENDPOINT}}` |
| `TALLYLAMP_S3_BUCKET` | The bucket's name | `${{Bucket.BUCKET}}` |
| `TALLYLAMP_S3_ACCESS_KEY_ID` | Access key ID | `${{Bucket.ACCESS_KEY_ID}}` |
| `TALLYLAMP_S3_SECRET_ACCESS_KEY` | Secret access key | `${{Bucket.SECRET_ACCESS_KEY}}` |

### Let web pages upload to the bucket

A file for a linked browser can go straight to the bucket and never touch your host, once
the bucket has a rule that lets web pages upload to it. Without the rule the file passes
through Tallylamp, and everything still works. **Settings → Files** says which of the two you
have, and **Copy rule** copies this:

```json
[
  {
    "AllowedOrigins": ["*"],
    "AllowedMethods": ["PUT"],
    "AllowedHeaders": ["content-type"],
    "MaxAgeSeconds": 3600
  }
]
```

Every upload address is signed and works for one file, so allowing every origin gives
nobody access.

- **Cloudflare R2:** in the bucket's **Settings**, press **Add CORS policy**, paste the rule
  in the **JSON** tab and save.
- **Railway:** there is no screen for it. Send it with the AWS command line and the bucket's
  own key:

  ```sh
  AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… AWS_DEFAULT_REGION=auto \
  aws s3api put-bucket-cors --endpoint-url https://t3.storageapi.dev --bucket BUCKET_NAME \
    --cors-configuration '{"CORSRules":[{"AllowedOrigins":["*"],"AllowedMethods":["PUT"],"AllowedHeaders":["content-type"],"MaxAgeSeconds":3600}]}'
  ```

### A transfer.sh server

If you already host a [transfer.sh](https://github.com/dutchcoders/transfer.sh) server,
press **Connect server…** and give its address, with the user name and password if it has
them.

It pays off when that server has free or cheap traffic, such as a VPS or a machine at home.
On Railway it does not: the server sends every download itself, so each one costs what it
would from Tallylamp. If yours keeps its files in a bucket, connect that bucket instead. The
values are the server's own `S3_ENDPOINT`, `BUCKET`, `AWS_ACCESS_KEY` and `AWS_SECRET_KEY`.

Web pages cannot upload to a transfer.sh server, so files for linked browsers pass through
Tallylamp.

### Disconnect

**Disconnect** in **Settings → Files** brings everything back to this instance, and links
keep working. Files in the bucket that are waiting for linked browsers, or came from them,
are deleted.

If Tallylamp itself is deleted while links are live, their copies stay in the bucket. A
lifecycle rule that deletes objects under `tallylamp/` after 31 days takes care of that. No
link lasts longer than 30.

## Limits

| | |
| --- | --- |
| One file | 5 GB |
| A link | 24 hours unless you choose, 30 days at most |
| A file for a linked browser | Kept for 7 days |
| An upload | 6 hours to finish. It continues where it stopped |
| The list | The 500 newest files |
| Disk space | An upload stops before it leaves less than 512 MB free, on a worker's disk too |

A hosted browser's files stay until you delete them or the browser. They move with it
between [hosts](workers.md), and [exports](transfer.md) include them. Links are not
exported, and neither are files waiting for linked browsers.

## Who can see what

- **A link is the key.** Whoever has it can download that file until it expires.
- **Agents** see the files of the browsers they own. In a browser that was lent to them they
  see only what arrived during the loan, and only with **control**. In a linked browser, the
  agents you allowed see what is on its Files tab. In a browser that is not theirs they can
  delete only what they sent.
- **Guests** cannot list, download or send files.
- **A person's own disk** stays out of reach. From a linked browser you get only the files
  its owner chose to send.
- **Storage keys** are kept unencrypted in Tallylamp's database, as proxy passwords are. They
  are never shown again, and exports include them.

Adding and deleting files, and making and turning off links, are in the audit log. See
[security](security.md#files) for how links and uploads are protected.

## API

| Request | What it does |
| --- | --- |
| `GET /api/v1/browsers/{id}/files` | Lists the files, newest first |
| `POST /api/v1/browsers/{id}/files` with `{ "name": "cv.pdf", "size": 12345 }` | Starts an upload and returns its `url` |
| `PUT {url}` | Takes the bytes, whole or in parts with `Content-Range`. `GET` says how much has arrived, and `DELETE` gives up |
| `GET /api/v1/browsers/{id}/files/{file}/content` | Downloads it |
| `POST /api/v1/browsers/{id}/files/{file}/link` with `{ "hours": 24 }` | Makes a link, or changes how long it lasts |
| `DELETE /api/v1/browsers/{id}/files/{file}/link` | Turns it off |
| `DELETE /api/v1/browsers/{id}/files/{file}` | Deletes the file |
| `GET`, `PUT`, `DELETE /api/v1/storage` | Reads, connects or disconnects storage. Administrator only |

An upload's `url` needs no token, so it can be handed to a machine that has none:

```sh
curl -T cv.pdf "$URL"
```

One request can last five minutes, so a large file over a slow line stops part way. `GET` on
the same address then says how many bytes have `received`. Send the rest with
`curl -C 1048576 -T cv.pdf "$URL"`, with that number after `-C`.

For a linked browser with a bucket connected, the answer also has a `direct` address. `PUT`
the file there instead, then `POST` to `{url}/done`.
