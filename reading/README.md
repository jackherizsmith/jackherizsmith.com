# reading.jackherizsmith.com

A private reading list. Documents are shown as they are (PDF via pdf.js, Word via docx-preview, web pages as a stored snapshot with scripts stripped, served with a `sandbox` CSP inside a sandboxed iframe, text as text). Each one is also read aloud by [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M) (open source, Apache 2.0) in a Cloudflare container and published as an episode of a private podcast feed, so a podcast app handles offline downloads, keeping your place, lock-screen playback and speed. The site has its own player too, and keeps its progress per document.

## How a document gets in

Any of:

- **Add** on the site (or drag files onto the library). They wait in R2 under `inbox/` until the container picks them up, usually within seconds.
- **Paste a link** on the site. The container fetches the page with an honest user agent (`ReadingPipeline/1.0`), keeps a snapshot, and reads the article that [trafilatura](https://trafilatura.readthedocs.io) extracts, opening with its title, author and site. Sites that refuse automated fetches (401/403/429) fail with a note to use the bookmark instead; there is deliberately no attempt to get round them.
- **Save to Reading**, a bookmarklet from *Save pages from your browser* on the library page. It posts the page as your browser has it (including pages behind your own logins) to `/capture`, which is authorised by a token derived from `SITE_PASSWORD`, so changing the password means reinstalling the bookmark. Sites with a strict `form-action` CSP will block it; paste the link there instead.
- **Subscriptions** on the site: follow a Substack by link, name or `@handle`, and new posts are added by themselves (see below).
- A `.txt` or `.md` file containing nothing but a URL is treated as a link.
- Drop the file into **iCloud Drive › Reading › inbox** (works from the iPhone share sheet: *Save to Files*). This is the only route that needs the Mac: a launchd job sends those files to the site every two minutes.

Adding something starts the container (`Renderer` in `src/index.ts`, image in `pipeline/Dockerfile`), which runs `reading.py work`: it processes everything in `inbox/`, then exits. For each document it:

1. uploads the original and lists it on the site straight away (readable immediately),
2. extracts the text (PyMuPDF for PDFs, with repeated headers and footers, footnotes, emails, URLs, drop capitals, the contents and the reference list fixed or removed; python-docx for Word; trafilatura for web pages),
3. writes a speech script to `docs/<id>/text.md` in the bucket (`# Heading` lines become chapters),
4. renders it with Kokoro in parallel processes, encodes 48 kbps mono MP3 with ID3 chapters, and uploads it.

A Cron Trigger runs every two minutes. It checks subscriptions, starts the container if anything is waiting, and keeps a running one alive.

**Interruptions.** Cloudflare can stop a container at any time, and its disk is lost. Long documents are therefore rendered in parts, saved under `docs/<id>/parts/`. If the container has stopped and a document is still processing, the cron queues it again and it carries on from the last saved part. After three interruptions it is marked as failed, and **Retry** starts the count again.

**Cost limit.** Rendering is meant to stay inside the container allowance included in Workers Paid (375 vCPU-minutes, 25 GiB-hours and 200 GB-hours a month), because Cloudflare has no spending cap. `Renderer` records every run and allows 75 minutes of container time in any 31 days (`RENDER_LIMIT_MS`), about eight hours of audio. That is at most 300 vCPU-minutes, 15 GiB-hours and 25 GB-hours, whichever day the billing month starts. At the limit an alarm stops the container, saved parts are kept, new items wait, and the library says when audio starts again; these stops don't count as interruptions. The allowance is shared with every other container on the account and this limit only sees its own use, so lower it if another project starts using containers heavily, or if `instance_type` gets bigger.

While it renders, the container posts its progress to `/api/pipeline/progress` every 10 seconds. The library shows a percentage and a ready-by time, hidden once a report is two minutes old. A processing document with no report for two minutes (15 if none came) is shown as *Stalled*.

Files that can't be read show as *No audio*, with the reason on hover. Scanned PDFs have no text and need OCR first; they stay readable on the site.

## Subscriptions

The Worker checks each followed newsletter's RSS feed every 15 minutes and puts posts published since you followed it into `inbox/`, where they are handled like a pasted link. Nothing from the back catalogue is added; paste a link for an older post.

**Paid posts** are only previews in the feed (they end in a *Read more* link). Connect a Substack account under *Paid newsletters* in the Subscriptions dialog, and posts that account can read are fetched in full; so are links to paid posts pasted on the site. Others are skipped, and the newest one skipped is linked in the dialog. A post counts as complete when its body has at least 80% of the word count Substack gives for it.

The connection is the `substack.sid` cookie, stored in `substack.json` encrypted with a key derived from `SITE_PASSWORD` (so changing the password means connecting again). Only the Worker reads it, and it is only sent to `substack.com`, never to newsletters' own domains or the container. When Substack stops accepting it, the dialog says so. These Substack endpoints are undocumented and may change.

Subscriptions live in `subscriptions.json`. A feed that can't be checked shows its error in the dialog and is tried again at the next check.

## Listening

On the library page, **Listen in a podcast app** gives the feed link and buttons for Apple Podcasts, Overcast and Pocket Casts. The feed URL contains a secret token (`FEED_TOKEN`): anyone with it can listen, so don't share it. Apple Podcasts keeps private feeds on the device only, so they don't sync to your other devices.

Podcast-app progress and site progress are separate.

## Fixing a bad reading

```sh
cd reading/pipeline
uv run reading.py text <id>     # downloads the script to ~/Reading/library/<id>/text.md
# edit it: delete junk, add "# Heading" lines for chapters
uv run reading.py render <id>   # uploads it and makes the audio again
```

The id is in the document's address on the site. The new audio replaces the old one, and the feed episode updates, so podcast apps lose their place in it. `uv run reading.py refresh <id>` extracts the text again from the original after an extraction fix, discarding edits, and `uv run reading.py add <file or url>` sends something to the site.

Text goes to Kokoro in chunks of at most 250 characters, split at sentence ends, because its voices are best at 100–200 tokens and rush above about 400.

Voice and speed come from env vars: `READING_VOICE` (default `af_heart`; British voices are `bf_emma`, `bf_isabella`, `bm_george`, `bm_lewis` with `READING_LANG=en-gb`), `READING_SPEED`, `READING_WORKERS`. Set them with `ENV` in `pipeline/Dockerfile` and deploy.

## The iCloud inbox on a Mac

Optional: `cd reading/pipeline && ./install.sh` installs the launchd job. It reads its token from the login Keychain (`reading-pipeline-token`) and logs to `~/Library/Logs/reading-pipeline.log`. To stop it: `launchctl bootout gui/$(id -u)/com.jackherizsmith.reading`.

## Sharing one document

**Share** on a document's page creates a link (`/s/<token>`, 24 random characters) that opens just that document and its audio without signing in, with an optional 7- or 30-day expiry. Links are listed under *Shared links* on the library page, where they can be copied or revoked; deleting a document revokes its links. Share pages reuse `reader.html`/`reader.js` in a read-only mode, keep the listener's place in their own browser only, and are sent with `X-Robots-Tag: noindex` and `Referrer-Policy: no-referrer`. Links live in `shares.json` in the bucket. The page scripts and styles are served without signing in so share pages work; they hold no secrets.

## The Worker

`src/index.ts` serves everything from one R2 bucket (`jackherizsmith-reading`): `library.json` (the documents), `subscriptions.json`, `substack.json`, `progress.json` (site player positions), `docs/<id>/…` (originals and audio) and `inbox/…`.

| Path | Who |
| --- | --- |
| `/`, `/d/<id>`, `/files/…`, `/api/…` | signed-in browser (cookie from `/login`, `SITE_PASSWORD`) |
| `/feed/<FEED_TOKEN>.xml` and its audio and chapters | podcast apps |
| `/api/pipeline/…` | the container and the Mac (`Authorization: Bearer <PIPELINE_TOKEN>`) |
| `/s/<token>` and its `/data`, `/audio`, `/original` | anyone with a share link |

The three secrets live in the Keychain under `reading-site-password`, `reading-feed-token` and `reading-pipeline-token`. To change one, update the Keychain item and run `security find-generic-password -s <item> -w | npx wrangler secret put <NAME>`. Changing `FEED_TOKEN` means following the feed again in your podcast app.

`*.jackherizsmith.com/*` is routed to the `prototypes` Worker (propostas), which redirects unknown subdomains to builds, and a wildcard route beats a custom domain. So `wrangler.toml` also claims the more specific route `reading.jackherizsmith.com/*` for this Worker. Don't remove it.

Deploy, with Docker running: `npm install && npm run deploy` (builds and pushes the container image, copies pdf.js, docx-preview and JSZip into `public/vendor`, type-checks, deploys). After changing `wrangler.toml`, rerun `npx wrangler types`.
