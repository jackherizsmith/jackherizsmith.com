import { DurableObject, waitUntil } from "cloudflare:workers";
import { XMLParser } from "fast-xml-parser";

interface Env {
  ASSETS: Fetcher;
  BUCKET: R2Bucket;
  SITE_PASSWORD: string;
  FEED_TOKEN: string;
  PIPELINE_TOKEN: string;
  SITE_URL: string;
  RENDERER: DurableObjectNamespace<Renderer>;
}

type Chapter = { title: string; start: number };

type Doc = {
  id: string;
  title: string;
  fileName: string;
  kind: string;
  addedAt: string;
  status: "processing" | "ready" | "failed";
  error?: string | null;
  originalKey: string;
  sourceUrl?: string | null;
  audioKey?: string;
  audioBytes?: number;
  duration?: number;
  chapters?: Chapter[];
  words?: number;
  voice?: string;
  renderedAt?: string;
  interruptions?: number;
  rendering?: { fraction: number; etaAt: string | null; updatedAt: string };
};

type Share = { docId: string; createdAt: string; expiresAt: string | null };
type Shares = Record<string, Share>;

type Post = { title: string; url: string; publishedAt: string };
type Subscription = {
  id: string;
  feedUrl: string;
  title: string;
  addedAt: string;
  checkedAt?: string;
  error?: string | null;
  latest?: Post | null;
  skipped?: Post | null;
  seen?: string[];
};
type FeedPost = Post & { guid: string; isPreview: boolean };
type StoredSession = { iv: string; data: string; connectedAt: string; expiredAt?: string | null };
type SubstackPost = { id: number; title: string; audience: string; wordcount?: number; body_html: string | null; canonical_url: string; publishedBylines?: { name: string }[] };

type Run = { startedAt: number; endedAt?: number };

type Progress = Record<string, { position: number; duration: number; updatedAt: string; finishedAt?: string | null }>;

const LIBRARY_KEY = "library.json";
const PROGRESS_KEY = "progress.json";
const SHARES_KEY = "shares.json";
const SUBSCRIPTIONS_KEY = "subscriptions.json";
const SUBSTACK_KEY = "substack.json";
const USER_AGENT = "ReadingPipeline/1.0 (personal read-aloud of saved articles)";
const FEED_CHECK_MS = 15 * 60_000;
const CONTAINER_IDLE_MS = 20 * 60_000;
const MAX_INTERRUPTIONS = 3;
const RENDER_LIMIT_MS = 75 * 60_000;
const RENDER_WINDOW_MS = 31 * 24 * 60 * 60_000;
const MIN_RUN_MS = 5 * 60_000;
const SHARE_HEADERS = { "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" };
const COOKIE = "reading_session";
const YEAR = 60 * 60 * 24 * 365;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (e) {
      if (e instanceof HttpError) return new Response(e.message, { status: e.status });
      console.error(e);
      return new Response("Something went wrong", { status: 500 });
    }
  },
  async scheduled(_controller, env): Promise<void> {
    await checkSubscriptions(env).catch((e) => console.error("subscriptions", e));
    const renderer = env.RENDERER.getByName("renderer");
    if (await renderer.keepAlive()) return;
    const { pausedUntil, wasStoppedByLimit } = await renderer.allowance();
    if (pausedUntil) return;
    await requeueInterrupted(env, !wasStoppedByLimit);
    const waiting = await env.BUCKET.list({ prefix: "inbox/", limit: 1 });
    if (waiting.objects.length) await renderer.ensureRunning();
  },
} satisfies ExportedHandler<Env>;

export class Renderer extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const current = this.runs().at(-1);
    if (ctx.container?.running && current) this.watch(ctx.container, current.startedAt);
  }

  async ensureRunning(): Promise<void> {
    const container = this.ctx.container;
    if (!container) throw new Error("No container is configured");
    if (!container.running) {
      this.endRuns();
      const left = this.timeLeft();
      if (left < MIN_RUN_MS) return;
      const startedAt = Date.now();
      this.ctx.storage.kv.put("runs", [...this.runs(), { startedAt }]);
      this.ctx.storage.kv.delete("wasStoppedByLimit");
      await this.ctx.storage.setAlarm(startedAt + left);
      container.start({
        enableInternet: true,
        env: { READING_API: this.env.SITE_URL, READING_PIPELINE_TOKEN: this.env.PIPELINE_TOKEN },
      });
      this.watch(container, startedAt);
    }
    await container.setInactivityTimeout(CONTAINER_IDLE_MS);
  }

  async alarm(): Promise<void> {
    const container = this.ctx.container;
    if (!container?.running) return;
    const left = this.timeLeft();
    if (left > 0) return this.ctx.storage.setAlarm(Date.now() + left);
    this.ctx.storage.kv.put("wasStoppedByLimit", true);
    await container.destroy();
  }

  async allowance(): Promise<{ pausedUntil: string | null; wasStoppedByLimit: boolean }> {
    if (!this.ctx.container?.running) this.endRuns();
    const wasStoppedByLimit = this.ctx.storage.kv.get<boolean>("wasStoppedByLimit") ?? false;
    let needed = MIN_RUN_MS - this.timeLeft();
    if (this.ctx.container?.running || needed <= 0) return { pausedUntil: null, wasStoppedByLimit };
    const windowStart = Date.now() - RENDER_WINDOW_MS;
    for (const { startedAt, endedAt = Date.now() } of this.runs()) {
      const from = Math.max(startedAt, windowStart);
      if (endedAt - from >= needed) return { pausedUntil: new Date(from + needed + RENDER_WINDOW_MS).toISOString(), wasStoppedByLimit };
      needed -= endedAt - from;
    }
    throw new Error("The render limit is shorter than one run");
  }

  private runs(): Run[] {
    const windowStart = Date.now() - RENDER_WINDOW_MS;
    return (this.ctx.storage.kv.get<Run[]>("runs") ?? []).filter((r) => !r.endedAt || r.endedAt > windowStart);
  }

  private endRuns(startedAt?: number) {
    const runs = this.runs();
    const isEnding = (r: Run) => !r.endedAt && (startedAt === undefined || r.startedAt === startedAt);
    if (runs.some(isEnding)) this.ctx.storage.kv.put("runs", runs.map((r) => (isEnding(r) ? { ...r, endedAt: Date.now() } : r)));
  }

  private timeLeft(): number {
    const now = Date.now();
    const used = this.runs().reduce((total, r) => total + (r.endedAt ?? now) - Math.max(r.startedAt, now - RENDER_WINDOW_MS), 0);
    return RENDER_LIMIT_MS - used;
  }

  private watch(container: Container, startedAt: number) {
    const stopped = container.monitor().catch((e) => console.error("renderer stopped", e));
    this.ctx.waitUntil(stopped.then(() => this.endRuns(startedAt)));
  }

  async keepAlive(): Promise<boolean> {
    const container = this.ctx.container;
    if (!container?.running) return false;
    await container.setInactivityTimeout(CONTAINER_IDLE_MS);
    return true;
  }
}

function startRendering(env: Env) {
  waitUntil(env.RENDERER.getByName("renderer").ensureRunning().catch((e) => console.error("couldn't start the renderer", e)));
}

async function enqueue(env: Env, body: ReadableStream | string | null, contentType: string, metadata: Record<string, string>) {
  await env.BUCKET.put(`inbox/${crypto.randomUUID()}`, body ?? "", { httpMetadata: { contentType }, customMetadata: metadata });
}

async function requeueInterrupted(env: Env, shouldCount: boolean) {
  const interrupted = (await loadDocs(env)).filter((d) => d.status === "processing");
  if (!interrupted.length) return;
  const inbox = await env.BUCKET.list({ prefix: "inbox/", include: ["customMetadata"] });
  const queued = new Set(inbox.objects.map((o) => o.customMetadata?.retry));
  for (const doc of interrupted.filter((d) => !queued.has(d.id))) {
    const interruptions = (doc.interruptions ?? 0) + (shouldCount ? 1 : 0);
    const hasGivenUp = interruptions > MAX_INTERRUPTIONS;
    if (!hasGivenUp) await enqueue(env, "", "text/plain", { fileName: `Retry: ${doc.title}`, retry: doc.id });
    await updateDoc(env, doc.id, hasGivenUp ? { status: "failed", error: "The audio kept being interrupted" } : { interruptions });
  }
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (path.startsWith("/api/pipeline/")) {
    requireBearer(request, env.PIPELINE_TOKEN);
    return pipeline(request, env, path.slice("/api/pipeline/".length), url);
  }

  const feed = path.match(/^\/feed\/([^/]+?)(?:\.xml|\/audio\/([^/]+)\.mp3|\/chapters\/([^/]+)\.json)$/);
  if (feed) {
    if (!safeEqual(feed[1], env.FEED_TOKEN)) return new Response("Not found", { status: 404 });
    if (feed[2]) return serveAudio(request, env, feed[2]);
    if (feed[3]) return chaptersJson(env, feed[3]);
    return rss(env, url.origin);
  }

  if (path === "/cover.png" || path === "/favicon.svg" || path === "/manifest.webmanifest" || path.startsWith("/vendor/") || /^\/[\w-]+\.(js|css)$/.test(path)) {
    return env.ASSETS.fetch(request);
  }

  const shared = path.match(/^\/s\/([A-Za-z0-9]+)(?:\/(data|audio|original))?$/);
  if (shared) return serveShare(request, env, url, shared[1], shared[2]);

  if (path === "/capture" && method === "POST") return capture(request, env, url);

  if (path === "/login") {
    if (method === "POST") return login(request, env);
    return env.ASSETS.fetch(new Request(new URL("/login", url), request));
  }

  if (!(await isSignedIn(request, env))) {
    if (path.startsWith("/api/") || path.startsWith("/files/")) return new Response("Sign in first", { status: 401 });
    return Response.redirect(`${url.origin}/login?next=${encodeURIComponent(path)}`, 302);
  }

  if (path === "/logout") {
    return new Response(null, { status: 302, headers: { Location: "/login", "Set-Cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` } });
  }
  if (path === "/" || path === "/index.html") return env.ASSETS.fetch(new Request(new URL("/", url), request));
  if (/^\/d\/[^/]+$/.test(path)) return env.ASSETS.fetch(new Request(new URL("/reader", url), request));

  if (path === "/api/library" && method === "GET") return libraryResponse(env, url.origin);

  const progress = path.match(/^\/api\/progress\/([^/]+)$/);
  if (progress && method === "PUT") return saveProgress(request, env, progress[1]);

  if (path === "/api/upload" && method === "POST") return upload(request, env);
  if (path === "/api/link" && method === "POST") return addLink(request, env);
  if (path === "/api/subscriptions" && method === "POST") return subscribe(request, env);
  const subscriptionMatch = path.match(/^\/api\/subscriptions\/([\w-]+)$/);
  if (subscriptionMatch && method === "DELETE") {
    await updateJson<Subscription[]>(env, SUBSCRIPTIONS_KEY, [], (all) => all.filter((s) => s.id !== subscriptionMatch[1]));
    return Response.json({ ok: true });
  }
  if (path === "/api/substack" && method === "PUT") return connectSubstack(request, env);
  if (path === "/api/substack" && method === "DELETE") {
    await env.BUCKET.delete(SUBSTACK_KEY);
    return Response.json({ ok: true });
  }
  if (path === "/api/shares" && method === "POST") return createShare(request, env, url.origin);
  const shareMatch = path.match(/^\/api\/shares\/([A-Za-z0-9]+)$/);
  if (shareMatch && method === "DELETE") {
    await updateJson<Shares>(env, SHARES_KEY, {}, (all) => {
      const { [shareMatch[1]]: _revoked, ...rest } = all;
      return rest;
    });
    return Response.json({ ok: true });
  }

  const retryMatch = path.match(/^\/api\/docs\/([^/]+)\/retry$/);
  if (retryMatch && method === "POST") {
    const doc = await findDoc(env, retryMatch[1]);
    if (!doc.originalKey) throw new HttpError(400, "Nothing was saved to retry; add it again");
    await updateDoc(env, doc.id, { interruptions: 0 });
    await enqueue(env, "", "text/plain", { fileName: `Retry: ${doc.title}`, retry: doc.id });
    startRendering(env);
    return Response.json({ ok: true });
  }

  const docMatch = path.match(/^\/api\/docs\/([^/]+)$/);
  if (docMatch && method === "DELETE") return deleteDoc(env, docMatch[1]);
  if (docMatch && method === "PATCH") return renameDoc(request, env, docMatch[1]);

  const inboxMatch = path.match(/^\/api\/inbox\/(.+)$/);
  if (inboxMatch && method === "DELETE") {
    await env.BUCKET.delete(`inbox/${decodeURIComponent(inboxMatch[1])}`);
    return Response.json({ ok: true });
  }

  const file = path.match(/^\/files\/([^/]+)\/(original|audio)$/);
  if (file) {
    if (file[2] === "audio") return serveAudio(request, env, file[1], url.searchParams.has("download"));
    const doc = await findDoc(env, file[1]);
    return serveObject(request, env, doc.originalKey, url.searchParams.has("download") ? doc.fileName : undefined);
  }

  return new Response("Not found", { status: 404 });
}

// ---------- auth ----------

function safeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function requireBearer(request: Request, expected: string) {
  const header = request.headers.get("Authorization") ?? "";
  if (!safeEqual(header.replace(/^Bearer /, ""), expected)) throw new HttpError(401, "Bad token");
}

async function derive(env: Env, purpose: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.SITE_PASSWORD), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(purpose));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const sessionValue = (env: Env) => derive(env, "reading-session-v1");
const captureToken = (env: Env) => derive(env, "reading-capture-v1");

async function isSignedIn(request: Request, env: Env): Promise<boolean> {
  const cookie = request.headers.get("Cookie") ?? "";
  const value = cookie.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`))?.[1];
  return !!value && safeEqual(value, await sessionValue(env));
}

async function login(request: Request, env: Env): Promise<Response> {
  const form = await request.formData();
  const password = String(form.get("password") ?? "");
  const next = String(form.get("next") ?? "/");
  const target = next.startsWith("/") && !next.startsWith("//") ? next : "/";
  if (!safeEqual(password, env.SITE_PASSWORD)) {
    return new Response(null, { status: 303, headers: { Location: `/login?error=1&next=${encodeURIComponent(target)}` } });
  }
  return new Response(null, {
    status: 303,
    headers: { Location: target, "Set-Cookie": `${COOKIE}=${await sessionValue(env)}; Path=/; Max-Age=${YEAR}; HttpOnly; Secure; SameSite=Lax` },
  });
}

// ---------- library storage ----------

async function readJson<T>(env: Env, key: string, fallback: T): Promise<{ value: T; etag: string | null }> {
  const obj = await env.BUCKET.get(key);
  if (!obj) return { value: fallback, etag: null };
  return { value: (await obj.json()) as T, etag: obj.etag };
}

async function updateJson<T>(env: Env, key: string, fallback: T, change: (value: T) => T): Promise<T> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { value, etag } = await readJson(env, key, fallback);
    const next = change(value);
    const options: R2PutOptions = { httpMetadata: { contentType: "application/json" } };
    if (etag) options.onlyIf = { etagMatches: etag };
    const written = await env.BUCKET.put(key, JSON.stringify(next), options);
    if (written) return next;
  }
  throw new HttpError(409, "Library is busy, try again");
}

async function loadDocs(env: Env): Promise<Doc[]> {
  return (await readJson<{ docs: Doc[] }>(env, LIBRARY_KEY, { docs: [] })).value.docs;
}

async function updateDoc(env: Env, id: string, changes: Partial<Doc>) {
  await updateJson<{ docs: Doc[] }>(env, LIBRARY_KEY, { docs: [] }, (lib) => ({ docs: lib.docs.map((d) => (d.id === id ? { ...d, ...changes } : d)) }));
}

async function findDoc(env: Env, id: string): Promise<Doc> {
  const doc = (await loadDocs(env)).find((d) => d.id === id);
  if (!doc) throw new HttpError(404, "No such document");
  return doc;
}

async function libraryResponse(env: Env, origin: string): Promise<Response> {
  const [docs, progress, inbox, capture, shares, subscriptions, substack, pausedUntil] = await Promise.all([
    loadDocs(env),
    readJson<Progress>(env, PROGRESS_KEY, {}).then((r) => r.value),
    env.BUCKET.list({ prefix: "inbox/", include: ["customMetadata"] }),
    captureToken(env),
    readJson<Shares>(env, SHARES_KEY, {}).then((r) => r.value),
    loadSubscriptions(env),
    readJson<StoredSession | null>(env, SUBSTACK_KEY, null).then((r) => r.value),
    env.RENDERER.getByName("renderer")
      .allowance()
      .then((a) => a.pausedUntil)
      .catch((e) => (console.error("allowance", e), null)),
  ]);
  return Response.json(
    {
      pausedUntil,
      docs: [...docs].sort((a, b) => b.addedAt.localeCompare(a.addedAt)),
      progress,
      inbox: inbox.objects.map((o) => ({
        key: o.key.slice("inbox/".length),
        fileName: o.customMetadata?.fileName ?? o.key,
        uploadedAt: o.uploaded,
        isRetry: !!o.customMetadata?.retry,
      })),
      subscriptions: subscriptions.map(({ seen: _seen, ...s }) => s).sort((a, b) => a.title.localeCompare(b.title)),
      substack: substack && { connectedAt: substack.connectedAt, expiredAt: substack.expiredAt ?? null },
      feedUrl: `${origin}/feed/${env.FEED_TOKEN}.xml`,
      captureUrl: `${origin}/capture?t=${capture}`,
      shares: Object.entries(shares)
        .filter(([, s]) => docs.some((d) => d.id === s.docId))
        .map(([token, s]) => ({ token, ...s, url: `${origin}/s/${token}`, isExpired: isExpired(s) })),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

async function saveProgress(request: Request, env: Env, id: string): Promise<Response> {
  const body = (await request.json()) as { position: number; duration: number; finished?: boolean };
  const position = Math.max(0, Number(body.position) || 0);
  const duration = Math.max(0, Number(body.duration) || 0);
  await updateJson<Progress>(env, PROGRESS_KEY, {}, (all) => {
    const previous = all[id];
    const finishedAt = body.finished ? previous?.finishedAt ?? new Date().toISOString() : previous?.finishedAt ?? null;
    return { ...all, [id]: { position, duration, updatedAt: new Date().toISOString(), finishedAt } };
  });
  return Response.json({ ok: true });
}

async function upload(request: Request, env: Env): Promise<Response> {
  const form = await request.formData();
  const files = form.getAll("file").filter((f): f is File => f instanceof File);
  if (!files.length) throw new HttpError(400, "No file");
  for (const file of files) {
    const fileName = file.name.replace(/[/\\]/g, "-");
    await enqueue(env, file.stream(), file.type || "application/octet-stream", { fileName });
  }
  startRendering(env);
  return Response.json({ ok: true, count: files.length });
}

async function addLink(request: Request, env: Env): Promise<Response> {
  const { url } = (await request.json()) as { url?: string };
  let parsed: URL;
  try {
    parsed = new URL(String(url ?? "").trim());
  } catch {
    throw new HttpError(400, "That doesn't look like a link");
  }
  if (!/^https?:$/.test(parsed.protocol)) throw new HttpError(400, "Only http and https links");
  const restricted = await fetchRestrictedPost(env, parsed.href).catch(() => null);
  if (restricted?.html) await enqueueCaptured(env, restricted.html, restricted.title, parsed.href);
  else await enqueue(env, parsed.href, "text/plain", { fileName: parsed.href, url: parsed.href });
  startRendering(env);
  return Response.json({ ok: true });
}

const PAGE_STYLE = `<link rel="stylesheet" href="/app.css"><meta name="viewport" content="width=device-width, initial-scale=1">`;

async function capture(request: Request, env: Env, url: URL): Promise<Response> {
  if (!safeEqual(url.searchParams.get("t") ?? "", await captureToken(env))) return new Response("Not found", { status: 404 });
  const form = await request.formData();
  const pageUrl = String(form.get("url") ?? "");
  const title = String(form.get("title") ?? "").slice(0, 200) || pageUrl;
  const html = String(form.get("html") ?? "");
  if (!/^https?:\/\//.test(pageUrl) || !html) throw new HttpError(400, "Nothing to save");
  await enqueueCaptured(env, html, title, pageUrl);
  startRendering(env);
  const body = `<!DOCTYPE html><html lang="en-GB"><head><meta charset="utf-8"><title>Saved</title>${PAGE_STYLE}</head>
<body><main class="login"><div style="max-width:420px"><h1>Saved</h1>
<p style="font-family:var(--serif);font-size:19px">${xml(title)}</p>
<p style="color:var(--muted)">It will be read aloud within a few minutes. You can close this tab.</p>
<p><a class="button" href="/">Open the library</a></p></div></main></body></html>`;
  return new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

async function deleteDoc(env: Env, id: string): Promise<Response> {
  const doc = await findDoc(env, id);
  await updateJson<{ docs: Doc[] }>(env, LIBRARY_KEY, { docs: [] }, (lib) => ({ docs: lib.docs.filter((d) => d.id !== id) }));
  const listed = await env.BUCKET.list({ prefix: `docs/${doc.id}/` });
  if (listed.objects.length) await env.BUCKET.delete(listed.objects.map((o) => o.key));
  await updateJson<Progress>(env, PROGRESS_KEY, {}, (all) => {
    const { [id]: _removed, ...rest } = all;
    return rest;
  });
  await updateJson<Shares>(env, SHARES_KEY, {}, (all) => Object.fromEntries(Object.entries(all).filter(([, s]) => s.docId !== id)));
  return Response.json({ ok: true });
}

async function renameDoc(request: Request, env: Env, id: string): Promise<Response> {
  const { title } = (await request.json()) as { title?: string };
  const clean = String(title ?? "").trim().slice(0, 200);
  if (!clean) throw new HttpError(400, "Title required");
  await updateJson<{ docs: Doc[] }>(env, LIBRARY_KEY, { docs: [] }, (lib) => ({
    docs: lib.docs.map((d) => (d.id === id ? { ...d, title: clean } : d)),
  }));
  return Response.json({ ok: true });
}

// ---------- subscriptions ----------

async function loadSubscriptions(env: Env): Promise<Subscription[]> {
  return (await readJson<Subscription[]>(env, SUBSCRIPTIONS_KEY, [])).value;
}

function feedUrlFor(input: string): string {
  const text = input.trim();
  const handle = text.match(/^@([\w-]+)$/);
  if (handle) return `https://substack.com/@${handle[1]}`;
  if (/^[\w-]+$/.test(text)) return `https://${text.toLowerCase()}.substack.com/feed`;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new HttpError(400, "That doesn't look like a Substack link or name");
  }
  const publication = url.hostname === "open.substack.com" && url.pathname.match(/^\/pub\/([\w-]+)/);
  if (publication) return `https://${publication[1]}.substack.com/feed`;
  if (/^(www\.)?substack\.com$/.test(url.hostname)) {
    const profile = url.pathname.match(/^\/@([\w-]+)/);
    if (!profile) throw new HttpError(400, "Paste the newsletter's own link, or its @handle");
    return `https://substack.com/@${profile[1]}`;
  }
  return `https://${url.host}/feed`;
}

async function subscribe(request: Request, env: Env): Promise<Response> {
  const { url } = (await request.json()) as { url?: string };
  const feedUrl = feedUrlFor(String(url ?? ""));
  const subscription: Subscription = {
    id: crypto.randomUUID(),
    feedUrl,
    title: feedUrl.replace(/^https:\/\/(www\.)?|\/feed$/g, ""),
    addedAt: new Date().toISOString(),
  };
  await updateJson<Subscription[]>(env, SUBSCRIPTIONS_KEY, [], (all) => (all.some((s) => s.feedUrl === feedUrl) ? all : [...all, subscription]));
  waitUntil(checkSubscriptions(env, subscription.id).catch((e) => console.error("subscriptions", e)));
  return Response.json({ ok: true });
}

const feedParser = new XMLParser({ ignoreAttributes: true, parseTagValue: false, htmlEntities: true, isArray: (name) => name === "item" });

async function resolveFeedUrl(feedUrl: string): Promise<string> {
  const handle = feedUrl.match(/^https:\/\/substack\.com\/@([\w-]+)$/)?.[1];
  if (!handle) return feedUrl;
  const response = await fetch(`https://substack.com/api/v1/user/${handle}/public_profile`, { headers: { "User-Agent": USER_AGENT } });
  if (response.status === 404) throw new Error("there's no Substack profile with that handle");
  if (!response.ok) throw new Error(`Substack answered ${response.status}`);
  const { primaryPublication } = (await response.json()) as { primaryPublication?: { subdomain: string; custom_domain?: string | null } | null };
  if (!primaryPublication) throw new Error("that profile has no newsletter of its own; paste the newsletter's link instead");
  return `https://${primaryPublication.custom_domain || `${primaryPublication.subdomain}.substack.com`}/feed`;
}

async function readFeed(address: string): Promise<{ feedUrl: string; title: string; posts: FeedPost[] }> {
  const response = await fetch(await resolveFeedUrl(address), { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(30_000) }).catch(() => {
    throw new Error("couldn't reach this site");
  });
  if (response.status === 404) throw new Error("there's no newsletter at this address");
  if (!response.ok) throw new Error(`this site answered ${response.status}`);
  let channel: { title?: string; item?: Record<string, string>[] } | undefined;
  try {
    channel = feedParser.parse(await response.text())?.rss?.channel;
  } catch {
    channel = undefined;
  }
  if (!channel) throw new Error("this site has no feed to follow");
  const posts = (channel.item ?? [])
    .filter((item) => /^https?:\/\/\S+$/.test(item.link ?? "") && !Number.isNaN(Date.parse(item.pubDate ?? "")))
    .map((item) => ({
      title: String(item.title || item.link).trim(),
      url: item.link,
      publishedAt: new Date(item.pubDate).toISOString(),
      guid: String(item.guid || item.link),
      isPreview: />\s*Read more\s*<\/a>\s*<\/p>\s*$/.test(item["content:encoded"] ?? ""),
    }))
    .sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));
  return { feedUrl: response.url, title: String(channel.title ?? "").trim(), posts };
}

async function checkSubscriptions(env: Env, onlyId?: string) {
  const due = (await loadSubscriptions(env)).filter((s) => (onlyId ? s.id === onlyId : !s.checkedAt || Date.now() - Date.parse(s.checkedAt) >= FEED_CHECK_MS));
  for (const subscription of due) {
    try {
      await checkSubscription(env, subscription);
    } catch (e) {
      await updateSubscription(env, subscription.id, { error: e instanceof Error ? e.message : String(e) });
    }
  }
}

async function updateSubscription(env: Env, id: string, changes: Partial<Subscription>) {
  await updateJson<Subscription[]>(env, SUBSCRIPTIONS_KEY, [], (all) =>
    all.map((s) => (s.id === id ? { ...s, ...changes, checkedAt: new Date().toISOString() } : s)),
  );
}

async function checkSubscription(env: Env, subscription: Subscription) {
  const { feedUrl, title, posts } = await readFeed(subscription.feedUrl);
  const current = await loadSubscriptions(env);
  if (!current.some((s) => s.id === subscription.id)) return;
  if (current.some((s) => s.id !== subscription.id && s.feedUrl === feedUrl)) {
    await updateJson<Subscription[]>(env, SUBSCRIPTIONS_KEY, [], (all) => all.filter((s) => s.id !== subscription.id));
    return;
  }

  const toPost = ({ title, url, publishedAt }: FeedPost): Post => ({ title, url, publishedAt });
  const latest = posts.at(-1);
  const base = { feedUrl, title: title || subscription.title, error: null, latest: latest ? toPost(latest) : null };
  let seen = subscription.seen ?? [];
  let skipped = subscription.skipped ?? null;
  for (const post of posts.filter((p) => p.publishedAt > subscription.addedAt && !seen.includes(p.guid))) {
    if (post.isPreview) {
      const restricted = await fetchRestrictedPost(env, post.url);
      if (restricted?.html) await enqueueCaptured(env, restricted.html, post.title, post.url);
      else skipped = toPost(post);
    } else {
      await enqueue(env, post.url, "text/plain", { fileName: post.title.slice(0, 200), url: post.url });
    }
    seen = [...seen, post.guid].slice(-200);
    await updateSubscription(env, subscription.id, { ...base, seen, skipped });
  }
  await updateSubscription(env, subscription.id, { ...base, seen, skipped });
}

// ---------- signed-in Substack ----------

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function sessionKey(env: Env): Promise<CryptoKey> {
  const secret = (await derive(env, "reading-substack-v1")).match(/../g) ?? [];
  return crypto.subtle.importKey("raw", Uint8Array.from(secret, (h) => parseInt(h, 16)), "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function readSubstackSession(env: Env): Promise<string | null> {
  const stored = (await readJson<StoredSession | null>(env, SUBSTACK_KEY, null)).value;
  if (!stored || stored.expiredAt) return null;
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(stored.iv) }, await sessionKey(env), fromBase64(stored.data));
    return new TextDecoder().decode(plain);
  } catch {
    await markSessionExpired(env);
    return null;
  }
}

async function markSessionExpired(env: Env) {
  await updateJson<StoredSession | null>(env, SUBSTACK_KEY, null, (s) => s && { ...s, expiredAt: new Date().toISOString() });
}

function substackApi(path: string, session: string): Promise<Response> {
  return fetch(`https://substack.com/api/v1/${path}`, { headers: { "User-Agent": USER_AGENT, Cookie: `substack.sid=${session}` }, redirect: "manual" });
}

async function connectSubstack(request: Request, env: Env): Promise<Response> {
  const { session: pasted } = (await request.json()) as { session?: string };
  const session = String(pasted ?? "").trim().replace(/^substack\.sid=/, "").replace(/;$/, "");
  if (!/^[\w%.~+/=:-]{20,2000}$/.test(session)) throw new HttpError(400, "That doesn't look like a substack.sid cookie");
  const response = await substackApi("subscriptions", session);
  if (response.status === 401) throw new HttpError(400, "Substack didn't accept that cookie. Sign in to substack.com again and copy a fresh one");
  if (!response.ok) throw new HttpError(502, `Substack answered ${response.status}; try again later`);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await sessionKey(env), new TextEncoder().encode(session));
  const stored: StoredSession = { iv: toBase64(iv), data: toBase64(new Uint8Array(data)), connectedAt: new Date().toISOString() };
  await env.BUCKET.put(SUBSTACK_KEY, JSON.stringify(stored), { httpMetadata: { contentType: "application/json" } });
  return Response.json({ ok: true });
}

function isCompletePost(post: SubstackPost): boolean {
  const words = (post.body_html ?? "").replace(/<[^>]+>/g, " ").split(/\s+/).filter(Boolean).length;
  return words > 0 && words >= (post.wordcount ?? 0) * 0.8;
}

/** Null when anyone can read the post. `html` is null when the connected account can't read all of it. */
async function fetchRestrictedPost(env: Env, postUrl: string): Promise<{ title: string; html: string | null } | null> {
  const { origin, pathname } = new URL(postUrl);
  const slug = pathname.match(/^\/p\/([\w-]+)\/?$/)?.[1];
  const session = slug && (await readSubstackSession(env));
  if (!session) return null;
  const response = await fetch(`${origin}/api/v1/posts/${slug}`, { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(20_000) });
  if (!response.ok || !response.headers.get("Content-Type")?.includes("json")) return null;
  const summary = (await response.json()) as SubstackPost;
  if (!summary.audience || summary.audience === "everyone") return null;

  const full = await substackApi(`posts/by-id/${Number(summary.id)}`, session);
  const post = full.ok ? ((await full.json()) as { post: SubstackPost; publication?: { name?: string } }) : null;
  if (!post || !isCompletePost(post.post)) {
    if ((await substackApi("subscriptions", session)).status === 401) await markSessionExpired(env);
    return { title: summary.title, html: null };
  }
  const author = post.post.publishedBylines?.map((b) => b.name).join(", ") ?? "";
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${xml(post.post.title)}</title>
<meta property="og:title" content="${xml(post.post.title)}"><meta name="author" content="${xml(author)}"><meta property="og:site_name" content="${xml(post.publication?.name ?? "")}">
<style>body{max-width:680px;margin:40px auto;padding:0 20px;font:19px/1.6 Georgia,serif}img{max-width:100%;height:auto}</style></head>
<body><article><h1>${xml(post.post.title)}</h1>${post.post.body_html}</article></body></html>`;
  return { title: post.post.title, html };
}

async function enqueueCaptured(env: Env, html: string, title: string, url: string) {
  await enqueue(env, html, "text/html; charset=utf-8", { fileName: title.slice(0, 200), url, captured: "1" });
}

// ---------- share links ----------

function isExpired(share: Share): boolean {
  return !!share.expiresAt && new Date(share.expiresAt).getTime() < Date.now();
}

function randomToken(length = 24): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
}

async function createShare(request: Request, env: Env, origin: string): Promise<Response> {
  const { docId, days } = (await request.json()) as { docId?: string; days?: number | null };
  const doc = await findDoc(env, String(docId ?? ""));
  const token = randomToken();
  const share: Share = {
    docId: doc.id,
    createdAt: new Date().toISOString(),
    expiresAt: days ? new Date(Date.now() + Number(days) * 86_400_000).toISOString() : null,
  };
  await updateJson<Shares>(env, SHARES_KEY, {}, (all) => ({ ...all, [token]: share }));
  return Response.json({ token, ...share, url: `${origin}/s/${token}` });
}

async function serveShare(request: Request, env: Env, url: URL, token: string, part?: string): Promise<Response> {
  const share = (await readJson<Shares>(env, SHARES_KEY, {})).value[token];
  const doc = share && (await loadDocs(env)).find((d) => d.id === share.docId);
  if (!share || !doc) return new Response("This link doesn't exist or has been revoked.", { status: 404, headers: SHARE_HEADERS });
  if (isExpired(share)) return new Response("This link has expired.", { status: 410, headers: SHARE_HEADERS });

  let response: Response;
  if (!part) {
    response = await env.ASSETS.fetch(new Request(new URL("/reader", url), request));
  } else if (part === "data") {
    const { id, title, kind, status, duration, chapters, sourceUrl, fileName, originalKey, audioKey } = doc;
    response = Response.json(
      { id, title, kind, status: audioKey ? "ready" : status, duration, chapters, sourceUrl, fileName, originalKey: originalKey ? "shared" : "", expiresAt: share.expiresAt },
      { headers: { "Cache-Control": "no-store" } },
    );
  } else if (part === "audio") {
    response = await serveAudio(request, env, doc.id, url.searchParams.has("download"));
  } else {
    if (!doc.originalKey) return new Response("Not found", { status: 404, headers: SHARE_HEADERS });
    response = await serveObject(request, env, doc.originalKey, url.searchParams.has("download") ? doc.fileName : undefined);
  }
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SHARE_HEADERS)) headers.set(k, v);
  return new Response(response.body, { status: response.status, headers });
}

// ---------- serving files ----------

function parseRange(header: string | null, size: number): { offset: number; length: number } | null {
  const m = header?.match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start: number;
  let end: number;
  if (m[1] === "") {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start > end || start >= size) return null;
  return { offset: start, length: end - start + 1 };
}

async function serveObject(request: Request, env: Env, key: string, downloadName?: string): Promise<Response> {
  const head = await env.BUCKET.head(key);
  if (!head) return new Response("Not found", { status: 404 });
  const headers = new Headers({
    "Accept-Ranges": "bytes",
    "Content-Type": head.httpMetadata?.contentType ?? "application/octet-stream",
    ETag: head.httpEtag,
    "Cache-Control": "private, max-age=86400",
  });
  if (headers.get("Content-Type")?.startsWith("text/html")) {
    headers.set("Content-Security-Policy", "sandbox allow-popups allow-popups-to-escape-sandbox; script-src 'none'");
  }
  if (downloadName) headers.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`);
  if (request.method === "HEAD") {
    headers.set("Content-Length", String(head.size));
    return new Response(null, { headers });
  }
  const range = parseRange(request.headers.get("Range"), head.size);
  if (range) {
    const obj = await env.BUCKET.get(key, { range });
    if (!obj) return new Response("Not found", { status: 404 });
    headers.set("Content-Range", `bytes ${range.offset}-${range.offset + range.length - 1}/${head.size}`);
    headers.set("Content-Length", String(range.length));
    return new Response(obj.body, { status: 206, headers });
  }
  const obj = await env.BUCKET.get(key);
  if (!obj) return new Response("Not found", { status: 404 });
  headers.set("Content-Length", String(head.size));
  return new Response(obj.body, { headers });
}

async function serveAudio(request: Request, env: Env, id: string, download = false): Promise<Response> {
  const doc = await findDoc(env, id);
  if (!doc.audioKey) return new Response("No audio yet", { status: 404 });
  return serveObject(request, env, doc.audioKey, download ? `${doc.title}.mp3` : undefined);
}

async function chaptersJson(env: Env, id: string): Promise<Response> {
  const doc = await findDoc(env, id);
  return Response.json(
    { version: "1.2.0", chapters: (doc.chapters ?? []).map((c) => ({ startTime: c.start, title: c.title })) },
    { headers: { "Content-Type": "application/json+chapters" } },
  );
}

// ---------- podcast feed ----------

function xml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function hms(seconds: number): string {
  const s = Math.round(seconds);
  return [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60].map((n) => String(n).padStart(2, "0")).join(":");
}

async function rss(env: Env, origin: string): Promise<Response> {
  const base = `${origin}/feed/${env.FEED_TOKEN}`;
  const docs = (await loadDocs(env)).filter((d) => d.status === "ready" && d.audioKey).sort((a, b) => b.addedAt.localeCompare(a.addedAt));
  const items = docs
    .map((d) => {
      const chapters = (d.chapters ?? []).map((c) => `${hms(c.start)} ${c.title}`).join("\n");
      return `
    <item>
      <title>${xml(d.title)}</title>
      <guid isPermaLink="false">${xml(`${d.id}:${d.audioKey}`)}</guid>
      <pubDate>${new Date(d.addedAt).toUTCString()}</pubDate>
      <enclosure url="${xml(`${base}/audio/${d.id}.mp3`)}" length="${d.audioBytes ?? 0}" type="audio/mpeg"/>
      <itunes:duration>${Math.round(d.duration ?? 0)}</itunes:duration>
      <description>${xml(`${d.sourceUrl ?? d.fileName}\n\n${chapters}`)}</description>
      <link>${xml(`${origin}/d/${d.id}`)}</link>
      <podcast:chapters url="${xml(`${base}/chapters/${d.id}.json`)}" type="application/json+chapters"/>
    </item>`;
    })
    .join("");
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0">
  <channel>
    <title>Reading</title>
    <link>${origin}</link>
    <language>en-gb</language>
    <description>Jack's reading list, read aloud.</description>
    <itunes:author>Reading</itunes:author>
    <itunes:image href="${origin}/cover.png"/>
    <itunes:category text="Education"/>
    <itunes:explicit>false</itunes:explicit>
    <itunes:block>Yes</itunes:block>
    <podcast:locked>yes</podcast:locked>${items}
  </channel>
</rss>`;
  return new Response(body, { headers: { "Content-Type": "application/rss+xml; charset=utf-8", "Cache-Control": "no-store" } });
}

// ---------- pipeline API ----------

async function pipeline(request: Request, env: Env, action: string, url: URL): Promise<Response> {
  const key = url.searchParams.get("key") ?? "";
  const method = request.method;
  if (action !== "inbox" && action !== "doc" && action !== "progress" && !key) throw new HttpError(400, "key required");
  if (key && !/^(docs|inbox)\//.test(key)) throw new HttpError(403, "Not a document");

  if (action === "inbox" && method === "GET") {
    const listed = await env.BUCKET.list({ prefix: "inbox/", include: ["customMetadata"] });
    return Response.json({
      objects: listed.objects.map((o) => ({
        key: o.key,
        size: o.size,
        fileName: o.customMetadata?.fileName,
        url: o.customMetadata?.url,
        captured: o.customMetadata?.captured === "1",
        retry: o.customMetadata?.retry,
        mode: o.customMetadata?.mode,
      })),
    });
  }
  if (action === "inbox" && method === "POST") {
    const metadata = Object.fromEntries(["fileName", "url", "retry", "mode"].flatMap((k) => (url.searchParams.has(k) ? [[k, url.searchParams.get(k) ?? ""]] : [])));
    await enqueue(env, request.body, request.headers.get("Content-Type") ?? "application/octet-stream", metadata);
    startRendering(env);
    return Response.json({ ok: true });
  }
  if (action === "doc" && method === "GET") return Response.json(await findDoc(env, url.searchParams.get("id") ?? ""));
  if (action === "object" && method === "GET") return serveObject(request, env, key);
  if (action === "object" && method === "DELETE") {
    await env.BUCKET.delete(key);
    return Response.json({ ok: true });
  }
  if (action === "object" && method === "PUT") {
    await env.BUCKET.put(key, request.body, { httpMetadata: { contentType: request.headers.get("Content-Type") ?? "application/octet-stream" } });
    return Response.json({ ok: true });
  }
  if (action === "mpu/create" && method === "POST") {
    const upload = await env.BUCKET.createMultipartUpload(key, { httpMetadata: { contentType: request.headers.get("Content-Type") ?? "application/octet-stream" } });
    return Response.json({ uploadId: upload.uploadId });
  }
  if (action === "mpu/part" && method === "PUT") {
    const upload = env.BUCKET.resumeMultipartUpload(key, url.searchParams.get("uploadId") ?? "");
    if (!request.body) throw new HttpError(400, "Empty part");
    const part = await upload.uploadPart(Number(url.searchParams.get("part")), request.body);
    return Response.json(part);
  }
  if (action === "mpu/complete" && method === "POST") {
    const upload = env.BUCKET.resumeMultipartUpload(key, url.searchParams.get("uploadId") ?? "");
    const { parts } = (await request.json()) as { parts: R2UploadedPart[] };
    await upload.complete(parts);
    return Response.json({ ok: true });
  }
  if (action === "doc" && method === "POST") {
    const doc = (await request.json()) as Doc;
    if (!doc.id) throw new HttpError(400, "id required");
    let previousAudio: string | undefined;
    await updateJson<{ docs: Doc[] }>(env, LIBRARY_KEY, { docs: [] }, (lib) => {
      const existing = lib.docs.find((d) => d.id === doc.id);
      previousAudio = existing?.audioKey;
      const merged = { ...existing, ...doc, rendering: undefined, interruptions: doc.status === "ready" ? undefined : existing?.interruptions, title: existing?.title && existing.title !== doc.title && existing.status === "ready" ? existing.title : doc.title };
      return { docs: [...lib.docs.filter((d) => d.id !== doc.id), merged] };
    });
    if (previousAudio && doc.audioKey && previousAudio !== doc.audioKey) await env.BUCKET.delete(previousAudio);
    return Response.json({ ok: true });
  }
  if (action === "progress" && method === "POST") {
    const body = (await request.json()) as { id?: string; fraction?: number; secondsLeft?: number | null };
    const fraction = Math.min(1, Math.max(0, Number(body.fraction) || 0));
    const now = Date.now();
    const rendering = {
      fraction,
      etaAt: typeof body.secondsLeft === "number" ? new Date(now + body.secondsLeft * 1000).toISOString() : null,
      updatedAt: new Date(now).toISOString(),
    };
    await updateJson<{ docs: Doc[] }>(env, LIBRARY_KEY, { docs: [] }, (lib) => ({
      docs: lib.docs.map((d) => (d.id === body.id ? { ...d, rendering } : d)),
    }));
    return Response.json({ ok: true });
  }
  throw new HttpError(404, "Unknown pipeline action");
}
