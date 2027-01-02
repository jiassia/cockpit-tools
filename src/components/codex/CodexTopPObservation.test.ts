import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadHookModule } from '../../../tests/helpers/reactHookHarness';

const component = loadHookModule(new URL('./CodexTopPObservation.tsx', import.meta.url), {});
function render(props: Record<string, unknown>) {
  const t = (key: string, args?: { value?: string; index?: number }) =>
    args ? `${key} ${args.value ?? args.index}` : key;
  return renderToStaticMarkup(component.exports.CodexTopPObservation({ ...props, t }));
}

test('empty and invalid historical observations add nothing to the UI', () => {
  assert.equal(render({}), '');
  assert.equal(render({ round: { fingerprint: [null, null, null] } }), '');
  for (const observed of [null, '0', -1, 2, Infinity, NaN]) {
    assert.equal(render({ observation: { observed, source: 'json', status: 'observed' } }), '');
  }
});

test('Top P renders the server status without interpreting a reported value as a threshold', () => {
  const observation = { source: 'json', observed: 0.98, status: 'observed', upstreamSet: true };
  const html = render({ observation });
  assert.match(html, /topP\.observed 0\.98.*JSON.*topP\.upstreamSet/);
  assert.doesNotMatch(html, /topP\.(drift|reference|clientSet|inherited)/);
  const sample = { ...observation, status: 'drift', observed: 0.996, reference: 1, upstreamSet: false };
  const round = render({ round: { fingerprint: [sample, null, { ...sample, observed: 0 }] } });
  assert.match(round, /0\.996 \/ — \/ 0\.00/);
  assert.match(round, /topP\.sample 1.*topP\.sample 3/);
  assert.equal(round.match(/topP\.drift/g)?.length, 1);
});
