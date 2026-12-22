const list = document.getElementById("list");
const inboxEl = document.getElementById("inbox");
let state = null;
let pollTimer = null;

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function minutes(seconds) {
  const m = Math.round(seconds / 60);
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
}

function liveRendering(d) {
  const r = d.rendering;
  return r && Date.now() - new Date(r.updatedAt).getTime() < 120000 ? r : null;
}

function stalledSince(d) {
  if (d.status !== "processing" || liveRendering(d)) return null;
  const lastHeard = new Date(d.rendering?.updatedAt ?? d.addedAt);
  return Date.now() - lastHeard.getTime() > (d.rendering ? 120000 : 900000) ? lastHeard : null;
}

function renderingLabel(r) {
  if (r.fraction >= 1) return "Uploading audio";
  const left = r.etaAt ? (new Date(r.etaAt).getTime() - Date.now()) / 1000 : null;
  const pct = `${Math.floor(r.fraction * 100)}%`;
  if (left === null) return pct;
  const at = new Date(r.etaAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return `${pct} · ${left < 60 ? "under a minute" : `about ${minutes(left)}`} left, ready around ${at}`;
}

function dateLabel(iso) {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

async function load() {
  const res = await fetch("/api/library", { cache: "no-store" });
  if (res.status === 401) return location.assign("/login");
  state = await res.json();
  render();
  clearTimeout(pollTimer);
  const busy = state.inbox.length || state.subscriptions.some((s) => !s.checkedAt) || state.docs.some((d) => d.status === "processing" || liveRendering(d));
  pollTimer = setTimeout(load, busy ? 10000 : 60000);
}

function render() {
  const { docs, progress, inbox, pausedUntil } = state;
  renderSubscriptions();

  const pausedNote = pausedUntil
    ? `<p class="empty">This month's free audio time is used up. New audio starts again by itself on ${esc(dateLabel(pausedUntil))}.</p>`
    : "";
  inboxEl.innerHTML = pausedNote + (inbox.length
    ? `<div class="section-label">Waiting</div><ul class="docs">${inbox
        .map(
          (i) => `<li class="doc"><span class="title" style="font-family:var(--serif);font-size:19px">${esc(i.fileName)}</span>
            <div class="meta">${i.isRetry ? "Asked" : "Uploaded"} ${dateLabel(i.uploadedAt)} · ${pausedUntil ? "waiting for free audio time" : "starts within a couple of minutes"}</div>
            <div class="side"><button class="quiet" data-cancel="${esc(i.key)}">Cancel</button></div></li>`,
        )
        .join("")}</ul>`
    : "");

  if (!docs.length) {
    list.innerHTML = `<p class="empty">Nothing here yet. Add a document to start.</p>`;
    return;
  }

  const rows = docs.map((d) => {
    const p = progress[d.id];
    const pct = p && d.duration ? Math.min(100, (p.position / d.duration) * 100) : 0;
    const left = p && d.duration ? Math.max(0, d.duration - p.position) : d.duration;
    const bits = [d.sourceUrl ? new URL(d.sourceUrl).hostname.replace(/^www\./, "") : d.kind.toUpperCase()];
    const rendering = liveRendering(d);
    const stalled = stalledSince(d);
    let pill = "";
    if (rendering) {
      pill = `<span class="pill processing">${d.status === "ready" ? "Remaking audio" : "Making audio"}</span>`;
      bits.push(renderingLabel(rendering));
    } else if (pausedUntil && d.status === "processing") {
      pill = `<span class="pill processing">Paused</span>`;
    } else if (stalled) {
      const when = stalled.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
      pill = `<span class="pill failed" title="The run stopped; it is tried again by itself">Stalled</span>`;
      bits.push(`No progress since ${stalled.toDateString() === new Date().toDateString() ? when : `${dateLabel(stalled.toISOString())} ${when}`}`);
    } else if (d.status === "processing") pill = `<span class="pill processing">Making audio…</span>`;
    else if (d.status === "failed") pill = `<span class="pill failed" title="${esc(d.error)}">No audio</span>`;
    else if (p?.finishedAt) pill = `<span class="pill done">Finished</span>`;
    if (d.status === "ready" && d.duration) bits.push(p && pct > 1 && !p.finishedAt ? `${minutes(left)} left` : minutes(d.duration));
    bits.push(`Added ${dateLabel(d.addedAt)}`);
    return `<li class="doc">
      <a class="title" href="/d/${encodeURIComponent(d.id)}">${esc(d.title)}</a>
      <div class="meta">${pill}<span>${bits.map(esc).join(" · ")}</span></div>
      ${
        d.status === "ready"
          ? `<div class="bar"><span style="width:${pct}%"></span></div>`
          : rendering
            ? `<div class="bar"><span class="rendering" style="width:${rendering.fraction * 100}%"></span></div>`
            : ""
      }
      <div class="side">${
        ((stalled && !pausedUntil) || d.status === "failed") && d.originalKey && !inbox.some((i) => i.isRetry && i.fileName === `Retry: ${d.title}`)
          ? `<button class="quiet" data-retry="${esc(d.id)}">Retry</button>`
          : ""
      }<button class="quiet" data-delete="${esc(d.id)}" aria-label="Delete">Delete</button></div>
    </li>`;
  });
  const shareRows = (state.shares ?? []).map((sh) => {
    const doc = docs.find((d) => d.id === sh.docId);
    const when = sh.isExpired ? "Expired" : sh.expiresAt ? `Until ${dateLabel(sh.expiresAt)}` : "No expiry";
    return `<li class="doc"><a class="title" href="/d/${encodeURIComponent(sh.docId)}">${esc(doc?.title)}</a>
      <div class="meta"><span>${when} · created ${dateLabel(sh.createdAt)}</span></div>
      <div class="side"><button class="quiet" data-copy-share="${esc(sh.url)}">Copy</button><button class="quiet danger" data-revoke="${esc(sh.token)}">Revoke</button></div></li>`;
  });
  list.innerHTML = `<div class="section-label">Library</div><ul class="docs">${rows.join("")}</ul>${
    shareRows.length ? `<div class="section-label">Shared links</div><ul class="docs">${shareRows.join("")}</ul>` : ""
  }`;
}

function renderSubscriptions() {
  const postLink = (p) => `<a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.title)}</a>`;
  const rows = state.subscriptions.map((s) => {
    const lines = [];
    if (s.error) lines.push(`<span class="pill failed">Can't check</span><span>${esc(s.error)}</span>`);
    else if (!s.checkedAt) lines.push("<span>Checking it now</span>");
    else if (s.latest) lines.push(`<span>Latest: ${postLink(s.latest)}, ${dateLabel(s.latest.publishedAt)}</span>`);
    else lines.push("<span>No posts yet</span>");
    if (s.skipped) lines.push(`<span>Not read, paid post: ${postLink(s.skipped)}</span>`);
    return `<li class="doc"><span class="title">${esc(s.title)}</span>
      ${lines.map((l) => `<div class="meta">${l}</div>`).join("")}
      <div class="side"><button class="quiet" data-unsubscribe="${esc(s.id)}">Unfollow</button></div></li>`;
  });
  const { substack } = state;
  document.getElementById("substack-status").textContent = !substack
    ? "not connected"
    : substack.expiredAt
      ? `signed out ${dateLabel(substack.expiredAt)}, connect again`
      : `connected ${dateLabel(substack.connectedAt)}`;
  document.getElementById("substack-disconnect").hidden = !substack;
  document.getElementById("subscription-list").innerHTML = rows.length ? `<ul class="docs">${rows.join("")}</ul>` : "";
}

document.addEventListener("click", async (e) => {
  const unsubscribe = e.target.closest("[data-unsubscribe]");
  if (unsubscribe) {
    const subscription = state.subscriptions.find((s) => s.id === unsubscribe.dataset.unsubscribe);
    if (!confirm(`Unfollow ${subscription.title}? Posts already in your library stay.`)) return;
    await fetch(`/api/subscriptions/${subscription.id}`, { method: "DELETE" });
    return load();
  }
  const del = e.target.closest("[data-delete]");
  if (del) {
    const doc = state.docs.find((d) => d.id === del.dataset.delete);
    if (!confirm(`Delete "${doc.title}" and its audio?`)) return;
    await fetch(`/api/docs/${encodeURIComponent(doc.id)}`, { method: "DELETE" });
    return load();
  }
  const copyShare = e.target.closest("[data-copy-share]");
  if (copyShare) {
    await navigator.clipboard.writeText(copyShare.dataset.copyShare);
    copyShare.textContent = "Copied";
    return setTimeout(() => (copyShare.textContent = "Copy"), 1500);
  }
  const revoke = e.target.closest("[data-revoke]");
  if (revoke) {
    if (!confirm("Revoke this link? Anyone using it will lose access.")) return;
    await fetch(`/api/shares/${revoke.dataset.revoke}`, { method: "DELETE" });
    return load();
  }
  const retry = e.target.closest("[data-retry]");
  if (retry) {
    const res = await fetch(`/api/docs/${encodeURIComponent(retry.dataset.retry)}/retry`, { method: "POST" });
    if (!res.ok) alert(await res.text());
    return load();
  }
  const cancel = e.target.closest("[data-cancel]");
  if (cancel) {
    await fetch(`/api/inbox/${encodeURIComponent(cancel.dataset.cancel)}`, { method: "DELETE" });
    return load();
  }
});

async function uploadFiles(files) {
  if (!files.length) return;
  const form = new FormData();
  for (const f of files) form.append("file", f, f.name);
  inboxEl.insertAdjacentHTML("afterbegin", `<p class="empty" id="uploading">Uploading ${files.length} file${files.length > 1 ? "s" : ""}…</p>`);
  const res = await fetch("/api/upload", { method: "POST", body: form });
  if (!res.ok) alert(`Upload failed: ${await res.text()}`);
  load();
}

document.getElementById("file").addEventListener("change", (e) => {
  uploadFiles([...e.target.files]);
  e.target.value = "";
});

const drop = document.getElementById("drop");
for (const type of ["dragenter", "dragover"]) {
  document.addEventListener(type, (e) => {
    e.preventDefault();
    drop.classList.add("over");
  });
}
for (const type of ["dragleave", "drop"]) {
  document.addEventListener(type, (e) => {
    e.preventDefault();
    if (type === "dragleave" && e.relatedTarget) return;
    drop.classList.remove("over");
  });
}
document.addEventListener("drop", (e) => uploadFiles([...(e.dataTransfer?.files ?? [])]));

const dialog = document.getElementById("feed-dialog");
document.getElementById("listen").addEventListener("click", () => {
  const url = state.feedUrl;
  const bare = url.replace(/^https?:\/\//, "");
  document.getElementById("feed-url").value = url;
  document.getElementById("open-apple").href = `podcast://${bare}`;
  document.getElementById("open-overcast").href = `overcast://x-callback-url/add?url=${encodeURIComponent(url)}`;
  document.getElementById("open-pocketcasts").href = `pktc://subscribe/${bare}`;
  dialog.showModal();
});
document.getElementById("link-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = document.getElementById("link");
  const res = await fetch("/api/link", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: input.value }) });
  if (!res.ok) return alert(await res.text());
  input.value = "";
  load();
});

const subscriptionsDialog = document.getElementById("subscriptions-dialog");
document.getElementById("subscriptions").addEventListener("click", () => subscriptionsDialog.showModal());
document.getElementById("close-subscriptions").addEventListener("click", () => subscriptionsDialog.close());
document.getElementById("subscribe-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = document.getElementById("subscribe-url");
  const error = document.getElementById("subscribe-error");
  const res = await fetch("/api/subscriptions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: input.value }) });
  error.hidden = res.ok;
  if (!res.ok) return (error.textContent = await res.text());
  input.value = "";
  load();
});

document.getElementById("substack-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = document.getElementById("substack-session");
  const error = document.getElementById("substack-error");
  const res = await fetch("/api/substack", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session: input.value }) });
  error.hidden = res.ok;
  if (!res.ok) return (error.textContent = await res.text());
  input.value = "";
  load();
});
document.getElementById("substack-disconnect").addEventListener("click", async () => {
  if (!confirm("Disconnect your Substack account? Paid posts will be skipped.")) return;
  await fetch("/api/substack", { method: "DELETE" });
  load();
});

const bookmarkDialog = document.getElementById("bookmark-dialog");
document.getElementById("bookmark").addEventListener("click", () => {
  const code = `javascript:(()=>{const f=document.createElement('form');f.method='POST';f.action=${JSON.stringify(state.captureUrl).replace(/"/g, "'")};f.target='_blank';f.enctype='multipart/form-data';f.acceptCharset='utf-8';const a=(n,v)=>{const i=document.createElement('input');i.type='hidden';i.name=n;i.value=v;f.appendChild(i)};a('url',location.href);a('title',document.title);a('html','<!DOCTYPE html>'+document.documentElement.outerHTML);document.body.appendChild(f);f.submit();f.remove()})()`;
  document.getElementById("bookmarklet").href = code;
  document.getElementById("bookmarklet-code").value = code;
  bookmarkDialog.showModal();
});
document.getElementById("close-bookmark").addEventListener("click", () => bookmarkDialog.close());
document.getElementById("copy-bookmarklet").addEventListener("click", async (e) => {
  await navigator.clipboard.writeText(document.getElementById("bookmarklet-code").value);
  e.target.textContent = "Copied";
  setTimeout(() => (e.target.textContent = "Copy code"), 1500);
});

document.getElementById("close-feed").addEventListener("click", () => dialog.close());
document.getElementById("copy-feed").addEventListener("click", async (e) => {
  await navigator.clipboard.writeText(state.feedUrl);
  e.target.textContent = "Copied";
  setTimeout(() => (e.target.textContent = "Copy link"), 1500);
});

load();
