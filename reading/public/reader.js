const id = decodeURIComponent(location.pathname.split("/").pop());
const original = document.getElementById("original");
const notice = document.getElementById("notice");
const audio = document.getElementById("audio");
const seek = document.getElementById("seek");
const playBtn = document.getElementById("play");
const speedBtn = document.getElementById("speed");
const chapterSelect = document.getElementById("chapters");
const chapterLabel = document.getElementById("chapter");
const SPEEDS = [1, 1.2, 1.4, 1.6, 1.8, 2, 0.8];

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function clock(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

const res = await fetch("/api/library", { cache: "no-store" });
if (res.status === 401) location.assign(`/login?next=${encodeURIComponent(location.pathname)}`);
const library = await res.json();
const doc = library.docs.find((d) => d.id === id);

if (!doc) {
  original.innerHTML = `<p class="empty">This document isn't in the library any more.</p>`;
} else {
  document.title = doc.title;
  document.getElementById("title").textContent = doc.title;
  const dlOriginal = document.getElementById("dl-original");
  dlOriginal.href = `/files/${encodeURIComponent(id)}/original?download`;
  if (doc.status === "processing") notice.innerHTML = `<div class="notice">The audio is being made on the Mac. This page will pick it up when you next open it.</div>`;
  if (doc.status === "failed") notice.innerHTML = `<div class="notice failed">No audio for this one: ${esc(doc.error)}</div>`;
  if (doc.sourceUrl) {
    const live = document.getElementById("live");
    live.href = doc.sourceUrl;
    live.hidden = false;
  }
  if (!doc.originalKey) dlOriginal.hidden = true;
  if (doc.status === "ready") setUpPlayer(doc, library.progress[id]);
  renderOriginal(doc).catch((e) => {
    console.error(e);
    original.innerHTML = `<div class="notice failed">Couldn't display this file here. <a href="${dlOriginal.href}">Download it</a> instead.</div>`;
  });
}

async function renderOriginal(doc) {
  const src = `/files/${encodeURIComponent(doc.id)}/original`;
  if (!doc.originalKey) return;
  if (doc.kind === "html" || doc.kind === "htm") return renderPage(src);
  if (doc.kind === "pdf") return renderPdf(src);
  if (doc.kind === "docx") return renderDocx(src);
  const text = await (await fetch(src)).text();
  if (doc.kind === "md") {
    const [{ marked }, { default: DOMPurify }] = await Promise.all([import("/vendor/marked.esm.js"), import("/vendor/purify.es.mjs")]);
    original.innerHTML = `<article class="prose"></article>`;
    original.firstChild.innerHTML = DOMPurify.sanitize(marked.parse(text));
    return;
  }
  original.innerHTML = `<div class="plain"></div>`;
  original.firstChild.textContent = text;
}

async function renderPdf(src) {
  const pdfjs = await import("/vendor/pdf.min.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = "/vendor/pdf.worker.min.mjs";
  const pdf = await pdfjs.getDocument({ url: src, disableAutoFetch: true }).promise;
  const first = await pdf.getPage(1);
  const base = first.getViewport({ scale: 1 });

  const pages = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const el = document.createElement("div");
    el.className = "page";
    el.style.aspectRatio = `${base.width} / ${base.height}`;
    el.dataset.page = String(n);
    original.appendChild(el);
    pages.push(el);
  }

  const rendered = new Set();
  const draw = async (el) => {
    const n = Number(el.dataset.page);
    if (rendered.has(n)) return;
    rendered.add(n);
    const page = await pdf.getPage(n);
    const unit = page.getViewport({ scale: 1 });
    el.style.aspectRatio = `${unit.width} / ${unit.height}`;
    const scale = (el.clientWidth / unit.width) * Math.min(window.devicePixelRatio || 1, 2.5);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    el.appendChild(canvas);
    await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
  };

  const observer = new IntersectionObserver(
    (entries) => entries.filter((e) => e.isIntersecting).forEach((e) => draw(e.target)),
    { rootMargin: "1200px 0px" },
  );
  pages.forEach((el) => observer.observe(el));
}

function renderPage(src) {
  original.classList.add("framed");
  const frame = document.createElement("iframe");
  frame.className = "snapshot";
  frame.setAttribute("sandbox", "allow-popups allow-popups-to-escape-sandbox");
  frame.src = src;
  frame.title = "Saved copy of the page";
  original.appendChild(frame);
}

async function renderDocx(src) {
  await loadScript("/vendor/jszip.min.js");
  await loadScript("/vendor/docx-preview.min.js");
  const blob = await (await fetch(src)).blob();
  const host = document.createElement("div");
  host.className = "docx-host";
  original.appendChild(host);
  await window.docx.renderAsync(blob, host, undefined, { inWrapper: true, breakPages: true, ignoreLastRenderedPageBreak: true });
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = reject;
    document.head.appendChild(s);
  });
}

function setUpPlayer(doc, saved) {
  const player = document.getElementById("player");
  player.hidden = false;
  const dlAudio = document.getElementById("dl-audio");
  dlAudio.hidden = false;
  dlAudio.href = `/files/${encodeURIComponent(doc.id)}/audio?download`;

  const chapters = doc.chapters ?? [];
  chapterSelect.innerHTML = chapters.map((c, i) => `<option value="${i}">${esc(c.title)}</option>`).join("");
  chapterSelect.hidden = chapters.length < 2;

  const localKey = `progress:${doc.id}`;
  const local = JSON.parse(localStorage.getItem(localKey) || "null");
  const start = [saved, local].filter(Boolean).sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""))[0];
  let resumeAt = start && !start.finishedAt && start.position < (doc.duration || Infinity) - 15 ? start.position : 0;

  audio.src = `/files/${encodeURIComponent(doc.id)}/audio`;
  audio.addEventListener("loadedmetadata", () => {
    if (resumeAt) audio.currentTime = resumeAt;
    resumeAt = 0;
    applySpeed();
    update();
  });

  let speedIndex = Math.max(0, SPEEDS.indexOf(Number(localStorage.getItem("speed") || 1)));
  function applySpeed() {
    audio.playbackRate = SPEEDS[speedIndex];
    audio.defaultPlaybackRate = SPEEDS[speedIndex];
    speedBtn.textContent = `${SPEEDS[speedIndex]}×`;
  }
  applySpeed();
  speedBtn.onclick = () => {
    speedIndex = (speedIndex + 1) % SPEEDS.length;
    localStorage.setItem("speed", String(SPEEDS[speedIndex]));
    applySpeed();
  };

  const currentChapter = () => {
    let index = 0;
    chapters.forEach((c, i) => {
      if (audio.currentTime + 0.5 >= c.start) index = i;
    });
    return index;
  };
  const jumpTo = (seconds) => {
    audio.currentTime = Math.max(0, Math.min(seconds, (audio.duration || doc.duration) - 1));
    update();
  };

  let seeking = false;
  function update() {
    const duration = audio.duration || doc.duration || 0;
    if (!seeking) seek.value = String(duration ? (audio.currentTime / duration) * 1000 : 0);
    document.getElementById("elapsed").textContent = clock(audio.currentTime);
    document.getElementById("remaining").textContent = `−${clock((duration - audio.currentTime) / audio.playbackRate)}`;
    const ci = currentChapter();
    if (chapters.length) {
      chapterLabel.textContent = chapters[ci].title;
      if (document.activeElement !== chapterSelect) chapterSelect.value = String(ci);
    } else {
      chapterLabel.textContent = doc.title;
    }
    if ("mediaSession" in navigator && navigator.mediaSession.setPositionState && duration) {
      try {
        navigator.mediaSession.setPositionState({ duration, position: Math.min(audio.currentTime, duration), playbackRate: audio.playbackRate });
      } catch {}
    }
  }

  playBtn.onclick = () => (audio.paused ? audio.play() : audio.pause());
  document.getElementById("back").onclick = () => jumpTo(audio.currentTime - 15);
  document.getElementById("fwd").onclick = () => jumpTo(audio.currentTime + 30);
  chapterSelect.onchange = () => jumpTo(chapters[Number(chapterSelect.value)].start);
  seek.addEventListener("input", () => {
    seeking = true;
    const duration = audio.duration || doc.duration;
    document.getElementById("elapsed").textContent = clock((Number(seek.value) / 1000) * duration);
  });
  seek.addEventListener("change", () => {
    seeking = false;
    jumpTo((Number(seek.value) / 1000) * (audio.duration || doc.duration));
  });

  audio.addEventListener("timeupdate", update);
  audio.addEventListener("play", () => {
    playBtn.textContent = "❚❚";
    playBtn.setAttribute("aria-label", "Pause");
  });
  audio.addEventListener("pause", () => {
    playBtn.textContent = "▶";
    playBtn.setAttribute("aria-label", "Play");
    save();
  });
  audio.addEventListener("ended", () => save(true));

  if ("mediaSession" in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: doc.title,
      artist: "Reading",
      artwork: [{ src: "/cover.png", sizes: "1400x1400", type: "image/png" }],
    });
    const handlers = {
      play: () => audio.play(),
      pause: () => audio.pause(),
      seekbackward: (d) => jumpTo(audio.currentTime - (d.seekOffset || 15)),
      seekforward: (d) => jumpTo(audio.currentTime + (d.seekOffset || 30)),
      seekto: (d) => jumpTo(d.seekTime),
      previoustrack: () => {
        const ci = currentChapter();
        jumpTo(audio.currentTime - chapters[ci]?.start > 3 ? chapters[ci].start : chapters[Math.max(0, ci - 1)]?.start ?? 0);
      },
      nexttrack: () => {
        const next = chapters[currentChapter() + 1];
        if (next) jumpTo(next.start);
      },
    };
    for (const [action, fn] of Object.entries(handlers)) {
      try {
        navigator.mediaSession.setActionHandler(action, fn);
      } catch {}
    }
  }

  let lastSaved = 0;
  async function save(finished = false) {
    const duration = audio.duration || doc.duration || 0;
    const position = audio.currentTime;
    const isFinished = finished || (duration && position >= duration - 20);
    const record = { position, duration, updatedAt: new Date().toISOString(), finishedAt: isFinished ? new Date().toISOString() : null };
    localStorage.setItem(localKey, JSON.stringify(record));
    lastSaved = Date.now();
    try {
      await fetch(`/api/progress/${encodeURIComponent(doc.id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ position, duration, finished: isFinished }),
        keepalive: true,
      });
    } catch {}
  }
  audio.addEventListener("timeupdate", () => {
    if (!audio.paused && Date.now() - lastSaved > 15000) save();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && audio.currentTime > 0) save();
  });

  document.addEventListener("keydown", (e) => {
    if (e.target.closest("input, select, textarea")) return;
    if (e.code === "Space") {
      e.preventDefault();
      playBtn.click();
    } else if (e.key === "ArrowLeft") jumpTo(audio.currentTime - 15);
    else if (e.key === "ArrowRight") jumpTo(audio.currentTime + 30);
  });
}
