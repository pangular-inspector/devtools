// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PANGULAR_EXTENSION_ORIGINS } from '../extension-origin.ts';

const root = join(import.meta.dirname, '../../../../extension');
const source = [
  readFileSync(join(root, 'panel-actions.js'), 'utf8'),
  readFileSync(join(root, 'connection-probe.js'), 'utf8'),
  readFileSync(join(root, 'frames.js'), 'utf8'),
  readFileSync(join(root, 'panel-bridge.js'), 'utf8'),
].join('\n');
const html = readFileSync(join(root, 'panel.html'), 'utf8');

type Listener = () => void;

interface Setup {
  origin?: string;
  pageId?: () => string | null;
  storedPageId?: string | null;
  extensionId?: string;
  granted?: boolean;
  grant?: boolean;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  inspect?: (expression: string) => unknown;
  /** How the page answers `location.origin`: its origin, an error, or no answer at all. */
  readOrigin?: () => 'error' | 'hang' | 'origin';
  /** Whether the page answers the page id read, or hangs on a dialog. */
  readPageId?: () => 'hang' | 'answer';
  /** Whether the top frame runs Angular. Without it, nothing says so and frames are searched. */
  topAngular?: boolean;
  /** Frames of the page: their URL, whether they run Angular, and their page id. */
  frames?: { url: string; angular: boolean; pageId?: string }[];
}

const offline = () => Promise.reject(new TypeError('Failed to fetch'));

function open(setup: Setup = {}) {
  const body = new DOMParser().parseFromString(html, 'text/html').body;
  body.querySelectorAll('script').forEach((script) => script.remove());
  document.body.innerHTML = body.innerHTML;

  const origin = setup.origin ?? 'http://localhost:4200';
  let granted = setup.granted ?? true;
  const navigated: Listener[] = [];
  const selected: Listener[] = [];
  const fetch = vi.fn((url: string, init?: RequestInit) => (setup.fetch ?? offline)(url, init));
  const evals: { expression: string; frameURL: string | null }[] = [];
  const request = vi.fn(async () => {
    granted = setup.grant ?? false;
    return granted;
  });
  const chrome = {
    runtime: {
      getURL: (path: string) => `chrome-extension://${setup.extensionId ?? 'ext-id'}/${path}`,
    },
    permissions: { contains: vi.fn(async () => granted), request },
    devtools: {
      inspectedWindow: {
        eval: (
          expression: string,
          ...rest: [unknown, ((result: unknown, error?: unknown) => void)?]
        ) => {
          const callback = (typeof rest[0] === 'function' ? rest[0] : rest[1]) as (
            result: unknown,
            error?: unknown,
          ) => void;
          const frameURL = (typeof rest[0] === 'object' ? rest[0] : null) as {
            frameURL?: string;
          } | null;
          evals.push({ expression, frameURL: frameURL?.frameURL ?? null });
          const frame = setup.frames?.find((f) => f.url === frameURL?.frameURL);
          if (frame) {
            queueMicrotask(() =>
              callback(
                expression.includes('ng-version')
                  ? frame.angular
                  : expression.includes('__pangularPageId')
                    ? (frame.pageId ?? null)
                    : null,
              ),
            );
            return;
          }
          if (expression.includes('ng-version')) {
            queueMicrotask(() => callback(setup.topAngular ?? false));
            return;
          }
          if (expression === 'location.href') {
            queueMicrotask(() => callback(`${origin}/`));
            return;
          }
          const read = expression === 'location.origin' ? (setup.readOrigin?.() ?? 'origin') : '';
          if (read === 'hang') return;
          if (expression.includes('__pangularPageId') && setup.readPageId?.() === 'hang') return;
          if (read === 'error') {
            queueMicrotask(() =>
              callback(undefined, { isError: true, code: 'E_FAILED', description: 'no context' }),
            );
            return;
          }
          queueMicrotask(() =>
            callback(
              expression === 'location.origin'
                ? origin
                : expression.includes('__pangularPageId')
                  ? (setup.pageId?.() ?? null)
                  : expression.includes('pangular-page-id')
                    ? (setup.storedPageId ?? null)
                    : (setup.inspect?.(expression) ?? null),
            ),
          );
        },
        getResources: (callback: (resources: { url: string; type: string }[]) => void) =>
          callback([
            { url: `${origin}/`, type: 'document' },
            ...(setup.frames ?? []).map(({ url }) => ({ url, type: 'document' })),
          ]),
      },
      network: { onNavigated: { addListener: (l: Listener) => navigated.push(l) } },
      panels: {
        elements: { onSelectionChanged: { addListener: (l: Listener) => selected.push(l) } },
        openResource: vi.fn(),
      },
    },
  };
  runInNewContext(source, {
    chrome,
    window,
    document,
    location,
    fetch,
    AbortController,
    AbortSignal,
    URL,
    setTimeout,
    clearTimeout,
    Date,
  });

  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  return {
    evals,
    fetch,
    request,
    navigate: () => navigated.forEach((l) => l()),
    select: () => selected.forEach((l) => l()),
    status: $('status'),
    message: () => $('status-message').textContent,
    tried: () => [...$('status-tried').querySelectorAll('li')].map((li) => li.textContent),
    triedList: $('status-tried'),
    allow: $<HTMLButtonElement>('status-allow'),
    retry: $<HTMLButtonElement>('status-retry'),
    docs: $<HTMLAnchorElement>('status-docs'),
    frame: $<HTMLIFrameElement>('devtools-frame'),
  };
}

function fromFrame(frame: HTMLIFrameElement, data: unknown, origin = location.origin) {
  window.dispatchEvent(new MessageEvent('message', { data, origin, source: frame.contentWindow }));
}

const found = (path: string) => (url: string) =>
  url.endsWith(path)
    ? Promise.resolve(new Response('{}', { status: 200 }))
    : Promise.resolve(new Response('', { status: 404 }));

const urlOf = (line: string | null) => line?.replace(/ \(.*\)$/, '');

describe('extension panel bridge', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('announces detection in a status region without the setup link', () => {
    const panel = open();
    // Only the message is live, so a screen reader doesn't read the tried URLs and buttons.
    expect(panel.status.getAttribute('role')).toBeNull();
    expect(document.getElementById('status-message')!.getAttribute('role')).toBe('status');
    expect(panel.status.querySelectorAll('[role="status"]').length).toBe(1);
    expect(panel.message()).toBe('Detecting Angular app…');
    expect(panel.frame.style.display).toBe('none');
  });

  it('explains that only http and https pages can connect', async () => {
    const panel = open({ origin: 'chrome://newtab' });
    await vi.advanceTimersByTimeAsync(500);
    expect(panel.message()).toMatch(/pages served over http or https/);
    expect(panel.retry.hidden).toBe(false);
    expect(panel.docs.hidden).toBe(false);
    expect(panel.allow.hidden).toBe(true);
    expect(panel.fetch).not.toHaveBeenCalled();
  });

  it('reads the page again while it has no execution context after a navigation', async () => {
    let failures = 3;
    const panel = open({
      readOrigin: () => (failures-- > 0 ? 'error' : 'origin'),
      pageId: () => 'page-1',
      fetch: found('/__pangular/__devframe/__connection.json'),
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(panel.message()).toBe('Detecting Angular app…');
    await vi.advanceTimersByTimeAsync(1000);
    expect(panel.frame.style.display).toBe('block');
    expect(new URL(panel.frame.src).searchParams.get('pageId')).toBe('page-1');
  });

  it('says it could not read the page, not that it is not http, and tries again on request', async () => {
    let readable = false;
    const panel = open({
      readOrigin: () => (readable ? 'origin' : 'error'),
      pageId: () => 'page-1',
      fetch: found('/__pangular/__devframe/__connection.json'),
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(panel.message()).toBe("Couldn't read the inspected page. Reload it, then try again.");
    expect(panel.message()).not.toMatch(/http or https/);
    expect(panel.retry.hidden).toBe(false);

    readable = true;
    panel.retry.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.frame.style.display).toBe('block');
  });

  it('points at the code prompt while the page does not answer, and goes on once it does', async () => {
    let blocked = true;
    const panel = open({
      readOrigin: () => (blocked ? 'hang' : 'origin'),
      pageId: () => 'page-1',
      fetch: found('/__pangular/__devframe/__connection.json'),
    });
    await vi.advanceTimersByTimeAsync(1999);
    expect(panel.message()).toBe('Detecting Angular app…');
    await vi.advanceTimersByTimeAsync(1);
    expect(panel.message()).toMatch(/^The inspected page is not answering\. If it shows a prompt/);
    expect(panel.retry.hidden).toBe(false);
    // It checks again by itself, without going back to "Detecting".
    await vi.advanceTimersByTimeAsync(2000);
    expect(panel.message()).toMatch(/^The inspected page is not answering/);

    blocked = false;
    await vi.advanceTimersByTimeAsync(4000);
    expect(panel.frame.style.display).toBe('block');
    expect(panel.status.classList.contains('hidden')).toBe(true);
  });

  it('shows the hint while the page blocks on a prompt before its overlay claims an id', async () => {
    let blocked = true;
    const panel = open({
      readPageId: () => (blocked ? 'hang' : 'answer'),
      pageId: () => 'page-1',
      fetch: found('/__pangular/__devframe/__connection.json'),
    });
    await vi.advanceTimersByTimeAsync(2100);
    expect(panel.message()).toMatch(/^The inspected page is not answering/);
    // A blocked page doesn't use up the wait for its id.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(panel.frame.style.display).toBe('none');

    blocked = false;
    await vi.advanceTimersByTimeAsync(2500);
    expect(panel.frame.style.display).toBe('block');
    expect(new URL(panel.frame.src).searchParams.get('pageId')).toBe('page-1');
  });

  it('asks for access to a non-loopback host, then detects once granted', async () => {
    const panel = open({
      origin: 'https://app.example.com',
      granted: false,
      grant: true,
      fetch: found('/__pangular/__devframe/__connection.json'),
      pageId: () => 'page-1',
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(panel.message()).toBe(
      'Allow Pangular Inspector to reach the devtools server on app.example.com.',
    );
    expect(panel.allow.hidden).toBe(false);
    expect(panel.fetch).not.toHaveBeenCalled();

    panel.allow.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.request).toHaveBeenCalledWith({ origins: ['https://app.example.com/*'] });
    expect(panel.frame.style.display).toBe('block');
    expect(panel.status.classList.contains('hidden')).toBe(true);
  });

  it('stays on the prompt when access is declined', async () => {
    const panel = open({ origin: 'https://app.example.com', granted: false, grant: false });
    await vi.advanceTimersByTimeAsync(500);
    panel.allow.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.message()).toMatch(/^Allow Pangular Inspector/);
    expect(panel.fetch).not.toHaveBeenCalled();
  });

  it('lists every URL it tried once when no server answers', async () => {
    const panel = open();
    await vi.advanceTimersByTimeAsync(500);
    expect(panel.message()).toBe('No devtools server answered on http://localhost:4200. Tried:');
    const tried = panel.tried().map(urlOf);
    expect(tried.length).toBeGreaterThan(1);
    expect(new Set(tried).size).toBe(tried.length);
    expect(tried).toContain('http://localhost:4200/__devframe/__connection.json');
    expect(panel.fetch.mock.calls.map(([url]) => url)).toEqual(tried);
    expect(panel.triedList.hidden).toBe(false);
    expect(panel.triedList.getAttribute('aria-label')).toBe('URLs tried');
    expect(panel.docs.hidden).toBe(false);
  });

  it('loads the panel with the base URL and page id of the server it found', async () => {
    const panel = open({
      pageId: () => 'page-1',
      fetch: found('/__devframes/pangular/__connection.json'),
    });
    await vi.advanceTimersByTimeAsync(500);
    const src = new URL(panel.frame.src);
    expect(`${src.protocol}//${src.host}${src.pathname}`).toBe(
      'chrome-extension://ext-id/ui/index.html',
    );
    expect(src.searchParams.get('baseURL')).toBe('http://localhost:4200/__devframes/pangular/');
    expect(src.searchParams.get('pageId')).toBe('page-1');
    expect(panel.frame.style.display).toBe('block');
    expect(panel.status.classList.contains('hidden')).toBe(true);
  });

  it('leaves the page id out when the page has none after five seconds', async () => {
    const panel = open({ fetch: found('/__pangular/__devframe/__connection.json') });
    await vi.advanceTimersByTimeAsync(500);
    expect(panel.frame.style.display).toBe('none');
    expect(panel.message()).toBe('Detecting Angular app…');
    await vi.advanceTimersByTimeAsync(5000);
    expect(panel.frame.style.display).toBe('block');
    expect(new URL(panel.frame.src).searchParams.has('pageId')).toBe(false);
  });

  it('waits for a page id the overlay claims after the server answers', async () => {
    let pageId: string | null = null;
    const panel = open({
      pageId: () => pageId,
      storedPageId: 'other-tab',
      fetch: found('/__pangular/__devframe/__connection.json'),
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(panel.frame.style.display).toBe('none');
    pageId = 'late-page';
    await vi.advanceTimersByTimeAsync(250);
    expect(panel.frame.style.display).toBe('block');
    expect(new URL(panel.frame.src).searchParams.get('pageId')).toBe('late-page');
  });

  it('stops waiting for a page id when the page navigates', async () => {
    let pageId: string | null = null;
    const panel = open({
      pageId: () => pageId,
      fetch: found('/__pangular/__devframe/__connection.json'),
    });
    await vi.advanceTimersByTimeAsync(1000);
    panel.navigate();
    pageId = 'next-page';
    await vi.advanceTimersByTimeAsync(1000);
    expect(new URL(panel.frame.src).searchParams.get('pageId')).toBe('next-page');
    await vi.advanceTimersByTimeAsync(5000);
    const first = 'http://localhost:4200/__pangular/__devframe/__connection.json';
    expect(panel.fetch.mock.calls.filter(([url]) => url === first)).toHaveLength(2);
  });

  it('falls back to the stored page id of an overlay that sets no global', async () => {
    const panel = open({
      storedPageId: 'stored-page',
      fetch: found('/__pangular/__devframe/__connection.json'),
    });
    await vi.advanceTimersByTimeAsync(5500);
    expect(new URL(panel.frame.src).searchParams.get('pageId')).toBe('stored-page');
  });

  it('shows the status of each probe and tries again on request', async () => {
    let up = false;
    const panel = open({
      fetch: (url) =>
        up
          ? found('/__pangular/__devframe/__connection.json')(url)
          : url.endsWith('/__pangular/__devframe/__connection.json')
            ? Promise.resolve(new Response('', { status: 404 }))
            : offline(),
      pageId: () => 'page-1',
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(panel.tried()[0]).toBe(
      'http://localhost:4200/__pangular/__devframe/__connection.json (404)',
    );
    expect(panel.tried()[1]).toBe('http://localhost:4200/__pangular/__connection.json (no answer)');
    expect(panel.retry.hidden).toBe(false);
    expect(panel.retry.textContent).toBe('Try again');

    up = true;
    panel.retry.click();
    expect(panel.message()).toBe('Detecting Angular app…');
    expect(panel.retry.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.frame.style.display).toBe('block');
    expect(new URL(panel.frame.src).searchParams.get('pageId')).toBe('page-1');
  });

  it('says the server refused the request when a probe gets a 403', async () => {
    const panel = open({
      origin: 'http://192.168.1.20:5173',
      fetch: (url) =>
        url.endsWith('/__devframes/pangular/__connection.json')
          ? Promise.resolve(
              new Response('Pangular Inspector only answers requests from this machine.', {
                status: 403,
              }),
            )
          : Promise.resolve(new Response('', { status: 404 })),
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(panel.message()).toBe(
      'The devtools server on http://192.168.1.20:5173 refused the request (403). It said: "Pangular Inspector only answers requests from this machine." If the page runs on this machine, add chrome-extension://ext-id to allowedOrigins to trust this extension. That does not change the rule that the server only answers this machine. Tried:',
    );
    expect(panel.tried()).toContain(
      'http://192.168.1.20:5173/__devframes/pangular/__connection.json (403)',
    );
    expect(panel.retry.hidden).toBe(false);
    expect(panel.docs.hidden).toBe(false);
    expect(panel.docs.textContent).toBe(
      'Why the devtools server refuses requests (opens in a new tab)',
    );
    expect(panel.docs.href).toBe(
      'https://pangular-inspector.dev/getting-started/vite/#answers-only-your-machine',
    );
  });

  it.each(['enammljejjlhjlnboaakcfcnnnplkafb', 'dcogniffeelebaolkkfbopmjcblhblfk'])(
    'leaves out the allowedOrigins hint for the trusted extension %s',
    async (extensionId) => {
      const panel = open({
        origin: 'http://192.168.1.20:5173',
        extensionId,
        fetch: (url) =>
          url.endsWith('/__devframes/pangular/__connection.json')
            ? Promise.resolve(new Response('', { status: 403 }))
            : Promise.resolve(new Response('', { status: 404 })),
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(panel.message()).toBe(
        'The devtools server on http://192.168.1.20:5173 refused the request (403). Tried:',
      );
    },
  );

  it('restores the setup link after a refusal turns into no answer', async () => {
    let refuse = true;
    const panel = open({
      fetch: () => (refuse ? Promise.resolve(new Response('', { status: 401 })) : offline()),
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(panel.message()).toMatch(/refused the request \(401\)\. Tried:$/);
    refuse = false;
    panel.retry.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.message()).toBe('No devtools server answered on http://localhost:4200. Tried:');
    expect(panel.docs.textContent).toBe('Set up the devtools server (opens in a new tab)');
    expect(panel.docs.href).toBe('https://pangular-inspector.dev/getting-started/installation/');
  });

  it('looks for the server again by itself until it answers, without repeating the message', async () => {
    let up = false;
    const panel = open({
      pageId: () => 'page-1',
      fetch: (url) => (up ? found('/__pangular/__devframe/__connection.json')(url) : offline()),
    });
    await vi.advanceTimersByTimeAsync(500);
    const message = document.getElementById('status-message')!;
    expect(panel.message()).toBe('No devtools server answered on http://localhost:4200. Tried:');
    const firstText = message.firstChild;
    const calls = panel.fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(panel.fetch.mock.calls.length).toBeGreaterThan(calls);
    // The same text node stays, so the live region doesn't speak again.
    expect(message.firstChild).toBe(firstText);

    up = true;
    await vi.advanceTimersByTimeAsync(5500);
    expect(panel.frame.style.display).toBe('block');
  });

  it('drops a detection that finishes after a navigation and detects again', async () => {
    const answers: ((response: Response) => void)[] = [];
    let slow = true;
    const panel = open({
      pageId: () => 'page-1',
      fetch: (url) =>
        slow ? new Promise((resolve) => answers.push(resolve)) : new Promise(() => {}),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(answers.length).toBeGreaterThan(0);

    panel.navigate();
    expect(panel.message()).toBe('Detecting Angular app…');
    slow = false;
    answers.forEach((answer) => answer(new Response('{}', { status: 200 })));
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.frame.style.display).toBe('none');
    expect(panel.message()).toBe('Detecting Angular app…');
  });

  it('detects again on navigation without a fixed delay', async () => {
    let up = false;
    const panel = open({
      pageId: () => 'page-1',
      fetch: (url) => (up ? found('/__pangular/__devframe/__connection.json')(url) : offline()),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.message()).toMatch(/^No devtools server answered/);

    up = true;
    panel.navigate();
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.frame.style.display).toBe('block');
    expect(new URL(panel.frame.src).searchParams.get('baseURL')).toBe(
      'http://localhost:4200/__pangular/',
    );
  });

  it('gives the first path a head start, then prefers the earliest path that answers', async () => {
    const answers = new Map<string, (response: Response) => void>();
    const signals = new Map<string, AbortSignal>();
    const panel = open({
      pageId: () => 'page-1',
      fetch: (url, init) => {
        signals.set(url, init!.signal!);
        return new Promise((resolve) => answers.set(url, resolve));
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.fetch.mock.calls.map(([url]) => url)).toEqual([
      'http://localhost:4200/__pangular/__devframe/__connection.json',
    ]);

    await vi.advanceTimersByTimeAsync(150);
    const urls = panel.fetch.mock.calls.map(([url]) => url);
    expect(urls.length).toBeGreaterThan(2);
    expect([...answers.keys()]).toEqual(urls);

    answers.get('http://localhost:4200/__connection.json')!(new Response('{}', { status: 200 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.frame.style.display).toBe('none');

    const winner = 'http://localhost:4200/__devframes/pangular/__connection.json';
    answers.get(winner)!(new Response('{}', { status: 200 }));
    for (const url of urls.slice(0, urls.indexOf(winner))) {
      answers.get(url)!(new Response('', { status: 404 }));
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(new URL(panel.frame.src).searchParams.get('baseURL')).toBe(
      'http://localhost:4200/__devframes/pangular/',
    );
    for (const url of urls.slice(urls.indexOf(winner) + 1)) {
      expect(signals.get(url)!.aborted, url).toBe(true);
    }
  });

  it('sends one probe when the first path answers within its head start', async () => {
    const panel = open({
      pageId: () => 'page-1',
      fetch: found('/__pangular/__devframe/__connection.json'),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.fetch).toHaveBeenCalledTimes(1);
    expect(panel.frame.style.display).toBe('block');
  });

  it('reads an app that runs in a frame there, and looks for its server on the frame origin', async () => {
    const storybook = 'http://localhost:6006/iframe.html?id=button--primary';
    const panel = open({
      origin: 'http://localhost:4200',
      frames: [
        { url: 'http://localhost:4200/ads.html', angular: false },
        { url: storybook, angular: true, pageId: 'frame-page' },
      ],
      fetch: found('/__devframes/pangular/__connection.json'),
    });
    await vi.advanceTimersByTimeAsync(500);
    // Every probe goes to the frame's origin.
    expect(panel.fetch.mock.calls.every(([url]) => url.startsWith('http://localhost:6006/'))).toBe(
      true,
    );
    const src = new URL(panel.frame.src);
    expect(src.searchParams.get('baseURL')).toBe('http://localhost:6006/__devframes/pangular/');
    expect(src.searchParams.get('pageId')).toBe('frame-page');
    expect(
      panel.evals.filter((e) => e.expression.includes('__pangularPageId')).map((e) => e.frameURL),
    ).toEqual([storybook]);

    // The Elements selection is looked up in the same frame.
    panel.select();
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.evals.at(-1)).toEqual({
      expression: 'window.__pangularComponentOf?.($0) ?? null',
      frameURL: storybook,
    });
  });

  it('stays in the top frame when it runs Angular, without searching the frames', async () => {
    const panel = open({
      topAngular: true,
      pageId: () => 'page-1',
      frames: [{ url: 'http://localhost:5000/widget.html', angular: true, pageId: 'other' }],
      fetch: found('/__devframes/pangular/__connection.json'),
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(new URL(panel.frame.src).searchParams.get('baseURL')).toBe(
      'http://localhost:4200/__devframes/pangular/',
    );
    expect(new URL(panel.frame.src).searchParams.get('pageId')).toBe('page-1');
    expect(panel.evals.every((e) => e.frameURL === null)).toBe(true);
  });

  it('pins the same extension origins the server trusts', () => {
    const pinned = source.match(/const PINNED_ORIGINS = (\[[^\]]*\]);/)?.[1];
    // The array may span lines with a trailing comma, which JSON doesn't allow.
    const json = pinned!.replaceAll("'", '"').replace(/,\s*\]$/, ']');
    expect(JSON.parse(json)).toEqual(PANGULAR_EXTENSION_ORIGINS);
  });

  it('reveals a component the UI frame asks for and answers with the request id', async () => {
    const inspect = vi.fn((expression: string) =>
      expression.includes('__pangularHostOf') ? true : null,
    );
    const panel = open({ inspect });
    const replies: unknown[] = [];
    vi.spyOn(panel.frame.contentWindow!, 'postMessage').mockImplementation((data) =>
      replies.push(data),
    );
    fromFrame(panel.frame, {
      type: 'pangular:reveal-element',
      requestId: 'r1',
      pageId: 'page-1',
      id: 'cab12-3',
    });
    await vi.advanceTimersByTimeAsync(0);
    const [expression] = inspect.mock.calls.at(-1)!;
    expect(expression).toContain('window.__pangularHostOf?.("page-1", "cab12-3")');
    expect(expression).toContain('inspect(target)');
    expect(replies).toEqual([{ type: 'pangular:panel-action-result', requestId: 'r1', ok: true }]);
  });

  it('ignores panel actions from other windows or origins', async () => {
    const inspect = vi.fn(() => true);
    const panel = open({ inspect });
    const post = vi.spyOn(panel.frame.contentWindow!, 'postMessage');
    const request = { type: 'pangular:reveal-element', requestId: 'r1', pageId: 'p', id: 'c' };
    fromFrame(panel.frame, request, 'https://evil.example');
    window.dispatchEvent(new MessageEvent('message', { data: request, origin: location.origin }));
    await vi.advanceTimersByTimeAsync(0);
    expect(inspect).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });
});
