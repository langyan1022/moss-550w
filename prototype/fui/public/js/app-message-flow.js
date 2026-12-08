/** Conversation submission, local weather context, and turn notifications for the console. */
import { createWeatherSubmissions, getDelegatedJob } from './weather-submission.js';

export function createAppMessageFlow({
  api, cityPicker, telemetry, hudPopups, voiceCoord,
  getTransport, getCommsDrawer, getNavigator, getAuthRole, getLanguage,
  onSleepTimer, reportFailure, request = fetch,
}) {
  const weatherSubmissions = createWeatherSubmissions();
  let ipCityLocation = null;
  let ipCityRequest = null;
  let lastSleepTurnId = '';
  let lastNotifiedTurnId = '';
  let pendingDelegated = new Set();

  function markUnread() {
    const drawer = getCommsDrawer();
    if (drawer && !drawer.isOpen()) drawer.markUnread();
  }

  function observeState(state, meta = {}) {
    const newestTurn = (state.turns || []).at(-1);
    if (newestTurn?.sleep_timer && newestTurn.id !== lastSleepTurnId) {
      lastSleepTurnId = newestTurn.id;
      onSleepTimer(newestTurn.sleep_timer.minutes);
    }
    if (newestTurn?.status === 'replied' && newestTurn.id !== lastNotifiedTurnId) {
      lastNotifiedTurnId = newestTurn.id;
      markUnread();
    }
    const delegatedTurns = (state.turns || []).filter((turn) => Boolean(getDelegatedJob(turn)));
    const lateReceipt = delegatedTurns.some((turn) => {
      const job = getDelegatedJob(turn);
      return turn !== newestTurn && pendingDelegated.has(turn.id) && ['completed', 'failed'].includes(job.status);
    });
    if (lateReceipt && !meta.initial) markUnread();
    pendingDelegated = new Set(delegatedTurns.filter((turn) =>
      getDelegatedJob(turn).status === 'pending').map((turn) => turn.id));
  }

  async function locateIfAllowed() {
    if (api.getMode() === 'simulated') return null;
    const permission = await getNavigator().permissions?.query({ name: 'geolocation' }).catch(() => null);
    return permission?.state === 'granted' && !cityPicker.isManualLocked()
      ? telemetry.locateBrowser() : null;
  }

  async function loadLiveLocation() {
    try {
      await cityPicker.loadCatalog();
      const city = cityPicker.getManualCity();
      if (city) return telemetry.setManualCity(city, { fetchWeather: true });
      if (telemetry.getBrowserLocation() || await locateIfAllowed()) return;
      const ipCity = ipCityLocation || await (ipCityRequest ||= api.fetchLocalCity());
      if (!ipCity || !Number.isFinite(ipCity.latitude) || !Number.isFinite(ipCity.longitude)) return;
      ipCityLocation = ipCity;
      if (cityPicker.getManualCity() || telemetry.getBrowserLocation()) return;
      telemetry.focusSite({ lat: ipCity.latitude, lon: ipCity.longitude, id: 'IP-01',
        labelKey: 'geo.ref_site', customLabel: ipCity.city, fetchWeather: true });
    } catch (error) { reportFailure(error); }
  }

  async function locationForMessage(text, state) {
    if (api.getMode() !== 'live') return {};
    const city = cityPicker.getManualCity();
    if (city) return city.backendId ? { preferred_city_id: city.backendId }
      : { browser_location: { latitude: city.lat, longitude: city.lon } };
    const cached = telemetry.getBrowserLocation();
    if (!cached && ipCityLocation) return ipCityLocation.backend_id
      ? { preferred_city_id: ipCityLocation.backend_id }
      : { browser_location: { latitude: ipCityLocation.latitude, longitude: ipCityLocation.longitude } };
    const weather = /天气|天儿|气温|温度|下雨|下雪|降水|带伞|穿|冷不冷|热不热|几度|多少度/u;
    const here = /定位|位置|坐标|经纬度|城市|哪儿|哪里|去哪|附近|本地|当地|这里|这儿|我这[边里儿]|离.{0,12}多远/u;
    const previous = state.turns?.at(-1);
    const previousWeather = previous?.weather || previous?.holo_tools?.includes('get_weather')
      || /天气|气象|预报|城市/u.test((previous?.user || '') + (previous?.reply || ''));
    const needsFix = weather.test(text) || here.test(text)
      || (previousWeather && (/^[这那]?[早晚今明后][天天儿个早晚的]?(?:的)?(?:呢|怎么样)[？?。]?$/u.test(text)
        || /(?:再|重)(?:试|查|看|来|问)|重试|重新查|试一下|试试/u.test(text)));
    const position = cached || (needsFix ? await locateIfAllowed() : null);
    if (!position) return {};
    const precision = needsFix ? 100 : 10;
    return { browser_location: {
      latitude: Math.round(position.latitude * precision) / precision,
      longitude: Math.round(position.longitude * precision) / precision,
    } };
  }

  async function sendDialogueMessage(text, { playback = false, voiceAcoustics = null } = {}) {
    const state = api.getState();
    const chatId = state.chat_id;
    const ticket = weatherSubmissions.ticket(state, text);
    if (!ticket) return true;
    const { requestId, id: delegateRequestId } = ticket;
    voiceCoord.userAction('message', { text, weatherRequestId: delegateRequestId }, state,
      { deferOutput: true, keepSpeech: playback });
    const player = () => hudPopups.player(chatId);
    const location = await locationForMessage(text, state);
    const sameView = () => api.getState().chat_id === chatId
      && api.getState().owner_code === state.owner_code;
    if (!sameView()) return false;
    const cancel = playback ? null : hudPopups.armAutoplay?.(chatId, text);
    const pending = hudPopups.holdPending?.(chatId);
    try {
      const next = await weatherSubmissions.send(ticket, api, (signal) => api.postAction('message', {
        text, chat_id: chatId || undefined, ...location,
        ...(voiceAcoustics && typeof voiceAcoustics === 'object' ? { voice_acoustics: voiceAcoustics } : {}),
        ...(chatId ? {
          background_delegate: true, delegate_request_id: delegateRequestId,
          background_weather: true, weather_request_id: delegateRequestId,
        } : {}),
        player: player().snapshot, queued_player: pending?.target, transport_request_id: requestId,
      }, { signal }));
      if (!next || !sameView()) return false;
      const settled = await getTransport().apply(next, requestId, player, pending);
      if (settled !== next && sameView()) api.acceptState(settled);
    } catch (error) {
      cancel?.();
      throw error;
    }
  }

  async function saveNoteTurn(turn) {
    if (!turn?.reply || getAuthRole() === 'C') return false;
    try {
      const resp = await request('/api/notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: turn.reply.slice(0, 600),
          title: (turn.user || 'MOSS 摘录').slice(0, 40) }),
      });
      if (!resp.ok) return false;
      telemetry.addLog({ time: Date.now(), source: 'NOTE',
        text: 'Saved reply to notes', level: 'ok' });
      return true;
    } catch { return false; }
  }

  async function attachSubmit({ name, mime, data_b64, prompt }) {
    if (api.getMode() !== 'live') {
      const zh = (getLanguage() || '').toLowerCase().startsWith('zh');
      throw new Error(zh ? '仿真演示模式下暂不支持上传附件。'
        : 'File upload is unavailable in simulated mode.');
    }
    getCommsDrawer()?.open();
    const chatId = api.getState()?.chat_id;
    const resp = await request('/api/chat/attach', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mime, data_b64, prompt, chat_id: chatId }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    if (data && typeof data === 'object' && Array.isArray(data.turns)) api.acceptState(data);
    return true;
  }

  return {
    observeSubmissions: (state) => weatherSubmissions.observe(state),
    observeState,
    loadLiveLocation,
    sendDialogueMessage,
    saveNoteTurn,
    attachSubmit,
  };
}
