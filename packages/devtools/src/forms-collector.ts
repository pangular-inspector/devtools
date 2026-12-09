import { nextFrameOutside, setTimeoutOutside } from './outside-angular.ts';
import {
  collectForms,
  controlPathOf,
  detailOf,
  diffForms,
  findFieldElement,
  findForms,
  pageElements,
  createFormIds,
  formLabels,
  propertyHolding,
  serializeControl,
  watchControlEvents,
  type CollectedForm,
  type EventOrigin,
  type FormEvent,
  type FormFieldNode,
  type FoundForm,
  forgetFormSecrets,
  formSecretValues,
  redactFormText,
} from './forms.ts';
import { createFormEventMask } from './forms-event-mask.ts';
import {
  isDevtoolsAction,
  formActionProblem,
  locateElement,
  runFormAction,
  type ActionContext,
  type FormActionRequest,
  type FormActionResult,
} from './forms-actions.ts';
import {
  VALIDATOR_METHODS,
  countRenders,
  instrumentForms,
  type InstrumentCall,
  type Instrumentation,
  type RenderCounter,
} from './forms-instrument.ts';
import { redactMessage } from './forms-privacy.ts';
import { fieldPath, probeEveryTime, submitSetup } from './forms-read.ts';
import {
  controlSubmitBlockers,
  signalSubmissionRejections,
  signalSubmitBlockers,
  wrapSubmitAction,
} from './forms-submit.ts';
import { noteWebMcpEffect, shareWebMcp, webMcpCallNow } from './forms-webmcp.ts';
import { FORMLESS_FORM_ACTIONS } from './config.ts';
import { tapConsole } from './console-tap.ts';
import { createDeltaChannel } from './delta-channel.ts';
import { FORMS_SHAPE } from './push-delta.ts';
import { LEASED_PUSH_MS } from './page-lease.ts';

type AnyRecord = Record<string, any>;

interface Rpc {
  rpc: {
    call(name: string, ...args: unknown[]): Promise<unknown>;
    register(definition: {
      name: string;
      type: 'event';
      jsonSerializable: boolean;
      handler: (...args: any[]) => unknown;
    }): void;
  };
}

const MAX_FORM_EVENTS = 200;
const HEARTBEAT_MS = 5000;
const PUSH_DELAY_MS = 80;
const MAX_SETUP_ERRORS = 20;
const MERGE_MS = 2000;
const PICK_TIMEOUT_MS = 12_000;
const DIFFED_FOR_ALL: FormEvent['type'][] = [
  'value',
  'status',
  'touched',
  'dirty',
  'added',
  'removed',
];
/** What a WebMCP call that is still running (an async submit) causes: its outcome. */
const RUNNING_CALL_TYPES: FormEvent['type'][] = ['status', 'submit'];
const USER_EVENTS = ['input', 'change', 'focusout', 'submit', 'reset', 'click', 'keydown'];

function read<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** Form ids, `ALL_FORMS` for every form, or null for none. */
type FormSet = Set<string> | typeof ALL_FORMS | null;
const ALL_FORMS = 'all' as const;

function touches(set: FormSet, formId: string): boolean {
  return set === ALL_FORMS || !!set?.has(formId);
}

function addForms(set: FormSet, more: Exclude<FormSet, null>): Exclude<FormSet, null> {
  if (set === ALL_FORMS || more === ALL_FORMS) return ALL_FORMS;
  return new Set([...(set ?? []), ...more]);
}

function isFieldTarget(target: unknown): target is { formId: string; path: string } {
  const t = target as { formId?: unknown; path?: unknown } | null;
  return (
    typeof t?.formId === 'string' &&
    typeof t.path === 'string' &&
    t.formId.length < 200 &&
    t.path.length < 500
  );
}

export function describeElement(el: Element | null): string | undefined {
  if (!el || el === document.body) return undefined;
  const tag = el.tagName.toLowerCase();
  const name = el.getAttribute('name') || el.getAttribute('formcontrolname') || el.id;
  return name ? `${tag}[${name}]` : tag;
}

export function setupErrorOf(args: unknown[]): string | null {
  const text = args
    .map((arg) => (arg instanceof Error ? arg.message : typeof arg === 'string' ? arg : ''))
    .join(' ');
  const match = text.match(
    /\bNG01\d{3}\b[^\n]*|Cannot register form "[^"\n]*" as a WebMCP tool[^\n]*/,
  );
  return match ? redactMessage(match[0]).slice(0, 300) : null;
}

function afterPaint(fn: () => void) {
  nextFrameOutside(fn);
}

export interface FormsCollector {
  /**
   * Reads the forms and sends what changed at once; `wake` sends even when the
   * page is idle.
   */
  push(wake?: boolean): Promise<void>;
  /**
   * Reads the forms and sends what changed, at most once a second (`LEASED_PUSH_MS`)
   * with the reports in between batched into the next one, so no event is lost.
   */
  sync(): Promise<void>;
  /** The page left: the next report goes in full, such as after the back/forward cache. */
  leave(): void;
  stop(): void;
}

export interface FormsOptions {
  /**
   * Whether a panel or an agent watches (`page-lease.ts`). An idle page still
   * reads its forms, so the timeline misses nothing, but only keeps itself
   * alive on the server.
   */
  active?: () => boolean;
}

export function attachForms(
  my: Rpc,
  pageId: string,
  getNg: () => any,
  highlight: { show(el: HTMLElement): void; clear(): void },
  maxEvents = MAX_FORM_EVENTS,
  options: FormsOptions = {},
): FormsCollector {
  const channel = createDeltaChannel({
    call: (name, ...args) => my.rpc.call(name, ...args),
    pageId,
    push: 'push-forms',
    ping: 'ping-forms',
    shape: FORMS_SHAPE,
    keepaliveMs: HEARTBEAT_MS,
  });
  const assignIds = createFormIds(pageId);
  let ids = new WeakMap<object, string>();
  const idOf = (root: object) => ids.get(root) ?? `form@${pageId}`;
  // Directive hosts from the last scan. Elements added since then are scanned on the next
  // push; a full rescan runs at most once per heartbeat, as a safety net.
  let hosts: Element[] | null = null;
  const added = new Set<Element>();
  let lastFullScan = 0;
  // Whether anything that can change a form happened since the last read: a form event,
  // user input, a DOM change, a WebMCP call or a devtools action. `sync` skips the read
  // while nothing did (see `unchanged`).
  let changed = true;
  // One more read after a read that changes caused, for what the next render shows.
  let settleRead = false;
  let lastRead = 0;
  let lastReport: Record<string, unknown> | null = null;
  // The last read had a pending field, a debounce or a submit in flight, which change on
  // their own, so the next one reads again.
  let volatile = false;
  let signalPrints = new Map<object, unknown[]>();
  const observed = new WeakSet<Node>();
  const observer =
    typeof MutationObserver === 'function'
      ? new MutationObserver((records) => {
          if (records.length) changed = true;
          for (const record of records) {
            for (const node of Array.from(record.addedNodes)) {
              if (node.nodeType === 1) added.add(node as Element);
            }
          }
        })
      : null;
  const observe = (target: Node) => {
    if (!observer || observed.has(target)) return;
    observed.add(target);
    observer.observe(target, { childList: true, subtree: true });
  };
  observe(document.documentElement);
  const scanAll = () => pageElements(document, observe);
  /** The elements worth scanning: the cached hosts plus what was added since the last scan. */
  const knownElements = (): Element[] => {
    if (!hosts || !observer) return scanAll();
    const out = new Set(hosts.filter((el) => el.isConnected));
    for (const el of added) {
      if (el.isConnected) for (const inner of pageElements(el, observe)) out.add(inner);
    }
    return [...out];
  };
  let lastForms: CollectedForm[] = [];
  let lastRoots = new Map<string, object>();
  const formEvents: FormEvent[] = [];
  const remaskEvents = createFormEventMask(redactFormText, () =>
    [...formSecretValues()].join('\0'),
  );
  let droppedEvents = 0;
  const watched = new Map<object, { formId: string; stop: () => void }>();
  const lastStatus = new Map<string, string>();
  const lastValue = new Map<string, string>();
  const pendingSince = new Map<string, number>();
  const wrappedSubmits = new WeakSet<object>();
  const signalRoots = new Map<object, { formId: string; unwrap: Map<object, () => void> }>();
  const setupErrors: string[] = [];
  let foundById = new Map<string, FoundForm>();
  let fieldElements = new WeakMap<object, Element>();
  let eventSeq = 0;
  // Who touched which form: a set of form ids, or `ALL_FORMS` when the event could not be
  // placed in a form (a custom control in an overlay, say), so every form counts as touched.
  let userActive: FormSet = null;
  let userSincePush: FormSet = null;
  let devtoolsSincePush: FormSet = null;
  let userTimer: ReturnType<typeof setTimeout> | undefined;
  let pushTimer: ReturnType<typeof setTimeout> | undefined;
  // Sends are paced like the other leased reports; reads go on, so the timeline misses nothing.
  let sentAt = -Infinity;
  let sendTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingReport: Record<string, unknown> | null = null;
  let submittingForm: string | null = null;
  // The last error a wrapped submission action threw, so `unhandledrejection` doesn't log it twice.
  let thrownByAction: { reason: unknown } | null = null;
  const actionThrew = new WeakSet<object>();
  let instrumentation: Instrumentation | null = null;
  let renders: RenderCounter | null = null;
  let renderSince: number | null = null;
  let pendingCaller: { formId: string; text: string } | null = null;
  const signalCallers = new Map<string, string>();
  const pendingStarted = new Map<string, number>();
  let cancelPick: (() => void) | null = null;
  const ownerNames = new Set<string>();
  const sharedWebMcp = shareWebMcp(() => schedulePush());
  const webMcp = sharedWebMcp.watcher;

  const originNow = (formId: string): EventOrigin =>
    isDevtoolsAction()
      ? 'devtools'
      : webMcp.active()
        ? 'agent'
        : touches(userActive, formId)
          ? 'user'
          : 'code';

  /** The forms an event target belongs to: the form element around it, or the field it binds. */
  function formsOf(target: EventTarget | null | undefined): Set<string> | typeof ALL_FORMS {
    const el = target instanceof Element ? target : null;
    if (!el) return ALL_FORMS;
    const ids = new Set<string>();
    for (const [formId, found] of foundById) {
      const box = found.formElement ?? found.element;
      if (box && box !== document.body && box !== document.documentElement && box.contains(el)) {
        ids.add(formId);
      }
    }
    if (ids.size) return ids;
    const ng = getNg();
    if (!ng?.getDirectives) return ALL_FORMS;
    const located = read(
      () =>
        locateElement({ ng, forms: foundById, elements: fieldElements, all: knownElements }, el),
      null,
    );
    return located?.formId ? new Set([located.formId]) : ALL_FORMS;
  }

  function recordFormEvent(input: FormEvent, infer = true) {
    const event: FormEvent = { ...input, seq: ++eventSeq };
    if (event.detail) event.detail = redactFormText(event.formId, event.detail);
    if (infer) event.origin ??= originNow(event.formId);
    // An event made while a tool call runs belongs to that call (a merged value keeps this seq).
    if (event.origin === 'agent') {
      const callId = webMcpCallNow();
      if (callId !== undefined) noteWebMcpEffect(callId, 'forms', `${event.formId}:${event.seq}`);
    }
    const key = `${event.formId}:${event.path}`;
    if (pendingCaller?.formId === event.formId && !event.caller && event.origin !== 'devtools') {
      event.caller = redactFormText(event.formId, pendingCaller.text);
    }
    if (event.type === 'status') {
      const next = event.detail?.split('→').pop()?.trim();
      // The first PENDING starts the clock. A push while it runs diffs PENDING again, stamped with
      // the push's time, and must not restart it.
      if (next === 'PENDING') {
        if (!pendingStarted.has(key)) pendingStarted.set(key, event.timestamp);
      } else if (pendingStarted.has(key)) {
        event.ms = event.timestamp - pendingStarted.get(key)!;
        pendingStarted.delete(key);
      }
    }
    if (event.type === 'value') {
      const previous = lastValue.get(key);
      if (previous === event.detail) return;
      // Masked again now: the form's secrets may have grown since the value was seen.
      if (previous !== undefined) event.prev = redactFormText(event.formId, previous);
      lastValue.set(key, event.detail ?? '');
    }
    if (event.type === 'status') {
      const status = event.detail?.split('→').pop()?.trim() ?? '';
      if (lastStatus.get(key) === status) return;
      lastStatus.set(key, status);
    }
    if (event.type === 'value') {
      for (let i = formEvents.length - 1; i >= Math.max(0, formEvents.length - 6); i--) {
        const earlier = formEvents[i];
        if (earlier.formId !== event.formId || earlier.path !== event.path) break;
        if (earlier.type !== 'value') continue;
        if (earlier.origin !== event.origin || event.timestamp - earlier.timestamp > MERGE_MS)
          break;
        formEvents.splice(i, 1);
        formEvents.push({ ...event, prev: earlier.prev, count: (earlier.count ?? 1) + 1 });
        return;
      }
    }
    formEvents.push(event);
    if (formEvents.length > maxEvents) {
      droppedEvents += formEvents.length - maxEvents;
      formEvents.splice(0, formEvents.length - maxEvents);
    }
  }

  function seedStatuses(formId: string, node: FormFieldNode) {
    lastStatus.set(`${formId}:${node.path}`, node.status);
    if (node.type === 'control')
      lastValue.set(`${formId}:${node.path}`, redactFormText(formId, detailOf(node.value)));
    for (const child of node.children ?? []) seedStatuses(formId, child);
  }

  function forgetKeys(formId: string) {
    for (const map of [lastStatus, lastValue, pendingSince, pendingStarted]) {
      for (const key of map.keys()) {
        if (key.startsWith(`${formId}:`)) map.delete(key);
      }
    }
  }

  function unwrapSignalRoot(root: object) {
    const entry = signalRoots.get(root);
    if (!entry) return;
    signalRoots.delete(root);
    for (const unwrap of entry.unwrap.values()) unwrap();
    entry.unwrap.clear();
    instrumentation?.forgetSignalRoot(root);
  }

  function watchRoots(found: FoundForm[]) {
    const live = new Set(found.map((form) => form.root));
    // Forget the forms that are gone first: a recreated form can take over their id.
    for (const [root, { formId, stop }] of watched) {
      if (live.has(root)) continue;
      stop();
      watched.delete(root);
      forgetKeys(formId);
    }
    for (const [root, { formId }] of signalRoots) {
      if (live.has(root)) continue;
      unwrapSignalRoot(root);
      forgetKeys(formId);
    }
    for (const form of found) {
      if (form.kind === 'signal') {
        wrapSignalSubmit(form);
        continue;
      }
      const formId = idOf(form.root);
      const existing = watched.get(form.root);
      if (existing?.formId === formId) continue;
      if (existing) {
        existing.stop();
        watched.delete(form.root);
      }
      const stop = watchControlEvents(
        form.root,
        formId,
        (event) => {
          if (event.type !== 'touched' && event.type !== 'dirty') {
            recordFormEvent({ ...event, formId: idOf(form.root) });
          }
          schedulePush();
        },
        {
          elements: () => fieldElements,
          rootKey: form.property ?? propertyHolding(form) ?? '',
          submitted: () => form.directive?.['submitted'],
        },
      );
      if (!stop) continue;
      watched.set(form.root, { formId, stop });
      seedStatuses(formId, serializeControl(form.root, fieldElements));
    }
  }

  function wrapSignalSubmit(form: FoundForm) {
    let entry = signalRoots.get(form.root);
    if (!entry) signalRoots.set(form.root, (entry = { formId: '', unwrap: new Map() }));
    entry.formId = idOf(form.root);
    const unwrap = entry.unwrap;
    const reached = new Set<object>();
    const visit = (node: AnyRecord, depth: number) => {
      wrapSubmitFlag(form.root, node, unwrap, reached);
      if (depth >= 8) return;
      const children = read(() => node['structure'].materializedChildren() as AnyRecord[], []);
      for (const child of children.slice(0, 200)) visit(child, depth + 1);
    };
    visit(form.root, 0);
    wrapAction(form.root, unwrap, reached);
    for (const [flag, restore] of unwrap) {
      if (reached.has(flag)) continue;
      restore();
      unwrap.delete(flag);
    }
  }

  function wrapAction(root: AnyRecord, unwrap: Map<object, () => void>, reached: Set<object>) {
    const options = read(() => root['structure']['fieldManager']['submitOptions'], null);
    if (options && typeof options === 'object' && unwrap.has(options)) {
      reached.add(options);
      return;
    }
    const wrapped = wrapSubmitAction(root, (error) => {
      actionThrew.add(root);
      thrownByAction = { reason: error };
      const formId = idOf(root);
      recordFormEvent({
        formId,
        path: '',
        type: 'submit',
        outcome: 'threw',
        detail: `the submission action threw: ${String(
          (error as { message?: unknown } | null)?.message ?? error ?? 'error',
        ).slice(0, 200)}`,
        timestamp: Date.now(),
      });
      schedulePush();
    });
    if (!wrapped) return;
    reached.add(wrapped.options);
    unwrap.set(wrapped.options, wrapped.restore);
  }

  function wrapSubmitFlag(
    root: AnyRecord,
    node: AnyRecord,
    unwrap: Map<object, () => void>,
    reached: Set<object>,
  ) {
    const flag = read(() => node['submitState']['selfSubmitting'] as AnyRecord, null);
    if (flag) reached.add(flag);
    if (!flag || wrappedSubmits.has(flag) || typeof flag['set'] !== 'function') return;
    wrappedSubmits.add(flag);
    const path = node === root ? '' : read(() => fieldPath(node), '');
    const original = flag['set'];
    unwrap.set(flag, () => {
      flag['set'] = original;
      wrappedSubmits.delete(flag);
    });
    let started = false;
    flag['set'] = function (this: unknown, value: boolean) {
      const result = original.call(this, value);
      const formId = idOf(root);
      if (value) {
        if (node === root) webMcp.link(root);
        started = true;
        submittingForm = formId;
        recordFormEvent({
          formId,
          path,
          type: 'submit',
          outcome: 'ran',
          timestamp: Date.now(),
        });
      } else {
        if (!started) {
          const ignore = read(() => submitSetup(root).ignoreValidators, undefined);
          const why = read(() => signalSubmitBlockers(node, ignore), '');
          recordFormEvent({
            formId,
            path,
            type: 'submit',
            outcome: 'blocked',
            detail: `invalid, so the action did not run${why ? `: ${why}` : ''}`,
            timestamp: Date.now(),
          });
        } else if (!actionThrew.has(root)) {
          const rejected = read(() => signalSubmissionRejections(node), '');
          if (rejected) {
            recordFormEvent({
              formId,
              path,
              type: 'submit',
              outcome: 'rejected',
              detail: `the submission action returned errors: ${rejected}`,
              timestamp: Date.now(),
            });
          }
        }
        actionThrew.delete(root);
        started = false;
        if (submittingForm === formId) setTimeoutOutside(() => (submittingForm = null), 0);
      }
      schedulePush();
      return result;
    };
  }

  function stampPending(formId: string, node: FormFieldNode, now: number) {
    const key = `${formId}:${node.path}`;
    if (node.status === 'PENDING') {
      if (!pendingSince.has(key)) pendingSince.set(key, now);
      node.pendingSince = pendingSince.get(key);
    } else pendingSince.delete(key);
    for (const child of node.children ?? []) stampPending(formId, child, now);
  }

  /** Sends `report` now, or once a second has passed since the last send when `paced`. */
  async function deliver(report: Record<string, unknown>, paced: boolean) {
    const wait = sentAt + LEASED_PUSH_MS - Date.now();
    if (paced && wait > 0) {
      pendingReport = report;
      sendTimer ??= setTimeoutOutside(() => {
        sendTimer = undefined;
        const next = pendingReport;
        pendingReport = null;
        // A page that went idle meanwhile only keeps itself alive, on its next read.
        // A failed send is sent again in full on the next push (`delta-channel.ts`).
        if (next && (!options.active || options.active())) {
          void deliver(next, false).catch(() => {});
        }
      }, wait);
      return;
    }
    clearTimeout(sendTimer);
    sendTimer = undefined;
    pendingReport = null;
    sentAt = Date.now();
    await channel.send(report);
  }

  /** What changes in a Signal Form show in: the value, the errors and the root flags. */
  function signalPrint(root: AnyRecord): unknown[] {
    return ['value', 'errorSummary', 'valid', 'pending', 'touched', 'dirty', 'submitting'].map(
      (name) => read(() => root[name](), undefined),
    );
  }

  function readSignalPrints(): Map<object, unknown[]> {
    const prints = new Map<object, unknown[]>();
    for (const form of foundById.values()) {
      if (form.kind === 'signal') prints.set(form.root, signalPrint(form.root));
    }
    return prints;
  }

  /**
   * Nothing changed since the last read: no change was signalled, the Signal Forms (which
   * report no events) still hold the same values, errors and flags, nothing was pending,
   * and the last read is younger than a heartbeat, the safety net for what slips past.
   */
  function unchanged(now: number): boolean {
    if (changed || settleRead || volatile || !lastReport || now - lastRead >= HEARTBEAT_MS) {
      return false;
    }
    const prints = readSignalPrints();
    if (prints.size !== signalPrints.size) return false;
    for (const [root, print] of prints) {
      const before = signalPrints.get(root);
      if (!before || print.some((value, i) => !Object.is(value, before[i]))) return false;
    }
    return true;
  }

  function isVolatile(form: CollectedForm): boolean {
    if (form.submit?.submitting) return true;
    const visit = (node: FormFieldNode): boolean =>
      node.status === 'PENDING' ||
      !!node.debouncing ||
      !!node.submitting ||
      (node.children ?? []).some(visit);
    return visit(form.root);
  }

  async function pushForms(wake = false, paced = false, skipUnchanged = false) {
    try {
      const ng = getNg();
      if (!ng?.getDirectives) return;
      const now = Date.now();
      if (skipUnchanged && !wake && unchanged(now)) {
        const report = lastReport!;
        await channel.keepalive(() => report);
        return;
      }
      settleRead = changed;
      changed = false;
      lastRead = now;
      const full = !hosts || !observer || (added.size > 0 && now - lastFullScan >= HEARTBEAT_MS);
      const found = findForms(ng, full ? scanAll() : knownElements());
      if (full) lastFullScan = now;
      added.clear();
      hosts = found.hosts ?? null;
      const labels = formLabels(found.forms);
      ids = assignIds(found.forms, labels);
      foundById = new Map(found.forms.map((form) => [idOf(form.root), form]));
      fieldElements = found.elements;
      watchRoots(found.forms);
      const forms = collectForms(found, (root) => idOf(root));
      for (const form of forms) stampPending(form.id, form.root, now);
      const streamed = new Set(Array.from(watched.values(), ({ formId }) => formId));
      const agentTouch = webMcp.takeActivity();
      // A form recreated under the same id starts over instead of diffing against the old one.
      const comparable = lastForms.filter(
        (form) => lastRoots.get(form.id) === foundById.get(form.id)?.root,
      );
      lastRoots = new Map(found.forms.map((form) => [idOf(form.root), form.root]));
      for (const event of diffForms(comparable, forms)) {
        if (!streamed.has(event.formId) || DIFFED_FOR_ALL.includes(event.type)) {
          const caller = signalCallers.get(event.formId);
          // The agent's own write wins; user input wins over a call that is merely running.
          // While its submit runs, only the outcome (status and submit) is the agent's: a value
          // that app code writes meanwhile is not.
          const touch = agentTouch(foundById.get(event.formId)?.root);
          const agentOutcome =
            touch === 'maybe' || (touch === 'running' && RUNNING_CALL_TYPES.includes(event.type));
          const origin: EventOrigin | undefined = touches(devtoolsSincePush, event.formId)
            ? 'devtools'
            : touch === 'wrote'
              ? 'agent'
              : touches(userSincePush, event.formId)
                ? 'user'
                : agentOutcome
                  ? 'agent'
                  : caller !== undefined
                    ? 'code'
                    : undefined;
          const tagged: FormEvent = origin ? { ...event, origin } : event;
          if (caller && origin !== 'devtools') tagged.caller = caller;
          recordFormEvent(tagged, false);
        }
      }
      lastForms = forms;
      for (const form of forms) ownerNames.add(form.owner);
      userSincePush = null;
      devtoolsSincePush = null;
      signalCallers.clear();
      attachRenders();
      if (instrumentation) {
        for (const form of found.forms) {
          if (form.kind === 'signal') instrumentation.addSignalRoot(form.root);
          else instrumentation.addControl(form.root);
        }
      }
      const mcp = webMcp.describe(
        found.forms
          .filter((form) => form.kind === 'signal')
          .map((form) => ({ root: form.root, formId: idOf(form.root), element: form.element })),
        ng,
      );
      for (const form of forms) {
        const root = foundById.get(form.id)?.root;
        const tool = root && mcp.forms.get(root);
        if (tool) form.webMcp = tool;
      }
      // The read above may have learned secrets that events recorded before it hold.
      remaskEvents(formEvents);
      signalPrints = readSignalPrints();
      volatile = pendingSince.size > 0 || forms.some(isVolatile);
      const report = {
        pageId,
        forms,
        ...(mcp.page ? { webMcp: mcp.page } : {}),
        events: formEvents,
        setupErrors,
        instrumented: !!instrumentation,
        ...(droppedEvents ? { dropped: droppedEvents } : {}),
      };
      lastReport = report;
      if (!wake && options.active && !options.active()) await channel.keepalive(() => report);
      else await deliver(report, paced && !wake);
    } catch {
      return;
    }
  }

  function schedulePush() {
    changed = true;
    if (pushTimer) return;
    pushTimer = setTimeoutOutside(() => {
      pushTimer = undefined;
      void pushForms(false, true);
    }, PUSH_DELAY_MS);
  }

  function attachRenders() {
    if (!renders || renderSince === null) return;
    const since = renderSince;
    const taken = renders.take();
    renderSince = null;
    if (!taken) return;
    for (let i = formEvents.length - 1; i >= 0; i--) {
      const event = formEvents[i];
      if ((event.seq ?? 0) <= since) break;
      if (event.type === 'value' && event.origin === 'user') {
        event.renders = taken.total;
        event.rendered = taken.top;
        return;
      }
    }
  }

  function onInstrumentedCall(call: InstrumentCall) {
    if (isDevtoolsAction()) return;
    const root = call.signalRoot ?? read(() => call.target['root'] as AnyRecord, null);
    if (!root) return;
    const formId = idOf(root);
    if (!foundById.has(formId)) return;
    const text = call.caller ? `${call.method} in ${call.caller}` : '';
    if (call.signalRoot) {
      if (!signalCallers.get(formId)) signalCallers.set(formId, text);
      schedulePush();
      return;
    }
    if (VALIDATOR_METHODS.includes(call.method)) {
      if (!call.caller) return;
      recordFormEvent({
        formId,
        path: read(() => controlPathOf(root, call.target), ''),
        type: 'validators',
        detail: call.method,
        caller: call.caller,
        origin: 'code',
        timestamp: Date.now(),
      });
      schedulePush();
      return;
    }
    if (!text) return;
    pendingCaller = { formId, text };
    setTimeoutOutside(() => {
      if (pendingCaller?.text === text) pendingCaller = null;
    }, 0);
  }

  function setInstrumented(on: boolean): FormActionResult {
    changed = true;
    if (on && !instrumentation) {
      probeEveryTime(true);
      instrumentation = instrumentForms(onInstrumentedCall, ownerNames);
      renders = countRenders(getNg());
      void pushForms();
      return {
        ok: true,
        message: renders
          ? 'Recording callers, validator changes and renders per keystroke.'
          : 'Recording callers and validator changes (render counts need Angular debug APIs).',
      };
    }
    if (!on && instrumentation) {
      probeEveryTime(false);
      instrumentation.stop();
      renders?.stop();
      instrumentation = null;
      renders = null;
      void pushForms();
    }
    return { ok: true, message: on ? 'Already recording.' : 'Stopped recording.' };
  }

  function pick(ctx: ActionContext): Promise<FormActionResult> {
    cancelPick?.();
    const failed = (message: string): FormActionResult => ({ ok: false, message, error: message });
    return new Promise((resolve) => {
      const finish = (result: FormActionResult) => {
        document.removeEventListener('click', onClick, true);
        document.removeEventListener('mouseover', onHover, true);
        document.removeEventListener('mouseout', onLeave, true);
        document.removeEventListener('keydown', onKey, true);
        clearTimeout(timer);
        highlight.clear();
        cancelPick = null;
        resolve(result);
      };
      // The first node of the composed path, so fields inside open shadow roots can be picked.
      const targetOf = (event: Event) => event.composedPath?.()[0] ?? event.target;
      const onHover = (event: Event) => {
        const target = targetOf(event);
        if (target instanceof HTMLElement) highlight.show(target);
      };
      const onLeave = (event: MouseEvent) => {
        if (!event.relatedTarget) highlight.clear();
      };
      const onClick = (event: Event) => {
        event.preventDefault();
        event.stopPropagation();
        const picked = targetOf(event);
        const target = picked instanceof Element ? picked : null;
        const field =
          target?.closest('input, select, textarea, [formcontrolname], [ngmodel]') ?? target;
        finish(
          (field && locateElement(ctx, field)) ??
            failed('That element is not bound to a form field.'),
        );
      };
      const onKey = (event: KeyboardEvent) => {
        if (event.key === 'Escape') finish(failed('Picking cancelled.'));
      };
      const timer = setTimeoutOutside(
        () => finish(failed('No field was picked.')),
        PICK_TIMEOUT_MS,
      );
      cancelPick = () => finish(failed('Picking cancelled.'));
      document.addEventListener('click', onClick, true);
      document.addEventListener('mouseover', onHover, true);
      document.addEventListener('mouseout', onLeave, true);
      document.addEventListener('keydown', onKey, true);
    });
  }

  const onUserEvent = (event: Event) => {
    const forms = formsOf(event.composedPath?.()[0] ?? event.target);
    if (!isDevtoolsAction()) userSincePush = addForms(userSincePush, forms);
    if (renders && renderSince === null && (event.type === 'input' || event.type === 'change')) {
      renderSince = eventSeq;
      renders.start();
    }
    userActive = addForms(userActive, forms);
    clearTimeout(userTimer);
    userTimer = setTimeoutOutside(() => (userActive = null), 0);
    if (event.type === 'submit') onSubmit(event);
    if (event.type !== 'click' && event.type !== 'keydown') schedulePush();
  };

  function onSubmit(event: Event) {
    const target = event.target;
    for (const [formId, form] of foundById) {
      if (form.formElement !== target || form.kind === 'signal') continue;
      const status = String(read(() => form.root['status'], ''));
      const why = status === 'VALID' ? '' : read(() => controlSubmitBlockers(form.root), '');
      setTimeoutOutside(() => {
        afterPaint(() => {
          const focus = describeElement(document.activeElement);
          recordFormEvent({
            formId,
            path: '',
            type: 'submit',
            outcome: 'ran',
            detail: `status ${status} at submit${why ? ` (${why})` : ''}${focus ? `, focus on ${focus}` : ''}`,
            origin: isDevtoolsAction() ? 'devtools' : 'user',
            timestamp: Date.now(),
          });
          schedulePush();
        });
      }, 0);
    }
  }

  const onRejection = (event: PromiseRejectionEvent) => {
    if (thrownByAction && thrownByAction.reason === event.reason) {
      thrownByAction = null;
      return;
    }
    if (!submittingForm) return;
    recordFormEvent({
      formId: submittingForm,
      path: '',
      type: 'submit',
      outcome: 'threw',
      detail: redactFormText(
        submittingForm,
        String(event.reason?.message ?? event.reason ?? 'error'),
      ).slice(0, 200),
      timestamp: Date.now(),
    });
    schedulePush();
  };

  for (const type of USER_EVENTS) document.addEventListener(type, onUserEvent, true);
  addEventListener('unhandledrejection', onRejection);

  const stopConsole = tapConsole(['error'], (_level, args) => {
    const setup = read(() => setupErrorOf(args as unknown[]), null);
    if (setup && !setupErrors.includes(setup)) {
      setupErrors.push(setup);
      if (setupErrors.length > MAX_SETUP_ERRORS) setupErrors.shift();
      schedulePush();
    }
  });

  my.rpc.register({
    name: 'highlight-form-field',
    type: 'event',
    jsonSerializable: true,
    handler: (target: { formId: string; path: string } | null) => {
      highlight.clear();
      const ng = getNg();
      if (!isFieldTarget(target) || !ng?.getDirectives) return;
      const found = foundById.get(target.formId);
      if (!found) return;
      try {
        const el = findFieldElement(ng, knownElements(), found, target.path, fieldElements);
        if (el instanceof HTMLElement) highlight.show(el);
      } catch {
        return;
      }
    },
  });

  my.rpc.register({
    name: 'form-action',
    type: 'event',
    jsonSerializable: true,
    handler: (message: { requestId?: string; pageId?: string; request?: unknown }) => {
      if (!message || typeof message.requestId !== 'string') return;
      if (message.pageId && message.pageId !== pageId) return;
      const respond = (result: unknown) =>
        void my.rpc
          .call('form-action-result', { requestId: message.requestId, pageId, result })
          .catch(() => {});
      const ng = getNg();
      if (!ng?.getDirectives)
        return respond({
          ok: false,
          error: 'This page has no Angular debug API (production build?).',
        });
      const problem = formActionProblem(message.request);
      if (problem) return respond({ ok: false, error: problem });
      const request = message.request as FormActionRequest;
      if (request.formId && !foundById.has(request.formId) && request.action !== 'locate') return;
      if (!request.formId && !FORMLESS_FORM_ACTIONS.includes(request.action)) {
        return respond({ ok: false, error: `${request.action} needs a formId.` });
      }
      if (request.action === 'locate') {
        let el: Element | null = null;
        try {
          el = request.selector ? document.querySelector(request.selector) : null;
        } catch {
          el = null;
        }
        if (!el) return;
      }
      const ctx: ActionContext = {
        ng,
        forms: foundById,
        elements: fieldElements,
        all: knownElements,
        runTool: (root, args) => webMcp.run(root, args),
      };
      if (request.action === 'instrument') return respond(setInstrumented(request.value !== false));
      if (request.action === 'pick') {
        void pick(ctx).then(respond);
        return;
      }
      if (request.action === 'cancel-pick') {
        const active = cancelPick;
        active?.();
        return respond({ ok: true, message: active ? 'Picking cancelled.' : 'No pick to cancel.' });
      }
      changed = true;
      devtoolsSincePush = addForms(
        devtoolsSincePush,
        request.formId ? new Set([request.formId]) : ALL_FORMS,
      );
      runFormAction(ctx, request).then(
        (result) => {
          respond(result);
          void pushForms();
        },
        (error) => respond({ ok: false, error: String((error as Error)?.message ?? error) }),
      );
    },
  });

  return {
    push: (wake = false) => pushForms(wake),
    sync: () => pushForms(false, true, true),
    leave() {
      changed = true;
      clearTimeout(pushTimer);
      pushTimer = undefined;
      clearTimeout(sendTimer);
      sendTimer = undefined;
      pendingReport = null;
      channel.resync();
    },
    stop() {
      observer?.disconnect();
      sharedWebMcp.release();
      probeEveryTime(false);
      clearTimeout(pushTimer);
      clearTimeout(sendTimer);
      clearTimeout(userTimer);
      for (const type of USER_EVENTS) document.removeEventListener(type, onUserEvent, true);
      removeEventListener('unhandledrejection', onRejection);
      stopConsole();
      for (const { stop } of watched.values()) stop();
      watched.clear();
      for (const root of [...signalRoots.keys()]) unwrapSignalRoot(root);
      cancelPick?.();
      instrumentation?.stop();
      renders?.stop();
      instrumentation = null;
      renders = null;
      forgetFormSecrets(lastForms.map((form) => form.id));
    },
  };
}
