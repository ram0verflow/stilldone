import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describe, satisfies } from '../../src/contract/expect.js';

test('eq compares numbers as numbers and text as trimmed text', () => {
  assert.equal(satisfies('16', { op: 'eq', value: 16 }), true);
  assert.equal(satisfies(' 16.0 ', { op: 'eq', value: 16 }), true);
  assert.equal(satisfies('', { op: 'eq', value: 0 }), false);
  assert.equal(satisfies('ok ', { op: 'eq', value: 'ok' }), true);
  assert.equal(satisfies('OK', { op: 'eq', value: 'ok' }), false);
});

test('booleans accept Postgres spellings', () => {
  assert.equal(satisfies('t', { op: 'eq', value: true }), true);
  assert.equal(satisfies(true, { op: 'eq', value: true }), true);
  assert.equal(satisfies('f', { op: 'eq', value: true }), false);
  assert.equal(satisfies('no', { op: 'eq', value: false }), true);
});

test('neq is the opposite of eq', () => {
  assert.equal(satisfies('15', { op: 'neq', value: 16 }), true);
  assert.equal(satisfies('16', { op: 'neq', value: 16 }), false);
});

test('gte and lte reject non-numbers instead of passing them', () => {
  assert.equal(satisfies('1000', { op: 'gte', value: 1000 }), true);
  assert.equal(satisfies('999', { op: 'gte', value: 1000 }), false);
  assert.equal(satisfies('abc', { op: 'gte', value: 0 }), false);
  assert.equal(satisfies(null, { op: 'lte', value: 5 }), false);
  assert.equal(satisfies('5', { op: 'lte', value: 5 }), true);
});

test('matches and nonEmpty', () => {
  assert.equal(satisfies('PostgreSQL 16.4 on x86_64', { op: 'matches', value: '^PostgreSQL 16\\.' }), true);
  assert.equal(satisfies('PostgreSQL 14.12', { op: 'matches', value: '^PostgreSQL 16\\.' }), false);
  assert.equal(satisfies('  ', { op: 'nonEmpty' }), false);
  assert.equal(satisfies(undefined, { op: 'nonEmpty' }), false);
  assert.equal(satisfies('x', { op: 'nonEmpty' }), true);
});

test('describe gives plain words', () => {
  assert.equal(describe({ op: 'gte', value: 3 }), '≥ 3');
  assert.equal(describe({ op: 'nonEmpty' }), 'not empty');
  assert.equal(describe({ op: 'eq', value: 'ok' }), '= ok');
});
