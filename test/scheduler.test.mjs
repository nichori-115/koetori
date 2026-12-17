import test from 'node:test';
import assert from 'node:assert/strict';
import { ComputeScheduler, isCpuBackend, resolveThreads } from '../dist/main/scheduler.mjs';

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('isCpuBackend distinguishes CPU from GPU backends', () => {
  assert.equal(isCpuBackend(undefined), true);
  assert.equal(isCpuBackend(''), true);
  assert.equal(isCpuBackend('CPU'), true);
  assert.equal(isCpuBackend('cpu'), true);
  assert.equal(isCpuBackend('vulkan'), false);
  assert.equal(isCpuBackend('metal'), false);
  assert.equal(isCpuBackend('cuda'), false);
});

test('resolveThreads reserves audio headroom on low-core CPUs while honoring explicit values', () => {
  // 2-core VM/laptop: leave 1 core free for AudioWorklet/OS so recording never drops audio frames
  assert.equal(resolveThreads(0, 2, 4), 1);
  assert.equal(resolveThreads(0, 2, 2), 1);
  assert.equal(resolveThreads(0, 2), 1);
  assert.equal(resolveThreads(0, 1), 1);
  // 3-core / 4-core CPU: reserve 1 core for audio capture & UI
  assert.equal(resolveThreads(0, 3), 2);
  assert.equal(resolveThreads(0, 4, 4), 3);
  assert.equal(resolveThreads(0, 4), 3);
  // 8-logical / 4-physical laptop
  assert.equal(resolveThreads(0, 8, 4), 4);
  assert.equal(resolveThreads(0, 8), 4);
  // 16-logical / 8-physical desktop, capped at 8
  assert.equal(resolveThreads(0, 16, 8), 8);
  assert.equal(resolveThreads(0, 32, 16), 8);
  // Explicit user override is respected
  assert.equal(resolveThreads(3, 8, 4), 3);
  assert.equal(resolveThreads(6, 4), 6);
});

test('live ASR queue is bounded and drops the oldest waiting segment on overload', async () => {
  const sched = new ComputeScheduler({ maxLiveAsrQueue: 2, shouldShareCpu: () => true });
  const d1 = deferred();
  const ran = [];

  const p1 = sched.enqueueAsrLive(async () => { ran.push('1'); await d1.promise; return 'r1'; });
  const p2 = sched.enqueueAsrLive(async () => { ran.push('2'); return 'r2'; });
  const p3 = sched.enqueueAsrLive(async () => { ran.push('3'); return 'r3'; });
  // Queue already has [2, 3]; adding 4 evicts 2 (oldest waiting) so recent speech stays fresh.
  const p4 = sched.enqueueAsrLive(async () => { ran.push('4'); return 'r4'; });

  assert.deepEqual(await p2, { status: 'skipped' });
  assert.equal(sched.stats().asrLiveQueued, 2);

  d1.resolve();
  const [r1, r3, r4] = await Promise.all([p1, p3, p4]);
  assert.equal(r1.status, 'ok');
  assert.equal(r1.value, 'r1');
  assert.equal(r3.status, 'ok');
  assert.equal(r3.value, 'r3');
  assert.equal(r4.status, 'ok');
  assert.equal(r4.value, 'r4');
  assert.deepEqual(ran, ['1', '3', '4']);
});

test('shared CPU mode serializes ASR and MT and strictly prioritizes live ASR over live MT and offline', async () => {
  const sched = new ComputeScheduler({ shouldShareCpu: () => true });
  const gate = deferred();
  const order = [];
  let concurrent = 0;
  let maxConcurrent = 0;

  const track = (label, wait) => async () => {
    concurrent++;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    order.push(label);
    if (wait) await wait.promise;
    concurrent--;
    return label;
  };

  const pFirst = sched.enqueueAsrLive(track('asr-1', gate));
  const pOff = sched.enqueueAsrOffline(track('offline-asr'));
  const pOffMt = sched.enqueueMtOffline(track('offline-mt'));
  const pMt = sched.enqueueMtLive(track('live-mt'));
  const pLive2 = sched.enqueueAsrLive(track('asr-2'));
  const pCtrl = sched.enqueueAsrControl(track('ctrl'));

  gate.resolve();
  await Promise.all([pFirst, pOff, pOffMt, pMt, pLive2, pCtrl]);

  assert.equal(maxConcurrent, 1);
  assert.deepEqual(order, ['asr-1', 'ctrl', 'asr-2', 'live-mt', 'offline-asr', 'offline-mt']);
});

test('separate GPU/CPU mode allows ASR and MT to run concurrently', async () => {
  const sched = new ComputeScheduler({ shouldShareCpu: () => false });
  const asrGate = deferred();
  const mtGate = deferred();
  let bothActive = false;
  let asrIn = false;
  let mtIn = false;

  const pAsr = sched.enqueueAsrLive(async () => {
    asrIn = true;
    if (mtIn) bothActive = true;
    await asrGate.promise;
    asrIn = false;
    return 'a';
  });
  const pMt = sched.enqueueMtLive(async () => {
    mtIn = true;
    if (asrIn) bothActive = true;
    await mtGate.promise;
    mtIn = false;
    return 'm';
  });

  await Promise.resolve();
  assert.equal(bothActive, true);
  asrGate.resolve();
  mtGate.resolve();
  await Promise.all([pAsr, pMt]);
});

test('arriving live ASR cooperatively aborts an in-flight partial preview', async () => {
  const sched = new ComputeScheduler({ shouldShareCpu: () => true });
  let partialAborted = false;
  const partialGate = deferred();

  const pPartial = sched.tryAsrPartial(async (signal) => {
    signal.addEventListener('abort', () => {
      partialAborted = true;
      partialGate.resolve();
    });
    await partialGate.promise;
    return 'partial-text';
  });

  await Promise.resolve(); // let the partial actually enter fn()
  const pFinal = sched.enqueueAsrLive(async () => 'final-text');

  assert.equal(partialAborted, true);
  assert.deepEqual(await pPartial, { status: 'skipped' });
  const finalRes = await pFinal;
  assert.equal(finalRes.status, 'ok');
  assert.equal(finalRes.value, 'final-text');
});

test('live MT queue drops oldest on overload and clearLiveMt drains waiting items', async () => {
  const sched = new ComputeScheduler({ maxLiveMtQueue: 2, shouldShareCpu: () => true });
  const gate = deferred();

  const p1 = sched.enqueueMtLive(async () => { await gate.promise; return 't1'; });
  const p2 = sched.enqueueMtLive(async () => 't2');
  const p3 = sched.enqueueMtLive(async () => 't3');
  const p4 = sched.enqueueMtLive(async () => 't4');

  assert.deepEqual(await p2, { status: 'skipped' });
  assert.equal(sched.clearLiveMt(), 2);
  assert.deepEqual(await p3, { status: 'skipped' });
  assert.deepEqual(await p4, { status: 'skipped' });

  gate.resolve();
  const r1 = await p1;
  assert.equal(r1.status, 'ok');
  assert.equal(r1.value, 't1');
});

test('a rejected job never wedges subsequent queued jobs', async () => {
  const sched = new ComputeScheduler({ shouldShareCpu: () => true });
  await assert.rejects(
    sched.enqueueAsrLive(async () => { throw new Error('boom'); }),
    /boom/,
  );
  const next = await sched.enqueueAsrLive(async () => 'recovered');
  assert.equal(next.status, 'ok');
  assert.equal(next.value, 'recovered');
});
