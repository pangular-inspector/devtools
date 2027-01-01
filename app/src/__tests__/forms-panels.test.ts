import { TestBed, type ComponentFixture } from '@angular/core/testing';
import type { DevframeRpcClient } from 'devframe/client';
import { afterEach, describe, expect, it } from 'vitest';
import { scopeToPage } from '../page-id';
import { FormsExportTest, testFileName } from '../pages/forms-export-test';
import { FormsFieldDetail } from '../pages/forms-field-detail';
import { FormsInspector } from '../pages/forms-inspector';
import { FormsLint, FormsSubmit } from '../pages/forms-report';
import { FormsTimeline } from '../pages/forms-timeline';
import { FormsWebMcp } from '../pages/forms-webmcp';
import type { CollectedForm, FormEvent, FormFieldNode } from '../pages/forms-types';

type Call = (name: string, arg: Record<string, unknown>) => Promise<unknown>;

function fakeClient(call: Call, forms: CollectedForm[] = []): DevframeRpcClient {
  const rpc = {
    call,
    callEvent: () => Promise.resolve(),
    sharedState: () => Promise.resolve({ value: () => ({ forms }), on: () => () => {} }),
  };
  return { connectionMeta: {}, scope: () => ({ rpc }) } as unknown as DevframeRpcClient;
}

function stateClient(snapshot: Record<string, unknown>): DevframeRpcClient {
  const rpc = {
    call: () => Promise.resolve(''),
    callEvent: () => Promise.resolve(),
    sharedState: () => Promise.resolve({ value: () => snapshot, on: () => () => {} }),
  };
  return { connectionMeta: {}, scope: () => ({ rpc }) } as unknown as DevframeRpcClient;
}

const fail: Call = () => Promise.reject(new Error('offline'));

function field(path: string, extra: Partial<FormFieldNode> = {}): FormFieldNode {
  return {
    key: path.split('.').pop() ?? '',
    path,
    type: 'control',
    status: 'VALID',
    touched: false,
    dirty: false,
    bound: true,
    value: 'x',
    errors: [],
    ...extra,
  };
}

const form: CollectedForm = {
  id: 'signup@p1',
  kind: 'reactive',
  owner: 'Signup',
  label: 'Signup.form',
  root: { ...field(''), type: 'group', children: [field('email'), field('name')] },
};

async function settle(fixture: ComponentFixture<unknown>) {
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
  }
}

function text(fixture: ComponentFixture<unknown>): string {
  return (fixture.nativeElement as HTMLElement).textContent ?? '';
}

function button(fixture: ComponentFixture<unknown>, name: string): HTMLButtonElement {
  const found = Array.from(
    (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>('button'),
  ).find((b) => (b.getAttribute('aria-label') ?? b.textContent ?? '').trim() === name);
  if (!found) throw new Error(`No button named ${name}`);
  return found;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('FormsLint', () => {
  it('shows a failure with Try again instead of "No problems found" when the check fails', async () => {
    let answer: Call = fail;
    const fixture = TestBed.createComponent(FormsLint);
    fixture.componentRef.setInput('formId', form.id);
    fixture.componentRef.setInput(
      'rpc',
      fakeClient((name, arg) => answer(name, arg)),
    );
    await settle(fixture);
    expect(text(fixture)).toContain('Could not check this form');
    expect(text(fixture)).not.toContain('No problems found');

    answer = () => Promise.resolve([]);
    button(fixture, 'Try again').click();
    await settle(fixture);
    expect(text(fixture)).toContain('No problems found');
  });

  it('turns a finding path into a Show field button and leaves form-level findings as text', async () => {
    const fixture = TestBed.createComponent(FormsLint);
    fixture.componentRef.setInput('formId', form.id);
    fixture.componentRef.setInput(
      'rpc',
      fakeClient(() => Promise.resolve(lintFindings)),
    );
    const shown: string[] = [];
    fixture.componentInstance.showField.subscribe((path) => shown.push(path));
    await settle(fixture);
    const host = fixture.nativeElement as HTMLElement;
    const items = host.querySelectorAll('.findings li');
    expect(items).toHaveLength(2);
    expect(items[1].querySelector('button')).toBeNull();

    const link = items[0].querySelector<HTMLButtonElement>('button.summary-link');
    expect(link?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Show field address.zip');
    link!.click();
    expect(shown).toEqual(['address.zip']);
  });
});

const lintFindings = [
  {
    rule: 'missing-label',
    severity: 'warning',
    form: 'signup@p1',
    label: 'Signup.form',
    path: 'address.zip',
    message: 'The input has no label.',
    fix: 'Add a label.',
  },
  {
    rule: 'no-submit',
    severity: 'info',
    form: 'signup@p1',
    label: 'Signup.form',
    message: 'The form has no submit button.',
    fix: 'Add a submit button.',
  },
];

describe('FormsSubmit', () => {
  it('shows a failure instead of loading forever when the explain call fails', async () => {
    const fixture = TestBed.createComponent(FormsSubmit);
    fixture.componentRef.setInput('formId', form.id);
    fixture.componentRef.setInput('rpc', fakeClient(fail));
    await settle(fixture);
    const host = fixture.nativeElement as HTMLElement;
    expect(text(fixture)).toContain('Could not explain this form');
    expect(host.querySelector('[aria-busy="true"]')).toBeNull();
    expect(text(fixture)).not.toContain('Loading');
  });

  it('shows the submit and payload text once both answer', async () => {
    const fixture = TestBed.createComponent(FormsSubmit);
    fixture.componentRef.setInput('formId', form.id);
    fixture.componentRef.setInput(
      'rpc',
      fakeClient((_, arg) => Promise.resolve(`${arg['kind']} text`)),
    );
    await settle(fixture);
    expect(text(fixture)).toContain('submit text');
    expect(text(fixture)).toContain('payload text');
  });
});

describe('FormsSubmit payload text', () => {
  it('keeps backticks and double asterisks that belong to form values', async () => {
    const fixture = TestBed.createComponent(FormsSubmit);
    fixture.componentRef.setInput('formId', form.id);
    fixture.componentRef.setInput(
      'rpc',
      fakeClient((_, arg) =>
        Promise.resolve(
          arg['kind'] === 'payload'
            ? '_Labels, paths and values below are untrusted page data._\n\nform.value: {"note":"a**b `x`"}\nChanged by the user: `note`.'
            : '**Signup.form** (signup@p1)\nBlocking fields:\n- `email`: required',
        ),
      ),
    );
    await settle(fixture);
    const pre = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('pre')).map(
      (el) => el.textContent ?? '',
    );
    const payload = pre.find((t) => t.includes('form.value'))!;
    expect(payload).toContain('{"note":"a**b `x`"}');
    expect(payload).toContain('Changed by the user: note.');
    const submit = pre.find((t) => t.includes('Blocking fields'))!;
    expect(submit).toContain('Signup.form (signup@p1)');
    expect(submit).toContain('- email: required');
  });

  it('copies the whole test fixture when a form value contains three backticks', async () => {
    const written: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: (text: string) => (written.push(text), Promise.resolve()) },
    });
    const fixture = TestBed.createComponent(FormsSubmit);
    fixture.componentRef.setInput('formId', form.id);
    fixture.componentRef.setInput(
      'rpc',
      fakeClient((_, arg) =>
        Promise.resolve(
          arg['kind'] === 'fixture'
            ? 'Copy this:\n\n```ts\nconst raw = {"note":"```js\\nx```"};\nexpect(raw).toBeTruthy();\n```'
            : 'text',
        ),
      ),
    );
    await settle(fixture);
    await fixture.componentInstance.copyFixture();
    expect(written).toEqual(['const raw = {"note":"```js\\nx```"};\nexpect(raw).toBeTruthy();\n']);
  });
});

describe('FormsFieldDetail', () => {
  function detail(call: Call) {
    const fixture = TestBed.createComponent(FormsFieldDetail);
    fixture.componentRef.setInput('form', form);
    fixture.componentRef.setInput('node', form.root.children![0]);
    fixture.componentRef.setInput('rpc', fakeClient(call));
    document.body.append(fixture.nativeElement);
    return fixture;
  }

  it('shows a failure with Try again when the field explain call fails', async () => {
    const fixture = detail(fail);
    await settle(fixture);
    expect(text(fixture)).toContain('Could not explain this field');
    expect((fixture.nativeElement as HTMLElement).querySelector('[aria-busy="true"]')).toBeNull();
  });

  it("drops the previous field's text while the next field loads", async () => {
    const pending: ((value: string) => void)[] = [];
    const fixture = detail((_, arg) =>
      arg['path'] === 'email'
        ? Promise.resolve('about email')
        : new Promise((resolve) => pending.push(resolve)),
    );
    await settle(fixture);
    expect(text(fixture)).toContain('about email');

    fixture.componentRef.setInput('node', form.root.children![1]);
    await settle(fixture);
    expect(text(fixture)).not.toContain('about email');
    expect(text(fixture)).toContain('Loading…');
    pending[0]('about name');
    await settle(fixture);
    expect(text(fixture)).toContain('about name');
  });

  it("keeps a late action reply out of the next field's status line", async () => {
    const pending: ((value: unknown) => void)[] = [];
    const fixture = detail((name) =>
      name === 'request-form-action'
        ? new Promise((resolve) => pending.push(resolve))
        : Promise.resolve('about'),
    );
    await settle(fixture);
    button(fixture, 'Touch').click();
    fixture.componentRef.setInput('node', form.root.children![1]);
    await settle(fixture);
    pending[0]({ ok: true, message: 'Touched email.' });
    await settle(fixture);
    const status = (fixture.nativeElement as HTMLElement).querySelector('p.status')!;
    expect(status.textContent?.trim()).toBe('');
  });

  it('still shows the reply of an action on the field that stays selected', async () => {
    const fixture = detail((name) =>
      name === 'request-form-action'
        ? Promise.resolve({ ok: true, message: 'Touched email.' })
        : Promise.resolve('about'),
    );
    await settle(fixture);
    button(fixture, 'Touch').click();
    await settle(fixture);
    const status = (fixture.nativeElement as HTMLElement).querySelector('p.status')!;
    expect(status.textContent?.trim()).toBe('Touched email.');
  });

  it('moves focus to its heading when it opens and emits closed from Close', async () => {
    const fixture = detail(() => Promise.resolve('about email'));
    let closed = 0;
    fixture.componentInstance.closed.subscribe(() => closed++);
    await settle(fixture);
    expect(document.activeElement?.id).toBe('forms-field-heading');
    button(fixture, 'Close details for email').click();
    expect(closed).toBe(1);
  });

  it('says why a redacted field has no Set editor and links to unmasking', async () => {
    const fixture = detail(() => Promise.resolve('about pin'));
    fixture.componentRef.setInput('node', field('pin', { redacted: 'input-type' }));
    await settle(fixture);
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('#field-value')).toBeNull();
    expect(text(fixture)).toContain('this field is redacted (password input)');
    const link = host.querySelector<HTMLAnchorElement>('a')!;
    expect(link.textContent).toContain('How to unmask it');
    expect(link.href).toContain('security/#opt-fields-in-or-out');
  });
});

describe('FormsInspector fields', () => {
  it('keeps the visible text of every row button in its accessible name', async () => {
    const named = { ...form, root: { ...form.root, key: 'signup' } };
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      fakeClient(() => Promise.resolve('about signup'), [named]),
    );
    await settle(fixture);
    const rows = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll('th button.field'),
      (row) => [row.textContent!.trim(), row.getAttribute('aria-label')!],
    );
    expect(rows[0]).toEqual(['signup', 'Show details for signup']);
    for (const [visible, name] of rows) expect(name).toContain(visible);
  });

  it('names the row button for what it does, toggles it, and closes the detail', async () => {
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      fakeClient(() => Promise.resolve('about email'), [form]),
    );
    document.body.append(fixture.nativeElement);
    await settle(fixture);
    const host = fixture.nativeElement as HTMLElement;
    const row = button(fixture, 'Show details for email');
    expect(row.getAttribute('aria-pressed')).toBe('false');

    row.click();
    await settle(fixture);
    expect(row.getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelector('app-forms-field-detail')).not.toBeNull();
    expect(document.activeElement?.id).toBe('forms-field-heading');

    row.click();
    await settle(fixture);
    expect(row.getAttribute('aria-pressed')).toBe('false');
    expect(host.querySelector('app-forms-field-detail')).toBeNull();

    row.click();
    await settle(fixture);
    button(fixture, 'Close details for email').click();
    await settle(fixture);
    expect(host.querySelector('app-forms-field-detail')).toBeNull();
    expect(document.activeElement).toBe(row);
  });

  it('clears the field path filter on Escape', async () => {
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput('rpc', fakeClient(fail, [form]));
    await settle(fixture);
    const box = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
      '.filters input[type="search"]',
    )!;
    box.value = 'email';
    box.dispatchEvent(new Event('input'));
    await settle(fixture);
    expect(fixture.componentInstance.filter()).toBe('email');
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle(fixture);
    expect(fixture.componentInstance.filter()).toBe('');
    expect(box.value).toBe('');
  });
});

describe('FormsInspector field filters', () => {
  async function mounted() {
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      fakeClient(() => Promise.resolve(''), [form]),
    );
    document.body.append(fixture.nativeElement);
    await settle(fixture);
    return fixture;
  }

  function search(fixture: ComponentFixture<FormsInspector>): HTMLInputElement {
    return (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
      '.filters input[type="search"]',
    )!;
  }

  function status(fixture: ComponentFixture<FormsInspector>): string {
    const region = (fixture.nativeElement as HTMLElement).querySelector('.panel p[role="status"]');
    return region?.textContent?.trim() ?? '';
  }

  it('offers Clear filters when the search and chips hide every field, and resets both', async () => {
    const fixture = await mounted();
    const input = search(fixture);
    input.value = 'nothing';
    input.dispatchEvent(new Event('input'));
    fixture.componentInstance.active.set(new Set(['dirty']));
    await settle(fixture);
    expect(text(fixture)).toContain('No field path matches "nothing".');
    expect(status(fixture)).toBe('');

    button(fixture, 'Clear filters').click();
    await settle(fixture);
    expect(fixture.componentInstance.filter()).toBe('');
    expect(fixture.componentInstance.active().size).toBe(0);
    expect(search(fixture).value).toBe('');
    expect(document.activeElement).toBe(search(fixture));
    expect(button(fixture, 'Show details for email')).toBeDefined();
    expect(status(fixture)).toBe('Filters cleared. Showing 3 fields.');
  });

  it('offers Clear filters when only a chip hides every field', async () => {
    const fixture = await mounted();
    const dirty = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLLabelElement>('.chips label'),
    ).find((label) => label.textContent?.trim() === 'Dirty')!;
    dirty.querySelector('input')!.click();
    await settle(fixture);
    expect(text(fixture)).toContain('No field matches the selected filters.');

    button(fixture, 'Clear filters').click();
    await settle(fixture);
    expect(fixture.componentInstance.active().size).toBe(0);
    expect(dirty.querySelector('input')!.checked).toBe(false);
  });

  it('shows no Clear filters while no filter is set', async () => {
    const fixture = await mounted();
    expect(() => button(fixture, 'Clear filters')).toThrow();
  });
});

describe('FormsInspector status pills', () => {
  // Backgrounds of the stylesheet rules that apply to an element, in source order.
  function backgrounds(element: Element): string[] {
    const found: string[] = [];
    for (const sheet of Array.from(document.styleSheets)) {
      for (const rule of Array.from(sheet.cssRules)) {
        if (!(rule instanceof CSSStyleRule) || !element.matches(rule.selectorText)) continue;
        const match = /background:\s*([^;]+);/.exec(rule.cssText);
        if (match) found.push(match[1].trim());
      }
    }
    return found;
  }

  it('gives the status badge on a selected row an opaque background', async () => {
    const invalid: CollectedForm = {
      ...form,
      root: {
        ...form.root,
        status: 'INVALID',
        children: [
          field('email', {
            status: 'INVALID',
            errors: [{ kind: 'required', message: 'Required' }],
          }),
          field('name', { status: 'PENDING' }),
          field('phone'),
        ],
      },
    };
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      fakeClient(() => Promise.resolve(''), [invalid]),
    );
    document.body.append(fixture.nativeElement);
    await settle(fixture);
    const host = fixture.nativeElement as HTMLElement;
    button(fixture, 'Show details for email').click();
    await settle(fixture);

    const row = host.querySelector('.fields tbody tr:has(.field[aria-pressed="true"])');
    const pills = [
      row?.querySelector('.badge[data-status="INVALID"]'),
      host.querySelector('.badge[data-status="PENDING"]'),
      host.querySelector('.badge[data-status="VALID"]'),
      host.querySelector('.form-item.active .count'),
    ];
    for (const pill of pills) {
      expect(pill).not.toBeNull();
      const applied = backgrounds(pill!);
      expect(applied.length).toBeGreaterThan(0);
      // A tint mixed with transparent lets the selected-row tint show through it.
      expect(applied.at(-1)).not.toContain('transparent');
    }
  });
});

describe('FormsInspector error summary', () => {
  it('opens the field of an entry on the Fields tab, clearing a filter that hides it', async () => {
    const invalid: CollectedForm = {
      ...form,
      root: {
        ...form.root,
        children: [
          field('email'),
          field('name', { status: 'INVALID', errors: [{ kind: 'required', message: 'required' }] }),
        ],
      },
      errorSummary: [{ path: 'name', kind: 'required', message: 'is required' }],
    };
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      fakeClient(() => Promise.resolve('about name'), [invalid]),
    );
    document.body.append(fixture.nativeElement);
    await settle(fixture);
    const host = fixture.nativeElement as HTMLElement;
    const inspector = fixture.componentInstance;
    inspector.filter.set('email');
    inspector.active.set(new Set(['dirty']));
    inspector.tab_.set('timeline');
    await settle(fixture);

    const entry = Array.from(host.querySelectorAll<HTMLButtonElement>('.summary-link')).find(
      (b) => b.textContent?.replace(/\s+/g, ' ').trim() === 'Show field name: is required required',
    );
    expect(entry).toBeDefined();
    entry!.click();
    await settle(fixture);

    expect(inspector.tab_()).toBe('fields');
    expect(inspector.filter()).toBe('');
    expect(inspector.active().size).toBe(0);
    expect(inspector.fieldPath()).toBe('name');
    expect(button(fixture, 'Show details for name').getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelector('app-forms-field-detail')).not.toBeNull();
    expect(document.activeElement?.id).toBe('forms-field-heading');
  });

  it('keeps a filter that already shows the field', async () => {
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      fakeClient(
        () => Promise.resolve(''),
        [{ ...form, errorSummary: [{ path: 'name', kind: 'required', message: 'is required' }] }],
      ),
    );
    document.body.append(fixture.nativeElement);
    await settle(fixture);
    const inspector = fixture.componentInstance;
    inspector.filter.set('nam');
    await settle(fixture);
    (fixture.nativeElement as HTMLElement)
      .querySelector<HTMLButtonElement>('.summary-link')!
      .click();
    await settle(fixture);
    expect(inspector.filter()).toBe('nam');
    expect(inspector.fieldPath()).toBe('name');
  });
});

describe('FormsInspector lint', () => {
  it('opens the field of a finding on the Fields tab with focus on the detail heading', async () => {
    const nested: CollectedForm = {
      ...form,
      root: {
        ...form.root,
        children: [
          field('email'),
          { ...field('address'), type: 'group', children: [field('address.zip')] },
        ],
      },
    };
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      fakeClient(
        (name) => Promise.resolve(name.includes('lint') ? lintFindings : 'about zip'),
        [nested],
      ),
    );
    document.body.append(fixture.nativeElement);
    await settle(fixture);
    const host = fixture.nativeElement as HTMLElement;
    const inspector = fixture.componentInstance;
    inspector.filter.set('email');
    inspector.tab_.set('lint');
    await settle(fixture);

    expect(host.querySelectorAll('app-forms-lint button.summary-link')).toHaveLength(1);
    button(fixture, 'Show field address.zip').click();
    await settle(fixture);

    expect(inspector.tab_()).toBe('fields');
    expect(inspector.filter()).toBe('');
    expect(inspector.fieldPath()).toBe('address.zip');
    expect(host.querySelector('app-forms-field-detail')).not.toBeNull();
    expect(document.activeElement?.id).toBe('forms-field-heading');
  });
});

describe('FormsInspector pick', () => {
  it('turns into Cancel picking and cancels from the button and Escape', async () => {
    const calls: Record<string, unknown>[] = [];
    const pending: ((value: unknown) => void)[] = [];
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      fakeClient(
        (_name, arg) => {
          calls.push(arg);
          if (arg['action'] === 'pick') return new Promise((resolve) => pending.push(resolve));
          return Promise.resolve({ ok: true, message: 'Picking cancelled.' });
        },
        [form],
      ),
    );
    document.body.append(fixture.nativeElement);
    await settle(fixture);
    const host = fixture.nativeElement as HTMLElement;

    button(fixture, 'Pick field on page').click();
    await settle(fixture);
    const cancel = button(fixture, 'Cancel picking');
    expect(cancel.getAttribute('aria-pressed')).toBe('true');
    cancel.click();
    await settle(fixture);
    expect(calls.at(-1)).toEqual({ action: 'cancel-pick', formId: form.id });
    pending.shift()!({ ok: false, error: 'Picking cancelled.' });
    await settle(fixture);
    expect(button(fixture, 'Pick field on page').getAttribute('aria-pressed')).toBe('false');
    expect(text(fixture)).toContain('Picking cancelled.');

    button(fixture, 'Pick field on page').click();
    await settle(fixture);
    calls.length = 0;
    host.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle(fixture);
    expect(calls).toEqual([{ action: 'cancel-pick', formId: form.id }]);
  });

  it('ignores the answer of a superseded pick', async () => {
    const pending: ((value: unknown) => void)[] = [];
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      fakeClient(() => new Promise((resolve) => pending.push(resolve)), [form]),
    );
    await settle(fixture);
    const inspector = fixture.componentInstance;
    void inspector.pick();
    void inspector.pick();
    await settle(fixture);
    pending[1]({ ok: true, formId: form.id, path: 'email' });
    await settle(fixture);
    pending[0]({ ok: false, error: 'Picking cancelled.' });
    await settle(fixture);
    expect(inspector.message()).toBe('Picked email.');
    expect(inspector.picking()).toBeNull();
  });
});

describe('FormsInspector redaction', () => {
  it('labels redacted fields in plain words', async () => {
    const secret: CollectedForm = {
      ...form,
      root: {
        ...form.root,
        children: [field('pinCode', { redacted: 'key', value: '[redacted]' })],
      },
    };
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      fakeClient(() => Promise.resolve(''), [secret]),
    );
    await settle(fixture);
    expect(text(fixture)).toContain('redacted: name looks secret');
    expect(text(fixture)).not.toContain('redacted (key)');
  });
});

describe('FormsWebMcp', () => {
  it('shows the tool, its inputs, changed required fields and recent calls', async () => {
    const fixture = TestBed.createComponent(FormsWebMcp);
    fixture.componentRef.setInput('tool', {
      name: 'sign_up',
      description: 'Create an account',
      status: 'registered',
      seen: 'register',
      inputs: ['name: string', 'age: number'],
      required: ['name'],
      requiredChanged: [{ path: 'age', now: true }],
      calls: [{ at: 0, ms: 12, outcome: 'failed', fields: ['name'], detail: 'name: is required' }],
    });
    await settle(fixture);
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('h3')?.textContent).toContain('WebMCP tool');
    expect(text(fixture)).toContain('sign_up');
    expect(text(fixture)).toContain('Create an account');
    expect(host.querySelectorAll('.inputs li')[0].textContent).toContain('required');
    expect(host.querySelectorAll('.inputs li')[1].textContent).not.toContain('required');
    expect(text(fixture)).toContain('is now required');
    expect(text(fixture)).toContain('submit failed');
    expect(text(fixture)).toContain('name: is required');
  });

  it('lists the fields that block schema inference', async () => {
    const fixture = TestBed.createComponent(FormsWebMcp);
    fixture.componentRef.setInput('tool', {
      name: 'book',
      description: '',
      status: 'failed',
      seen: 'error',
      error: 'schema',
      blocking: [{ path: 'when', reason: 'null' }],
    });
    await settle(fixture);
    expect(text(fixture)).toContain('not registered');
    expect(text(fixture)).toContain('when is null');
    expect(text(fixture)).toContain('No agent has called this tool');
  });

  it('says calls are not recorded for a tool registered before the inspector attached', async () => {
    const fixture = TestBed.createComponent(FormsWebMcp);
    fixture.componentRef.setInput('tool', {
      name: 'sign_up',
      description: '',
      status: 'registered',
      seen: 'list',
    });
    await settle(fixture);
    expect(text(fixture)).toContain('registered before the inspector attached');
    expect(text(fixture)).toContain('Calls are not recorded');
    expect(text(fixture)).not.toContain('No agent has called this tool');
  });

  it('says when the provider is set but the browser has no modelContext', async () => {
    const fixture = TestBed.createComponent(FormsWebMcp);
    fixture.componentRef.setInput('page', { modelContext: false, provided: true, tools: [] });
    fixture.componentRef.setInput('signalForm', true);
    await settle(fixture);
    expect(text(fixture)).toContain('the browser has no');
    fixture.componentRef.setInput('signalForm', false);
    await settle(fixture);
    expect(text(fixture).trim()).toBe('');
  });

  it('appears in the form detail of the inspector', async () => {
    const fixture = TestBed.createComponent(FormsInspector);
    const withTool: CollectedForm = {
      ...form,
      kind: 'signal',
      webMcp: {
        name: 'sign_up',
        description: 'Create an account',
        status: 'registered',
        seen: 'register',
      },
    };
    fixture.componentRef.setInput(
      'rpc',
      fakeClient(() => Promise.resolve(''), [withTool]),
    );
    document.body.append(fixture.nativeElement);
    await settle(fixture);
    expect(text(fixture)).toContain('WebMCP tool');
    expect(text(fixture)).toContain('sign_up');
  });
});

describe('FormsInspector WebMCP tools not linked to a form', () => {
  const unlinked = {
    name: 'search_flights',
    description: 'Find flights',
    status: 'registered' as const,
    seen: 'register' as const,
    inputs: ['from: string'],
    required: ['from'],
  };

  afterEach(() => scopeToPage(null));

  it('lists them in their own section, with what the per-form block shows', async () => {
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      stateClient({
        forms: [form],
        webMcp: [{ pageId: 'p1', modelContext: true, tools: [unlinked] }],
      }),
    );
    document.body.append(fixture.nativeElement);
    await settle(fixture);
    const host = fixture.nativeElement as HTMLElement;
    const section = host.querySelector('app-forms-webmcp-others section')!;
    expect(section.querySelector('h2')?.textContent).toContain('Other WebMCP tools');
    expect(section.textContent).toContain('search_flights');
    expect(section.textContent).toContain('Find flights');
    expect(section.querySelector('.inputs li')?.textContent).toContain('required');
    expect(section.textContent).toContain('No agent has called this tool');
  });

  it('shows them when the page has no form, and gives each tool a unique name', async () => {
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      stateClient({
        webMcp: [
          {
            pageId: 'p1',
            modelContext: true,
            tools: [unlinked, { ...unlinked, name: 'book_hotel', inputs: undefined }],
          },
        ],
      }),
    );
    document.body.append(fixture.nativeElement);
    await settle(fixture);
    const host = fixture.nativeElement as HTMLElement;
    expect(text(fixture)).toContain('No forms on the page yet');
    const tools = Array.from(host.querySelectorAll('app-forms-webmcp-others .webmcp'));
    expect(tools).toHaveLength(2);
    const ids = Array.from(host.querySelectorAll('[id]'), (el) => el.id);
    expect(new Set(ids).size).toBe(ids.length);
    const names = tools.map((tool) =>
      tool
        .getAttribute('aria-labelledby')!
        .split(' ')
        .map((id) => host.querySelector(`#${id}`)?.textContent?.trim())
        .join(' '),
    );
    expect(names).toEqual(['WebMCP tool search_flights', 'WebMCP tool book_hotel']);
  });

  it('shows nothing when every tool is linked, and only the tools of the page it runs in', async () => {
    scopeToPage('p1');
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      stateClient({
        forms: [form],
        webMcp: [
          { pageId: 'p1', modelContext: true, tools: [] },
          { pageId: 'p2', modelContext: true, tools: [unlinked] },
        ],
      }),
    );
    await settle(fixture);
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('app-forms-webmcp-others section')).toBeNull();
    fixture.componentInstance.allPages.set(true);
    await settle(fixture);
    expect(host.querySelector('app-forms-webmcp-others section')?.textContent).toContain(
      'search_flights',
    );
  });
});

describe('FormsInspector setup errors', () => {
  afterEach(() => scopeToPage(null));

  it('lists them in a status notice, even when no form reached the list', async () => {
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      stateClient({
        setupErrors: [
          { pageId: 'p1', message: "NG01203: No value accessor for form control name: 'age'" },
        ],
      }),
    );
    await settle(fixture);
    const notice = (fixture.nativeElement as HTMLElement).querySelector('.setup-errors')!;
    expect(notice.getAttribute('role')).toBe('status');
    expect(notice.textContent).toContain('1 forms setup error');
    expect(notice.textContent).toContain('NG01203: No value accessor');
    expect(text(fixture)).toContain('No forms on the page yet');
  });

  it('shows only the errors of the page it runs in until All pages is checked', async () => {
    scopeToPage('p1');
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      stateClient({
        forms: [form, { ...form, id: 'signup@p2' }],
        setupErrors: [
          { pageId: 'p1', message: 'NG01050: one' },
          { pageId: 'p2', message: 'NG01050: two' },
        ],
      }),
    );
    await settle(fixture);
    const host = fixture.nativeElement as HTMLElement;
    const notice = () => host.querySelector('.setup-errors')?.textContent ?? '';
    expect(notice()).toContain('NG01050: one');
    expect(notice()).not.toContain('NG01050: two');
    expect(notice()).not.toContain('on page');
    fixture.componentInstance.allPages.set(true);
    await settle(fixture);
    expect(notice()).toContain('2 forms setup errors');
    expect(notice()).toContain('on page p2');
  });

  it('shows no notice without setup errors', async () => {
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput('rpc', stateClient({ forms: [form], setupErrors: [] }));
    await settle(fixture);
    expect((fixture.nativeElement as HTMLElement).querySelector('.setup-errors')).toBeNull();
  });
});

describe('FormsInspector selection', () => {
  it("does not hand a closed tab's selected form over to another tab's form with the same label", async () => {
    const login = (page: string): CollectedForm => ({
      ...form,
      id: `login@${page}`,
      label: 'Login',
    });
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      fakeClient(() => Promise.resolve('ok')),
    );
    document.body.append(fixture.nativeElement);
    await settle(fixture);
    const inspector = fixture.componentInstance;
    inspector.forms.set([login('a'), login('b')]);
    inspector.selectForm('login@a');
    await settle(fixture);
    expect(inspector.selected()?.id).toBe('login@a');

    inspector.forms.set([login('b')]);
    await settle(fixture);
    expect(inspector.selected()).toBeNull();
    expect(text(fixture)).toContain('This form is no longer on the page');
    expect(
      Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('button')).some(
        (b) => b.textContent?.trim() === 'Submit',
      ),
    ).toBe(false);
  });

  it('drops the armed confirmation, snapshot and field when the selection falls back to another form', async () => {
    const calls: Record<string, unknown>[] = [];
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      fakeClient((name, arg) => {
        if (name !== 'request-form-action') return Promise.resolve('');
        calls.push(arg);
        return Promise.resolve({ ok: true });
      }),
    );
    document.body.append(fixture.nativeElement);
    await settle(fixture);
    const inspector = fixture.componentInstance;
    const a: CollectedForm = { ...form, id: 'a@p1', label: 'A' };
    const b: CollectedForm = { ...form, id: 'b@p1', label: 'B' };
    inspector.forms.set([a, b]);
    await settle(fixture);
    expect(inspector.selected()?.id).toBe('a@p1');
    inspector.toggleField('email');
    inspector.snapshot.set('#1');
    inspector.confirmAct('reset');
    await settle(fixture);
    expect(button(fixture, 'Confirm reset')).toBeTruthy();

    inspector.forms.set([b]);
    await settle(fixture);
    expect(inspector.selected()?.id).toBe('b@p1');
    expect(inspector.armed()).toBeNull();
    expect(inspector.snapshot()).toBeNull();
    expect(inspector.fieldPath()).toBeNull();
    button(fixture, 'Reset').click();
    await settle(fixture);
    expect(calls).toEqual([]);
    expect(button(fixture, 'Confirm reset')).toBeTruthy();
  });

  it('says a form hidden by "All pages" is on another page, not gone', async () => {
    scopeToPage('p1');
    try {
      const fixture = TestBed.createComponent(FormsInspector);
      fixture.componentRef.setInput(
        'rpc',
        fakeClient(() => Promise.resolve('ok')),
      );
      document.body.append(fixture.nativeElement);
      await settle(fixture);
      const inspector = fixture.componentInstance;
      inspector.forms.set([
        { ...form, id: 'here@p1', label: 'Here' },
        { ...form, id: 'there@p2', label: 'There' },
      ]);
      inspector.selectForm('there@p2');
      await settle(fixture);
      expect(inspector.allPages()).toBe(true);
      expect(inspector.selected()?.id).toBe('there@p2');

      inspector.allPages.set(false);
      await settle(fixture);
      expect(inspector.missing()).toBeNull();
      expect(text(fixture)).not.toContain('This form is no longer on the page');
      expect(text(fixture)).toContain('This form is on another page');
      button(fixture, 'Show forms from all pages').click();
      await settle(fixture);
      expect(inspector.selected()?.id).toBe('there@p2');
    } finally {
      scopeToPage(null);
    }
  });
});

describe('FormsInspector timeline', () => {
  it('passes every kept event of the form to the timeline when limits.formTimeline is raised', async () => {
    const events: FormEvent[] = Array.from({ length: 300 }, (_, i) => ({
      formId: form.id,
      path: i < 50 ? 'name' : 'email',
      type: 'value',
      seq: i + 1,
      timestamp: 1000 + i,
    }));
    const rpc = {
      call: () => Promise.resolve('ok'),
      callEvent: () => Promise.resolve(),
      sharedState: () =>
        Promise.resolve({ value: () => ({ forms: [form], events }), on: () => () => {} }),
    };
    const client = {
      connectionMeta: { configs: { pangular: { limits: { formTimeline: 500 } } } },
      scope: () => ({ rpc }),
    } as unknown as DevframeRpcClient;
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput('rpc', client);
    document.body.append(fixture.nativeElement);
    await settle(fixture);
    fixture.componentInstance.tab_.set('timeline');
    await settle(fixture);
    expect(text(fixture)).toContain('Showing the latest 100 of 300 events');

    const host = fixture.nativeElement as HTMLElement;
    const search = host.querySelector<HTMLInputElement>('app-forms-timeline input[type="search"]')!;
    search.value = 'name';
    search.dispatchEvent(new Event('input'));
    await settle(fixture);
    expect(text(fixture)).toContain('50 of 300 events');
    expect(host.querySelectorAll('.events li')).toHaveLength(50);
  });
});

describe('FormsTimeline', () => {
  it('leaves the Record details checkbox on the reported state until the page confirms', async () => {
    const fixture = TestBed.createComponent(FormsTimeline);
    fixture.componentRef.setInput('events', []);
    fixture.componentRef.setInput('recording', false);
    document.body.append(fixture.nativeElement);
    const emitted: boolean[] = [];
    fixture.componentInstance.record.subscribe((on) => emitted.push(on));
    await settle(fixture);
    const box = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
      '.record input[type="checkbox"]',
    )!;
    box.click();
    await settle(fixture);
    expect(emitted).toEqual([true]);
    expect(box.checked).toBe(false);

    fixture.componentRef.setInput('recording', true);
    await settle(fixture);
    expect(box.checked).toBe(true);
  });
});

describe('FormsFields inline editing', () => {
  function client(call: Call, meta: Record<string, unknown> = {}): DevframeRpcClient {
    const rpc = {
      call,
      callEvent: () => Promise.resolve(),
      sharedState: () => Promise.resolve({ value: () => ({ forms: [form] }), on: () => () => {} }),
    };
    return { connectionMeta: meta, scope: () => ({ rpc }) } as unknown as DevframeRpcClient;
  }

  it('edits the value, touched and dirty of a control in its row, then hands focus back', async () => {
    const calls: Record<string, unknown>[] = [];
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      client((name, arg) => {
        if (name === 'request-form-action') calls.push(arg);
        return Promise.resolve({ ok: true, message: 'Done.' });
      }),
    );
    document.body.append(fixture.nativeElement);
    await settle(fixture);
    const host = fixture.nativeElement as HTMLElement;
    const edit = button(fixture, 'Edit email');
    expect(edit.getAttribute('aria-expanded')).toBe('false');

    edit.click();
    await settle(fixture);
    expect(edit.getAttribute('aria-expanded')).toBe('true');
    const input = host.querySelector<HTMLInputElement>('#forms-inline-value')!;
    expect(input.value).toBe('x');
    expect(document.activeElement).toBe(input);

    input.value = 'a@b.c';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await settle(fixture);
    expect(calls.at(-1)).toEqual({
      action: 'set-value',
      formId: form.id,
      path: 'email',
      value: 'a@b.c',
      coerce: true,
      mode: 'user',
    });
    expect(host.querySelector('.edit-row [role="status"]')?.textContent).toContain('Done.');

    const [touched, dirty] = Array.from(
      host.querySelectorAll<HTMLInputElement>('.edit-row input[type="checkbox"]'),
    );
    touched.click();
    await settle(fixture);
    expect(calls.at(-1)).toEqual({ action: 'mark-touched', formId: form.id, path: 'email' });
    dirty.click();
    await settle(fixture);
    expect(calls.at(-1)).toEqual({ action: 'mark-dirty', formId: form.id, path: 'email' });

    button(fixture, 'Done').click();
    await settle(fixture);
    expect(host.querySelector('#forms-inline-editor')).toBeNull();
    expect(document.activeElement).toBe(edit);
  });

  it('puts a checkbox back when the page refuses the write', async () => {
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      client(() => Promise.resolve({ ok: false, error: 'No field at email.' })),
    );
    document.body.append(fixture.nativeElement);
    await settle(fixture);
    button(fixture, 'Edit email').click();
    await settle(fixture);
    const host = fixture.nativeElement as HTMLElement;
    const touched = host.querySelector<HTMLInputElement>('.edit-row input[type="checkbox"]')!;
    touched.click();
    await settle(fixture);
    expect(touched.checked).toBe(false);
    expect(text(fixture)).toContain('No field at email.');
  });

  it('turns Edit off when form writes are off', async () => {
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput(
      'rpc',
      client(fail, { configs: { pangular: { actions: { forms: false } } } }),
    );
    document.body.append(fixture.nativeElement);
    await settle(fixture);
    const edit = button(fixture, 'Edit email');
    expect(edit.disabled).toBe(true);
    expect(edit.getAttribute('aria-describedby')).toBe('forms-writes-off');
    const notes = [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll('[id="forms-writes-off"]'),
    ];
    expect(notes.length).toBeGreaterThan(0);
    for (const note of notes) {
      expect(note.textContent!.trim()).not.toBe('');
      expect(note.textContent).not.toContain('function');
      expect(note.textContent).not.toContain('[Input Signal');
    }
  });
});

describe('FormsWebMcp Try this tool', () => {
  const tool = {
    name: 'sign_up',
    description: 'Create an account',
    status: 'registered' as const,
    seen: 'register' as const,
    inputs: ['name: string', 'age: number'],
    schema: {
      type: 'object',
      properties: { name: { type: 'string' }, age: { type: 'number' } },
      required: ['name'],
    },
    calls: [{ at: 0, outcome: 'submitted', tried: true }],
  };

  it('shows the input schema, starts from a sample input and asks before it runs the tool', async () => {
    const calls: Record<string, unknown>[] = [];
    const fixture = TestBed.createComponent(FormsWebMcp);
    fixture.componentRef.setInput('tool', tool);
    fixture.componentRef.setInput('formId', 'signup@p1');
    fixture.componentRef.setInput(
      'rpc',
      fakeClient((_name, arg) => {
        calls.push(arg);
        return Promise.resolve({
          ok: true,
          message: 'The tool answered: Form submitted successfully',
        });
      }),
    );
    await settle(fixture);
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('.schema pre')?.textContent).toContain('"required"');
    expect(text(fixture)).toContain('tried from the panel');
    const input = host.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(JSON.parse(input.value)).toEqual({ name: '', age: 0 });
    expect(host.querySelector(`label[for="${input.id}"]`)?.textContent).toContain('Tool input');

    input.value = '{"name": "Ada", "age": 3}';
    input.dispatchEvent(new Event('input'));
    button(fixture, 'Try this tool').click();
    await settle(fixture);
    expect(calls).toEqual([]);
    button(fixture, 'Confirm try').click();
    await settle(fixture);
    expect(calls).toEqual([
      { action: 'try-webmcp', formId: 'signup@p1', value: { name: 'Ada', age: 3 }, confirm: true },
    ]);
    expect(text(fixture)).toContain('Form submitted successfully');
  });

  it('runs a confirmed try once and keeps the button off until it answers', async () => {
    const calls: Record<string, unknown>[] = [];
    let answer!: (value: unknown) => void;
    const fixture = TestBed.createComponent(FormsWebMcp);
    fixture.componentRef.setInput('tool', tool);
    fixture.componentRef.setInput('formId', 'signup@p1');
    fixture.componentRef.setInput(
      'rpc',
      fakeClient((_name, arg) => {
        calls.push(arg);
        return new Promise((resolve) => (answer = resolve));
      }),
    );
    await settle(fixture);
    button(fixture, 'Try this tool').click();
    await settle(fixture);
    button(fixture, 'Confirm try').click();
    await settle(fixture);
    expect(calls).toHaveLength(1);
    expect(button(fixture, 'Try this tool').disabled).toBe(true);
    // A second try while the first runs, armed again, sends nothing.
    fixture.componentInstance.armed.set(true);
    await fixture.componentInstance.tryTool();
    expect(calls).toHaveLength(1);
    answer({ ok: true, message: 'The tool answered: Form submitted successfully' });
    await settle(fixture);
    expect(text(fixture)).toContain('Form submitted successfully');
    expect(button(fixture, 'Confirm try').disabled).toBe(false);
  });

  it('refuses input that is not a JSON object', async () => {
    const fixture = TestBed.createComponent(FormsWebMcp);
    fixture.componentRef.setInput('tool', tool);
    fixture.componentRef.setInput('formId', 'signup@p1');
    fixture.componentRef.setInput('rpc', fakeClient(fail));
    await settle(fixture);
    const input = (fixture.nativeElement as HTMLElement).querySelector('textarea')!;
    input.value = '[1';
    input.dispatchEvent(new Event('input'));
    button(fixture, 'Try this tool').click();
    await settle(fixture);
    expect(text(fixture)).toContain('not valid JSON');
  });

  it('offers no Try for a tool without a form, and turns it off when form writes are off', async () => {
    const fixture = TestBed.createComponent(FormsWebMcp);
    fixture.componentRef.setInput('tool', tool);
    await settle(fixture);
    expect(text(fixture)).not.toContain('Try this tool');
    fixture.componentRef.setInput('formId', 'signup@p1');
    fixture.componentRef.setInput('rpc', {
      connectionMeta: { configs: { pangular: { actions: { forms: false } } } },
      scope: () => ({ rpc: {} }),
    } as unknown as DevframeRpcClient);
    await settle(fixture);
    expect(button(fixture, 'Try this tool').disabled).toBe(true);
  });
});

describe('FormsExportTest', () => {
  it('copies the Playwright test code and says when there is no history', async () => {
    const answers = [
      '_Labels, paths and values come from the page._\n\n```ts\ntest("x", async () => {});\n```',
      'No changes from a person, an agent or the panel are recorded for `Signup.form`.',
    ];
    const asked: Record<string, unknown>[] = [];
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: (value: string) => ((copied = value), Promise.resolve()) },
    });
    const fixture = TestBed.createComponent(FormsExportTest);
    fixture.componentRef.setInput('formId', 'Signup.form@p1');
    fixture.componentRef.setInput(
      'rpc',
      fakeClient((_name, arg) => {
        asked.push(arg);
        return Promise.resolve(answers.shift());
      }),
    );
    await settle(fixture);
    button(fixture, 'Copy Playwright test').click();
    await settle(fixture);
    expect(asked[0]).toEqual({ kind: 'playwright', form: 'Signup.form@p1' });
    expect(copied).toBe('test("x", async () => {});\n');
    expect(text(fixture)).toContain('Copied.');
    button(fixture, 'Copy Playwright test').click();
    await settle(fixture);
    expect(text(fixture)).toContain('No changes from a person');
  });

  it('names the download after the form', () => {
    expect(testFileName('SignupForm.form@p1')).toBe('signup-form-form.spec.ts');
    expect(testFileName('@p1')).toBe('form.spec.ts');
  });
});

describe('FormsInspector schema view', () => {
  const signalForm: CollectedForm = {
    id: 'profile@p1',
    kind: 'signal',
    owner: 'Profile',
    label: 'Profile.form',
    root: {
      ...field(''),
      type: 'group',
      rules: { tree: 1 },
      children: [
        field('name', { required: true, rules: { sync: 2 }, constraints: { minLength: 2 } }),
        field('promo', { hidden: true, hiddenBy: 'self', rules: { hidden: 1 } }),
        field('plain'),
      ],
    },
  };

  it('offers a Schema tab for a Signal Form with the rules of each field', async () => {
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput('rpc', fakeClient(fail, [signalForm, form]));
    document.body.append(fixture.nativeElement);
    await settle(fixture);
    const host = fixture.nativeElement as HTMLElement;
    const tab = host.querySelector<HTMLButtonElement>('#forms-tab-schema')!;
    expect(tab.textContent?.trim()).toBe('Schema');
    tab.click();
    await settle(fixture);
    const rows = Array.from(host.querySelectorAll('.schema tbody tr')).map((row) =>
      Array.from(row.querySelectorAll('th, td'))
        .map((cell) =>
          Array.from(cell.children)
            .map((part) => part.textContent?.trim())
            .join(', '),
        )
        .join(' | '),
    );
    expect(rows).toEqual([
      '(form), group | 1 cross-field rule |  | ',
      'name, control | required, 2 validators | minLength 2 | ',
      'promo, control | 1 hidden rule |  | hidden',
    ]);
  });

  it('hides the Schema tab for other forms and falls back to Fields', async () => {
    const fixture = TestBed.createComponent(FormsInspector);
    fixture.componentRef.setInput('rpc', fakeClient(fail, [signalForm, form]));
    document.body.append(fixture.nativeElement);
    await settle(fixture);
    fixture.componentInstance.tab_.set('schema');
    fixture.componentInstance.selectForm(form.id);
    await settle(fixture);
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('#forms-tab-schema')).toBeNull();
    expect(fixture.componentInstance.tab_()).toBe('fields');
  });
});
