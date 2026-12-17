import {
  NER_EVAL_CORPUS,
  evaluateNer,
  evaluateRedaction,
  type NerEvalReport,
  type RedactionEvalReport,
} from '@northkeep/redact/dist/eval.js';
import {
  createLocalNerClient,
  type NerPassEvent,
} from '@northkeep/platform-mobile/dist/local-model/index.js';
import { getLocalModel } from './local-model';
import { createNLTaggerNerClient } from './nltagger-ner';

export interface NerPassDiagnostics {
  pass: string;
  calls: number;
  errors: number;
  totalMs: number;
  sampleRaw?: string;
  sampleError?: string;
}

export interface NerEvalDiagnostics {
  modelCalls: number;
  modelErrors: number;
  perPass: NerPassDiagnostics[];
  sampleError?: string;
  sampleRaw?: string;
}

export type OnDeviceNerEval =
  | {
      status: 'ok';
      backend: 'apple' | 'llama';
      label: string;
      report: NerEvalReport;
      diagnostics: NerEvalDiagnostics;
      ranAt: string;
    }
  | { status: 'unavailable'; reason: string };

export async function runOnDeviceNerEval(
  onProgress?: (done: number, total: number) => void,
): Promise<OnDeviceNerEval> {
  const resolution = await getLocalModel();
  if (!resolution.model) {
    return { status: 'unavailable', reason: resolution.reason };
  }
  const diagnostics: NerEvalDiagnostics = { modelCalls: 0, modelErrors: 0, perPass: [] };
  const byPass = new Map<string, NerPassDiagnostics>();
  const record = (event: NerPassEvent) => {
    diagnostics.modelCalls += 1;
    let d = byPass.get(event.pass);
    if (!d) {
      d = { pass: event.pass, calls: 0, errors: 0, totalMs: 0 };
      byPass.set(event.pass, d);
      diagnostics.perPass.push(d);
    }
    d.calls += 1;
    d.totalMs += event.ms;
    if (event.ok) {
      if (d.sampleRaw === undefined && event.raw !== undefined) {
        d.sampleRaw = event.raw.slice(0, 300);
      }
      if (diagnostics.sampleRaw === undefined && event.raw !== undefined) {
        diagnostics.sampleRaw = event.raw.slice(0, 400);
      }
    } else {
      diagnostics.modelErrors += 1;
      d.errors += 1;
      if (d.sampleError === undefined && event.error !== undefined) {
        d.sampleError = event.error;
      }
      if (diagnostics.sampleError === undefined && event.error !== undefined) {
        diagnostics.sampleError = event.error;
      }
    }
  };
  const client = createLocalNerClient(resolution.model, { onNerPass: record });
  const report = await evaluateNer(NER_EVAL_CORPUS, client, onProgress);
  return {
    status: 'ok',
    backend: resolution.model.backend,
    label: resolution.model.label,
    report,
    diagnostics,
    ranAt: new Date().toISOString(),
  };
}

export type OnDeviceRedactionEval =
  | { status: 'ok'; report: RedactionEvalReport; ranAt: string }
  | { status: 'unavailable'; reason: string };

export async function runOnDeviceRedactionEval(
  onProgress?: (done: number, total: number) => void,
): Promise<OnDeviceRedactionEval> {
  const client = createNLTaggerNerClient();
  if (!(await client.available())) {
    return {
      status: 'unavailable',
      reason: 'The on-device NLTagger name net is not available here (it ships with iOS only). Tier-1 stays the guaranteed floor.',
    };
  }
  const report = await evaluateRedaction(NER_EVAL_CORPUS, client, onProgress);
  return { status: 'ok', report, ranAt: new Date().toISOString() };
}
