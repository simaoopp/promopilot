import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {readAccessContext} from '../services/platform/accessDeadline.js';

function fixture() {
  const req = new EventEmitter(); req.res = new EventEmitter();
  let resolve, reject, signal;
  const promise = new Promise((yes, no) => {resolve = yes; reject = no;});
  const query = {abortSignal(value) {signal = value; return promise;}};
  return {req, query, resolve, reject, signal: () => signal};
}
function detached(req) {
  assert.equal(req.listenerCount('aborted'), 0);
  assert.equal(req.res.listenerCount('close'), 0);
}
test('permission RPC has a finite 12-second deadline even when its adapter ignores abort', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const f = fixture();
  const expected = assert.rejects(readAccessContext(f.req, f.query), {code:'ACCESS_CONTEXT_TIMEOUT',status:503});
  t.mock.timers.tick(11999); assert.equal(f.signal().aborted, false);
  t.mock.timers.tick(1); await expected;
  assert.equal(f.signal().aborted, true); detached(f.req);
  // Late upstream failures remain consumed, never unhandled.
  f.reject(new Error('late upstream failure')); await Promise.resolve();
});
test('successful context and upstream denials are passed through unchanged', async () => {
  for (const result of [{data:{organizationId:'synthetic-org',permissions:{'products.read':false}}},{error:{code:'42501'}}]) {
    const f = fixture();const pending = readAccessContext(f.req, f.query);
    f.resolve(result); assert.equal(await pending, result);detached(f.req);
  }
});
test('browser disconnect cancels only its own context request', async () => {
  for (const event of ['aborted','close']) {
    const f = fixture();const other = fixture();const second = readAccessContext(other.req, other.query);
    const expected = assert.rejects(readAccessContext(f.req, f.query), {code:'REQUEST_ABORTED',status:499});
    (event === 'close' ? f.req.res : f.req).emit(event);await expected;
    assert.equal(f.signal().aborted, true);assert.equal(other.signal().aborted, false);detached(f.req);
    other.resolve({data:null});await second;detached(other.req);
  }
});
test('an already disconnected request never starts the database query', async () => {
  const f = fixture();f.req.aborted = true;
  await assert.rejects(readAccessContext(f.req, f.query), {code:'REQUEST_ABORTED'});
  assert.equal(f.signal(), undefined);detached(f.req);
});
test('transport rejection preserves the error and releases listeners', async () => {
  const f = fixture();const error = new Error('synthetic transport error');
  const expected = assert.rejects(readAccessContext(f.req, f.query), value => value === error);
  f.reject(error);await expected;detached(f.req);
});
