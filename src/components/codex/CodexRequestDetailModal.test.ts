import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { deferred, loadHookModule, settlePromises } from '../../../tests/helpers/reactHookHarness';
import type { CodexLocalAccessRequestAttempt } from '../../types/codexLocalAccess';
import { useCodexPelicanStore, fingerprintReviewBlock } from '../../stores/useCodexPelicanStore';

async function mountRequest(
  attempts: CodexLocalAccessRequestAttempt[], tiers: Record<string, unknown> = {},
  clear?: (request: string, sequence: number) => Promise<void>,
  accounts: Record<string, unknown>[] = [], onClose = () => {},
) {
  const t = (key: string, args?: { value?: string }) => args?.value ? `${key} ${args.value}` : key;
  const useAccounts = Object.assign(() => accounts, { getState: () => ({ accounts }) });
  const modal = loadHookModule(new URL('./CodexRequestDetailModal.tsx', import.meta.url), {
    'react-dom': { createPortal: (view: unknown) => view },
    'react-i18next': { useTranslation: () => ({ t }) },
    '../../stores/useCodexAccountStore': { useCodexAccountStore: useAccounts },
    '../../stores/useCodexPelicanStore': {
      useCodexPelicanStore: Object.assign(
        (select: (state: ReturnType<typeof useCodexPelicanStore.getState>) => unknown) => select(useCodexPelicanStore.getState()),
        { getState: useCodexPelicanStore.getState },
      ),
      fingerprintReviewBlock,
    },
    '../../services/codexLocalAccessService': {
      getCodexLocalAccessRequestDetail: async (requestId: string) => ({ requestId, attempts, payloads: [] }),
      clearCodexLocalAccessRequestAffinity: clear,
    },
    '../../hooks/useEscClose': { useEscCloseTopmost() {} },
    '../../hooks/useModalFocusTrap': { useModalFocusTrap() {} },
    '../../hooks/useModalScrollLock': { useModalScrollLock() {} },
    '../DiagnosticDialog': { DiagnosticStatus: () => null, DiagnosticText: () => null },
    '../SingleSelectDropdown': { SingleSelectDropdown: () => null },
    './CodexOutputSpeed': { CodexOutputSpeed: () => null },
    './CodexRequestTimeoutHint': { CodexRequestTimeoutHint: () => null },
    './CodexCapabilityFallbackTrace': { CodexCapabilityFallbackTrace: () => null },
    './CodexAuthorizationFallbackTrace': { CodexAuthorizationFallbackTrace: () => null },
    './CodexRequestIdentityHeaders': { CodexRequestIdentityHeaders: () => null },
  }, { document: { body: {} } });
  modal.render(() => modal.exports.CodexRequestDetailModal({
    event: { requestId: 'example', success: true, ...tiers },
    maskAccountText: (name: string) => name,
    onClose,
  }));
  await settlePromises();
  return modal;
}

const drift = {
  observed: 0.98, reference: 1, source: 'completed', status: 'drift',
  clientSet: false, inherited: false, upstreamSet: false,
} as const;

test('Top P stays with the attempt even without a response model or stored payload', async () => {
  const html = await renderRequest([
    attempt(1), { ...attempt(2), topP: { observed: 0, status: 'observed', source: 'json', clientSet: true, upstreamSet: false } },
    { ...attempt(3), topP: { ...drift, status: 'conflict', observed: 1 } },
    { ...attempt(4), topP: { observed: 0.995, status: 'observed', source: 'created', inherited: true, upstreamSet: false } },
  ]);
  const rows = [...html.matchAll(/<li>([\s\S]*?)<\/li>/g)].map(match => match[1]);
  assert.doesNotMatch(rows[0], /codex\.topP/);
  assert.match(rows[1], /topP\.observed 0\.00.*JSON.*topP\.clientSet.*topP\.omitted/);
  assert.match(rows[2], /topP\.observed 1\.00.*topP\.conflict/);
  assert.match(rows[3], /topP\.observed 0\.995.*response\.created.*topP\.inherited.*topP\.omitted/);
  assert.doesNotMatch(html, /topP\.(drift|review)/);
});

function reviewButton(node: any): any {
  if (Array.isArray(node)) return node.map(reviewButton).find(Boolean);
  if (node?.type === 'button' && node.props.children === 'codex.topP.review') return node.props;
  return node?.props?.children && reviewButton(node.props.children);
}

test('a captured missing workspace detects an OAuth login change but independent authorization omits this header', async ctx => {
  const login = { id: 'second', email: 'same@example.invalid', created_at: 10 };
  const record = {
    ...attempt(1), startedAtMs: 20000, accountId: login.id, accountEmail: login.email,
    upstreamIdentityMetadataCaptured: true, modelId: 'gpt-6.3-astra', topP: drift,
  };
  for (const [authorizationRoute, workspace, captured, disabled] of [
    ['local_gateway', 'new-workspace', true, true],
    ['local_gateway', undefined, true, false],
    ['local_gateway', 'new-workspace', false, false],
    ['official', 'source-workspace', true, false],
  ] as const) {
    const modal = await mountRequest([{ ...record, authorizationRoute, upstreamIdentityMetadataCaptured: captured }],
      {}, undefined, [{ ...login, account_id: workspace }]);
    ctx.after(modal.unmount);
    const view = modal.flush();
    assert.equal(reviewButton(view).disabled, disabled);
    assert.equal(renderToStaticMarkup(view).includes('codex.topP.reviewUnavailable'), disabled);
  }
});

test('Top P review rechecks the login and busy state before closing, without starting a test', async ctx => {
  const store = useCodexPelicanStore;
  let closed = 0;
  let starts = 0;
  store.setState({ start: async () => { starts++; } });
  ctx.after(() => store.setState(store.getInitialState(), true));
  const login = { id: 'second', email: 'same@example.invalid', account_id: 'org-2' };
  const accounts = [{ ...login, id: 'first' }, login];
  const modelId = 'gpt-6.3-astra';
  const modal = await mountRequest([attempt(1), {
    ...attempt(2), accountId: login.id, accountEmail: login.email, upstreamChatgptAccountId: login.account_id, modelId, topP: drift,
  }], { accountId: 'first', modelId: 'alias' }, undefined, accounts, () => { closed++; });
  ctx.after(modal.unmount);
  const button = () => reviewButton(modal.flush());
  assert.match(renderToStaticMarkup(modal.flush()), /topP\.observed 0\.98.*topP\.reference 1\.00.*topP\.drift/);
  const ready = button();
  assert.equal(ready.disabled, false);
  accounts.pop();
  ready.onClick();
  assert.equal(button().disabled, true);
  accounts.push({ ...login, account_id: 'changed' });
  assert.equal(button().disabled, true);
  accounts[1] = { ...login, email: 'changed@example.invalid' };
  assert.match(renderToStaticMarkup(modal.flush()), /topP\.reviewUnavailable/);
  for (const invalid of [{ auth_mode: 'apikey' }, { token_source_mode: 'chatgpt_web_session' }, { authorization_status: 'pending' }]) {
    accounts[1] = { ...login, ...invalid };
    assert.equal(button().disabled, true);
  }
  accounts[1] = login;
  store.setState({ starting: true });
  ready.onClick();
  assert.equal(button().disabled, true);
  assert.match(renderToStaticMarkup(modal.flush()), /topP\.reviewBusy/);
  assert.equal(closed, 0);
  store.setState({ starting: false });
  button().onClick();
  assert.equal(closed, 1);
  assert.deepEqual(store.getState().selectedAccountIds, ['second']);
  assert.equal(store.getState().draft.model, modelId);
  assert.equal(store.getState().testMode, 'fingerprint');
  store.getState().minimize();
  assert.equal(starts, 0);
});

async function renderRequest(attempts: CodexLocalAccessRequestAttempt[], tiers: Record<string, unknown> = {}) {
  const modal = await mountRequest(attempts, tiers);
  const html = renderToStaticMarkup(modal.flush());
  modal.unmount();
  return html;
}

function attempt(sequence: number, bytes?: number): CodexLocalAccessRequestAttempt {
  return {
    sequence, accountId: 'example', modelId: 'example', transport: 'http',
    startedAtMs: 0, latencyMs: 1, success: true, upstreamRequestBytes: bytes,
  };
}

test('keeps the upstream failure separate from a subsequent local rejection', async () => {
  const failed = { ...attempt(1), status: 504, success: false, errorCategory: 'upstream_connect_timeout' };
  const result = await renderRequest([{
    ...failed,
    clientOutcome: { status: 429, code: 'usage_limit_reached', localRejection: true },
  }], { success: false });
  assert.match(result, /requestDiagnostics\.localOutcome HTTP 429.*usage_limit_reached/);
  assert.match(result, /<li>.*HTTP 504.*<\/li>/);
  assert.doesNotMatch(await renderRequest([failed]), /requestDiagnostics\.(localOutcome|clientOutcome)/);
});

test('shows recorded upstream sizes on their own attempts without a client size breakdown', async () => {
  const html = await renderRequest([attempt(1, 512), attempt(2, 2048), attempt(3), attempt(4, 0)]);
  const rows = [...html.matchAll(/<li>([\s\S]*?)<\/li>/g)].map(match => match[1]);
  assert.deepEqual(rows.map(row => row.match(/\b[\d.]+ (?:B|KB)\b/g) ?? []), [
    ['512 B'], ['2.00 KB'], [], ['0 B'],
  ]);
});

test('only the attempt with a recorded quota shows the observation time', async () => {
  const note = '5h 72% · recorded 12-13 13:00';
  const html = await renderRequest([attempt(1), { ...attempt(2), accountQuotaNote: note }]);
  const rows = [...html.matchAll(/<li>([\s\S]*?)<\/li>/g)].map(match => match[1]);
  assert.deepEqual(rows.map(row => row.includes(note)), [false, true]);
});

test('keeps the client request size separate from the upstream attempt size', async () => {
  const first = attempt(1, 512);
  first.requestSize = { totalBytes: 640, inputBytes: 400, toolsBytes: 32, instructionsBytes: 80 };
  const html = await renderRequest([first]);
  assert.match(html, /codex\.requestDiagnostics\.requestBytes<\/span><strong>640 B<\/strong>/);
  assert.equal(html.split('512 B').length - 1, 1);
});

test('acceleration is uncertain only for an accelerated send and a default response', async () => {
  const hint = 'codex.apiService.logs.accelerationUnconfirmed';
  for (const [requestedServiceTier, responseServiceTier, shown] of [
    ['priority', 'default', true],
    ['ultrafast', 'default', true],
    ['default', 'default', false],
    ['priority', 'priority', false],
    ['ultrafast', '', false],
  ] as const) {
    assert.equal((await renderRequest([], { requestedServiceTier, responseServiceTier })).includes(hint), shown);
  }
  const adapted = (sentTier: string, reason: string) => renderRequest([], {
    requestedServiceTier: 'priority', responseServiceTier: 'default',
    serviceTierAdaptation: { requestedTier: 'priority', sentTier, reason },
  });
  assert.ok(!(await adapted('default', 'official_default_only')).includes(hint));
  assert.ok((await adapted('ultrafast', 'member_speed')).includes(hint));
});

test('separates client mode, configuration updates and actual sends without recording bodies', async () => {
  const first = attempt(1);
  first.clientReasoning = { mode: 'persistent', source: 'persistent', configurationEffort: 'high' };
  first.upstreamReasoning = { mode: 'disabled', source: 'effort' };
  const second = attempt(2);
  second.clientReasoning = first.clientReasoning;
  second.upstreamReasoning = { mode: 'unspecified' };
  const html = await renderRequest([first, second, { ...attempt(3), upstreamReasoning: { mode: 'unknown' } }]);
  assert.equal(html.split('codex.requestDiagnostics.reasoning.client').length - 1, 1);
  assert.match(html, /Persistent.*reasoning\.experimental\.persistent.*high.*configuration_update\.reasoning\.effort/);
  assert.match(html, /codex\.requestDiagnostics\.reasoning\.disabledHint/);
  const rows = [...html.matchAll(/<li>([\s\S]*?)<\/li>/g)].map(match => match[1]);
  assert.match(rows[0], /reasoning\.upstream.*disabled.*reasoning\.effort/);
  assert.doesNotMatch(rows[0], /Persistent/);
  assert.match(rows[1], /reasoning\.unspecified/);
  assert.match(rows[2], /reasoning\.unknown/);
  assert.match(html, /codex\.requestDiagnostics\.noPayloads/);
  const messages = await renderRequest([{ ...attempt(1), upstreamReasoning: { source: 'thinking', mode: 'disabled' } }]);
  assert.match(messages, /thinking\.type/);
  assert.doesNotMatch(messages, /reasoning\.disabledHint/);
  const old = await renderRequest([attempt(1)]);
  assert.doesNotMatch(old, /requestDiagnostics\.(reasoning|affinity)|Persistent/);
});

function releaseButton(node: any): any {
  if (Array.isArray(node)) return node.map(releaseButton).find(Boolean);
  if (node?.type === 'button' && node.props['aria-describedby'] === 'codex-request-affinity-hint') return node.props;
  return node?.props?.children && releaseButton(node.props.children);
}

test('only the last routed attempt can release a binding, once, without sending a request', async () => {
  const pending = deferred<void>();
  const sent: unknown[][] = [];
  const modal = await mountRequest([
    { ...attempt(1), sessionAffinity: { source: 'assigned', active: true } },
    { ...attempt(2), sessionAffinity: { source: 'reused', active: true } },
    { ...attempt(3), transport: 'preflight' },
  ], { success: false, httpStatus: 400 }, async (...args) => { sent.push(args); await pending.promise; });
  const view = modal.flush();
  const html = renderToStaticMarkup(view);
  assert.match(html, /affinity\.assigned.*affinity\.reused/);
  assert.equal(html.split('affinity.clear').length - 1, 1);
  const release = releaseButton(view);
  release.onClick();
  release.onClick();
  assert.equal(releaseButton(modal.flush()).disabled, true);
  assert.deepEqual(sent, [['example', 2]]);
  pending.resolve();
  await settlePromises();
  const after = modal.flush();
  assert.match(renderToStaticMarkup(after), /affinity\.cleared/);
  assert.ok(!releaseButton(after));
  assert.equal(sent.length, 1);
  modal.unmount();
});

test('inactive and unconfirmed bindings preserve evidence without offering a stale action', async () => {
  for (const [active, message] of [[false, 'affinity.inactive'], [undefined, 'requestDetail.affinityBusy']] as const) {
    const html = await renderRequest([{ ...attempt(2), sessionAffinity: { source: 'parent', active } }]);
    assert.match(html, /affinity\.parent/);
    assert.ok(html.includes(message));
    assert.doesNotMatch(html, /affinity\.clear/);
  }
});

test('reports stale binding errors inside the modal without claiming a release', async () => {
  const modal = await mountRequest([{ ...attempt(7), sessionAffinity: { source: 'pinned', active: true } }],
    {}, async () => { throw new Error('codex.localAccess.requestDetail.affinityChanged'); });
  releaseButton(modal.flush()).onClick();
  await settlePromises();
  const html = renderToStaticMarkup(modal.flush());
  assert.match(html, /role="alert".*requestDetail\.affinityChanged/);
  assert.doesNotMatch(html, /affinity\.cleared/);
  modal.unmount();
});
