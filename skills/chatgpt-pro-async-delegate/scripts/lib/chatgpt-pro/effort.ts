import type { EffortInferenceResult, ProTaskEffortMode } from './types';

type EffortRule = {
  label: string;
  weight: number;
  patterns: RegExp[];
};

const EXTENDED_RULES: EffortRule[] = [
  {
    label: 'deep-research',
    weight: 3,
    patterns: [/深度调研/u, /深度研究/u, /深度分析/u, /深入研究/u, /in-depth research/i, /deep research/i],
  },
  {
    label: 'high-intensity-thinking',
    weight: 3,
    patterns: [/高强度思考/u, /特别复杂/u, /非常复杂/u, /extremely complex/i, /high[- ]intensity/i],
  },
  {
    label: 'explicit-depth',
    weight: 2,
    patterns: [/非常深入/u, /尽可能深入/u, /尽量深入/u, /完整论证/u, /研究级/u, /as deep as possible/i],
  },
  {
    label: 'broad-scope',
    weight: 1,
    patterns: [/多维度/u, /全面分析/u, /系统性/u, /全面调研/u, /trade[- ]offs/i, /architecture review/i],
  },
];

export function inferEffort(prompt: string, mode: ProTaskEffortMode): EffortInferenceResult {
  if (mode === 'standard' || mode === 'extended') {
    return {
      effort: mode,
      source: 'explicit',
      signals: ['explicit-cli-override'],
    };
  }

  const normalized = prompt.replace(/\s+/g, ' ').trim();
  let score = 0;
  const signals: string[] = [];

  for (const rule of EXTENDED_RULES) {
    if (rule.patterns.some((pattern) => pattern.test(normalized))) {
      score += rule.weight;
      signals.push(rule.label);
    }
  }

  if (score >= 2) {
    return {
      effort: 'extended',
      source: 'inferred',
      signals,
    };
  }

  return {
    effort: 'standard',
    source: 'default',
    signals,
  };
}
