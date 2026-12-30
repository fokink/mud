import type { IpcMessage } from '../../src/index.ts';

// Compile only: exercise the public union, including both result variants.
export function checkAttempts(send: (message: IpcMessage) => void): void {
  const request = {
    type: 'request',
    requestId: 'r1',
    connectionId: 'c1',
    method: 'look',
    payload: null,
    timeoutMs: 1000,
    replayCount: 0,
  } as const;
  const cancel = {
    type: 'cancel',
    requestId: 'r1',
    code: 'FRAMEWORK_TIMEOUT',
  } as const;
  const success = {
    type: 'result',
    requestId: 'r1',
    ok: true,
    result: null,
  } as const;
  const failure = {
    type: 'result',
    requestId: 'r1',
    ok: false,
    error: { code: 'INTERNAL_ERROR', message: 'failed' },
  } as const;

  send({ ...request, attemptId: 1 });
  send({ ...cancel, attemptId: 1 });
  send({ ...success, attemptId: 1 });
  send({ ...failure, attemptId: 1 });

  // @ts-expect-error -- a request must identify the admission
  send(request);
  // @ts-expect-error -- undefined is not a request attempt
  send({ ...request, attemptId: undefined });
  // @ts-expect-error -- a cancel cannot target a requestId alone
  send(cancel);
  // @ts-expect-error -- undefined is not a cancel target
  send({ ...cancel, attemptId: undefined });
  // @ts-expect-error -- every success must echo the attempt
  send(success);
  // @ts-expect-error -- undefined is not a success echo
  send({ ...success, attemptId: undefined });
  // @ts-expect-error -- every failure must echo the attempt
  send(failure);
  // @ts-expect-error -- undefined is not a failure echo
  send({ ...failure, attemptId: undefined });
}

export function checkNotices(send: (message: IpcMessage) => void): void {
  const target = { kind: 'connection', connectionId: 'c' } as const;
  send({
    type: 'notice',
    workId: 'w',
    // @ts-expect-error Autonomous events only name Sessions, never connections.
    events: [{ targets: [target], event: 'tick', payload: 1 }],
  });
  // @ts-expect-error A request cannot be used as a notice identity.
  send({ type: 'notice', requestId: 'r', attemptId: 1, events: [] });
  // @ts-expect-error Bare permissions are not valid without a generation and window.
  send({ type: 'grant' });
}
