import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  allowedTransitions,
  assertTransition,
  canTransition,
  isTaskState,
  isTerminal,
  InvalidTransitionError,
} from '../src/core/state-machine.js';

test('task states are the five agreed states', () => {
  assert.deepEqual(
    ['CREATED', 'RUNNING', 'WAITING_FOR_USER', 'COMPLETED', 'FAILED'].filter(
      (state) => isTaskState(state),
    ),
    ['CREATED', 'RUNNING', 'WAITING_FOR_USER', 'COMPLETED', 'FAILED'],
  );
  assert.equal(isTaskState('PAUSED'), false);
});

test('valid transitions are allowed', () => {
  assert.equal(canTransition('CREATED', 'RUNNING'), true);
  assert.equal(canTransition('RUNNING', 'WAITING_FOR_USER'), true);
  assert.equal(canTransition('WAITING_FOR_USER', 'RUNNING'), true);
  assert.equal(canTransition('RUNNING', 'COMPLETED'), true);
  assert.equal(canTransition('RUNNING', 'FAILED'), true);
});

test('invalid transitions are rejected', () => {
  assert.equal(canTransition('CREATED', 'COMPLETED'), false);
  assert.equal(canTransition('COMPLETED', 'RUNNING'), false);
  assert.equal(canTransition('FAILED', 'RUNNING'), false);
  assert.throws(() => assertTransition('CREATED', 'COMPLETED'), InvalidTransitionError);
});

test('terminal states accept no transition', () => {
  assert.equal(isTerminal('COMPLETED'), true);
  assert.equal(isTerminal('FAILED'), true);
  assert.equal(isTerminal('RUNNING'), false);
  assert.deepEqual(allowedTransitions('COMPLETED'), []);
});
