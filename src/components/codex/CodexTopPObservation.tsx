import type { TFunction } from 'i18next';
import type { ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { RoundTopP, TopPObservation } from '../../types/codexTopP';

const number = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 20 });
const sources = { json: 'JSON', completed: 'response.completed', created: 'response.created' };
const valid = (value?: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

function evidence(item: TopPObservation, t: TFunction) {
  const labels = [sources[item.source]];
  if (item.clientSet) labels.push(t('codex.topP.clientSet'));
  if (item.inherited) labels.push(t('codex.topP.inherited'));
  if (item.upstreamSet) labels.push(t('codex.topP.upstreamSet'));
  if (item.upstreamSet === false && (item.clientSet || item.inherited)) labels.push(t('codex.topP.omitted'));
  return labels.join(' · ');
}

/** Keep null slots and backend decisions intact. A combined check has only one drift notice. */
export function CodexTopPObservation({ observation, round, className = '', sampleDetail, children, t }: {
  observation?: TopPObservation | null;
  round?: RoundTopP | null;
  className?: string;
  sampleDetail?: boolean;
  children?: ReactNode;
  t: TFunction;
}) {
  const drift: string[] = [];
  const renderLine = (items: Array<TopPObservation | null | undefined>, label?: string, samples = false) => {
    if (!items.some(item => valid(item?.observed))) return null;
    const values: string[] = [];
    const conflicts: string[] = [];
    const references = new Set<string>();
    const origins = new Map<string, string[]>();
    items.forEach((item, index) => {
      if (!item || !valid(item.observed)) {
        values.push('—');
        return;
      }
      const name = samples ? t('codex.topP.sample', { index: index + 1 }) : label ?? '';
      values.push(number.format(item.observed));
      const origin = evidence(item, t);
      const names = origins.get(origin) ?? [];
      names.push(name);
      origins.set(origin, names);
      if (item.status === 'conflict') conflicts.push(name);
      if (item.status === 'drift') {
        drift.push(name);
        if (valid(item.reference)) references.add(number.format(item.reference));
      }
    });
    return <div className="codex-top-p-line">
      <strong>{label && `${label} · `}{t('codex.topP.observed', { value: values.join(' / ') })}</strong>
      {[...references].map(value => <span key={value}>{t('codex.topP.reference', { value })}</span>)}
      {[...origins].map(([origin, names]) => <span key={origin}>
        {origins.size > 1 && `${names.join(', ')} · `}{origin}
      </span>)}
      {conflicts.length > 0 && <span>
        {samples && `${conflicts.join(', ')} · `}{t('codex.topP.conflict')}
      </span>}
    </div>;
  };
  const single = observation && renderLine([observation]);
  const reasoning = round?.reasoning && renderLine([round.reasoning], t('codex.topP.reasoning'));
  const fingerprint = round?.fingerprint && renderLine(round.fingerprint, t('codex.topP.fingerprint'), true);
  if (!single && !reasoning && !fingerprint) return null;
  return <div className={`codex-top-p ${className}`}>
    {single}{reasoning}{fingerprint}
    {drift.length > 0 && !sampleDetail && <div className="codex-top-p-drift">
      <AlertTriangle size={14} aria-hidden="true" />
      <span>{!single && `${drift.join(', ')} · `}{t('codex.topP.drift')}</span>
    </div>}
    {children}
  </div>;
}
