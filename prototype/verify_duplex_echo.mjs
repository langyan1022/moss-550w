// Deterministic Node checks for local echo gating, transcript matching, and realtime gain.
import assert from 'node:assert/strict';
import { createSlidingVoiceGate, isPlaybackEcho, computeRealtimeUplinkGain } from './fui/public/js/duplex-policy.js';
import { normalizeSpoken, newSpeechInPlayback } from './static/voice-wake.js';

let passed = 0;
function test(name, verify) {
  verify();
  passed += 1;
  console.log(`PASS ${passed}: ${name}`);
}
function near(actual, expected, tolerance = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);
}

test('default gate starts empty', () => {
  const gate = createSlidingVoiceGate();
  assert.deepEqual([gate.snapshot().hits, gate.snapshot().windowLength], [0, 0]);
});
test('default gate preserves its fixed threshold with omitted speaker RMS', () => {
  const result = createSlidingVoiceGate().push(0.025, { now: 1000 });
  assert.equal(result.voiced, true);
  assert.equal(result.echoFloorActive, false);
  near(result.dynamicThreshold, 0.024);
});
test('explicit zero speaker RMS preserves old behavior', () => {
  const result = createSlidingVoiceGate().push(0.025, { speakerRms: 0, now: 1000 });
  assert.equal(result.voiced, true);
  near(result.dynamicThreshold, 0.024);
});
test('array frame RMS is accepted', () => {
  const result = createSlidingVoiceGate().push(new Float32Array([0.03, -0.03]), { now: 1000 });
  near(result.rms, 0.03, 1e-8);
  assert.equal(result.voiced, true);
});
test('per-frame threshold override remains active', () => {
  const result = createSlidingVoiceGate().push(0.03, { threshold: 0.04, now: 1000 });
  assert.equal(result.voiced, false);
  near(result.dynamicThreshold, 0.04);
});
test('eight of ten voiced frames trigger barge-in', () => {
  const gate = createSlidingVoiceGate();
  for (let i = 0; i < 7; i += 1) assert.equal(gate.push(0.03, { now: 1000 + i }).triggered, false);
  gate.push(0, { now: 1007 });
  gate.push(0, { now: 1008 });
  assert.equal(gate.push(0.03, { now: 1009 }).triggered, true);
});
test('sliding window discards its oldest voiced frame', () => {
  const gate = createSlidingVoiceGate({ windowSize: 3, minHits: 3 });
  gate.push(0.03, { now: 1000 });
  gate.push(0, { now: 1001 });
  gate.push(0.03, { now: 1002 });
  assert.equal(gate.push(0.03, { now: 1003 }).hits, 2);
});
test('echoMatch clears the sliding window', () => {
  const gate = createSlidingVoiceGate();
  gate.push(0.03, { now: 1000 });
  const result = gate.push(0.1, { echoMatch: true, now: 1001 });
  assert.deepEqual([result.echoSuppressed, result.hits, result.windowLength], [true, 0, 0]);
});
test('speaker envelope raises the gate threshold', () => {
  const result = createSlidingVoiceGate().push(0.05, { speakerRms: 0.06, now: 1000 });
  assert.equal(result.echoFloorActive, true);
  assert.equal(result.voiced, false);
  near(result.dynamicThreshold, 0.096);
});
test('speaker floor respects a higher custom threshold', () => {
  const result = createSlidingVoiceGate().push(0.12, { speakerRms: 0.02, threshold: 0.13, now: 1000 });
  near(result.dynamicThreshold, 0.13);
  assert.equal(result.voiced, false);
});
test('speaker floor caps at 0.18', () => {
  const result = createSlidingVoiceGate().push(0.17, { speakerRms: 0.5, now: 1000 });
  near(result.dynamicThreshold, 0.18);
});
test('loud user speech passes the speaker floor immediately', () => {
  const result = createSlidingVoiceGate().push(0.15, { speakerRms: 0.06, now: 1000 });
  assert.equal(result.voiced, true);
});
test('loud speech still triggers eight-hit barge-in during playback', () => {
  const gate = createSlidingVoiceGate();
  let result;
  for (let i = 0; i < 8; i += 1) result = gate.push(0.16, { speakerRms: 0.06, now: 1000 + i });
  assert.equal(result.triggered, true);
});
test('speaker tail starts at the recent envelope', () => {
  const gate = createSlidingVoiceGate();
  gate.push(0, { speakerRms: 0.06, now: 1000 });
  near(gate.push(0, { speakerRms: 0, now: 1000 }).dynamicThreshold, 0.096);
});
test('speaker tail decays linearly halfway through 450 ms', () => {
  const gate = createSlidingVoiceGate();
  gate.push(0, { speakerRms: 0.06, now: 1000 });
  const result = gate.push(0, { speakerRms: 0, now: 1225 });
  assert.equal(result.echoFloorActive, true);
  near(result.dynamicThreshold, 0.0555);
});
test('speaker floor releases at 450 ms', () => {
  const gate = createSlidingVoiceGate();
  gate.push(0, { speakerRms: 0.06, now: 1000 });
  const result = gate.push(0.025, { now: 1450 });
  assert.equal(result.echoFloorActive, false);
  near(result.dynamicThreshold, 0.024);
  assert.equal(result.voiced, true);
});
test('subfloor speaker level does not activate echo floor', () => {
  const result = createSlidingVoiceGate().push(0.025, { speakerRms: 0.012, now: 1000 });
  assert.equal(result.echoFloorActive, false);
});
test('gate reset clears its speaker tail', () => {
  const gate = createSlidingVoiceGate();
  gate.push(0, { speakerRms: 0.06, now: 1000 });
  gate.reset();
  assert.equal(gate.push(0.025, { now: 1001 }).echoFloorActive, false);
});

const ref = ['今天北京天气晴朗，适合外出散步。'];
test('exact transcript substring is echo', () => {
  assert.deepEqual(isPlaybackEcho('北京天气晴朗', ref), { isEcho: true, reason: 'exact_substring', score: 1 });
});
test('truncated transcript is echo', () => {
  assert.equal(isPlaybackEcho('适合外出', ref).isEcho, true);
});
test('punctuation and whitespace normalize in both inputs', () => {
  assert.equal(isPlaybackEcho('北京，天气 晴朗！', ['北京天气晴朗']).reason, 'exact_substring');
});
test('NFKC full-width Latin text normalizes', () => {
  assert.equal(isPlaybackEcho('ＭＯＳＳ，开始导航', ['moss开始导航']).isEcho, true);
});
test('B站 and bilibili normalize to 哔哩哔哩', () => {
  assert.equal(isPlaybackEcho('打开B站', ['打开 bilibili']).reason, 'exact_substring');
});
test('MOSS and 莫斯 normalize to one alias', () => {
  assert.equal(isPlaybackEcho('moss已经准备好', ['莫斯已经准备好']).isEcho, true);
});
test('摩斯 also normalizes to MOSS', () => {
  assert.equal(isPlaybackEcho('摩斯', ['MOSS']).reason, 'exact_substring');
});
test('one-character ASR substitution passes two-gram containment', () => {
  assert.equal(isPlaybackEcho('北京今日天气', ['北京今天天气']).reason, 'bigram');
});
test('long transcript uses the 0.42 two-gram threshold', () => {
  assert.equal(isPlaybackEcho('ABCXEFYH', ['ABCDEFGH']).reason, 'bigram');
});
test('two-character ASR substitution passes LCS against one sentence', () => {
  const echo = isPlaybackEcho('甲乙错丁戊误', ['甲乙丙丁戊己']);
  assert.equal(echo.reason, 'lcs');
  near(echo.score, 4 / 6);
});
test('LCS can span a sliding pair of spoken sentences', () => {
  assert.equal(isPlaybackEcho('甲乙错丁戊误', ['甲乙丙', '丁戊己']).reason, 'lcs');
});
test('distinct request remains distinct', () => {
  assert.equal(isPlaybackEcho('帮我打开灯', ref).reason, 'distinct');
});
test('correction remains distinct', () => {
  assert.equal(isPlaybackEcho('嗯，换成上海', ref).isEcho, false);
});
test('another correction remains distinct', () => {
  assert.equal(isPlaybackEcho('对，改查深圳天气', ref).isEcho, false);
});
test('empty transcript remains distinct', () => {
  assert.deepEqual(isPlaybackEcho('', ref), { isEcho: false, reason: 'distinct', score: 0 });
});
test('one-character transcript cannot become echo', () => {
  assert.equal(isPlaybackEcho('今', ref).isEcho, false);
});
test('missing references cannot become echo', () => {
  assert.equal(isPlaybackEcho('北京天气', []).isEcho, false);
});
for (const command of ['停', '等一下', '别说了', '暂停', 'STOP!', 'wait']) {
  test(`hard stop ${command} is never echo`, () => {
    assert.deepEqual(isPlaybackEcho(command, [command]), { isEcho: false, reason: 'command_or_backchannel', score: 0 });
  });
}
for (const backchannel of ['嗯', '好的', '明白', '继续', '嗯，你继续']) {
  test(`backchannel ${backchannel} is never echo`, () => {
    assert.deepEqual(isPlaybackEcho(backchannel, [backchannel]), { isEcho: false, reason: 'command_or_backchannel', score: 0 });
  });
}

const gain = (micRms, speakerRms, now = 1000, lastSpeakerAt = 900) =>
  computeRealtimeUplinkGain({ micRms, speakerRms, now, lastSpeakerAt });
test('downlink bleed receives 0.15 gain', () => assert.equal(gain(0.03, 0.08), 0.15));
test('loud barge-in receives immediate 1.0 gain', () => assert.equal(gain(0.1, 0.08), 1));
test('mic at the floor passes unchanged', () => assert.equal(gain(0.084, 0.08), 1));
test('floor has 0.014 minimum', () => assert.equal(gain(0.013, 0.001), 0.15));
test('floor caps at 0.14', () => assert.equal(gain(0.139, 0.4), 0.15));
test('mic at capped floor passes unchanged', () => assert.equal(gain(0.14, 0.4), 1));
test('speaker tail at 349 ms still attenuates', () => assert.equal(gain(0.01, 0.003, 1249, 900), 0.15));
test('speaker tail ends after 350 ms', () => assert.equal(gain(0.01, 0.003, 1251, 900), 1));
test('silent active downlink retains the minimum echo floor', () => assert.equal(gain(0.001, 0), 0.15));
test('no downlink passes unchanged', () => assert.equal(gain(0.001, 0, 1000, 0), 1));
test('unset timestamp passes unchanged', () => assert.equal(gain(0.001, 0.08, 100, 0), 1));
test('future timestamp passes unchanged', () => assert.equal(gain(0.001, 0.08, 100, 101), 1));
test('wake normalization folds Latin case', () => assert.equal(normalizeSpoken('ＨＥＬＬＯ, World!'), 'helloworld'));
test('playback echo filter folds Latin case', () => assert.equal(newSpeechInPlayback('HELLO WORLD', ['hello world']), ''));
test('playback echo filter preserves a distinct mixed-case suffix', () => {
  assert.equal(newSpeechInPlayback('HELLO WORLD, Turn On Lights', ['hello world']), 'Turn On Lights');
});

assert.ok(passed >= 30);
console.log(`verify_duplex_echo: ${passed} deterministic tests passed`);
