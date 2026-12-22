# reading.jackherizsmith.com

A private reading list. Documents are shown as they are (PDF via pdf.js, Word via docx-preview, web pages as a stored snapshot with scripts stripped, served with a `sandbox` CSP inside a sandboxed iframe, text as text). Each one is also read aloud by [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M) (open source, Apache 2.0) on the Mac and published as an episode of a private podcast feed, so a podcast app handles offline downloads, keeping your place, lock-screen playback and speed. The site has its own player too, and keeps its progress per document.

## How a document gets in

Any of:

- **Add** on the site (or drag files onto the library). They wait in R2 under `inbox/` until the Mac picks them up.
- **Paste a link** on the site. The Mac fetches the page with an honest user agent (`ReadingPipeline/1.0`), keeps a snapshot, and reads the article that [trafilatura](https://trafilatura.readthedocs.io) extracts, opening with its title, author and site. Sites that refuse automated fetches (401/403/429) fail with a note to use the bookmark instead; there is deliberately no attempt to get round them.
- **Save to Reading**, a bookmarklet from *Save pages from your browser* on the library page. It posts the page as your browser has it (including pages behind your own logins) to `/capture`, which is authorised by a token derived from `SITE_PASSWORD`, so changing the password means reinstalling the bookmark. Sites with a strict `form-action` CSP will block it; paste the link there instead.
- **Subscriptions** on the site: follow a Substack by link, name or `@handle`, and new posts are added by themselves (see below).
- A `.txt` or `.md` file containing nothing but a URL is treated as a link.
- Drop the file into **iCloud Drive › Reading › inbox** (works from the iPhone share sheet: *Save to Files*).

Every two minutes a launchd job on the Mac runs `reading.py sync`, which:

1. uploads the original and lists it on the site straight away (readable immediately),
2. extracts the text (PyMuPDF for PDFs, with repeated headers and footers, footnotes, emails, URLs, drop capitals, the contents and the reference list fixed or removed; python-docx for Word; trafilatura for web pages),
3. writes a speech script to `~/Reading/library/<id>/text.md` (`# Heading` lines become chapters),
4. renders it with Kokoro in parallel processes (about 7× real time on the M4 Max), encodes 48 kbps mono MP3 with ID3 chapters, and uploads it.

While it renders, the Mac posts its progress (share of the text spoken, and time left from the rate so far) to `/api/pipeline/progress` every 10 seconds. The library shows it as a percentage and a ready-by time, and hides it once a report is two minutes old, so a killed run doesn't look stuck. A document that is still processing with no report for two minutes (or 15 minutes after it was added, if none came) is shown as *Stalled*.

**Retry**, on a stalled or failed document, puts a request in `inbox/` (listed under *Waiting for the Mac*). The next `sync` uploads the audio if a complete `audio.mp3` is on the Mac (it has its chapter tags and is newer than `text.md`), otherwise renders `text.md` again, otherwise extracts the text again. It does nothing if the Mac already has the document as ready, for example if the Mac was only asleep.

Files that fail are moved to iCloud `Reading/failed/` with an `.error.txt` beside them. Scanned PDFs have no text and need OCR first; they stay readable on the site, just without audio.

## Subscriptions

`sync` checks each followed newsletter's RSS feed at most every 15 minutes and puts posts published since you followed it into `inbox/`, where they are handled like a pasted link. Nothing from the back catalogue is added; paste a link for an older post. If the Mac was asleep it catches up from the feed, which holds roughly the last 20 posts.

Paid posts are only previews in the feed (they end in a *Read more* link), so they aren't read. The newest one skipped is linked in the Subscriptions dialog; if you pay for that newsletter, open it and use the *Save to Reading* bookmark.

Subscriptions live in `subscriptions.json` in the bucket. A feed that can't be checked shows its error in the dialog and is tried again at the next check.

## Listening

On the library page, **Listen in a podcast app** gives the feed link and buttons for Apple Podcasts, Overcast and Pocket Casts. The feed URL contains a secret token (`FEED_TOKEN`): anyone with it can listen, so don't share it. Apple Podcasts keeps private feeds on the device only, so they don't sync to your other devices.

Podcast-app progress and site progress are separate.

## Fixing a bad reading

Edit `~/Reading/library/<id>/text.md` (delete junk, add `# Heading` lines for chapters), then:

```sh
cd reading/pipeline && uv run reading.py render <id>
```

The new audio replaces the old one, and the feed episode updates.

Other commands: `uv run reading.py add <file or url>` (process now), `uv run reading.py refresh <id>` (extract the text again from the original after an extraction fix, discarding edits to `text.md`, then re-render) `uv run reading.py publish <id>` (upload the audio already rendered, when a render finished but its upload failed) and `uv run reading.py list`. Manual commands wait for any run in progress; the launchd `sync` skips instead. A re-render keeps the old audio live until the new one is uploaded, but its podcast episode is replaced, so apps lose their place in it.

Text goes to Kokoro in chunks of at most 250 characters, split at sentence ends, because its voices are best at 100–200 tokens and rush above about 400.

Voice and speed come from env vars: `READING_VOICE` (default `af_heart`; British voices are `bf_emma`, `bf_isabella`, `bm_george`, `bm_lewis` with `READING_LANG=en-gb`), `READING_SPEED`, `READING_WORKERS`. Set them in the launchd plist's `EnvironmentVariables` to change the default.

## Setup on a new Mac

```sh
cd reading/pipeline
mkdir -p ~/Library/Caches/reading-pipeline/models && cd $_ \
  && curl -LO https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx \
  && curl -LO https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin
cd - && ./install.sh
```

The pipeline reads its token from the login Keychain (`reading-pipeline-token`). Logs go to `~/Library/Logs/reading-pipeline.log`. To stop it: `launchctl bootout gui/$(id -u)/com.jackherizsmith.reading`.

## Sharing one document

**Share** on a document's page creates a link (`/s/<token>`, 24 random characters) that opens just that document and its audio without signing in, with an optional 7- or 30-day expiry. Links are listed under *Shared links* on the library page, where they can be copied or revoked; deleting a document revokes its links. Share pages reuse `reader.html`/`reader.js` in a read-only mode, keep the listener's place in their own browser only, and are sent with `X-Robots-Tag: noindex` and `Referrer-Policy: no-referrer`. Links live in `shares.json` in the bucket. The page scripts and styles are served without signing in so share pages work; they hold no secrets.

## The Worker

`src/index.ts` serves everything from one R2 bucket (`jackherizsmith-reading`): `library.json` (the documents), `progress.json` (site player positions), `docs/<id>/…` (originals and audio) and `inbox/…`.

| Path | Who |
| --- | --- |
| `/`, `/d/<id>`, `/files/…`, `/api/…` | signed-in browser (cookie from `/login`, `SITE_PASSWORD`) |
| `/feed/<FEED_TOKEN>.xml` and its audio and chapters | podcast apps |
| `/api/pipeline/…` | the Mac (`Authorization: Bearer <PIPELINE_TOKEN>`) |
| `/s/<token>` and its `/data`, `/audio`, `/original` | anyone with a share link |

The three secrets live in the Keychain under `reading-site-password`, `reading-feed-token` and `reading-pipeline-token`. To change one, update the Keychain item and run `security find-generic-password -s <item> -w | npx wrangler secret put <NAME>`. Changing `FEED_TOKEN` means following the feed again in your podcast app.

`*.jackherizsmith.com/*` is routed to the `prototypes` Worker (propostas), which redirects unknown subdomains to builds, and a wildcard route beats a custom domain. So `wrangler.toml` also claims the more specific route `reading.jackherizsmith.com/*` for this Worker. Don't remove it.

Deploy: `npm install && npm run deploy` (copies pdf.js, docx-preview and JSZip into `public/vendor`, type-checks, deploys). After changing `wrangler.toml`, rerun `npx wrangler types`.
