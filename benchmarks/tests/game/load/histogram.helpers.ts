import { Histogram } from '../../../game/load/support.ts';
import type { HistogramJson } from '../../../game/load/support.ts';

export function histogramJson(samplesNs: readonly number[]): HistogramJson {
  const histogram = new Histogram();
  for (const sample of samplesNs) {
    histogram.record(sample);
  }
  return histogram.toJson();
}
