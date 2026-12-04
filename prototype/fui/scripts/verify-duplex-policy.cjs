// Offline Node regression for MOSS v9.1 Sage-style local full-duplex policy primitives.
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function main() {
  const modPath = path.resolve(__dirname, '../public/js/duplex-policy.js');
  const {
    createOutputEpoch,
    isStatementSpeech,
    classifyPlaybackUtterance,
    createSlidingVoiceGate,
    createDeferredSpeakQueue,
  } = await import(pathToFileURL(modPath).href);

  // ── 1. output_epoch generation guard (drop stale in-flight WAV / captions) ──
  const epoch = createOutputEpoch();
  assert.equal(epoch.currentEpoch(), 0);
  const ep1 = epoch.nextEpoch();
  assert.equal(ep1, 1);
  assert.equal(epoch.isCurrent(ep1), true);
  assert.equal(epoch.isStale(0), true);

  // Simulate turn 1 WAV synthesis in flight, interrupted before delivery by turn 2
  const played = [];
  const deliverWav = (tag, wavEpoch) => {
    if (!epoch.isCurrent(wavEpoch)) return false;
    played.push(tag);
    return true;
  };
  const ep2 = epoch.nextEpoch();
  assert.equal(ep2, 2);
  assert.equal(deliverWav('stale-turn-1-wav', ep1), false);
  assert.equal(deliverWav('fresh-turn-2-wav', ep2), true);
  assert.deepEqual(played, ['fresh-turn-2-wav']);

  // Server epoch sync is strictly monotonic
  assert.equal(epoch.syncEpoch(5), 5);
  assert.equal(epoch.syncEpoch(3), 5);
  assert.equal(epoch.isCurrent(5), true);
  assert.equal(epoch.isCurrent(2), false);
  epoch.reset();
  assert.equal(epoch.syncEpoch(1), 1);
  assert.equal(epoch.isStale(5), true);

  // ── 2. Statement vs question/confirm detection & playback utterance classification (24 cases) ──
  assert.equal(isStatementSpeech('今天北京晴，最高气温二十二度。'), true);
  assert.equal(isStatementSpeech('需要我帮你定明天八点的闹钟吗？'), false);
  assert.equal(isStatementSpeech('请确认是否发送这条消息。'), false);
  assert.equal(isStatementSpeech('好不好'), false);

  const statementCases = [
    // Short backchannels -> in-place resume
    ['嗯', 'resume', true, false, 'backchannel'],
    ['嗯嗯', 'resume', true, false, 'backchannel'],
    ['嗯嗯。', 'resume', true, false, 'backchannel'],
    ['对', 'resume', true, false, 'backchannel'],
    ['好', 'resume', true, false, 'backchannel'],
    ['行', 'resume', true, false, 'backchannel'],
    ['明白', 'resume', true, false, 'backchannel'],
    ['继续', 'resume', true, false, 'backchannel'],
    ['你继续', 'resume', true, false, 'backchannel'],
    ['嗯，你继续', 'resume', true, false, 'backchannel'],
    ['文，你继续', 'resume', true, false, 'backchannel'],
    ['文，你继续。', 'resume', true, false, 'backchannel'],
    // Hard stops -> interrupt without submitting as new LLM prompt
    ['等一下', 'interrupt', false, false, 'stop_command'],
    ['等一下。', 'interrupt', false, false, 'stop_command'],
    ['停', 'interrupt', false, false, 'stop_command'],
    ['停止播报', 'interrupt', false, false, 'stop_command'],
    // Questions / corrections / "文" boundary / new requests -> interrupt & submit
    ['嗯？', 'interrupt', false, true, 'question'],
    ['嗯?', 'interrupt', false, true, 'question'],
    ['嗯，换成上海', 'interrupt', false, true, 'correction'],
    ['对，改查深圳天气', 'interrupt', false, true, 'correction'],
    ['文', 'interrupt', false, true, 'new_request'],
    ['文文', 'interrupt', false, true, 'new_request'],
    ['文，你继续查天气', 'interrupt', false, true, 'new_request'],
    ['你继续查天气', 'interrupt', false, true, 'new_request'],
  ];

  for (const [utterance, expAction, expResume, expSubmit, expKind] of statementCases) {
    const res = classifyPlaybackUtterance(utterance, { speakingStatement: true });
    assert.equal(res.action, expAction, `action mismatch for "${utterance}": got ${JSON.stringify(res)}`);
    assert.equal(res.resumeInPlace, expResume, `resumeInPlace mismatch for "${utterance}"`);
    assert.equal(res.shouldSubmit, expSubmit, `shouldSubmit mismatch for "${utterance}"`);
    assert.equal(res.kind, expKind, `kind mismatch for "${utterance}": got ${res.kind}`);
  }

  // During a question/confirmation prompt, "嗯"/"好" must interrupt & submit as user's answer
  for (const answer of ['嗯', '好', '对']) {
    const res = classifyPlaybackUtterance(answer, { speakingStatement: false });
    assert.equal(res.action, 'interrupt', `expected interrupt on question prompt for "${answer}"`);
    assert.equal(res.resumeInPlace, false);
    assert.equal(res.shouldSubmit, true);
  }
  const stopInQuestion = classifyPlaybackUtterance('等一下', { speakingStatement: false });
  assert.equal(stopInQuestion.action, 'interrupt');
  assert.equal(stopInQuestion.shouldSubmit, false);

  // Empty / punctuation-only input ignored
  assert.equal(classifyPlaybackUtterance('   。。。  ', { speakingStatement: true }).action, 'ignore');

  // ── 3. 8/10 sliding-window voiced-frame barge-in gate & echo exemption ──
  const gate = createSlidingVoiceGate({ windowSize: 10, minHits: 8, rmsThreshold: 0.024 });

  // 4 loud + 2 quiet syllable-gap + 4 loud => 8/10 hits -> triggered!
  const syllableDipSeq = [0.035, 0.04, 0.032, 0.029, 0.008, 0.011, 0.031, 0.038, 0.036, 0.033];
  let lastGate = null;
  for (let i = 0; i < syllableDipSeq.length; i += 1) {
    lastGate = gate.push(syllableDipSeq[i]);
    if (i < 9) assert.equal(lastGate.triggered, false, `should not trigger early at frame ${i}`);
  }
  assert.equal(lastGate.triggered, true);
  assert.equal(lastGate.hits, 8);
  assert.equal(lastGate.windowLength, 10);

  // Below threshold (7/10 voiced) must NOT trigger
  gate.reset();
  const sevenHits = [0.03, 0.03, 0.03, 0.03, 0.03, 0.03, 0.03, 0.01, 0.01, 0.01];
  for (const r of sevenHits) lastGate = gate.push(r);
  assert.equal(lastGate.triggered, false);
  assert.equal(lastGate.hits, 7);

  // Pure speaker echo suppression (10 loud frames marked echoMatch: true) must NEVER trigger
  gate.reset();
  for (let i = 0; i < 10; i += 1) {
    const res = gate.push(0.08, { echoMatch: true });
    assert.equal(res.triggered, false);
    assert.equal(res.echoSuppressed, true);
    assert.equal(res.hits, 0);
  }

  // Echo frame clears accumulated hits so carryover cannot falsely trigger
  gate.reset();
  for (let i = 0; i < 7; i += 1) gate.push(0.04);
  const echoRes = gate.push(0.05, { echoMatch: true });
  assert.equal(echoRes.hits, 0);
  const afterEcho = gate.push(0.04);
  assert.equal(afterEcho.hits, 1);
  assert.equal(afterEcho.triggered, false);

  // Raw Float32Array PCM frame input works identically
  gate.reset();
  const loudPcm = new Float32Array(1024).fill(0.04);
  let pcmRes = null;
  for (let i = 0; i < 8; i += 1) pcmRes = gate.push(loudPcm);
  assert.equal(pcmRes.triggered, true);
  assert.equal(pcmRes.hits, 8);

  // ── 4. Sage-style two-phase deferred speak queue (readyAt / idleAt / spokenAt & cancel silence) ──
  const dq = createDeferredSpeakQueue({ maxRemainingMs: 20 });
  assert.equal(dq.enqueue({ id: 'job-tokyo', text: '刚才查的东京天气有结果了。', readyAt: 1000 }), true);
  // Duplicate enqueue for same ID is ignored
  assert.equal(dq.enqueue({ id: 'job-tokyo', text: '重复投递', readyAt: 1050 }), false);
  assert.equal(dq.size(), 1);

  // Foreground still speaking -> stays queued
  assert.equal(dq.flushIfReady({ idle: false, remainingMs: 420, now: 1300 }), null);
  assert.equal(dq.size(), 1);

  // Idle observed, but remaining buffer is still 35ms (>= 20ms) -> records idleAt, waits
  assert.equal(dq.flushIfReady({ idle: true, remainingMs: 35, now: 2000 }), null);
  assert.equal(dq.size(), 1);
  assert.equal(dq.peek().idleAt, 2000);

  // Idle with remainingMs < 20ms -> flushes with all 3 timestamps recorded
  const spoken = dq.flushIfReady({ idle: true, remainingMs: 12, now: 2025 });
  assert.ok(spoken, 'expected deferred announcement to flush');
  assert.equal(spoken.id, 'job-tokyo');
  assert.equal(spoken.readyAt, 1000);
  assert.equal(spoken.idleAt, 2000);
  assert.equal(spoken.spokenAt, 2025);
  assert.equal(dq.size(), 0);
  const metrics = dq.getMetrics();
  assert.equal(metrics.length, 1);
  assert.equal(metrics[0].waitToIdleMs, 1000);
  assert.equal(metrics[0].waitToSpeakMs, 1025);

  // Explicit cancel keeps cancelled task silent (including late duplicate deliveries)
  assert.equal(dq.enqueue({ id: 'job-cancel', text: '待取消天气结果', readyAt: 3000 }), true);
  assert.equal(dq.cancel('job-cancel'), true);
  assert.equal(dq.size(), 0);
  assert.equal(dq.flushIfReady({ idle: true, remainingMs: 0, now: 3100 }), null);
  assert.equal(dq.enqueue({ id: 'job-cancel', text: '迟到重复天气结果', readyAt: 3200 }), false);
  assert.equal(dq.flushIfReady({ idle: true, remainingMs: 0, now: 3300 }), null);

  console.log('PASS: verify-duplex-policy (output_epoch, 28 utterance cases, 8/10 sliding gate + echo exempt, deferred queue 3-timestamps + cancel silence).');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
