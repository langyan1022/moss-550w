/** Pure interpretation of playback, correction, and confirmation commands. */
const PLAYBACK_TARGET = '(?:(?:当前(?:的)?|这(?:首|段|个))?(?:音乐|歌曲|歌|音频|视频|影片|短片|电影|播放器)|这(?:一)?首)';
const PLAYBACK_CONTROL = '(?:暂停|停一下|停一停|停下|停止|关掉|关闭|继续|恢复|接着)';
const PLAYBACK_VERB = '(?:播放|放|播)';
const PLAYBACK_MODIFIER = String.raw`\s*(?:一下|下)?\s*`;
const EXPLICIT_PLAYBACK_CONTROL = new RegExp(
  String.raw`^(?:(?:MOSS|莫斯|摩斯)\s*[,，、]\s*)?(?:(?:请你?|麻烦你?|帮我|给我|先|那就)\s*)*(?:` +
  String.raw`${PLAYBACK_CONTROL}(?:${PLAYBACK_VERB}(?:${PLAYBACK_MODIFIER}${PLAYBACK_TARGET})?|${PLAYBACK_MODIFIER}${PLAYBACK_TARGET})|` +
  String.raw`(?:把|将|让)?${PLAYBACK_TARGET}\s*(?:先)?${PLAYBACK_CONTROL}${PLAYBACK_VERB}?|` +
  String.raw`(?:别|不要|不用)(?:再|继续)?${PLAYBACK_VERB}\s*(?:这(?:一)?(?:首(?:歌曲|歌|曲子)?|段)了?|${PLAYBACK_TARGET}了|了)` +
  String.raw`)(?:一下|一会儿|一会)?(?:吧|啦)?\s*[。！!]?\s*$`, 'iu',
);
const REPLY_CORRECTION = /^(?:(?:MOSS|莫斯|摩斯)[\s,，、]+)?(?:(?:请你?|麻烦你?)\s*)?(?:先)?(?:停止(?:继续)?(?:当前的?|这轮的?|本轮的?)?(?:回答|回复)|别(?:继续)?(?:回答|回复)(?:了)?|取消(?:这轮|本轮|当前)(?:回答|回复)|算了)[\s,，、。;；!！]*(?:改问|我改问|改成问|换(?:一)?个问题)[\s,，、。:：;；!！]*(\S[\s\S]*\S)$/iu;

export const CALENDAR_DECISIONS = new Map([
  ['calendar_create', ['确认创建', '取消日程', '不创建了', '不用安排了']],
  ['calendar_reschedule', ['确认改期', '取消改期', '不改了']],
  ['calendar_cancel', ['确认取消', '保留这项日程', '保留日程', '不取消了']],
]);

export function isExplicitPlaybackControl(text) {
  return EXPLICIT_PLAYBACK_CONTROL.test((text || '').trim());
}

export function replacementQuestion(text) {
  const next = REPLY_CORRECTION.exec((text || '').trim())?.[1];
  return next && next.length <= 1200 && new TextEncoder().encode(next).length <= 2700 ? next : null;
}

export const calendarDecision = (turn) => CALENDAR_DECISIONS.get(turn?.desktop_confirmation?.action);
export const decisionWords = (text) => text.normalize('NFKC').trim().replace(/[。!]+$/u, '').trimEnd();
const commandAnswer = (text) => text.normalize('NFKC').replace(/^(?:MOSS|莫斯)[\s,、]+/iu, '')
  .replace(/[。!]+$/u, '').trim().replace(/^(?:请你?|麻烦你?)\s*/u, '').replace(/(?:吧|呀|啊|呗)$/u, '');

export function readDecision(text, turn, spoken) {
  const answer = decisionWords(text);
  const cmd = commandAnswer(text);
  const replyStop = /^(?:停止(?:回复|播报)|(?:先)?别(?:继续)?(?:说|播报)了|不用(?:继续)?说了|不要继续说了)$/u.test(cmd);
  if (replyStop && (cmd.includes('播报') ||
      (turn?.status !== 'thinking' && !(turn?.status === 'saving' && turn?.receipt)))) {
    return 'stop-speech';
  }
  if (!turn) return null;
  if (isExplicitPlaybackControl(text) && turn.source !== 'media' && !turn.media_in_flight) return null;
  const calendar = calendarDecision(turn);
  if (turn.status === 'pending') {
    const confirm = calendar?.[0] || (turn.desktop_confirmation ? '确认执行' : '确认保存');
    const allowed = spoken ? (calendar ? [confirm] : turn.desktop_confirmation ? [] : [confirm, '确认'])
      : [confirm, '确认', ...(calendar ? ['确认执行'] : [])];
    if (allowed.includes(answer)) return 'approve';
    if (calendar?.slice(1).includes(answer) || (!calendar && ['算了', '取消保存', '不保存了', '不用保存了', '别保存了'].includes(cmd))) {
      return 'cancel';
    }
  }
  if (turn.status === 'saving' && turn.desktop_confirmation && turn.desktop_confirmation.action !== 'powershell') {
    return null;
  }
  const wait = turn.status === 'thinking' && /^(?:先)?(?:停一下|等一下|等等|稍等一下)$/u.test(cmd);
  const stopTurn = /^(?:取消(?:这轮|本轮|当前请求|当前任务|操作|草稿)?|停止(?:这轮|本轮|当前请求|当前任务|回复)?)$/u.test(cmd);
  return (replyStop || wait || stopTurn) ? 'cancel' : null;
}

