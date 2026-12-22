import argparse
import hashlib
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import time
import traceback
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import requests

API = os.environ.get("READING_API", "https://reading.jackherizsmith.com")
HOME = Path.home()
ICLOUD = HOME / "Library/Mobile Documents/com~apple~CloudDocs/Reading"
INBOX = ICLOUD / "inbox"
LIBRARY = HOME / "Reading/library"
WORK = Path("/tmp/reading")
MODELS = Path(os.environ.get("READING_MODELS", "/models"))

VOICE = os.environ.get("READING_VOICE", "af_heart")
LANG = os.environ.get("READING_LANG", "en-us")
SPEED = float(os.environ.get("READING_SPEED", "1.0"))
WORKERS = int(os.environ.get("READING_WORKERS", "4"))
THREADS = int(os.environ.get("READING_THREADS", "1"))
BLOCK_SEGMENTS = 100
SAMPLE_RATE = 24000
BITRATE = 48
SUPPORTED = {".pdf", ".docx", ".md", ".txt", ".html", ".htm"}
URL = re.compile(r"^https?://\S+$")
USER_AGENT = "ReadingPipeline/1.0 (personal read-aloud of saved articles)"
PART_SIZE = 50 * 1024 * 1024


def log(*args):
    print(datetime.now().strftime("%H:%M:%S"), *args, flush=True)


def token():
    value = os.environ.get("READING_PIPELINE_TOKEN")
    if value:
        return value
    return subprocess.run(
        ["security", "find-generic-password", "-s", "reading-pipeline-token", "-w"],
        check=True, capture_output=True, text=True,
    ).stdout.strip()


class Api:
    def __init__(self):
        self.s = requests.Session()
        self.s.headers["Authorization"] = f"Bearer {token()}"

    def _url(self, path):
        return f"{API}/api/pipeline/{path}"

    def inbox(self):
        r = self.s.get(self._url("inbox"), timeout=30)
        r.raise_for_status()
        return r.json()["objects"]

    def download(self, key, dest):
        with self.s.get(self._url("object"), params={"key": key}, stream=True, timeout=120) as r:
            r.raise_for_status()
            with open(dest, "wb") as f:
                for chunk in r.iter_content(1 << 20):
                    f.write(chunk)

    def delete(self, key):
        self.s.delete(self._url("object"), params={"key": key}, timeout=30).raise_for_status()

    def upload(self, key, path, content_type):
        # A render can leave the pooled connection idle for hours; the server drops it and a POST on it isn't retried.
        self.s.close()
        size = path.stat().st_size
        headers = {"Content-Type": content_type}
        if size <= PART_SIZE:
            with open(path, "rb") as f:
                self.s.put(self._url("object"), params={"key": key}, data=f, headers=headers, timeout=600).raise_for_status()
            return
        r = self.s.post(self._url("mpu/create"), params={"key": key}, headers=headers, timeout=30)
        r.raise_for_status()
        upload_id = r.json()["uploadId"]
        parts = []
        with open(path, "rb") as f:
            number = 1
            while chunk := f.read(PART_SIZE):
                r = self.s.put(self._url("mpu/part"), params={"key": key, "uploadId": upload_id, "part": number}, data=chunk, timeout=600)
                r.raise_for_status()
                parts.append(r.json())
                number += 1
        self.s.post(self._url("mpu/complete"), params={"key": key, "uploadId": upload_id}, json={"parts": parts}, timeout=120).raise_for_status()

    def upsert(self, doc):
        self.s.post(self._url("doc"), json=doc, timeout=30).raise_for_status()

    def doc(self, doc_id):
        r = self.s.get(self._url("doc"), params={"id": doc_id}, timeout=30)
        r.raise_for_status()
        return r.json()

    def fetch(self, key, dest):
        """Download an object if it exists."""
        try:
            self.download(key, dest)
            return True
        except requests.HTTPError as e:
            if e.response.status_code != 404:
                raise
            dest.unlink(missing_ok=True)
            return False

    def enqueue(self, name, data=b"", **metadata):
        r = self.s.post(self._url("inbox"), params={"fileName": name, **metadata}, data=data, timeout=600)
        r.raise_for_status()

    def progress(self, doc_id, fraction, seconds_left):
        self.s.post(self._url("progress"), json={"id": doc_id, "fraction": fraction, "secondsLeft": seconds_left}, timeout=10).raise_for_status()


# ---------- text extraction ----------

def slugify(text):
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:40].strip("-")
    return f"{slug or 'doc'}-{secrets.token_hex(2)}"


def strip_repeated_lines(pages):
    if len(pages) < 4:
        return pages
    norm = lambda line: re.sub(r"\d+", "#", line.strip().lower())
    edges = Counter()
    for page in pages:
        lines = [l for l in page.splitlines() if l.strip()]
        for line in set(lines[:3] + lines[-3:]):
            edges[norm(line)] += 1
    repeated = {k for k, n in edges.items() if n >= max(3, len(pages) * 0.4) and len(k) < 120}
    cleaned = []
    for page in pages:
        lines = [l for l in page.splitlines() if norm(l) not in repeated]
        cleaned.append("\n".join(lines))
    return cleaned


def extract_pdf(path):
    import pymupdf
    import pymupdf4llm

    doc = pymupdf.open(path)
    title = (doc.metadata or {}).get("title", "").strip()
    chunks = pymupdf4llm.to_markdown(doc, page_chunks=True, show_progress=False, ignore_images=True)
    pages = strip_repeated_lines([c["text"] for c in chunks])
    return title, "\n\n".join(pages)


def extract_docx(path):
    import docx

    d = docx.Document(path)
    title = (d.core_properties.title or "").strip()
    out = []
    for p in d.paragraphs:
        text = p.text.strip()
        if not text:
            continue
        style = (p.style.name or "").lower() if p.style is not None else ""
        if style == "title":
            title = title or text
            out.append(f"# {text}")
        elif style.startswith("heading"):
            level = re.findall(r"\d", style)
            out.append(f"{'#' * min(int(level[0]) if level else 1, 3)} {text}")
        else:
            out.append(text)
    return title, "\n\n".join(out)


def extract_html(path, url=None):
    import trafilatura

    html = path.read_text(errors="replace")
    meta = trafilatura.extract_metadata(html, default_url=url)
    body = trafilatura.extract(html, url=url, output_format="markdown", include_formatting=True,
                               include_tables=True, include_comments=False, include_links=False, favor_recall=True)
    if not body:
        raise ValueError("couldn't find an article on this page (it may need JavaScript or a login)")
    title = (meta.title if meta else "") or ""
    author = (meta.author if meta else "") or ""
    site = ((meta.sitename if meta else "") or "").rstrip(".")
    byline = f"By {author}, from {site}." if author and site else f"By {author}." if author else f"From {site}." if site else ""
    first_heading = re.match(r"\s*#{1,6}\s+(.+)", body)
    repeats_title = first_heading and first_heading.group(1).strip().lower() == title.strip().lower()
    if repeats_title:
        body = body[first_heading.end():]
    heading = f"# {title}\n\n" if title else ""
    return title, f"{heading}{byline}\n\n{body}"


def extract(path, url=None):
    ext = path.suffix.lower()
    if ext == ".pdf":
        return extract_pdf(path)
    if ext == ".docx":
        return extract_docx(path)
    if ext in {".html", ".htm"}:
        return extract_html(path, url)
    return "", path.read_text(errors="replace")


def fetch_page(url, dest):
    r = requests.get(url, headers={"User-Agent": USER_AGENT, "Accept-Language": "en-GB,en;q=0.9"}, timeout=60)
    if r.status_code in (401, 403, 429):
        raise ValueError(f"{r.status_code}: this site doesn't allow automated fetching. Open the page and use the Save to Reading bookmark instead")
    r.raise_for_status()
    if "html" not in r.headers.get("Content-Type", "html"):
        raise ValueError(f"that link is {r.headers.get('Content-Type')}, not a web page")
    dest.write_bytes(r.content)
    return r.url


def snapshot(html_path, url):
    """Make the stored copy of a page safe and self-locating: no scripts, links resolve to the live site."""
    import lxml.html

    doc = lxml.html.fromstring(html_path.read_bytes())
    for el in doc.xpath("//script | //iframe | //object | //embed | //base"):
        el.drop_tree()
    for el in doc.xpath("//meta[@http-equiv]"):
        el.drop_tree()
    for el in doc.iter():
        for attr in [a for a in el.attrib if a.lower().startswith("on")]:
            del el.attrib[attr]
    for img in doc.xpath("//img[@data-src and not(@src)] | //img[@data-src][contains(@src, 'data:')]"):
        img.set("src", img.get("data-src"))
    head = doc.find("head")
    if head is None:
        head = lxml.html.Element("head")
        doc.insert(0, head)
    head.insert(0, lxml.html.Element("base", href=url, target="_blank"))
    head.insert(0, lxml.html.Element("meta", charset="utf-8"))
    html_path.write_bytes(lxml.html.tostring(doc, doctype="<!DOCTYPE html>", encoding="utf-8"))


def clean_inline(text):
    text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", text)
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"https?://\S+|www\.\S+|\S+@\S+\.\w+", "", text)
    text = re.sub(r"[∗†‡§¶]", "", text)
    text = re.sub(r"\[\d+(?:[,–-]\s*\d+)*\]", "", text)
    text = re.sub(r"[*_`~]+", "", text)
    text = re.sub(r"\s+", " ", text)
    return text.strip()


def join_lines(lines):
    out = ""
    for line in lines:
        line = line.strip()
        if not line:
            continue
        if out.endswith("-") and line[:1].islower():
            out = out[:-1] + line
        else:
            out = f"{out} {line}" if out else line
    return out


SKIPPED_SECTIONS = re.compile(r"(?:\d+\.?\s*)?(references|bibliography|works cited|notes and references|contents|table of contents)", re.I)
END_MATTER = re.compile(r"(copyright|also by .*|about the publisher|endorsements|praise for .*|about the author|newsletter.*|discover great authors.*)", re.I)


def looks_like_heading(text):
    if not text or text[0].islower() or len(text) >= 120 or re.search(r"[.,;:!?]?[\"”’]$|[,;]$", text):
        return False
    return not (text.endswith(".") and len(text.split()) > 4) and not re.match(r"^[B-HJ-Z] [a-z]", text)


def to_script(markdown):
    """Turn extracted markdown into the speech script: '# Heading' lines and plain paragraphs."""
    blocks = []
    in_references = False
    for raw in re.split(r"\n\s*\n", markdown):
        lines = [l for l in raw.splitlines() if l.strip()]
        if not lines:
            continue
        if all(l.lstrip().startswith(">") for l in lines):
            lines = [l.lstrip()[1:].strip() for l in lines]
            if re.match(r"[∗†‡§¶*\d]", lines[0]):
                continue
        heading_text = re.match(r"^#{1,6}\s+(.*)", lines[0].strip())
        if heading_text and END_MATTER.fullmatch(clean_inline(heading_text.group(1))):
            break
        if heading_text:
            in_references = bool(SKIPPED_SECTIONS.fullmatch(clean_inline(heading_text.group(1))))
        if in_references:
            continue
        if all(l.strip().startswith("|") for l in lines):
            rows = [l for l in lines if not re.fullmatch(r"[\s|:-]+", l)]
            text = ". ".join(", ".join(c.strip() for c in r.strip("|").split("|") if c.strip()) for r in rows)
            if text:
                blocks.append(clean_inline(text))
            continue
        heading = re.match(r"^(#{1,6})\s+(.*)", lines[0].strip())
        if heading:
            title = clean_inline(heading.group(2))
            if looks_like_heading(title):
                blocks.append(f"# {title}")
                lines = lines[1:]
            else:
                lines[0] = heading.group(2)
        bullet = re.compile(r"^\s*(?:[-*+•▪◦●]|\d+[.)])\s+")
        if sum(bool(bullet.match(l)) for l in lines) >= 2:
            items = []
            for l in lines:
                if bullet.match(l) or not items:
                    items.append([bullet.sub("", l)])
                else:
                    items[-1].append(l)
            for item in items:
                text = clean_inline(join_lines(item))
                if text and re.search(r"[A-Za-z]", text):
                    blocks.append(text)
            continue
        lines = [bullet.sub("", l) for l in lines]
        lines = [l for l in lines if not re.fullmatch(r"\s*(?:[-*_]{3,}|\d{1,4}|page \d+( of \d+)?)\s*", l, re.I)]
        text = clean_inline(join_lines(lines))
        text = re.sub(r"^([B-HJ-Z]) ([a-z]{2,})", r"\1\2", text)
        trailing = re.search(r"(?<=[.!?])\s+(References|Bibliography)\b", text)
        if trailing:
            text = text[: trailing.start()]
            in_references = True
        if text and re.search(r"[A-Za-z]", text):
            blocks.append(text)
    return "\n\n".join(blocks) + "\n"


def parse_script(script):
    chapters = []
    for block in re.split(r"\n\s*\n", script.strip()):
        block = block.strip()
        if not block:
            continue
        if block.startswith("# "):
            chapters.append({"title": block[2:].strip(), "paragraphs": [block[2:].strip()]})
        else:
            if not chapters:
                chapters.append({"title": "Beginning", "paragraphs": []})
            chapters[-1]["paragraphs"].append(block)

    merged = []
    for ch in chapters:
        words = sum(len(p.split()) for p in ch["paragraphs"])
        if merged and merged[-1]["_words"] < 40:
            short = merged.pop()
            merged.append({"title": ch["title"], "paragraphs": short["paragraphs"] + ch["paragraphs"], "_words": short["_words"] + words})
        else:
            merged.append({**ch, "_words": words})

    if len(merged) <= 1 or (len(merged) == 2 and merged[0]["_words"] < 60):
        paragraphs = [piece for ch in merged for p in ch["paragraphs"] for piece in split_long(p, 2500)]
        merged, words = [], 10**9
        for p in paragraphs:
            if words >= 1200:
                merged.append({"title": f"Part {len(merged) + 1}", "paragraphs": [], "_words": 0})
                words = 0
            merged[-1]["paragraphs"].append(p)
            words += len(p.split())
    return [{"title": c["title"], "paragraphs": c["paragraphs"]} for c in merged]


def split_long(paragraph, limit=250):
    if len(paragraph) <= limit:
        return [paragraph]
    sentences = re.split(r"(?<=[.!?;:])\s+", paragraph)
    out, current = [], ""
    for s in sentences:
        if current and len(current) + len(s) > limit:
            out.append(current)
            current = s
        else:
            current = f"{current} {s}".strip()
    if current:
        out.append(current)
    return out


# ---------- speech ----------

_kokoro = None


def _init_worker():
    global _kokoro
    import onnxruntime as ort
    from kokoro_onnx import Kokoro

    options = ort.SessionOptions()
    options.intra_op_num_threads = THREADS
    session = ort.InferenceSession(str(MODELS / "kokoro-v1.0.onnx"), options, providers=["CPUExecutionProvider"])
    _kokoro = Kokoro.from_session(session, str(MODELS / "voices-v1.0.bin"))


def _speak(args):
    text, voice, lang, speed = args
    try:
        samples, _ = _kokoro.create(text, voice=voice, speed=speed, lang=lang)
    except Exception as e:
        print(f"  skipped a segment the voice could not read: {e}", file=sys.stderr)
        return np.zeros(0, dtype=np.float32)
    return samples.astype(np.float32)


def encoder():
    import lameenc

    e = lameenc.Encoder()
    e.set_bit_rate(BITRATE)
    e.set_in_sample_rate(SAMPLE_RATE)
    e.set_channels(1)
    e.set_quality(2)
    return e


def silence(seconds):
    return np.zeros(int(SAMPLE_RATE * seconds), dtype=np.int16).tobytes()


def render_block(pool, block, on_segment):
    """One separately encoded MP3 stretch, and where in it (in seconds) each chapter that begins there starts."""
    mp3, starts, samples_in = encoder(), {}, 0
    out = bytearray()
    for (ci, begins_chapter, ends_paragraph, text), samples in zip(block, pool.map(_speak, [(s[3], VOICE, LANG, SPEED) for s in block])):
        if begins_chapter:
            if ci:
                pause = silence(1.0)
                out += mp3.encode(pause)
                samples_in += len(pause) // 2
            starts[ci] = samples_in / SAMPLE_RATE
        pcm = (np.clip(samples, -1, 1) * 32767).astype(np.int16).tobytes() + silence(0.35 if ends_paragraph else 0.12)
        out += mp3.encode(pcm)
        samples_in += len(pcm) // 2
        on_segment(text)
    out += mp3.flush()
    return bytes(out), starts


def render_audio(api, doc_id, chapters, out_path, title, report):
    segments = []
    for ci, ch in enumerate(chapters):
        is_first = True
        for para in ch["paragraphs"]:
            pieces = split_long(para)
            for k, piece in enumerate(pieces):
                segments.append((ci, is_first, k == len(pieces) - 1, piece))
                is_first = False
    blocks = [segments[i:i + BLOCK_SEGMENTS] for i in range(0, len(segments), BLOCK_SEGMENTS)]
    version = hashlib.sha1(json.dumps([segments, VOICE, LANG, SPEED, BITRATE, BLOCK_SEGMENTS]).encode()).hexdigest()[:12]
    part = lambda n, ext: f"docs/{doc_id}/parts/{version}/{n}.{ext}"

    chars_total = sum(len(s[3]) for s in segments)
    chars_done = chars_here = 0
    t0 = last_report = time.time()

    def on_segment(text):
        nonlocal chars_done, chars_here, last_report
        chars_done += len(text)
        chars_here += len(text)
        if time.time() - last_report < 10 and chars_done < chars_total:
            return
        last_report = time.time()
        elapsed = last_report - t0
        report(chars_done / chars_total, round(elapsed * (chars_total - chars_done) / chars_here) if elapsed >= 10 else None)

    marks, saved = [], 0
    is_resuming = len(blocks) > 1
    tmp = out_path.parent / "part"
    with open(out_path, "wb") as f, ProcessPoolExecutor(WORKERS, initializer=_init_worker) as pool:
        for n, block in enumerate(blocks):
            # The JSON is uploaded after its MP3, so its presence means the block is complete.
            is_resuming = is_resuming and api.fetch(part(n, "json"), tmp)
            if is_resuming:
                starts = {int(ci): at for ci, at in json.loads(tmp.read_text()).items()}
                api.download(part(n, "mp3"), tmp)
                mp3 = tmp.read_bytes()
                chars_done += sum(len(s[3]) for s in block)
                saved = n + 1
            else:
                mp3, starts = render_block(pool, block, on_segment)
                if len(blocks) > 1:
                    tmp.write_bytes(mp3)
                    api.upload(part(n, "mp3"), tmp, "audio/mpeg")
                    tmp.write_text(json.dumps(starts))
                    api.upload(part(n, "json"), tmp, "application/json")
            offset = f.tell() * 8 / (BITRATE * 1000)
            marks += [{"title": chapters[ci]["title"], "start": round(offset + at, 2)} for ci, at in sorted(starts.items())]
            f.write(mp3)
            log(f"  part {n + 1}/{len(blocks)}, {f.tell() * 8 / (BITRATE * 1000) / 60:.1f} min audio, {time.time() - t0:.0f}s")
        duration = f.tell() * 8 / (BITRATE * 1000)
    tmp.unlink(missing_ok=True)
    if saved:
        log(f"  carried on from {saved} saved parts")
    if duration < 1:
        raise ValueError("the voice produced no audio")
    tag_chapters(out_path, title, marks, duration)

    def remove_parts():
        if len(blocks) > 1:
            for n in range(len(blocks)):
                api.delete(part(n, "json"))
                api.delete(part(n, "mp3"))

    return duration, marks, remove_parts


def tag_chapters(path, title, marks, duration):
    from mutagen.id3 import CHAP, CTOC, ID3, TALB, TIT2, TPE1, CTOCFlags

    tags = ID3()
    tags.add(TIT2(encoding=3, text=[title]))
    tags.add(TPE1(encoding=3, text=["Reading"]))
    tags.add(TALB(encoding=3, text=["Reading"]))
    ids = [f"chp{i}" for i in range(len(marks))]
    tags.add(CTOC(element_id="toc", flags=CTOCFlags.TOP_LEVEL | CTOCFlags.ORDERED, child_element_ids=ids,
                  sub_frames=[TIT2(encoding=3, text=["Contents"])]))
    for i, mark in enumerate(marks):
        end = marks[i + 1]["start"] if i + 1 < len(marks) else duration
        tags.add(CHAP(element_id=ids[i], start_time=int(mark["start"] * 1000), end_time=int(end * 1000),
                      sub_frames=[TIT2(encoding=3, text=[mark["title"]])]))
    tags.save(path)


# ---------- jobs ----------

CONTENT_TYPES = {
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".md": "text/markdown; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
}


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def ingest_url(api, url, on_listed):
    from urllib.parse import urlparse

    tmp = WORK / "download/page.html"
    tmp.parent.mkdir(parents=True, exist_ok=True)
    final = fetch_page(url, tmp)
    parsed = urlparse(final)
    name = (parsed.netloc.removeprefix("www.") + parsed.path).rstrip("/").replace("/", " › ")
    ingest(api, tmp, f"{name}.html", final, on_listed)


def ingest(api, source, display_name, source_url, on_listed):
    ext = source.suffix.lower()
    if ext not in SUPPORTED:
        raise ValueError(f"{ext or 'this file type'} is not supported (use PDF, Word, HTML, Markdown or plain text)")
    if ext in {".txt", ".md"} and URL.match(text := source.read_text(errors="replace").strip()):
        return ingest_url(api, text, on_listed)
    stem = Path(display_name).stem
    doc_id = slugify(stem)
    folder = new_folder(doc_id)
    original = folder / f"original{ext}"
    shutil.copy2(source, original)
    if ext in {".html", ".htm"}:
        shutil.copy2(source, folder / "page.html")
        snapshot(original, source_url or "about:blank")
        api.upload(f"docs/{doc_id}/page.html", folder / "page.html", "text/plain; charset=utf-8")

    doc = {
        "id": doc_id,
        "title": stem.replace("_", " "),
        "fileName": display_name,
        "kind": ext[1:],
        "addedAt": now(),
        "status": "processing",
        "originalKey": f"docs/{doc_id}/original{ext}",
        "sourceUrl": source_url,
    }
    log(f"{display_name} → {doc_id}")
    api.upload(doc["originalKey"], original, CONTENT_TYPES[ext])
    api.upsert(doc)
    on_listed()
    with failures_shown(api, doc):
        write_script(api, doc, folder)
        render(api, doc, folder)


def new_folder(doc_id):
    folder = WORK / "docs" / doc_id
    shutil.rmtree(folder, ignore_errors=True)
    folder.mkdir(parents=True)
    return folder


@contextmanager
def failures_shown(api, doc):
    try:
        yield
    except Exception as e:
        log(f"failed: {doc['title']}: {e}")
        traceback.print_exc()
        api.upsert({**doc, "status": "ready", "error": None} if doc.get("audioKey") else {**doc, "status": "failed", "error": str(e)})


def write_script(api, doc, folder):
    ext = "." + doc["kind"]
    source = folder / "page.html" if ext in {".html", ".htm"} else folder / f"original{ext}"
    title, markdown = extract(source, doc.get("sourceUrl"))
    script = to_script(markdown)
    if not title or len(title) <= 3 or re.fullmatch(r"(untitled|microsoft word.*|document\d*)", title, re.I):
        first = re.search(r"^# (.+)$", script[:3000], re.M)
        title = first.group(1) if first else ""
    if title:
        doc["title"] = title
    if len(script.split()) < 20:
        raise ValueError("no readable text found (a scanned PDF needs OCR first)")
    (folder / "text.md").write_text(script)
    api.upload(f"docs/{doc['id']}/text.md", folder / "text.md", CONTENT_TYPES[".md"])


def reprocess(api, doc_id, mode):
    doc = api.doc(doc_id)
    if mode == "retry" and doc["status"] == "ready":
        log(f"{doc['title']}: already ready, nothing to retry")
        return
    folder = new_folder(doc_id)
    with failures_shown(api, doc):
        has_script = mode != "refresh" and api.fetch(f"docs/{doc_id}/text.md", folder / "text.md")
        if not has_script:
            ext = "." + doc["kind"]
            name = "page.html" if ext in {".html", ".htm"} else f"original{ext}"
            if not api.fetch(f"docs/{doc_id}/{name}", folder / name):
                raise ValueError("the original isn't stored any more; delete it and add it again")
            write_script(api, doc, folder)
        render(api, doc, folder)


def render(api, doc, folder):
    chapters = parse_script((folder / "text.md").read_text())
    words = sum(len(p.split()) for ch in chapters for p in ch["paragraphs"])
    log(f"{doc['title']}: {words:,} words, {len(chapters)} chapters, voice {VOICE}")
    if not doc.get("audioKey"):
        doc.update(status="processing", error=None)
        api.upsert(doc)

    def report(fraction, seconds_left):
        try:
            api.progress(doc["id"], fraction, seconds_left)
        except requests.RequestException as e:
            log(f"  couldn't report progress: {e}")

    report(0, None)
    duration, marks, remove_parts = render_audio(api, doc["id"], chapters, folder / "audio.mp3", doc["title"], report)
    upload_audio(api, folder, doc, duration, marks, words)
    remove_parts()


def upload_audio(api, folder, doc, duration, marks, words):
    doc_id = doc["id"]
    audio = folder / "audio.mp3"
    version = secrets.token_hex(3)
    doc.update(
        status="ready",
        error=None,
        audioKey=f"docs/{doc_id}/audio-{version}.mp3",
        audioBytes=audio.stat().st_size,
        duration=round(duration, 1),
        chapters=marks,
        words=words,
        voice=VOICE,
        renderedAt=now(),
    )
    api.upload(doc["audioKey"], audio, "audio/mpeg")
    api.upsert(doc)
    log(f"  ready: {duration / 60:.1f} min, {audio.stat().st_size / 1e6:.1f} MB")


def process_inbox_item(api, obj):
    key = obj["key"]
    name = obj.get("fileName") or key.rsplit("/", 1)[-1]
    if obj.get("retry"):
        api.delete(key)
        try:
            reprocess(api, obj["retry"], obj.get("mode") or "retry")
        except requests.HTTPError as e:
            log(f"couldn't reprocess {name}: {e}")
        return
    url = obj.get("url")
    listed = []

    def on_listed():
        api.delete(key)
        listed.append(True)

    try:
        if url and not obj.get("captured"):
            ingest_url(api, url, on_listed)
            return
        if obj.get("captured"):
            name = f"{slugify(name)[:-5]}.html"
        local = WORK / "download" / Path(name).name
        local.parent.mkdir(parents=True, exist_ok=True)
        api.download(key, local)
        ingest(api, local, name, url, on_listed)
        local.unlink(missing_ok=True)
    except Exception as e:
        log(f"failed: {name}: {e}")
        if listed:
            raise
        api.upsert({"id": slugify(name), "title": name, "fileName": name, "kind": "link" if url else "file", "addedAt": now(),
                    "status": "failed", "error": str(e), "originalKey": "", "sourceUrl": url})
        api.delete(key)


def work(api):
    while items := api.inbox():
        for obj in items:
            process_inbox_item(api, obj)


# ---------- on the Mac ----------

def add_file(api, path):
    api.enqueue(path.name, path.read_bytes())
    log(f"sent {path.name}")


def sync(api):
    INBOX.mkdir(parents=True, exist_ok=True)
    for path in sorted(INBOX.iterdir()):
        if path.name.startswith(".") or path.suffix == ".icloud" or not path.is_file():
            continue
        add_file(api, path)
        path.unlink()


def main():
    parser = argparse.ArgumentParser(prog="reading")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("work", help="in the container: process everything waiting, then exit")
    sub.add_parser("sync", help="send files from the iCloud inbox to the site")
    sub.add_parser("add", help="send a file or a link to the site").add_argument("file")
    sub.add_parser("text", help="download a document's speech script to edit").add_argument("id")
    sub.add_parser("render", help="upload the edited speech script and make the audio again").add_argument("id")
    sub.add_parser("refresh", help="extract the text again from the original (losing edits), then make the audio again").add_argument("id")
    args = parser.parse_args()
    api = Api()
    script = LIBRARY / getattr(args, "id", "") / "text.md"

    if args.cmd == "work":
        work(api)
    elif args.cmd == "sync":
        sync(api)
    elif args.cmd == "add" and URL.match(args.file):
        api.enqueue(args.file, url=args.file)
    elif args.cmd == "add":
        add_file(api, Path(args.file).expanduser())
    elif args.cmd == "text":
        script.parent.mkdir(parents=True, exist_ok=True)
        api.download(f"docs/{args.id}/text.md", script)
        print(script)
    elif args.cmd == "render":
        api.upload(f"docs/{args.id}/text.md", script, CONTENT_TYPES[".md"])
        api.enqueue(f"Remake audio: {args.id}", retry=args.id, mode="render")
    elif args.cmd == "refresh":
        api.enqueue(f"Extract again: {args.id}", retry=args.id, mode="refresh")


if __name__ == "__main__":
    main()
