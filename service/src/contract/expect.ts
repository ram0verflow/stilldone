import type { Expectation } from './types.js';

/** Describes an expectation in plain words for evidence records. */
export function describe(e: Expectation): string {
  switch (e.op) {
    case 'eq': return `= ${String(e.value)}`;
    case 'neq': return `≠ ${String(e.value)}`;
    case 'gte': return `≥ ${e.value}`;
    case 'lte': return `≤ ${e.value}`;
    case 'matches': return `matches /${e.value}/`;
    case 'nonEmpty': return 'not empty';
  }
}

/**
 * Compares an observed value with an expectation. Numbers are compared as
 * numbers when both sides parse; everything else is compared as trimmed text.
 */
export function satisfies(observed: unknown, e: Expectation): boolean {
  const text = observed === null || observed === undefined ? '' : String(observed).trim();
  switch (e.op) {
    case 'nonEmpty':
      return text.length > 0;
    case 'matches':
      return new RegExp(e.value).test(text);
    case 'gte':
    case 'lte': {
      const n = Number(text);
      if (text === '' || Number.isNaN(n)) return false;
      return e.op === 'gte' ? n >= e.value : n <= e.value;
    }
    case 'eq':
    case 'neq': {
      const same = equalLoose(text, e.value);
      return e.op === 'eq' ? same : !same;
    }
  }
}

function equalLoose(text: string, value: string | number | boolean): boolean {
  if (typeof value === 'number') {
    const n = Number(text);
    return text !== '' && !Number.isNaN(n) && n === value;
  }
  if (typeof value === 'boolean') {
    const t = text.toLowerCase();
    return value ? ['true', 't', '1', 'yes'].includes(t) : ['false', 'f', '0', 'no'].includes(t);
  }
  return text === value.trim();
}
