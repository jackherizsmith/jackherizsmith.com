import './plain.css';

const PREVIEW_W = 1280;
const PREVIEW_H = 800;
const isReducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

function qs<T extends HTMLElement>(sel: string): T {
  const el = document.querySelector<T>(sel);
  if (!el) throw new Error(`missing ${sel}`);
  return el;
}

function initReveal(): void {
  const items = document.querySelectorAll<HTMLElement>('.reveal');
  if (isReducedMotion || !('IntersectionObserver' in window)) {
    items.forEach(el => el.classList.add('in'));
    return;
  }
  const io = new IntersectionObserver(entries => {
    entries.forEach(entry => {
      if (!entry.isIntersecting) return;
      const el = entry.target as HTMLElement;
      const siblings = [...(el.parentElement?.children ?? [])].filter(c => c.classList.contains('reveal'));
      el.style.transitionDelay = `${Math.min(siblings.indexOf(el), 5) * 70}ms`;
      el.classList.add('in');
      io.unobserve(el);
    });
  }, { rootMargin: '0px 0px -8% 0px' });
  items.forEach(el => io.observe(el));
}

function initPreviews(): void {
  const shots = document.querySelectorAll<HTMLElement>('.shot[data-src]');
  const fit = new ResizeObserver(entries => {
    entries.forEach(entry => {
      const el = entry.target as HTMLElement;
      el.style.setProperty('--s', String(entry.contentRect.width / PREVIEW_W));
    });
  });
  const load = new IntersectionObserver(entries => {
    entries.forEach(entry => {
      if (!entry.isIntersecting) return;
      const shot = entry.target as HTMLElement;
      load.unobserve(shot);
      const iframe = document.createElement('iframe');
      iframe.src = shot.dataset.src ?? '';
      iframe.width = String(PREVIEW_W);
      iframe.height = String(PREVIEW_H);
      iframe.tabIndex = -1;
      iframe.title = '';
      iframe.setAttribute('aria-hidden', 'true');
      iframe.addEventListener('load', () => shot.classList.add('ready'));
      shot.append(iframe);
    });
  }, { rootMargin: '300px 0px' });
  shots.forEach(shot => {
    fit.observe(shot);
    load.observe(shot);
  });
}

function withTransition(update: () => void): Promise<void> {
  if (isReducedMotion || !document.startViewTransition) {
    update();
    return Promise.resolve();
  }
  return document.startViewTransition(update).finished;
}

function initPlayer(): void {
  const player = qs<HTMLDialogElement>('#player');
  const frame = qs<HTMLIFrameElement>('#playerFrame');
  const title = qs('#playerTitle');
  const openTab = qs<HTMLAnchorElement>('#playerOpen');
  let source: HTMLElement | null = null;

  const open = (card: HTMLElement): void => {
    const href = card.dataset.demo ?? '/';
    source = card.querySelector<HTMLElement>('.shot');
    title.textContent = card.dataset.title ?? 'Demo';
    openTab.href = href;
    frame.src = href;
    if (source) source.style.viewTransitionName = 'demo';
    withTransition(() => {
      if (source) source.style.viewTransitionName = '';
      player.style.viewTransitionName = 'demo';
      player.showModal();
    });
  };

  const close = (): void => {
    withTransition(() => {
      player.style.viewTransitionName = '';
      player.close();
      if (source) source.style.viewTransitionName = 'demo';
    }).finally(() => {
      if (source) source.style.viewTransitionName = '';
      frame.src = 'about:blank';
    });
  };

  document.querySelectorAll<HTMLElement>('.card.demo').forEach(card => {
    card.addEventListener('click', () => open(card));
  });
  qs('#playerClose').addEventListener('click', close);
  player.addEventListener('cancel', e => {
    e.preventDefault();
    close();
  });
  player.addEventListener('click', e => {
    if (e.target === player) close();
  });
}

function initNav(): void {
  const links = new Map<string, HTMLAnchorElement>();
  document.querySelectorAll<HTMLAnchorElement>('.nav nav a').forEach(a => links.set(a.hash.slice(1), a));
  const io = new IntersectionObserver(entries => {
    entries.forEach(entry => {
      if (!entry.isIntersecting) return;
      links.forEach(a => a.classList.remove('on'));
      links.get(entry.target.id)?.classList.add('on');
    });
  }, { rootMargin: '-45% 0px -50% 0px' });
  links.forEach((_, id) => {
    const section = document.getElementById(id);
    if (section) io.observe(section);
  });
  window.addEventListener('scroll', () => {
    document.body.classList.toggle('scrolled', window.scrollY > 8);
  }, { passive: true });
}

initReveal();
initPreviews();
initPlayer();
initNav();
