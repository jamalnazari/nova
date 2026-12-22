import { TASK_STATES, type TaskState } from './contracts.js';

/**
 * Task state machine.
 *
 * CREATED -> RUNNING -> (WAITING_FOR_USER -> RUNNING) -> COMPLETED | FAILED
 *
 * Terminal states (COMPLETED, FAILED) accept no further transition.
 */
const TRANSITIONS: Record<TaskState, readonly TaskState[]> = {
  CREATED: ['RUNNING', 'FAILED'],
  RUNNING: ['WAITING_FOR_USER', 'COMPLETED', 'FAILED'],
  WAITING_FOR_USER: ['RUNNING', 'FAILED'],
  COMPLETED: [],
  FAILED: [],
};

export class InvalidTransitionError extends Error {
  readonly from: TaskState;
  readonly to: TaskState;

  constructor(from: TaskState, to: TaskState) {
    super(`Invalid state transition: ${from} -> ${to}`);
    this.name = 'InvalidTransitionError';
    this.from = from;
    this.to = to;
  }
}

export function isTaskState(value: string): value is TaskState {
  return (TASK_STATES as readonly string[]).includes(value);
}

export function canTransition(from: TaskState, to: TaskState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: TaskState, to: TaskState): void {
  if (!canTransition(from, to)) {
    throw new InvalidTransitionError(from, to);
  }
}

export function isTerminal(state: TaskState): boolean {
  return state === 'COMPLETED' || state === 'FAILED';
}

export function allowedTransitions(from: TaskState): readonly TaskState[] {
  return TRANSITIONS[from];
}
