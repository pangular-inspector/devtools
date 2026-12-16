// @vitest-environment jsdom
import '@angular/compiler';
import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import {
  FormField,
  FormRoot,
  form,
  provideExperimentalWebMcpForms,
  required,
} from '@angular/forms/signals';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachForms, setupErrorOf } from '../forms-collector.ts';
import type { FormEvent } from '../forms.ts';
import { LEASED_PUSH_MS } from '../page-lease.ts';
import { initAngularTestBed } from './angular-version.ts';

/** The page's WebMCP global, which the DOM types don't describe. */
const webmcp = navigator as unknown as { modelContext?: unknown };

initAngularTestBed();

const stops: (() => void)[] = [];
afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
  TestBed.resetTestingModule();
  document.body.innerHTML = '';
});

class Login {
  form = new FormGroup({
    email: new FormControl('', Validators.required),
  });
}
Component({
  selector: 'login-form',
  imports: [ReactiveFormsModule],
  template: `<form [formGroup]="form"><input id="email" formControlName="email" /><button>Go</button></form>`,
})(Login);

class Profile {
  form = form(signal({ name: '' }), (p) => required(p.name), {
    submission: { action: async () => undefined },
  });
}
Component({
  selector: 'profile-form',
  imports: [FormField, FormRoot],
  template: `<form [formRoot]="form"><input id="pname" [formField]="form.name" /><button>Go</button></form>`,
})(Profile);

class SignUp {
  form = form(signal({ name: '', age: 20 }), (p) => required(p.name), {
    submission: { action: async () => undefined },
    experimentalWebMcpTool: { name: 'sign_up', description: 'Create an account' },
  });
}
Component({
  selector: 'sign-up-form',
  imports: [FormField, FormRoot],
  template: `<form [formRoot]="form"><input id="sname" [formField]="form.name" /><button>Go</button></form>`,
})(SignUp);

let releaseSlowSubmit: () => void = () => {};
class SlowSignUp {
  form = form(signal({ name: '' }), (p) => required(p.name), {
    submission: {
      action: () =>
        new Promise<undefined>((resolve) => (releaseSlowSubmit = () => resolve(undefined))),
    },
    experimentalWebMcpTool: { name: 'slow_sign_up', description: 'Create an account slowly' },
  });
}
Component({
  selector: 'slow-sign-up-form',
  imports: [FormField, FormRoot],
  template: `<form [formRoot]="form"><input id="slowname" [formField]="form.name" /><button>Go</button></form>`,
})(SlowSignUp);

class SlowPage {}
Component({
  selector: 'slow-page',
  imports: [Login, Profile, SlowSignUp],
  template: `<login-form /><profile-form /><slow-sign-up-form />`,
})(SlowPage);

class TwoForms {}
Component({
  selector: 'two-forms',
  imports: [Login, Profile],
  template: `<login-form /><profile-form />`,
})(TwoForms);

class Tasks {
  model = signal({ name: '', items: [{ n: -1 }] });
  form = form(this.model, (p) => required(p.name), {
    submission: { action: async () => undefined },
  });
}
Component({
  selector: 'tasks-form',
  imports: [FormField, FormRoot],
  template: `<form [formRoot]="form"><input id="tname" [formField]="form.name" /><button>Go</button></form>`,
})(Tasks);

function harness(maxEvents?: number, offline = () => false) {
  const calls: { name: string; args: any[] }[] = [];
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const my = {
    rpc: {
      call: async (name: string, ...args: unknown[]) => {
        calls.push({ name, args });
        if (offline()) throw new Error('Not connected to the devframe server');
      },
      register: (def: { name: string; handler: (...args: any[]) => unknown }) => {
        handlers.set(def.name, def.handler);
      },
    },
  };
  const highlight = { show: vi.fn(), clear: vi.fn() };
  const collector = attachForms(my, 'pg', () => (globalThis as any).ng, highlight, maxEvents);
  stops.push(collector.stop);
  const reports = () => calls.filter((c) => c.name === 'push-forms').map((c) => c.args[0]);
  const lastEvents = (): FormEvent[] => reports().at(-1)?.events ?? [];
  return { calls, handlers, collector, reports, lastEvents, highlight };
}

const tick = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));

async function mount<T>(type: new () => T) {
  const fixture = TestBed.createComponent(type);
  document.body.appendChild(fixture.nativeElement);
  fixture.detectChanges();
  await fixture.whenStable();
  return fixture;
}

describe('forms collector', () => {
  it('tags typing as user and code changes as code, with prev and repeat counts', async () => {
    const fixture = await mount(Login);
    const h = harness();
    h.collector.push();
    await tick();
    const input = document.getElementById('email') as HTMLInputElement;
    for (const text of ['a', 'ab', 'abc']) {
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    await tick();
    fixture.componentInstance.form.controls.email.setValue('code@x.io');
    await tick();
    const values = h.lastEvents().filter((e) => e.type === 'value' && e.path === 'email');
    expect(values[0]).toMatchObject({ origin: 'user', count: 3, detail: '"abc"', prev: '""' });
    expect(values[1]).toMatchObject({ origin: 'code', detail: '"code@x.io"', prev: '"abc"' });
    expect(h.reports().at(-1).forms[0].submitDom.buttons).toBe(1);
  });

  it('keeps at most the configured number of timeline events', async () => {
    const fixture = await mount(Login);
    const h = harness(10);
    h.collector.push();
    await tick();
    const email = fixture.componentInstance.form.controls.email;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (let i = 0; i < 15; i++) {
        vi.setSystemTime(Date.now() + 5000);
        email.setValue(`v${i}@x.io`);
      }
    } finally {
      vi.useRealTimers();
    }
    h.collector.push();
    await tick();
    const events = h.lastEvents();
    expect(events).toHaveLength(10);
    expect(events.map((e) => e.detail)).toContain('"v14@x.io"');
    expect(events.map((e) => e.detail)).not.toContain('"v0@x.io"');
    expect(h.reports().at(-1).dropped).toBeGreaterThanOrEqual(5);
    expect(h.reports()[0].dropped).toBeUndefined();
  });

  it('records Signal Forms submits as blocked or ran', async () => {
    const fixture = await mount(Profile);
    const h = harness();
    h.collector.push();
    await tick();
    const formEl = fixture.nativeElement.querySelector('form') as HTMLFormElement;
    formEl.requestSubmit();
    await tick();
    fixture.componentInstance.form.name().value.set('Ada');
    formEl.requestSubmit();
    await tick();
    const submits = h.lastEvents().filter((e) => e.type === 'submit');
    expect(submits.map((e) => e.outcome)).toEqual(['blocked', 'ran']);
  });

  it('lets go of a Signal Form once it leaves the page', async () => {
    const fixture = await mount(Profile);
    const root = fixture.componentInstance.form() as any;
    const flag = root.submitState.selfSubmitting;
    const model = root.structure.value;
    const original = { flag: flag.set, set: model.set, update: model.update };
    const h = harness();
    h.collector.push();
    await tick();
    const formId = h.reports().at(-1).forms[0].id;
    h.handlers.get('form-action')!({
      requestId: 'i1',
      request: { action: 'instrument', formId, value: true },
    });
    await tick();
    expect(flag.set).not.toBe(original.flag);
    expect(model.set).not.toBe(original.set);

    fixture.destroy();
    fixture.nativeElement.remove();
    await tick();
    h.collector.push();
    await tick();
    expect(h.reports().at(-1).forms).toEqual([]);
    expect(flag.set).toBe(original.flag);
    expect(model.set).toBe(original.set);
    expect(model.update).toBe(original.update);
  });

  it('lets array fields be collected once they are removed, while the form stays', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const fixture = await mount(Tasks);
    const { model, form: tree } = fixture.componentInstance as any;
    const h = harness();
    const refs: WeakRef<object>[] = [];
    for (let i = 0; i < 10; i++) {
      model.update((m: any) => ({ ...m, items: [...m.items, { n: i }] }));
      const node = tree.items[model().items.length - 1]();
      refs.push(new WeakRef(node));
      h.collector.push();
      await tick(0);
      model.update((m: any) => ({ ...m, items: m.items.slice(0, -1) }));
      tree.items().structure.materializedChildren();
      h.collector.push();
      await tick(0);
    }
    await tick(0);
    gc();
    gc();
    expect(refs.slice(0, -1).filter((ref) => ref.deref())).toHaveLength(0);

    const formEl = fixture.nativeElement.querySelector('form') as HTMLFormElement;
    formEl.requestSubmit();
    await tick();
    expect(h.lastEvents().filter((e) => e.type === 'submit')).toHaveLength(1);
  });

  it('wraps a Signal Form again when a new one appears after the old one left', async () => {
    const first = await mount(Profile);
    const h = harness();
    h.collector.push();
    await tick();
    first.destroy();
    first.nativeElement.remove();
    await tick();
    h.collector.push();
    await tick();
    const second = await mount(Profile);
    h.collector.push();
    await tick();
    const formEl = second.nativeElement.querySelector('form') as HTMLFormElement;
    formEl.requestSubmit();
    await tick();
    expect(
      h
        .lastEvents()
        .filter((e) => e.type === 'submit')
        .map((e) => e.outcome),
    ).toEqual(['blocked']);
  });

  it('tags Signal Forms changes found by diffing as user or unknown', async () => {
    const fixture = await mount(Profile);
    const h = harness();
    h.collector.push();
    await tick();
    const input = document.getElementById('pname') as HTMLInputElement;
    input.value = 'Ada';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    fixture.componentInstance.form.name().value.set('Bob');
    h.collector.push();
    await tick();
    const values = h.lastEvents().filter((e) => e.type === 'value' && e.path === 'name');
    expect(values.map((e) => [e.detail, e.origin])).toEqual([
      ['"Ada"', 'user'],
      ['"Bob"', undefined],
    ]);
  });

  it('tags a change as user only in the form the user typed in', async () => {
    const fixture = await mount(TwoForms);
    const h = harness();
    h.collector.push();
    await tick();
    const profile = fixture.debugElement.query(By.directive(Profile)).componentInstance as Profile;
    const input = document.getElementById('email') as HTMLInputElement;
    input.value = 'me@x.io';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    profile.form.name().value.set('Bob');
    h.collector.push();
    await tick();
    const events = h.lastEvents().filter((e) => e.type === 'value');
    expect(events.find((e) => e.path === 'email')).toMatchObject({ origin: 'user' });
    const bob = events.find((e) => e.formId.startsWith('Profile') && e.detail === '"Bob"');
    expect(bob).toBeDefined();
    expect(bob?.origin).not.toBe('user');
  });

  it('skips reading the forms on a refresh when nothing changed', async () => {
    const fixture = await mount(Profile);
    const h = harness();
    const ng = (globalThis as any).ng;
    const original = ng.getDirectives;
    let reads = 0;
    ng.getDirectives = (el: Element) => {
      reads++;
      return original(el);
    };
    try {
      await h.collector.sync();
      await h.collector.sync();
      await tick();
      reads = 0;
      await h.collector.sync();
      expect(reads).toBe(0);
      // A Signal Form reports no events, so its value tells the refresh to read again.
      fixture.componentInstance.form.name().value.set('Bob');
      await h.collector.sync();
      expect(reads).toBeGreaterThan(0);
      await h.collector.push();
      await tick(LEASED_PUSH_MS + 100);
      expect(h.reports().at(-1).forms[0].root.children[0].value).toBe('Bob');
    } finally {
      ng.getDirectives = original;
    }
  });

  it('answers form actions for its own forms only', async () => {
    const fixture = await mount(Login);
    const h = harness();
    h.collector.push();
    await tick();
    const formId = h.reports().at(-1).forms[0].id;
    h.handlers.get('form-action')!({
      requestId: 'r1',
      pageId: 'other',
      request: { action: 'touch-all', formId },
    });
    h.handlers.get('form-action')!({
      requestId: 'r2',
      pageId: 'pg',
      request: { action: 'touch-all', formId },
    });
    h.handlers.get('form-action')!({ requestId: 'r3', request: { action: 'drop-tables', formId } });
    await tick(200);
    const answers = h.calls.filter((c) => c.name === 'form-action-result').map((c) => c.args[0]);
    expect(answers.map((a) => a.requestId)).toEqual(['r3', 'r2']);
    expect(answers[0].result.error).toMatch(
      /^Unknown form action "drop-tables"\. Actions: set-value, /,
    );
    expect(answers[1].result).toMatchObject({ ok: true });
    expect(fixture.componentInstance.form.controls.email.touched).toBe(true);
  });

  it('records callers, validator changes and async timing once instrumented', async () => {
    const fixture = await mount(Login);
    const h = harness();
    h.collector.push();
    await tick();
    const formId = h.reports().at(-1).forms[0].id;
    h.handlers.get('form-action')!({
      requestId: 'i1',
      request: { action: 'instrument', formId, value: true },
    });
    await tick();
    expect(h.reports().at(-1).instrumented).toBe(true);
    const email = fixture.componentInstance.form.controls.email;
    function prefillFromProfile() {
      email.setValue('kam@example.com');
    }
    prefillFromProfile();
    function checkAvailability() {
      email.setAsyncValidators(() => new Promise((resolve) => setTimeout(() => resolve(null), 40)));
    }
    checkAvailability();
    email.updateValueAndValidity();
    // A push while the validator runs diffs PENDING again. The time still counts from the start.
    await tick(15);
    await h.collector.push();
    await tick(200);
    const events = h.lastEvents();
    const value = events.find((e) => e.type === 'value' && e.detail === '"kam@example.com"');
    expect(value).toMatchObject({ origin: 'code' });
    expect(value?.caller).toContain('prefillFromProfile');
    expect(events.find((e) => e.type === 'validators')).toMatchObject({
      path: 'email',
      detail: 'setAsyncValidators',
    });
    const settled = events.filter(
      (e) => e.type === 'status' && e.path === 'email' && e.ms !== undefined,
    );
    expect(settled.at(-1)!.ms).toBeGreaterThanOrEqual(30);
    h.handlers.get('form-action')!({
      requestId: 'i2',
      request: { action: 'instrument', formId, value: false },
    });
    await tick();
    expect(h.reports().at(-1).instrumented).toBe(false);
  });

  it('lets the user pick a field on the page', async () => {
    await mount(Login);
    const h = harness();
    h.collector.push();
    await tick();
    const formId = h.reports().at(-1).forms[0].id;
    h.handlers.get('form-action')!({ requestId: 'p1', request: { action: 'pick', formId } });
    await tick(20);
    const clicked = document.getElementById('email')!;
    clicked.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    expect(h.highlight.show).toHaveBeenLastCalledWith(clicked);
    h.highlight.clear.mockClear();
    clicked.dispatchEvent(
      new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }),
    );
    expect(h.highlight.clear).not.toHaveBeenCalled();
    clicked.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: null }));
    expect(h.highlight.clear).toHaveBeenCalledTimes(1);
    let reachedApp = false;
    clicked.addEventListener('click', () => (reachedApp = true));
    clicked.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await tick(20);
    const answer = h.calls.find((c) => c.name === 'form-action-result')!.args[0];
    expect(answer.result).toMatchObject({ ok: true, formId, path: 'email' });
    expect(reachedApp).toBe(false);
  });

  it('cancels a pick from the panel', async () => {
    await mount(Login);
    const h = harness();
    h.collector.push();
    await tick();
    const formId = h.reports().at(-1).forms[0].id;
    h.handlers.get('form-action')!({ requestId: 'p1', request: { action: 'pick', formId } });
    await tick(20);
    h.handlers.get('form-action')!({ requestId: 'c1', request: { action: 'cancel-pick', formId } });
    await tick(20);
    const answers = h.calls.filter((c) => c.name === 'form-action-result').map((c) => c.args[0]);
    expect(answers.find((a) => a.requestId === 'p1').result).toMatchObject({
      ok: false,
      error: 'Picking cancelled.',
    });
    expect(answers.find((a) => a.requestId === 'c1').result).toMatchObject({ ok: true });
    let reachedApp = false;
    const clicked = document.getElementById('email')!;
    clicked.addEventListener('click', () => (reachedApp = true));
    clicked.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(reachedApp).toBe(true);
  });

  it('captures NG01xxx setup errors from console.error without leaking tokens', async () => {
    const original = console.error;
    console.error = () => {};
    try {
      const h = harness();
      console.error(new Error("NG01203: No value accessor for form control name: 'age'"));
      console.error('unrelated');
      await tick();
      expect(h.reports().at(-1)?.setupErrors).toEqual([
        "NG01203: No value accessor for form control name: 'age'",
      ]);
    } finally {
      stops.splice(0).forEach((stop) => stop());
      console.error = original;
    }
    expect(
      setupErrorOf([
        'NG01050: formControlName must be used with a parent formGroup Bearer abc.def',
      ]),
    ).toContain('Bearer [redacted]');
    expect(setupErrorOf(['plain error'])).toBeNull();
    expect(setupErrorOf(['NG1050: not a forms code'])).toBeNull();
    expect(setupErrorOf(['XNG01050 inside a longer token'])).toBeNull();
    expect(setupErrorOf(['NG010500 too many digits'])).toBeNull();
    expect(
      setupErrorOf([
        new Error(
          'Cannot register form "sign_up" as a WebMCP tool. Make sure to use `provideExperimentalWebMcpForms()`',
        ),
      ]),
    ).toMatch(/^Cannot register form "sign_up" as a WebMCP tool/);
  });

  it('restores console.error and stops listening on stop', () => {
    const original = console.error;
    const h = harness();
    expect(console.error).not.toBe(original);
    stops.pop()!();
    expect(console.error).toBe(original);
    expect(h.calls).toEqual([]);
  });

  it('shows the WebMCP tool of a Signal Form and tags agent calls as agent', async () => {
    const tools = new Map<string, { execute: (args: unknown) => Promise<unknown> }>();
    webmcp.modelContext = {
      registerTool: async (tool: {
        name: string;
        execute: (args: unknown) => Promise<unknown>;
      }) => {
        tools.set(tool.name, tool);
      },
    };
    try {
      TestBed.configureTestingModule({ providers: [provideExperimentalWebMcpForms()] });
      const h = harness();
      const fixture = await mount(SignUp);
      await tick();
      h.collector.push();
      await tick();
      const report = h.reports().at(-1);
      expect(report.webMcp).toEqual({ modelContext: true, tools: [] });
      expect(report.forms[0].webMcp).toMatchObject({
        name: 'sign_up',
        description: 'Create an account',
        status: 'registered',
        inputs: ['name: string', 'age: number'],
        required: ['name'],
      });
      const answer = await tools.get('sign_up')!.execute({ name: 'Ada', age: 30 });
      // 22.4 answers with structured output; earlier versions with text content.
      expect(answer).toSatisfy(
        (value: unknown) =>
          (value as { success?: unknown })?.success === true ||
          (value as { content?: { text?: string }[] })?.content?.[0]?.text ===
            'Form submitted successfully.',
      );
      fixture.detectChanges();
      // Reports the page schedules itself go out at most once a second.
      await tick(LEASED_PUSH_MS + 100);
      const last = h.reports().at(-1);
      expect(last.forms[0].webMcp.calls).toEqual([
        expect.objectContaining({ outcome: 'submitted', fields: ['name', 'age'] }),
      ]);
      const agentEvents = h.lastEvents().filter((e) => e.origin === 'agent');
      expect(agentEvents.map((e) => e.type)).toEqual(expect.arrayContaining(['submit', 'value']));
    } finally {
      delete webmcp.modelContext;
    }
  });
});

describe('forms collector WebMCP attribution', () => {
  it('tags user typing as user while a WebMCP call is still pending, in any form', async () => {
    const tools = new Map<string, { execute: (args: unknown) => Promise<unknown> }>();
    webmcp.modelContext = {
      registerTool: async (tool: {
        name: string;
        execute: (args: unknown) => Promise<unknown>;
      }) => {
        tools.set(tool.name, tool);
      },
    };
    try {
      TestBed.configureTestingModule({ providers: [provideExperimentalWebMcpForms()] });
      const h = harness();
      const fixture = await mount(SlowPage);
      await tick();
      h.collector.push();
      await tick();
      const pending = tools.get('slow_sign_up')!.execute({ name: 'Ada' });
      fixture.detectChanges();
      await tick(LEASED_PUSH_MS + 100);
      const type = (id: string, text: string) => {
        const input = document.getElementById(id) as HTMLInputElement;
        input.value = text;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      };
      // The call is still pending: typing in other forms, then in its own form.
      type('email', 'me@x.io');
      type('pname', 'Lin');
      fixture.detectChanges();
      await tick(LEASED_PUSH_MS + 100);
      type('slowname', 'Grace');
      fixture.detectChanges();
      await tick(LEASED_PUSH_MS + 100);
      const events = h.lastEvents();
      const login = events.filter((e) => e.type === 'value' && e.path === 'email');
      expect(login.length).toBeGreaterThan(0);
      expect(login.every((e) => e.origin === 'user')).toBe(true);
      expect(
        events.find((e) => e.formId.startsWith('Profile') && e.type === 'value'),
      ).toMatchObject({ origin: 'user', detail: '"Lin"' });
      const own = events.filter((e) => e.type === 'value' && e.path === 'name');
      expect(own.find((e) => e.detail === '"Ada"')).toMatchObject({ origin: 'agent' });
      expect(own.find((e) => e.detail === '"Grace"')).toMatchObject({ origin: 'user' });
      releaseSlowSubmit();
      await pending;
    } finally {
      delete webmcp.modelContext;
    }
  });
});

describe('forms collector and a running WebMCP call', () => {
  it('tags only the outcome of a running call as agent, not values app code writes meanwhile', async () => {
    const tools = new Map<string, { execute: (args: unknown) => Promise<unknown> }>();
    webmcp.modelContext = {
      registerTool: async (tool: {
        name: string;
        execute: (args: unknown) => Promise<unknown>;
      }) => {
        tools.set(tool.name, tool);
      },
    };
    try {
      TestBed.configureTestingModule({ providers: [provideExperimentalWebMcpForms()] });
      const h = harness();
      const fixture = await mount(SlowSignUp);
      await tick();
      h.collector.push();
      await tick();
      const pending = tools.get('slow_sign_up')!.execute({ name: 'Ada' });
      fixture.detectChanges();
      await tick(LEASED_PUSH_MS + 100);
      fixture.componentInstance.form.name().value.set('Code');
      h.collector.push();
      await tick(LEASED_PUSH_MS + 100);
      const values = h.lastEvents().filter((e) => e.type === 'value' && e.path === 'name');
      expect(values.find((e) => e.detail === '"Ada"')).toMatchObject({ origin: 'agent' });
      expect(values.find((e) => e.detail === '"Code"')).toBeDefined();
      expect(values.find((e) => e.detail === '"Code"')?.origin).not.toBe('agent');
      releaseSlowSubmit();
      await pending;
    } finally {
      delete webmcp.modelContext;
    }
  });
});

describe('forms collector without a server', () => {
  it('keeps a paced push that fails out of the unhandled rejections', async () => {
    const fixture = await mount(Login);
    let down = false;
    const h = harness(undefined, () => down);
    h.collector.push();
    await tick();
    down = true;
    const seen: unknown[] = [];
    const onRejection = (reason: unknown) => seen.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      // Changes within a second of the last send wait for the paced timer.
      fixture.componentInstance.form.controls.email.setValue('a@x.io');
      void h.collector.sync();
      await tick();
      fixture.componentInstance.form.controls.email.setValue('b@x.io');
      void h.collector.sync();
      await tick(LEASED_PUSH_MS + 200);
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', onRejection);
    }
    expect(h.calls.filter((c) => c.name === 'push-forms').length).toBeGreaterThan(1);
    expect(seen).toEqual([]);
  });
});

class Notes {
  form = new FormGroup({
    notes: new FormControl(''),
    password: new FormControl('hunter2-secret'),
  });
}
Component({
  selector: 'notes-form',
  imports: [ReactiveFormsModule],
  template: `<form [formGroup]="form"><input id="notes" formControlName="notes" /><input id="pw" type="password" formControlName="password" /></form>`,
})(Notes);

describe('forms collector event redaction', () => {
  it.each([
    [
      'a JWT',
      ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NSJ9', 'c2lnbmF0dXJlc2ln'].join('.'),
      'eyJhbGci',
    ],
    ['a bearer token', 'Bearer abc123def456', 'abc123def456'],
    ['a secret learned from a password field', 'copied hunter2-secret here', 'hunter2-secret'],
  ])('masks %s in value events', async (_name, value, leak) => {
    const fixture = await mount(Notes);
    const h = harness();
    h.collector.push();
    await tick();
    const { notes } = fixture.componentInstance.form.controls;
    notes.setValue(value);
    await tick();
    const events = h.lastEvents().filter((e) => e.type === 'value' && e.path === 'notes');
    expect(JSON.stringify(events)).not.toContain(leak);
    expect(JSON.stringify(events)).toContain('[redacted]');
  });

  it('masks a value the password field takes after the event was recorded', async () => {
    const fixture = await mount(Notes);
    const h = harness();
    h.collector.push();
    await tick();
    const { notes, password } = fixture.componentInstance.form.controls;
    // The notes event is recorded before the next read learns that the
    // password field holds the same text.
    notes.setValue('typed-pass-42');
    password.setValue('typed-pass-42');
    await tick(LEASED_PUSH_MS + 200);
    const sent = JSON.stringify(h.lastEvents());
    expect(sent).not.toContain('typed-pass-42');
    expect(sent).toContain('[redacted]');
  });
});
