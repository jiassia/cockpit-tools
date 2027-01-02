import { create } from 'zustand';
import {
  CODEX_PELICAN_DEFAULT_MODEL,
  isPelicanRunning,
  type BatchFingerprintConfig,
  type CodexPelicanBatch,
  type CodexPelicanProviderTarget,
  type CodexPelicanRequest,
  type CodexPelicanTestMode,
} from '../types/codexPelican';
import * as service from '../services/codexPelicanService';
import { mergePelicanSnapshot } from '../components/codex/pelican/pelicanState';

type View = 'setup' | 'results' | 'history' | 'monitor';
interface PelicanState {
  visible: boolean;
  pendingAccountPreviewId: string | null;
  openAccountPreview: (id: string) => void;
  takeAccountPreview: () => string | null;
  view: View;
  testMode: CodexPelicanTestMode;
  active: CodexPelicanBatch | null;
  activatedBatchId: string | null;
  batch: CodexPelicanBatch | null;
  selectedAccountIds: string[];
  sourceMode: 'accounts' | 'providers';
  providerTargets: CodexPelicanProviderTarget[];
  fingerprintOptions: BatchFingerprintConfig;
  fingerprintEffort: string;
  draft: Pick<CodexPelicanRequest, 'model' | 'effort' | 'concurrency'> & { prompt?: string };
  dismissedIds: Set<string>;
  starting: boolean;
  startSnapshots: Map<string, CodexPelicanBatch>;
  fingerprintReview: {
    accountId: string;
    identity?: string;
    previous: Pick<PelicanState, 'draft' | 'testMode' | 'sourceMode' | 'selectedAccountIds' | 'providerTargets'
      | 'fingerprintOptions' | 'fingerprintEffort'>;
  } | null;
  open: (accountIds?: string[]) => void;
  openFingerprintReview: (accountId: string, model: string, identity?: string) => boolean;
  openProviders: (targets: CodexPelicanProviderTarget[]) => void;
  setTestMode: (mode: CodexPelicanTestMode) => void;
  setSourceMode: (mode: 'accounts' | 'providers') => void;
  setSelectedAccountIds: (accountIds: string[]) => void;
  setProviderTargets: (targets: CodexPelicanProviderTarget[]) => void;
  updateFingerprintOptions: (options: Partial<BatchFingerprintConfig>) => void;
  setFingerprintEffort: (effort: string) => void;
  updateDraft: (draft: Partial<PelicanState['draft']>) => void;
  editBatch: (batch: CodexPelicanBatch) => void;
  show: (view: View) => void;
  minimize: () => void;
  receive: (batch: CodexPelicanBatch, activate?: boolean) => void;
  resumeBatch: (batch: CodexPelicanBatch) => void;
  start: (request: CodexPelicanRequest) => Promise<void>;
  showBatch: (batch: CodexPelicanBatch) => void;
  dismiss: (batchId: string) => Promise<void>;
}

export function fingerprintReviewBlock(state: PelicanState) {
  if (state.starting || isPelicanRunning(state.active)) return 'codex.topP.reviewBusy';
  if (state.visible && (state.view === 'setup' || state.view === 'monitor')) return 'codex.topP.reviewEditing';
  return null;
}

const leaveFingerprintReview = (state: PelicanState) => ({
  ...state.fingerprintReview?.previous, fingerprintReview: null,
});

export const useCodexPelicanStore = create<PelicanState>((set, get) => ({
  visible: false,
  pendingAccountPreviewId: null,
  openAccountPreview: id => {
    // The account page can mount after the result dialog has been minimized.
    set({ ...leaveFingerprintReview(get()), visible: false, pendingAccountPreviewId: id });
    window.dispatchEvent(new CustomEvent('app-request-navigate', { detail: 'codex' }));
  },
  takeAccountPreview: () => {
    const id = get().pendingAccountPreviewId;
    if (id) set({ pendingAccountPreviewId: null });
    return id;
  },
  view: 'setup',
  testMode: 'benchmark',
  active: null,
  activatedBatchId: null,
  batch: null,
  selectedAccountIds: [],
  sourceMode: 'accounts',
  providerTargets: [],
  fingerprintOptions: { image: false, tokenizer: false },
  fingerprintEffort: '',
  draft: { model: CODEX_PELICAN_DEFAULT_MODEL, effort: 'medium', concurrency: 3 },
  dismissedIds: new Set(),
  starting: false,
  startSnapshots: new Map(),
  fingerprintReview: null,
  openFingerprintReview: (accountId, model, identity) => {
    const state = get();
    if (!accountId.trim() || !model.trim() || fingerprintReviewBlock(state)) return false;
    const { draft, testMode, sourceMode, selectedAccountIds, providerTargets, fingerprintOptions, fingerprintEffort } = state;
    set({
      visible: true, view: 'setup', batch: null, testMode: 'fingerprint', sourceMode: 'accounts',
      selectedAccountIds: [accountId], providerTargets: [], draft: { ...draft, model },
      fingerprintReview: {
        accountId, identity,
        previous: { draft, testMode, sourceMode, selectedAccountIds, providerTargets, fingerprintOptions, fingerprintEffort },
      },
    });
    return true;
  },
  open: (accountIds) => {
    const active = get().active;
    const showResults = !!active && (accountIds === undefined || isPelicanRunning(active) || get().starting);
    set({
      visible: true,
      ...leaveFingerprintReview(get()),
      view: showResults ? 'results' : 'setup',
      batch: showResults ? active : null,
      ...(!showResults && accountIds ? { selectedAccountIds: accountIds, providerTargets: [], sourceMode: 'accounts' as const } : {}),
    });
  },
  openProviders: (targets) => {
    if (get().starting || isPelicanRunning(get().active)) {
      set({ ...leaveFingerprintReview(get()), visible: true, view: get().active ? 'results' : get().view, batch: get().active });
      return;
    }
    set({
      visible: true,
      ...leaveFingerprintReview(get()),
      view: 'setup',
      batch: null,
      sourceMode: 'providers',
      selectedAccountIds: [],
      providerTargets: targets.map((target) => ({ ...target })),
    });
  },
  setTestMode: (testMode) => set({ testMode }),
  setSourceMode: (sourceMode) => set({ sourceMode }),
  setSelectedAccountIds: (selectedAccountIds) => set({ selectedAccountIds }),
  setProviderTargets: (providerTargets) => set({ providerTargets }),
  updateFingerprintOptions: (options) =>
    set((state) => ({ fingerprintOptions: { ...state.fingerprintOptions, ...options } })),
  setFingerprintEffort: (fingerprintEffort) => set({ fingerprintEffort }),
  updateDraft: (draft) => set((state) => ({ draft: { ...state.draft, ...draft } })),
  editBatch: (batch) => {
    if (get().starting || isPelicanRunning(get().active) || isPelicanRunning(batch)) return;
    const accountIds = [...new Set(batch.items.filter((item) => !item.provider).map((item) => item.accountId))];
    const providerTargets = batch.items.flatMap((item) =>
      item.provider
        ? [{ providerId: item.provider.providerId, apiKeyId: item.provider.apiKeyId, model: item.provider.model }]
        : [],
    );
    const mode: CodexPelicanTestMode = batch.mode === 'fingerprint' ? 'fingerprint' : 'benchmark';
    set({
      visible: true,
      fingerprintReview: null,
      view: 'setup',
      batch: null,
      testMode: mode,
      selectedAccountIds: accountIds,
      sourceMode: accountIds.length > 0 ? 'accounts' : providerTargets.length > 0 ? 'providers' : 'accounts',
      providerTargets,
      fingerprintOptions: batch.fingerprint
        ? { image: Boolean(batch.fingerprint.image), tokenizer: Boolean(batch.fingerprint.tokenizer) }
        : { image: false, tokenizer: false },
      ...(mode === 'fingerprint' ? { fingerprintEffort: batch.effort || '' } : {}),
      draft: {
        ...(mode === 'benchmark' ? { prompt: batch.prompt } : {}),
        model: batch.model || CODEX_PELICAN_DEFAULT_MODEL,
        effort: mode === 'benchmark' ? (batch.effort || 'medium') : get().draft.effort,
        concurrency: batch.concurrency,
      },
    });
  },
  show: (view) => set(state => ({
    visible: true, view,
    ...(view !== 'setup' ? leaveFingerprintReview(state) : {}),
    ...(view === 'results' ? { batch: state.active } : {}),
  })),
  minimize: () => set(state => ({ visible: false, ...leaveFingerprintReview(state) })),
  receive: (batch, activate = true) => set((state) => {
    // A new batch can stream before its start invoke returns. Buffer those
    // revisions without letting them steal activation from the current batch.
    const pending = state.startSnapshots.get(batch.id);
    const startSnapshots = state.starting && (!pending || batch.revision >= pending.revision)
      ? new Map(state.startSnapshots).set(batch.id, batch) : state.startSnapshots;
    return {
      startSnapshots,
      ...(activate ? {
        active: mergePelicanSnapshot(
          state.active,
          batch,
          state.dismissedIds,
          state.active?.id === state.activatedBatchId ? state.activatedBatchId : null,
        ),
      } : {}),
      ...(state.batch?.id === batch.id && batch.revision >= state.batch.revision ? { batch } : {}),
    };
  }),
  resumeBatch: (batch) => set((state) => {
    const latest = [state.active, state.batch, state.startSnapshots.get(batch.id)].reduce<CodexPelicanBatch>((result, candidate) =>
      candidate?.id === batch.id && candidate.revision > result.revision ? candidate : result, batch);
    const dismissedIds = new Set(state.dismissedIds);
    dismissedIds.delete(batch.id);
    return { active: latest, activatedBatchId: batch.id, batch: latest, dismissedIds, visible: true, view: 'results',
      ...leaveFingerprintReview(state) };
  }),
  start: async (request) => {
    if (get().starting) return;
    set({ starting: true, startSnapshots: new Map() });
    try {
      const batch = await service.startPelican(request);
      get().resumeBatch(batch);
    } finally { set({ starting: false, startSnapshots: new Map() }); }
  },
  showBatch: (batch) => {
    const active = get().active;
    set({ ...leaveFingerprintReview(get()), view: 'results', visible: true,
      batch: active?.id === batch.id && active.revision > batch.revision ? active : batch });
  },
  dismiss: async (batchId) => {
    await service.dismissPelican(batchId);
    set((state) => ({
      ...leaveFingerprintReview(state),
      dismissedIds: new Set([...state.dismissedIds, batchId]),
      active: state.active?.id === batchId ? null : state.active,
      activatedBatchId: state.activatedBatchId === batchId ? null : state.activatedBatchId,
      batch: state.batch?.id === batchId ? null : state.batch,
      visible: false,
    }));
  },
}));
