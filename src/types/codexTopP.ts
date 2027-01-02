export interface TopPObservation {
  observed: number;
  source: 'json' | 'completed' | 'created';
  /** Missing request evidence is unknown. Only false means confirmed absent. */
  clientSet?: boolean;
  inherited?: boolean;
  upstreamSet?: boolean;
  reference?: number;
  status: 'observed' | 'within_reference' | 'drift' | 'conflict';
}

export interface RoundTopP {
  reasoning?: TopPObservation | null;
  fingerprint?: Array<TopPObservation | null> | null;
}
