import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { deferred, loadHookModule, settlePromises } from '../../../../tests/helpers/reactHookHarness';
import { useCodexPelicanStore } from '../../../stores/useCodexPelicanStore';
import { isFingerprintBatch, type CodexPelicanBatch } from '../../../types/codexPelican';
import { encodeGrayscalePng, wrapPromptLines } from './pelicanFingerprintImage';
import { extractFullCandidates } from './PelicanFingerprintCard';

test('fingerprint review opens one fresh account draft without overriding work in progress', t => {
  const store = useCodexPelicanStore;
  const reset = () => store.setState(store.getInitialState(), true);
  reset();
  t.after(reset);
  const model = 'gpt-6.2-sol';
  const batch = { id: 'earlier', status: 'running' } as CodexPelicanBatch;
  for (const blocked of [{ starting: true }, { active: batch }, { visible: true }]) {
    store.setState(blocked);
    const before = store.getState();
    assert.equal(before.openFingerprintReview('target', model), false);
    assert.equal(store.getState(), before);
    reset();
  }
  const draft = { model: 'previous', effort: 'high', prompt: 'saved prompt', concurrency: 4 };
  const completed = { ...batch, status: 'completed' as const };
  store.setState({
    draft, active: completed, batch: completed, selectedAccountIds: ['old'], sourceMode: 'providers',
    providerTargets: [{ providerId: 'example', apiKeyId: 'key', model: 'other' }],
  });
  assert.equal(store.getState().openFingerprintReview('target', model), true);
  const opened = store.getState();
  assert.equal(opened.visible, true);
  assert.equal(opened.view, 'setup');
  assert.equal(opened.testMode, 'fingerprint');
  assert.equal(opened.sourceMode, 'accounts');
  assert.equal(opened.batch, null);
  assert.equal(opened.active, completed);
  assert.deepEqual(opened.selectedAccountIds, ['target']);
  assert.deepEqual(opened.providerTargets, []);
  assert.deepEqual(opened.draft, { ...draft, model });
  opened.updateFingerprintOptions({ image: true, tokenizer: true });
  opened.setFingerprintEffort('high');
  opened.minimize();
  assert.equal(store.getState().visible, false);
  assert.equal(store.getState().fingerprintReview, null);
  assert.equal(store.getState().draft, draft);
  assert.deepEqual(store.getState().fingerprintOptions, { image: false, tokenizer: false });
  assert.equal(store.getState().fingerprintEffort, '');
  for (const view of ['history', 'monitor', 'results'] as const) {
    assert.equal(store.getState().openFingerprintReview('target', model), true);
    store.getState().show(view);
    const restored = store.getState();
    assert.equal(restored.fingerprintReview, null);
    assert.equal(restored.draft, draft);
    assert.equal(restored.sourceMode, 'providers');
    assert.deepEqual(restored.selectedAccountIds, ['old']);
    assert.deepEqual(restored.providerTargets, [{ providerId: 'example', apiKeyId: 'key', model: 'other' }]);
    restored.minimize();
  }
});

test('fingerprint cards preserve Top P sample indices and prefer same-index artifacts in details', async t => {
  const value = (observed: number) => ({ observed, source: 'json', status: 'observed' });
  const samples = [
    { index: 2, topP: null }, { index: 1, topP: { ...value(0.98), status: 'drift', reference: 1 } },
    { index: 0, topP: value(1) },
  ].map(sample => ({ ...sample, status: 'completed', expectedCount: 2, acceptedCount: 2 }));
  const details = [{ index: 1 }, { index: 0, topP: value(0.996) }, { index: 2 }];
  const pending = deferred<unknown>();
  let startedAt = 1;
  const h = loadHookModule(new URL('./PelicanFingerprintCard.tsx', import.meta.url), {
    'react-dom': { createPortal: (view: unknown) => view },
    'react-i18next': { useTranslation: () => ({
      t: (key: string, args?: { value?: string }) => args?.value ? `${key} ${args.value}` : key,
    }) },
    '../../../services/codexPelicanService': { artifactPelican: async () => pending.promise },
    '../../ModalErrorMessage': { useModalErrorState: () => ({ clear() {} }), ModalErrorMessage: () => null },
  }, { window: { document: { body: {} } } });
  t.after(h.unmount);
  const view = h.render(() => h.exports.PelicanFingerprintCard({
    batch: { id: 'record', model: 'model' }, item: { id: 'item', startedAt, status: 'completed', fingerprint: { samples, warnings: [] } },
    label: '***', mask: () => '***',
  }));
  assert.match(renderToStaticMarkup(view), /topP\.observed 1\.00 \/ 0\.98 \/ —/);
  const find = (node: any, key: string): any => {
    if (Array.isArray(node)) return node.map(child => find(child, key)).find(Boolean);
    const children = node?.props?.children;
    if (node?.type === 'button' && [children].flat().includes(key)) return node.props;
    return children && find(children, key);
  };
  find(view, 'pelican.fingerprint.inspectDetails').onClick();
  // The same batch and item IDs survive retries. Ignore the first run's late file read.
  startedAt++;
  h.flush();
  pending.resolve({ fingerprint: { samples: details, detectorSha256: '' } });
  await settlePromises();
  const retried = h.flush();
  assert.doesNotMatch(renderToStaticMarkup(retried), /0\.996|pelican\.fingerprint\.detailSamples/);
  find(retried, 'pelican.fingerprint.inspectDetails').onClick();
  await settlePromises();
  find(h.flush(), 'pelican.fingerprint.detailSamples').onClick();
  const html = renderToStaticMarkup(h.flush());
  assert.equal(html.match(/topP\.drift/g)?.length, 1);
  const rows = [...html.matchAll(/<details\b(.*?)<\/details>/g)].map(match => match[1]);
  assert.equal(rows.length, 3);
  assert.match(rows[0], /topP\.observed 0\.98/);
  assert.match(rows[1], /topP\.observed 0\.996/);
  assert.doesNotMatch(rows[2], /topP\.observed/);
});

test('wrapPromptLines preserves closing punctuation and wraps CJK and Latin text', () => {
  const measure = (text: string) => [...text].length * 10;
  const lines = wrapPromptLines('生成随机整数，不要排序。Hello world test', 80, measure);
  assert.ok(lines.length >= 3);
  for (const line of lines) {
    assert.ok(!/^[,.;:!?)\]}、。，．；：！？]/.test(line), `unexpected leading punctuation: ${line}`);
  }
});

test('encodeGrayscalePng produces a valid 8-bit grayscale PNG with matching IHDR', async () => {
  const width = 16;
  const height = 8;
  const gray = new Uint8Array(width * height);
  gray.fill(240);
  gray[0] = 16;
  const png = await encodeGrayscalePng(width, height, gray);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  assert.equal(view.getUint32(8), 13); // IHDR length
  assert.equal(String.fromCharCode(...png.subarray(12, 16)), 'IHDR');
  assert.equal(view.getUint32(16), width);
  assert.equal(view.getUint32(20), height);
  assert.equal(png[24], 8); // bit depth
  assert.equal(png[25], 0); // grayscale color type
  assert.equal(String.fromCharCode(...png.subarray(png.length - 8, png.length - 4)), 'IEND');
});

test('useCodexPelicanStore editBatch restores mixed fingerprint targets without provider placeholder IDs', (t) => {
  const store = useCodexPelicanStore;
  t.after(() => store.setState(store.getInitialState(), true));

  const mixedBatch: CodexPelicanBatch = {
    id: 'batch-fp-1',
    revision: 4,
    createdAt: 1700000000000,
    finishedAt: 1700000010000,
    status: 'completed',
    mode: 'fingerprint',
    fingerprint: { image: true, tokenizer: true },
    prompt: '',
    model: 'gpt-6-astra',
    effort: 'low',
    concurrency: 4,
    transport: 'fingerprint-mixed',
    items: [
      {
        id: 'item-1',
        accountId: 'codex_acc_1',
        accountEmail: 'a@example.com',
        status: 'completed',
        hasHtml: false,
      },
      {
        id: 'item-2',
        accountId: 'provider-fake-uuid',
        accountEmail: 'Relay A',
        status: 'completed',
        hasHtml: false,
        provider: {
          providerId: 'prov-1',
          apiKeyId: 'key-1',
          model: 'claude-sonnet-4-6',
          providerName: 'Relay A',
          apiKeyName: 'Key 1',
          baseUrl: 'https://relay.example.com/v1',
          wireApi: 'anthropic',
        },
      },
    ],
  };

  assert.equal(isFingerprintBatch(mixedBatch), true);
  assert.equal(store.getState().fingerprintEffort, '');
  store.getState().editBatch(mixedBatch);
  const next = store.getState();
  assert.equal(next.testMode, 'fingerprint');
  assert.deepEqual(next.selectedAccountIds, ['codex_acc_1']);
  assert.deepEqual(next.providerTargets, [
    { providerId: 'prov-1', apiKeyId: 'key-1', model: 'claude-sonnet-4-6' },
  ]);
  assert.deepEqual(next.fingerprintOptions, { image: true, tokenizer: true });
  assert.equal(next.fingerprintEffort, 'low');
  assert.equal(next.draft.effort, 'medium');
  assert.equal(next.draft.model, 'gpt-6-astra');
  assert.equal(next.draft.concurrency, 4);
});

test('extractFullCandidates prefers artifact full ranking and falls back to summary top candidates', () => {
  const summaryCandidates = [
    { modelId: 'gpt-6-astra', name: 'GPT-6 Astra', family: 'gpt', score: 0.91, probability: 0.95 },
  ];
  const fromSummary = extractFullCandidates(null, {
    phase: 'finished',
    imageMode: false,
    tokenizerEnabled: false,
    claimedModel: 'gpt-6-astra',
    responseModels: [],
    samples: [],
    usedOutputs: 3,
    candidates: summaryCandidates,
    warnings: [],
  });
  assert.deepEqual(fromSummary, summaryCandidates);

  const fromArtifact = extractFullCandidates({
    rawReply: '',
    html: null,
    fingerprint: {
      schemaVersion: 1,
      upstreamRevision: '9db0f219',
      detectorSha256: 'abc',
      bankBuiltAt: '2026-12-18',
      modelCount: 84,
      sampleCount: 4069,
      transportProfile: 'official_oauth',
      claimedModel: 'gpt-6-astra',
      samples: [],
      analysis: {
        candidates: [
          { modelId: 'm1', name: 'Model 1', family: 'f1', score: 1.2, probability: 0.8 },
          { modelId: 'm2', name: 'Model 2', family: 'f2', score: 0.4, probability: 0.2 },
        ],
      },
    },
  });
  assert.equal(fromArtifact.length, 2);
  assert.equal(fromArtifact[1].modelId, 'm2');
});

test('useCodexPelicanStore isolates opposite targets on fresh open and openProviders launches', (t) => {
  const store = useCodexPelicanStore;
  const reset = () => store.setState(store.getInitialState(), true);
  reset();
  t.after(reset);

  store.getState().openProviders([{ providerId: 'prov-1', apiKeyId: 'key-1', model: 'gpt-6-astra' }]);
  assert.equal(store.getState().sourceMode, 'providers');
  assert.equal(store.getState().providerTargets.length, 1);
  assert.deepEqual(store.getState().selectedAccountIds, []);

  // Switching tabs inside the open setup preserves mixed selections
  store.getState().setTestMode('fingerprint');
  store.getState().setSourceMode('accounts');
  store.getState().setSelectedAccountIds(['codex_acc_1']);
  assert.equal(store.getState().providerTargets.length, 1);
  assert.deepEqual(store.getState().selectedAccountIds, ['codex_acc_1']);

  // Explicit fresh account launch clears previous provider targets
  store.getState().minimize();
  store.getState().open(['codex_acc_2']);
  assert.equal(store.getState().sourceMode, 'accounts');
  assert.deepEqual(store.getState().selectedAccountIds, ['codex_acc_2']);
  assert.deepEqual(store.getState().providerTargets, []);

  // Explicit fresh provider launch clears previous account selections
  store.getState().minimize();
  store.getState().openProviders([{ providerId: 'prov-2', apiKeyId: 'key-2', model: 'claude-sonnet-4-6' }]);
  assert.equal(store.getState().sourceMode, 'providers');
  assert.deepEqual(store.getState().selectedAccountIds, []);
  assert.equal(store.getState().providerTargets.length, 1);
});
