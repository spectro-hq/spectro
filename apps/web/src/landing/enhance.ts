import { writeClipboard } from '../clipboard.js';

const COPY_FAILURE = 'Copy is unavailable. Select the code above and copy it manually.';
const COPY_SUCCESS = 'Code copied. Replace the example values with your project settings.';

/** The page, including its native radio demo and FAQ, works before enhancement. */
export function enhanceLanding(
  root: ParentNode,
  copy: (value: string) => Promise<boolean> = writeClipboard,
): () => void {
  const cleanups = [
    enhanceOnboardingCtas(root),
    enhanceCopyControls(root, copy),
    enhanceAnchors(root),
    enhanceCaptures(root),
    observeSections(root),
    trackHeaderScroll(root),
  ];
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}

/**
 * Every `button[data-copy]` copies the plain text of the element named by
 * `data-copy-target`. Buttons stay hidden without JavaScript; a single shared
 * status region reports the result.
 */
function enhanceCopyControls(
  root: ParentNode,
  copy: (value: string) => Promise<boolean>,
): () => void {
  const buttons = Array.from(
    root.querySelectorAll<HTMLButtonElement>('button[data-copy][data-copy-target]'),
  );
  const status = root.querySelector<HTMLElement>('[data-copy-status]');
  if (buttons.length === 0 || status === null) return () => {};
  let active = true;
  const disposers: Array<() => void> = [];

  for (const button of buttons) {
    const targetId = button.dataset.copyTarget;
    const target = targetId ? root.querySelector<HTMLElement>(`#${targetId}`) : null;
    if (target === null) continue;
    let pending = false;
    let revertTimer: ReturnType<typeof setTimeout> | undefined;
    button.hidden = false;

    const onCopy = async (): Promise<void> => {
      if (pending) return;
      pending = true;
      button.disabled = true;
      let copied = false;
      try {
        copied = await copy(target.textContent ?? '');
      } catch {
        // Clipboard permission failures must leave the readable example available.
      } finally {
        if (active) {
          status.textContent = copied ? (button.dataset.copySuccess ?? COPY_SUCCESS) : COPY_FAILURE;
          status.classList.toggle('is-shown', !copied);
          if (copied) {
            button.classList.add('is-copied');
            if (revertTimer !== undefined) clearTimeout(revertTimer);
            revertTimer = setTimeout(() => {
              if (active) button.classList.remove('is-copied');
            }, 1800);
          }
          button.disabled = false;
        }
        pending = false;
      }
    };

    button.addEventListener('click', onCopy);
    disposers.push(() => {
      if (revertTimer !== undefined) clearTimeout(revertTimer);
      button.removeEventListener('click', onCopy);
      button.classList.remove('is-copied');
      button.hidden = true;
    });
  }

  return () => {
    active = false;
    for (const dispose of disposers) dispose();
  };
}

// Percentage rootMargins resolve against the root rectangle's width per
// spec, which would collapse this vertical band on wide viewports; derive
// pixel margins from the viewport height and rebuild on resize.
function bandMargin(): string {
  const height = typeof window === 'undefined' ? 800 : window.innerHeight;
  return `-${Math.round(height * 0.38)}px 0px -${Math.round(height * 0.55)}px 0px`;
}

/** Mirror the current section in the fixed header. */
function observeSections(root: ParentNode): () => void {
  if (typeof IntersectionObserver !== 'function') return () => {};
  const sections = root.querySelectorAll<HTMLElement>('main section[id]');
  const navLinks = new Map<string, HTMLAnchorElement>();
  for (const link of root.querySelectorAll<HTMLAnchorElement>('.site-header nav a[href^="#"]')) {
    const id = link.getAttribute('href')?.slice(1) ?? '';
    if (id.length > 0) navLinks.set(id, link);
  }

  const onIntersect = (entries: IntersectionObserverEntry[]): void => {
    for (const entry of entries) {
      entry.target.classList.toggle('is-active', entry.isIntersecting);
      if (entry.isIntersecting) {
        for (const link of navLinks.values()) link.removeAttribute('aria-current');
        navLinks.get(entry.target.id)?.setAttribute('aria-current', 'location');
      } else {
        navLinks.get(entry.target.id)?.removeAttribute('aria-current');
      }
    }
  };
  let observer: IntersectionObserver | undefined;
  const activate = (): void => {
    observer = new IntersectionObserver(onIntersect, { rootMargin: bandMargin() });
    for (const section of sections) observer.observe(section);
  };
  let resizeQueued = false;
  const rebuild = (): void => {
    resizeQueued = false;
    observer?.disconnect();
    activate();
  };
  const onResize = (): void => {
    if (resizeQueued) return;
    resizeQueued = true;
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(rebuild);
    else rebuild();
  };
  activate();
  if (typeof window !== 'undefined') window.addEventListener('resize', onResize);
  return () => {
    if (typeof window !== 'undefined') window.removeEventListener('resize', onResize);
    observer?.disconnect();
    for (const section of sections) section.classList.remove('is-active');
    for (const link of navLinks.values()) link.removeAttribute('aria-current');
  };
}

/**
 * Keeps the fixed header quiet over the hero: a hairline and lift appear only
 * once the visitor has actually scrolled past the top.
 */
function trackHeaderScroll(root: ParentNode): () => void {
  const header = root.querySelector<HTMLElement>('.site-header');
  if (header === null || typeof window === 'undefined') return () => {};
  const onScroll = (): void => {
    header.classList.toggle('is-scrolled', window.scrollY > 8);
  };
  onScroll();
  window.addEventListener('scroll', onScroll, { passive: true });
  return () => {
    window.removeEventListener('scroll', onScroll);
    header.classList.remove('is-scrolled');
  };
}

// Let the browser handle fragment history, focus and scroll-padding. Limit smooth
// scrolling to the navigation itself so subsequent Tab presses scroll instantly.
function enhanceAnchors(root: ParentNode): () => void {
  const links = root.querySelectorAll<HTMLAnchorElement>('a[href^="#"]:not(.skip-link)');
  let frame: number | undefined;
  const html = document.documentElement;
  const reset = (): void => {
    html.classList.remove('scroll-to-anchor');
    frame = undefined;
  };
  const onClick = (event: MouseEvent): void => {
    if (!isPlainClick(event) || frame !== undefined) return;
    html.classList.add('scroll-to-anchor');
    frame = requestAnimationFrame(reset);
  };
  for (const link of links) link.addEventListener('click', onClick);
  return () => {
    for (const link of links) link.removeEventListener('click', onClick);
    if (frame !== undefined) {
      cancelAnimationFrame(frame);
      reset();
    }
  };
}

function isPlainClick(event: MouseEvent): boolean {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

function enhanceCaptures(root: ParentNode): () => void {
  const dialog = root.querySelector<HTMLDialogElement>('.capture-viewer');
  const close = dialog?.querySelector<HTMLButtonElement>('.viewer-close');
  const zoom = dialog?.querySelector<HTMLButtonElement>('.viewer-zoom');
  const image = new Image();
  if (!dialog || !close || !zoom || typeof dialog.showModal !== 'function') return () => {};

  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  const links = root.querySelectorAll<HTMLAnchorElement>('.proof-image a');
  let opener: HTMLAnchorElement | undefined;
  let fade: Animation | undefined;
  let scale: Animation | undefined;
  const motion = (): boolean =>
    typeof dialog.animate === 'function' &&
    window.matchMedia('(prefers-reduced-motion: no-preference)').matches;

  const finish = (): void => {
    fade?.cancel();
    scale?.cancel();
    fade = scale = undefined;
    dialog.close();
    opener?.focus({ preventScroll: true });
    opener = undefined;
    image.remove();
    zoom.setAttribute('aria-pressed', 'false');
  };
  const dismiss = (): void => {
    if (!dialog.open) return;
    if (!fade || !scale || !motion()) return finish();
    if (fade.playbackRate < 0) return;
    fade.onfinish = finish;
    fade.reverse();
    scale.reverse();
  };
  for (const link of links) {
    link.setAttribute('aria-haspopup', 'dialog');
    link.addEventListener(
      'click',
      (event) => {
        const source = link.closest('figure')?.querySelector('img');
        if (!source || !isPlainClick(event)) return;
        event.preventDefault();
        opener = link;
        image.alt = source.alt;
        image.src = link.href;
        zoom.append(image);
        dialog.showModal();
        if (motion()) {
          fade = dialog.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, fill: 'both' });
          scale = zoom.animate(
            [{ transform: 'translateY(10px) scale(.96)' }, { transform: 'none' }],
            { duration: 220, easing: 'cubic-bezier(.2,.75,.25,1)', fill: 'both' },
          );
        }
      },
      options,
    );
  }
  close.addEventListener('click', dismiss, options);
  dialog.addEventListener(
    'cancel',
    (event) => {
      event.preventDefault();
      dismiss();
    },
    options,
  );
  dialog.addEventListener(
    'click',
    (event) => {
      if (event.target === dialog) dismiss();
    },
    options,
  );
  zoom.addEventListener(
    'click',
    (event) => {
      const enlarge = zoom.getAttribute('aria-pressed') !== 'true';
      const rect = image.getBoundingClientRect();
      zoom.setAttribute('aria-pressed', String(enlarge));
      if (!enlarge || !rect.width || !rect.height) return;
      // Keep the selected detail in view. Keyboard activation centers the image.
      const x = event.detail ? (event.clientX - rect.left) / rect.width : 0.5;
      const y = event.detail ? (event.clientY - rect.top) / rect.height : 0.5;
      dialog.scrollLeft = zoom.offsetLeft + x * image.offsetWidth - dialog.clientWidth / 2;
      dialog.scrollTop = zoom.offsetTop + y * image.offsetHeight - dialog.clientHeight / 2;
    },
    options,
  );

  return () => {
    listeners.abort();
    for (const link of links) link.removeAttribute('aria-haspopup');
    if (dialog.open) finish();
  };
}

// Keep the Console's validation bundle off the default static landing path.
async function activeOnboardingConfig() {
  const response = await fetch('/v1/public/onboarding-config', {
    credentials: 'omit',
    cache: 'no-store',
  });
  if (!response.ok) return undefined;
  const value: unknown = await response.json();
  if (
    !value ||
    typeof value !== 'object' ||
    !('mode' in value) ||
    (value.mode !== 'oidc' && value.mode !== 'waitlist')
  )
    return undefined;
  const { onboardingConfigSchema } = await import('../onboarding-client.js');
  return onboardingConfigSchema.parse(value);
}

export function enhanceOnboardingCtas(root: ParentNode): () => void {
  const links = root.querySelectorAll<HTMLAnchorElement>(
    'a.button.primary[href*="github.com/spectro-hq/spectro/issues/new"]',
  );
  let active = true;
  const restore: Array<() => void> = [];
  if (links.length)
    void activeOnboardingConfig()
      .then((config) => {
        if (!active || !config || config.mode === 'off') return;
        const oidc = config.mode === 'oidc';
        for (const link of links) {
          const note = root.querySelector<HTMLElement>(
            link.getAttribute('aria-describedby') === 'hero-access-note'
              ? '#hero-access-note'
              : '#access-explanation',
          );
          const original = { href: link.href, text: link.textContent, note: note?.textContent };
          restore.push(() => {
            link.href = original.href;
            link.textContent = original.text;
            if (note && original.note !== undefined) note.textContent = original.note;
          });
          link.href = oidc ? '/v1/auth/login?returnTo=%2Fapp%2Fonboarding' : config.waitlistUrl;
          link.textContent = oidc ? 'Set up your workspace' : 'Join the waitlist';
          if (note)
            note.textContent = oidc
              ? 'Sign in with a verified email to get started.'
              : 'Open the waitlist to request access.';
        }
      })
      .catch(() => undefined);
  return () => {
    active = false;
    for (const reset of restore) reset();
  };
}
