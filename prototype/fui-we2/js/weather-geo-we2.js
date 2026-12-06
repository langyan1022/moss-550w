/**
 * WE2 Meteorological Telemetry & Natural Earth Dot-Matrix Geospatial Engine.
 *
 * Provides:
 *  - Complete WMO 0..99 weather code decoder (ZH / EN) — zero "--" missing day conditions
 *  - Crisp 1.5px geometric hairline SVG weather icons (zero blur, zero emoji)
 *  - Interactive Natural Earth Dot-Matrix China / Global Map Canvas with South China Sea
 *    Islands & Ten-Dash Line, calibrated graticule ticks, live hover reticle, and click-to-lock
 *  - Cascading 34-Province (CN) / Global Region catalog builder (zero 60-district button wall)
 *  - 12-Hour Temperature & Precipitation Canvas2D Telemetry Chart (with multi-day fallback)
 *  - Showpiece Weather Forecast Modal & Compact Left-HUD Meteorological Strip renderers
 */
import { COASTLINES } from '../vendor/we2-geo-land.js';
import { escapeHtml } from './markdown.js';

const CHINA_CAPITALS = new Set([
  '北京', '天津', '上海', '重庆', '石家庄', '太原', '呼和浩特', '沈阳', '长春', '哈尔滨',
  '南京', '杭州', '合肥', '福州', '南昌', '济南', '郑州', '武汉', '长沙', '广州', '深圳',
  '南宁', '海口', '三沙', '成都', '贵阳', '昆明', '拉萨', '西安', '兰州', '西宁', '银川',
  '乌鲁木齐', '香港', '澳门', '台北',
]);

const GLOBAL_CN_HUBS = new Set([
  '北京', '上海', '广州', '深圳', '香港', '台北', '成都', '郑州', '西安', '乌鲁木齐', '哈尔滨', '拉萨',
]);

const CHINA_ANCHOR_LABELS = [
  { name: '北京', en: 'BJ', lon: 116.40, lat: 39.90, dx: 5, dy: -4 },
  { name: '上海', en: 'SH', lon: 121.47, lat: 31.23, dx: 5, dy: 0 },
  { name: '广州', en: 'GZ', lon: 113.26, lat: 23.13, dx: -26, dy: 8 },
  { name: '成都', en: 'CD', lon: 104.07, lat: 30.67, dx: -26, dy: 0 },
  { name: '乌鲁木齐', en: 'URC', lon: 87.62, lat: 43.83, dx: -18, dy: -8 },
  { name: '拉萨', en: 'LXA', lon: 91.11, lat: 29.65, dx: -14, dy: 10 },
  { name: '哈尔滨', en: 'HRB', lon: 126.64, lat: 45.75, dx: 5, dy: -3 },
  { name: '台北', en: 'TPE', lon: 121.56, lat: 25.03, dx: 6, dy: 2 },
];

const GLOBAL_ANCHOR_LABELS = [
  { name: '北京', en: 'BJ', lon: 116.40, lat: 39.90, dx: 5, dy: -5 },
  { name: '东京', en: 'TYO', lon: 139.69, lat: 35.69, dx: 5, dy: 4 },
  { name: '新加坡', en: 'SIN', lon: 103.82, lat: 1.35, dx: 5, dy: 4 },
  { name: '伦敦', en: 'LON', lon: -0.13, lat: 51.51, dx: -24, dy: -4 },
  { name: '纽约', en: 'NYC', lon: -74.01, lat: 40.71, dx: 5, dy: -4 },
  { name: '悉尼', en: 'SYD', lon: 151.21, lat: -33.87, dx: -24, dy: 6 },
];

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(a))));
}

function fmtDegLon(lo) {
  if (lo === 0) return '0°';
  if (Math.abs(lo) === 180) return '180°';
  return `${Math.abs(lo)}°${lo > 0 ? 'E' : 'W'}`;
}

function fmtDegLat(la) {
  if (la === 0) return 'EQ';
  return `${Math.abs(la)}°${la > 0 ? 'N' : 'S'}`;
}

// Official Chinese South Sea Islands & maritime features
const SOUTH_SEA_ISLANDS = [
  { lon: 112.3338, lat: 16.8325, name: '三沙·永兴岛', major: true },
  { lon: 111.70, lat: 16.52, name: '西沙·永乐群岛' },
  { lon: 112.74, lat: 16.06, name: '西沙·浪花礁' },
  { lon: 111.20, lat: 16.03, name: '西沙·中建岛' },
  { lon: 117.85, lat: 15.12, name: '中沙·黄岩岛' },
  { lon: 114.40, lat: 15.80, name: '中沙·大环礁' },
  { lon: 116.72, lat: 20.70, name: '东沙群岛' },
  { lon: 114.36, lat: 10.38, name: '南沙·太平岛' },
  { lon: 112.98, lat: 9.55, name: '南沙·永暑礁' },
  { lon: 115.53, lat: 9.92, name: '南沙·美济礁' },
  { lon: 114.07, lat: 10.92, name: '南沙·渚碧礁' },
  { lon: 114.70, lat: 8.85, name: '南沙·华阳礁' },
  { lon: 112.89, lat: 8.86, name: '南沙·南薰礁' },
  { lon: 114.28, lat: 9.90, name: '南沙·赤瓜礁' },
  { lon: 112.28, lat: 3.97, name: '曾母暗沙', major: true },
  { lon: 123.47, lat: 25.75, name: '钓鱼岛', major: true },
  { lon: 124.57, lat: 25.92, name: '赤尾屿' },
  { lon: 123.68, lat: 25.87, name: '黄尾屿' },
];

// Standard South China Sea Ten-Dash Line
const NINE_DASH_LINE = [
  [{ lon: 108.35, lat: 19.60 }, { lon: 108.60, lat: 18.90 }, { lon: 108.85, lat: 18.20 }],
  [{ lon: 109.55, lat: 16.30 }, { lon: 109.90, lat: 15.40 }, { lon: 110.20, lat: 14.50 }],
  [{ lon: 110.35, lat: 12.00 }, { lon: 110.25, lat: 11.00 }, { lon: 110.05, lat: 10.00 }],
  [{ lon: 109.70, lat: 7.20 }, { lon: 110.10, lat: 6.20 }, { lon: 110.60, lat: 5.20 }],
  [{ lon: 111.60, lat: 3.75 }, { lon: 112.50, lat: 3.70 }, { lon: 113.60, lat: 3.85 }, { lon: 114.70, lat: 4.30 }],
  [{ lon: 116.10, lat: 6.20 }, { lon: 116.70, lat: 7.10 }, { lon: 117.20, lat: 8.00 }],
  [{ lon: 117.90, lat: 9.80 }, { lon: 118.30, lat: 10.70 }, { lon: 118.65, lat: 11.60 }],
  [{ lon: 118.95, lat: 14.10 }, { lon: 119.10, lat: 15.10 }, { lon: 119.15, lat: 16.10 }],
  [{ lon: 120.30, lat: 19.50 }, { lon: 120.80, lat: 20.40 }, { lon: 121.40, lat: 21.30 }],
  [{ lon: 122.90, lat: 24.60 }, { lon: 123.35, lat: 25.40 }, { lon: 123.80, lat: 26.20 }],
];

const CN_PROVINCE_ORDER = [
  '北京市', '天津市', '上海市', '重庆市',
  '河北省', '山西省', '内蒙古自治区', '辽宁省', '吉林省', '黑龙江省',
  '江苏省', '浙江省', '安徽省', '福建省', '江西省', '山东省',
  '河南省', '湖北省', '湖南省', '广东省', '广西壮族自治区', '海南省',
  '四川省', '贵州省', '云南省', '西藏自治区', '陕西省', '甘肃省',
  '青海省', '宁夏回族自治区', '新疆维吾尔自治区',
  '香港特别行政区', '澳门特别行政区', '台湾省',
];

const WMO_TABLE = {
  0:  ['晴朗', 'Clear'],
  1:  ['大部晴朗', 'Mainly Clear'],
  2:  ['局部多云', 'Partly Cloudy'],
  3:  ['阴天', 'Overcast'],
  45: ['薄雾', 'Fog'],
  48: ['冻雾', 'Rime Fog'],
  51: ['轻毛毛雨', 'Light Drizzle'],
  53: ['毛毛雨', 'Drizzle'],
  55: ['浓毛毛雨', 'Dense Drizzle'],
  56: ['轻冻毛毛雨', 'Freezing Drizzle'],
  57: ['强冻毛毛雨', 'Heavy Freezing Drizzle'],
  61: ['小雨', 'Light Rain'],
  63: ['中雨', 'Moderate Rain'],
  65: ['大雨', 'Heavy Rain'],
  66: ['轻冻雨', 'Freezing Rain'],
  67: ['强冻雨', 'Heavy Freezing Rain'],
  71: ['小雪', 'Light Snow'],
  73: ['中雪', 'Moderate Snow'],
  75: ['大雪', 'Heavy Snow'],
  77: ['霰/雪粒', 'Snow Grains'],
  80: ['小阵雨', 'Light Showers'],
  81: ['中阵雨', 'Showers'],
  82: ['强阵雨', 'Heavy Showers'],
  85: ['小阵雪', 'Snow Showers'],
  86: ['强阵雪', 'Heavy Snow Showers'],
  95: ['雷暴', 'Thunderstorm'],
  96: ['雷暴伴小冰雹', 'Storm + Hail'],
  99: ['强雷暴冰雹', 'Severe Storm'],
};

const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const WEEKDAYS_EN = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

export function wmoCondition(code, fallback = '', isEn = false) {
  const cleanFb = String(fallback || '').trim();
  if (cleanFb && cleanFb !== '--' && cleanFb !== '—') return cleanFb;
  const num = Number(code);
  if (Number.isFinite(num) && WMO_TABLE[num]) {
    return isEn ? WMO_TABLE[num][1] : WMO_TABLE[num][0];
  }
  return isEn ? 'Steady' : '平稳';
}

export function classifyWeatherKind(code, condition = '') {
  const num = Number(code);
  if (Number.isFinite(num)) {
    if (num === 0) return 'clear';
    if (num === 1 || num === 2) return 'partly';
    if (num === 3) return 'cloudy';
    if (num === 45 || num === 48) return 'fog';
    if (num >= 51 && num <= 57) return 'drizzle';
    if ((num >= 61 && num <= 67) || (num >= 80 && num <= 82)) return 'rain';
    if ((num >= 71 && num <= 77) || num === 85 || num === 86) return 'snow';
    if (num >= 95) return 'storm';
  }
  const s = String(condition || '').toLowerCase();
  if (/雷|storm|thunder/.test(s)) return 'storm';
  if (/雪|snow|sleet/.test(s)) return 'snow';
  if (/毛毛雨|drizzle/.test(s)) return 'drizzle';
  if (/雨|rain|shower/.test(s)) return 'rain';
  if (/雾|霾|fog|mist|haze/.test(s)) return 'fog';
  if (/阴|overcast/.test(s)) return 'cloudy';
  if (/多云|cloud/.test(s)) return 'partly';
  return 'clear';
}

export function weatherIconSvg(code, condition = '', size = 20) {
  const kind = classifyWeatherKind(code, condition);
  const s = Math.max(14, Number(size) || 20);
  let body = '';
  if (kind === 'clear') {
    body = `
      <circle cx="12" cy="12" r="4" stroke="var(--we2-signal)" stroke-width="1.5"/>
      <path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M18.7 5.3l-1.8 1.8M7.1 16.9l-1.8 1.8" stroke="var(--we2-signal)" stroke-width="1.4"/>`;
  } else if (kind === 'partly') {
    body = `
      <circle cx="9.2" cy="8.5" r="3.2" stroke="var(--we2-signal)" stroke-width="1.4"/>
      <path d="M9.2 3v1.5M3.8 8.5h1.5M5.4 4.7l1.1 1.1M13 4.7l-1.1 1.1" stroke="var(--we2-signal)" stroke-width="1.2"/>
      <path d="M8.5 17.5h9.5a3 3 0 0 0 .3-6 4.4 4.4 0 0 0-8.4-1.1 2.8 2.8 0 0 0-1.4 5.3z" fill="var(--we2-void)" stroke="var(--we2-ueg)" stroke-width="1.5"/>`;
  } else if (kind === 'cloudy') {
    body = `
      <path d="M6.5 17h11.2a3.3 3.3 0 0 0 .4-6.6 5 5 0 0 0-9.6-1.3 3.4 3.4 0 0 0-2 7.9z" stroke="var(--we2-ueg)" stroke-width="1.5"/>`;
  } else if (kind === 'fog') {
    body = `
      <path d="M5 11.5h14a2.8 2.8 0 0 0-.2-5.6 4.3 4.3 0 0 0-8.3-1A2.8 2.8 0 0 0 5 11.5z" stroke="var(--we2-dim)" stroke-width="1.4"/>
      <path d="M4 15h16M6 18h12M4.5 21h10" stroke="var(--we2-ueg)" stroke-width="1.4" stroke-dasharray="3 2"/>`;
  } else if (kind === 'drizzle') {
    body = `
      <path d="M6 14h11.5a3 3 0 0 0 .3-6 4.5 4.5 0 0 0-8.6-1.2A3.1 3.1 0 0 0 6 14z" stroke="var(--we2-ueg)" stroke-width="1.5"/>
      <path d="M8 17l-.8 2.4M12 17l-.8 2.4M16 17l-.8 2.4" stroke="var(--we2-ueg)" stroke-width="1.5"/>`;
  } else if (kind === 'rain') {
    body = `
      <path d="M6 13.5h11.5a3 3 0 0 0 .3-6 4.5 4.5 0 0 0-8.6-1.2A3.1 3.1 0 0 0 6 13.5z" stroke="var(--we2-ueg)" stroke-width="1.5"/>
      <path d="M7.5 16.5l-1.2 4M11.5 16.5l-1.2 4M15.5 16.5l-1.2 4" stroke="var(--we2-ueg)" stroke-width="1.6"/>`;
  } else if (kind === 'snow') {
    body = `
      <path d="M6 13.5h11.5a3 3 0 0 0 .3-6 4.5 4.5 0 0 0-8.6-1.2A3.1 3.1 0 0 0 6 13.5z" stroke="var(--we2-ink)" stroke-width="1.5"/>
      <path d="M8 16.5v4M6.3 17.5l3.4 2M9.7 17.5l-3.4 2M15.5 16.5v4M13.8 17.5l3.4 2M17.2 17.5l-3.4 2" stroke="var(--we2-ueg)" stroke-width="1.3"/>`;
  } else {
    body = `
      <path d="M6 13h11.5a3 3 0 0 0 .3-6 4.5 4.5 0 0 0-8.6-1.2A3.1 3.1 0 0 0 6 13z" stroke="var(--we2-signal)" stroke-width="1.5"/>
      <path d="M12.5 13.5l-2.5 4h2.5l-1.5 4 4.8-5.5h-2.7l1.6-2.5z" fill="var(--we2-signal)"/>`;
  }
  return `<svg class="we2-wx-ico" data-kind="${kind}" width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" aria-hidden="true">${body}</svg>`;
}

export function formatCoord(lat, lon) {
  const la = Number(lat);
  const lo = Number(lon);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return '--';
  const ns = la >= 0 ? 'N' : 'S';
  const ew = lo >= 0 ? 'E' : 'W';
  return `${Math.abs(la).toFixed(2)}°${ns} · ${Math.abs(lo).toFixed(2)}°${ew}`;
}

export function shortProvinceLabel(raw) {
  return String(raw || '')
    .replace(/维吾尔自治区|回族自治区|壮族自治区|特别行政区|自治区|省|市/g, '')
    .trim() || String(raw || '');
}

export function shortCityLabel(cityObj) {
  if (!cityObj) return '';
  const name = String(cityObj.name || '').trim();
  const prov = String(cityObj.region || cityObj.province || '').trim();
  const dist = String(cityObj.district || '').trim();
  if (dist) return dist;
  let out = name;
  if (prov && out.startsWith(prov) && out.length > prov.length) {
    out = out.slice(prov.length);
  }
  return out.replace(/市$/, '') || name;
}

function formatDayLabel(dateStr, idx, isEn = false) {
  if (!dateStr) return '--';
  const d = new Date(`${dateStr}T12:00:00`);
  const mmdd = String(dateStr).slice(5);
  if (Number.isNaN(d.getTime())) return mmdd;
  if (idx === 0) return isEn ? `TODAY · ${mmdd}` : `今天 · ${mmdd}`;
  if (idx === 1) return isEn ? `TMRW · ${mmdd}` : `明天 · ${mmdd}`;
  const wd = isEn ? WEEKDAYS_EN[d.getDay()] : WEEKDAYS_ZH[d.getDay()];
  return `${wd} · ${mmdd}`;
}

/**
 * Group raw flat catalog into cascading Province (CN 34) and International Regions.
 * For each province, exposes primary cities cleanly (no 100-county raw dump),
 * while full-catalog search still covers every single district/county.
 */
export function buildRegionCatalog(flatCities = []) {
  const cnMap = new Map();
  const intlMap = new Map();

  for (const c of flatCities) {
    if (!Number.isFinite(c.lat) || !Number.isFinite(c.lon)) continue;
    if (c.group === 'intl') {
      const reg = String(c.region || c.country || '全球重点城市').trim() || '全球重点城市';
      if (!intlMap.has(reg)) intlMap.set(reg, []);
      intlMap.get(reg).push(c);
    } else {
      const prov = String(c.province || c.region || '其他').trim() || '其他';
      if (!cnMap.has(prov)) cnMap.set(prov, []);
      cnMap.get(prov).push(c);
    }
  }

  const cnRegions = [];
  const seenProv = new Set();
  const pushProv = (provName) => {
    if (!cnMap.has(provName) || seenProv.has(provName)) return;
    seenProv.add(provName);
    const all = cnMap.get(provName);
    const isMunicipality = /^(北京市|天津市|上海市|重庆市|香港特别行政区|澳门特别行政区)$/.test(provName);
    let primary = all.filter((x) => !x.district);
    if (isMunicipality) {
      primary = all.slice(0, 18);
    } else if (primary.length <= 1) {
      // Deduplicate by prefecture city field or keep concise first 24
      const byCity = new Map();
      for (const item of all) {
        const key = item.city || item.name;
        if (!byCity.has(key)) byCity.set(key, item);
      }
      primary = [...byCity.values()];
    }
    cnRegions.push({
      key: provName,
      short: shortProvinceLabel(provName),
      group: 'cn',
      cities: primary,
      allCities: all,
      count: primary.length,
      totalCount: all.length,
    });
  };

  CN_PROVINCE_ORDER.forEach(pushProv);
  for (const provName of cnMap.keys()) pushProv(provName);

  const intlRegions = [];
  for (const [reg, list] of intlMap.entries()) {
    intlRegions.push({
      key: reg,
      short: reg.replace(/主要城市|地区/g, '').trim() || reg,
      group: 'intl',
      cities: list,
      allCities: list,
      count: list.length,
      totalCount: list.length,
    });
  }
  intlRegions.sort((a, b) => b.count - a.count);

  return { cnRegions, intlRegions };
}

/**
 * Mount interactive WE2 High-Res Vector + Screen-Space Dot-Matrix World / China Map.
 *
 * Uses strict zero-distortion geographic projections:
 *  - global: uniform 1:1 equirectangular (-180..180, -58..78) centered cleanly
 *  - china : cos(35 deg) aspect-corrected projection centered on China (16.5N..54.5N)
 *            with an official corner inset box for South China Sea Islands & Ten-Dash Line.
 */
export function mountGeoDotMap(canvas, {
  cities = [],
  lockedCity = null,
  activeCoord = null,
  viewMode = 'china',
  isEn = false,
  onPickCity,
  onHover,
} = {}) {
  if (!canvas) return { redraw() {}, destroy() {} };

  let hoverCity = null;
  let hoverPt = null;
  let destroyed = false;

  function getLayout(w, h) {
    const padL = 32;
    const padR = 8;
    const padT = 16;
    const padB = 8;
    const uw = Math.max(120, w - padL - padR);
    const uh = Math.max(100, h - padT - padB);

    if (viewMode === 'global') {
      const minLat = -58;
      const maxLat = 78;
      const latSpan = maxLat - minLat;
      const unit = Math.min(uw / 360, uh / latSpan);
      const mapW = 360 * unit;
      const mapH = latSpan * unit;
      const x0 = padL + (uw - mapW) / 2;
      const y0 = padT + (uh - mapH) / 2;
      return {
        x0, y0, mapW, mapH,
        minLon: -180, maxLon: 180, minLat, maxLat,
        unitX: unit, unitY: unit,
        gridStepLon: 30, gridStepLat: 30,
        project: (lon, lat) => ({
          x: x0 + (lon + 180) * unit,
          y: y0 + (maxLat - lat) * unit,
        }),
        unproject: (x, y) => ({
          lon: ((x - x0) / unit) - 180,
          lat: maxLat - (y - y0) / unit,
        }),
        inset: null,
      };
    }

    // China true geographic aspect ratio (cos 35 deg = 0.819)
    const minLat = 17.5;
    const maxLat = 54.0;
    const latSpan = maxLat - minLat;
    const cosLat = 0.819;
    const unitY = uh / latSpan;
    const unitX = unitY * cosLat;
    const lonSpan = uw / unitX;
    const centerLon = 105.5;
    const minLon = centerLon - lonSpan / 2;
    const maxLon = centerLon + lonSpan / 2;

    // Official South China Sea corner inset tucked cleanly in the open bottom-right Pacific zone
    const inW = Math.min(96, Math.max(78, Math.round(w * 0.145)));
    const inH = Math.min(118, Math.max(96, Math.round(h * 0.46)));
    const inX = w - inW - 6;
    const inY = h - inH - 6;
    const inBounds = { minLon: 105.5, maxLon: 123.5, minLat: 1.6, maxLat: 24.5 };
    const inProj = (lon, lat) => ({
      x: inX + ((lon - inBounds.minLon) / (inBounds.maxLon - inBounds.minLon)) * inW,
      y: inY + 13 + ((inBounds.maxLat - lat) / (inBounds.maxLat - inBounds.minLat)) * (inH - 16),
    });
    const inUnproj = (x, y) => ({
      lon: inBounds.minLon + ((x - inX) / inW) * (inBounds.maxLon - inBounds.minLon),
      lat: inBounds.maxLat - ((y - (inY + 13)) / (inH - 16)) * (inBounds.maxLat - inBounds.minLat),
    });

    return {
      x0: padL, y0: padT, mapW: uw, mapH: uh,
      minLon, maxLon, minLat, maxLat,
      unitX, unitY,
      gridStepLon: 10, gridStepLat: 10,
      project: (lon, lat) => ({
        x: padL + (lon - minLon) * unitX,
        y: padT + (maxLat - lat) * unitY,
      }),
      unproject: (x, y) => ({
        lon: minLon + (x - padL) / unitX,
        lat: maxLat - (y - padT) / unitY,
      }),
      inset: { x: inX, y: inY, w: inW, h: inH, bounds: inBounds, project: inProj, unproject: inUnproj },
    };
  }

  // De-cluttered beacon pools: never dump 300 Chinese dots into a blurry blob on Global map
  const cnPrefecture = cities.filter((c) => c.group !== 'intl' && !c.district);
  const cnCapitals = cnPrefecture.filter((c) => CHINA_CAPITALS.has(shortCityLabel(c)));
  const intlCities = cities.filter((c) => c.group === 'intl');
  const globalPool = [
    ...intlCities,
    ...cnPrefecture.filter((c) => GLOBAL_CN_HUBS.has(shortCityLabel(c))),
  ];
  const chinaPool = cnPrefecture.length >= 20 ? cnPrefecture : cities.filter((c) => c.group !== 'intl');

  function getInteractivePool(layout, inInset) {
    if (viewMode === 'global') return globalPool.length ? globalPool : cities;
    const b = inInset && layout.inset ? layout.inset.bounds : layout;
    return chinaPool.filter((c) => (
      c.lon >= b.minLon - 1 && c.lon <= b.maxLon + 1
      && c.lat >= b.minLat - 1 && c.lat <= b.maxLat + 1
    ));
  }

  function findNearest(lon, lat, layout, inInset) {
    const pool = getInteractivePool(layout, inInset);
    let best = null;
    let bestD = Infinity;
    const maxDeg = viewMode === 'china' ? (inInset ? 4.5 : 3.2) : 10.0;
    for (const c of pool) {
      const d = Math.hypot(c.lon - lon, c.lat - lat);
      if (d < bestD && d <= maxDeg) {
        bestD = d;
        best = c;
      }
    }
    return best;
  }

  function buildLandPath(projFn) {
    const path = new Path2D();
    for (const ring of COASTLINES) {
      if (ring.length < 6) continue;
      const p0 = projFn(ring[0] / 10, ring[1] / 10);
      path.moveTo(p0.x, p0.y);
      for (let i = 2; i < ring.length; i += 2) {
        const pt = projFn(ring[i] / 10, ring[i + 1] / 10);
        path.lineTo(pt.x, pt.y);
      }
      path.closePath();
    }
    return path;
  }

  function makeDotPattern(ctx, pitch, dotSz, color, alpha) {
    const tile = document.createElement('canvas');
    tile.width = pitch;
    tile.height = pitch;
    const tctx = tile.getContext('2d');
    if (tctx) {
      tctx.fillStyle = color;
      tctx.globalAlpha = alpha;
      tctx.fillRect(Math.floor((pitch - dotSz) / 2), Math.floor((pitch - dotSz) / 2), dotSz, dotSz);
    }
    return ctx.createPattern(tile, 'repeat');
  }

  function drawTargetReticle(ctx, p, boundsRect, target, isLocked, colors) {
    const px = Math.round(p.x) + 0.5;
    const py = Math.round(p.y) + 0.5;
    const { x0, y0, w: bw, h: bh } = boundsRect;

    ctx.save();
    ctx.strokeStyle = colors.alert;
    ctx.globalAlpha = 0.34;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(px, y0); ctx.lineTo(px, y0 + bh);
    ctx.moveTo(x0, py); ctx.lineTo(x0 + bw, py);
    ctx.stroke();
    ctx.restore();

    ctx.strokeStyle = colors.alert;
    ctx.lineWidth = 1.4;
    const r = 8.5;
    const l = 4;
    ctx.beginPath();
    ctx.moveTo(px - r, py - r + l); ctx.lineTo(px - r, py - r); ctx.lineTo(px - r + l, py - r);
    ctx.moveTo(px + r - l, py - r); ctx.lineTo(px + r, py - r); ctx.lineTo(px + r, py - r + l);
    ctx.moveTo(px - r, py + r - l); ctx.lineTo(px - r, py + r); ctx.lineTo(px - r + l, py + r);
    ctx.moveTo(px + r - l, py + r); ctx.lineTo(px + r, py + r); ctx.lineTo(px + r, py + r - l);
    ctx.stroke();

    ctx.fillStyle = isLocked ? colors.alert : colors.ok;
    ctx.fillRect(Math.round(p.x - 2.5), Math.round(p.y - 2.5), 5, 5);

    const lon = Number(target.lon);
    const lat = Number(target.lat);
    const nameStr = isEn ? (target.en || target.name || target.city || 'LOC') : (shortCityLabel(target) || target.city || '定位点');
    const label = `${nameStr} · ${formatCoord(lat, lon)}`;
    ctx.font = '700 10.5px "JetBrains Mono", "Source Han Sans SC", monospace';
    const tw = ctx.measureText(label).width;
    const rightLimit = boundsRect.avoidRight || (x0 + bw - 6);
    const lx = p.x + 13 + tw > rightLimit ? Math.max(x0 + 6, p.x - tw - 16) : p.x + 13;
    const ly = Math.max(y0 + 13, Math.min(y0 + bh - 12, p.y));
    ctx.fillStyle = colors.bg;
    ctx.fillRect(lx - 5, ly - 9, tw + 10, 18);
    ctx.strokeStyle = isLocked ? colors.alert : colors.ueg;
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(lx - 5) + 0.5, Math.round(ly - 9) + 0.5, Math.round(tw + 10), 18);
    ctx.fillStyle = colors.ink;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillText(label, lx, ly + 0.5);
    return { x: lx - 6, y: ly - 10, w: tw + 12, h: 20 };
  }

  function redraw() {
    if (destroyed || !canvas.isConnected) return;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(300, Math.round(rect.width || 510));
    const h = Math.max(210, Math.round(rect.height || 242));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const cs = getComputedStyle(document.documentElement);
    const tok = (k, fb) => cs.getPropertyValue(k).trim() || fb;
    const colors = {
      bg: tok('--we2-void', '#030507'),
      base: tok('--we2-base', '#090e14'),
      grid: tok('--we2-line-1', '#16202a'),
      line2: tok('--we2-line-2', '#263440'),
      landStroke: tok('--we2-line-3', '#3b5464'),
      ueg: tok('--we2-ueg', '#64c8e8'),
      ok: tok('--we2-ok', '#46d99a'),
      alert: tok('--we2-alert', '#ff473e'),
      ink: tok('--we2-ink', '#f5f8fa'),
      dim: tok('--we2-dim', '#7c8e9e'),
    };

    const layout = getLayout(w, h);
    const { x0, y0, mapW, mapH, minLon, maxLon, minLat, maxLat, project } = layout;

    ctx.fillStyle = colors.bg;
    ctx.fillRect(0, 0, w, h);

    // 1. Calibrated Graticule confined cleanly to map frame
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, mapW, mapH);
    ctx.clip();

    ctx.strokeStyle = colors.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    const startLon = Math.ceil(minLon / layout.gridStepLon) * layout.gridStepLon;
    for (let lo = startLon; lo <= maxLon; lo += layout.gridStepLon) {
      const p = project(lo, maxLat);
      const x = Math.round(p.x) + 0.5;
      ctx.moveTo(x, y0);
      ctx.lineTo(x, y0 + mapH);
    }
    const startLat = Math.ceil(minLat / layout.gridStepLat) * layout.gridStepLat;
    for (let la = startLat; la <= maxLat; la += layout.gridStepLat) {
      const p = project(minLon, la);
      const y = Math.round(p.y) + 0.5;
      ctx.moveTo(x0, y);
      ctx.lineTo(x0 + mapW, y);
    }
    ctx.stroke();

    // 2. High-Res 0.1-deg Natural Earth Vector Landmass + Uniform Screen-Space Micro-Dot Matrix
    const landPath = buildLandPath(project);
    ctx.fillStyle = colors.ueg;
    ctx.globalAlpha = 0.095;
    ctx.fill(landPath, 'evenodd');

    const dotPitch = viewMode === 'china' ? 5 : 4;
    const dotPattern = makeDotPattern(ctx, dotPitch, viewMode === 'china' ? 1.5 : 1.25, colors.ueg, viewMode === 'china' ? 0.24 : 0.30);
    if (dotPattern) {
      ctx.globalAlpha = 1;
      ctx.fillStyle = dotPattern;
      ctx.fill(landPath, 'evenodd');
    }

    ctx.strokeStyle = colors.ueg;
    ctx.globalAlpha = viewMode === 'china' ? 0.44 : 0.38;
    ctx.lineWidth = viewMode === 'china' ? 0.95 : 0.78;
    ctx.stroke(landPath);
    ctx.globalAlpha = 1;

    // 2b. Diaoyu Islands & South China Sea features visible on main map (China view)
    if (viewMode === 'china') {
      for (const isl of SOUTH_SEA_ISLANDS) {
        if (isl.lon < minLon || isl.lon > maxLon || isl.lat < minLat || isl.lat > maxLat) continue;
        const p = project(isl.lon, isl.lat);
        ctx.fillStyle = isl.major ? colors.ok : colors.ueg;
        ctx.fillRect(Math.round(p.x - 1.3), Math.round(p.y - 1.3), 2.6, 2.6);
      }
    }

    // 3. De-Cluttered Station Beacons
    if (viewMode === 'china') {
      ctx.fillStyle = colors.ueg;
      ctx.globalAlpha = 0.36;
      for (const c of chinaPool) {
        if (c.lon < minLon || c.lon > maxLon || c.lat < minLat || c.lat > maxLat) continue;
        const p = project(c.lon, c.lat);
        ctx.fillRect(Math.round(p.x - 0.8), Math.round(p.y - 0.8), 1.6, 1.6);
      }
      ctx.globalAlpha = 0.88;
      for (const c of cnCapitals) {
        if (c.lon < minLon || c.lon > maxLon || c.lat < minLat || c.lat > maxLat) continue;
        const p = project(c.lon, c.lat);
        ctx.fillStyle = colors.ueg;
        ctx.fillRect(Math.round(p.x - 1.5), Math.round(p.y - 1.5), 3, 3);
      }
    } else {
      for (const c of globalPool) {
        const p = project(c.lon, c.lat);
        ctx.fillStyle = c.group === 'intl' ? colors.ink : colors.ueg;
        ctx.globalAlpha = c.group === 'intl' ? 0.65 : 0.78;
        ctx.fillRect(Math.round(p.x - 1.3), Math.round(p.y - 1.3), 2.6, 2.6);
      }
    }
    ctx.globalAlpha = 1;

    // 4. Non-Overlapping Strategic Anchor Labels
    const target = lockedCity || activeCoord;
    let targetBox = null;
    const targetInMain = target && Number.isFinite(Number(target.lon)) && Number.isFinite(Number(target.lat))
      && Number(target.lon) >= minLon && Number(target.lon) <= maxLon
      && Number(target.lat) >= minLat && Number(target.lat) <= maxLat;

    const anchors = viewMode === 'china' ? CHINA_ANCHOR_LABELS : GLOBAL_ANCHOR_LABELS;
    const tPt = targetInMain ? project(Number(target.lon), Number(target.lat)) : null;
    ctx.font = '600 9px "JetBrains Mono", "Source Han Sans SC", monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    for (const anc of anchors) {
      if (anc.lon < minLon + 2 || anc.lon > maxLon - 2 || anc.lat < minLat + 1 || anc.lat > maxLat - 1) continue;
      const p = project(anc.lon, anc.lat);
      if (layout.inset && p.x > layout.inset.x - 14 && p.y > layout.inset.y - 10) continue;
      if (tPt && Math.hypot(p.x - tPt.x, p.y - tPt.y) < 38) continue;
      ctx.fillStyle = colors.dim;
      ctx.globalAlpha = 0.78;
      ctx.fillText(isEn ? anc.en : anc.name, Math.round(p.x + anc.dx), Math.round(p.y + anc.dy));
    }
    ctx.globalAlpha = 1;

    // 5. Live Hover Crosshair & City Lock Cue
    if (hoverPt && (!layout.inset || !(hoverPt.x >= layout.inset.x && hoverPt.y >= layout.inset.y))) {
      ctx.strokeStyle = colors.ueg;
      ctx.globalAlpha = 0.24;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(hoverPt.x) + 0.5, y0);
      ctx.lineTo(Math.round(hoverPt.x) + 0.5, y0 + mapH);
      ctx.moveTo(x0, Math.round(hoverPt.y) + 0.5);
      ctx.lineTo(x0 + mapW, Math.round(hoverPt.y) + 0.5);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    if (hoverCity && hoverCity.lat >= minLat && hoverCity.lat <= maxLat && hoverCity.lon >= minLon && hoverCity.lon <= maxLon) {
      const hp = project(hoverCity.lon, hoverCity.lat);
      ctx.strokeStyle = colors.ueg;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(hp.x - 9, hp.y); ctx.lineTo(hp.x - 4, hp.y);
      ctx.moveTo(hp.x + 4, hp.y); ctx.lineTo(hp.x + 9, hp.y);
      ctx.moveTo(hp.x, hp.y - 9); ctx.lineTo(hp.x, hp.y - 4);
      ctx.moveTo(hp.x, hp.y + 4); ctx.lineTo(hp.x, hp.y + 9);
      ctx.stroke();
      ctx.fillStyle = colors.ueg;
      ctx.fillRect(Math.round(hp.x - 2), Math.round(hp.y - 2), 4, 4);
    }

    if (targetInMain) {
      targetBox = drawTargetReticle(
        ctx,
        tPt,
        { x0, y0, w: mapW, h: mapH, avoidRight: layout.inset ? layout.inset.x - 8 : (x0 + mapW - 8) },
        target,
        Boolean(lockedCity),
        colors,
      );
    }
    ctx.restore();

    // Frame hairline around map plot
    ctx.strokeStyle = colors.line2;
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(x0) + 0.5, Math.round(y0) + 0.5, Math.round(mapW), Math.round(mapH));

    // Clean outside Axis Degree Ticks (ZERO border collisions)
    ctx.font = '600 9px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillStyle = colors.dim;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    for (let lo = startLon; lo <= maxLon; lo += layout.gridStepLon) {
      const p = project(lo, maxLat);
      if (p.x >= x0 + 16 && p.x <= x0 + mapW - 18) {
        ctx.fillText(fmtDegLon(lo), Math.round(p.x), 8);
      }
    }
    ctx.textAlign = 'right';
    for (let la = startLat; la <= maxLat; la += layout.gridStepLat) {
      const p = project(minLon, la);
      if (p.y >= y0 + 8 && p.y <= y0 + mapH - 6) {
        ctx.fillText(fmtDegLat(la), x0 - 4, Math.round(p.y));
      }
    }

    // 6. Official Standard South China Sea Corner Inset Box (China view only)
    if (layout.inset) {
      const ins = layout.inset;
      ctx.save();
      ctx.fillStyle = colors.bg;
      ctx.fillRect(ins.x, ins.y, ins.w, ins.h);

      ctx.beginPath();
      ctx.rect(ins.x, ins.y, ins.w, ins.h);
      ctx.clip();

      ctx.fillStyle = colors.base;
      ctx.fillRect(ins.x, ins.y, ins.w, 13);
      ctx.strokeStyle = colors.line2;
      ctx.beginPath();
      ctx.moveTo(ins.x, ins.y + 13.5);
      ctx.lineTo(ins.x + ins.w, ins.y + 13.5);
      ctx.stroke();

      const insPath = buildLandPath(ins.project);
      ctx.fillStyle = colors.ueg;
      ctx.globalAlpha = 0.12;
      ctx.fill(insPath);
      ctx.strokeStyle = colors.ueg;
      ctx.globalAlpha = 0.45;
      ctx.lineWidth = 0.8;
      ctx.stroke(insPath);
      ctx.globalAlpha = 1;

      ctx.strokeStyle = colors.ueg;
      ctx.lineWidth = 1.35;
      ctx.globalAlpha = 0.88;
      for (const seg of NINE_DASH_LINE) {
        ctx.beginPath();
        seg.forEach((pt, idx) => {
          const pp = ins.project(pt.lon, pt.lat);
          if (idx === 0) ctx.moveTo(pp.x, pp.y);
          else ctx.lineTo(pp.x, pp.y);
        });
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      for (const isl of SOUTH_SEA_ISLANDS) {
        if (isl.lat > 23.5) continue;
        const pp = ins.project(isl.lon, isl.lat);
        ctx.fillStyle = isl.major ? colors.ok : colors.ink;
        const sz = isl.major ? 2.4 : 1.7;
        ctx.fillRect(Math.round(pp.x - sz / 2), Math.round(pp.y - sz / 2), sz, sz);
      }

      if (target && Number.isFinite(Number(target.lat)) && Number(target.lat) < 17 && Number(target.lon) >= ins.bounds.minLon && Number(target.lon) <= ins.bounds.maxLon) {
        const tp = ins.project(Number(target.lon), Number(target.lat));
        ctx.strokeStyle = colors.alert;
        ctx.lineWidth = 1.3;
        ctx.strokeRect(Math.round(tp.x - 4) + 0.5, Math.round(tp.y - 4) + 0.5, 8, 8);
        ctx.fillStyle = colors.alert;
        ctx.fillRect(Math.round(tp.x - 1.5), Math.round(tp.y - 1.5), 3, 3);
      }

      ctx.fillStyle = colors.dim;
      ctx.font = '600 8.5px "Source Han Sans SC", "JetBrains Mono", sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(isEn ? 'SOUTH SEA' : '南海诸岛', ins.x + 4, ins.y + 7);
      ctx.restore();

      ctx.strokeStyle = colors.landStroke;
      ctx.lineWidth = 1;
      ctx.strokeRect(Math.round(ins.x) + 0.5, Math.round(ins.y) + 0.5, ins.w, ins.h);
    }

    if (!targetBox || targetBox.x > x0 + 96 || targetBox.y < y0 + mapH - 22) {
      ctx.font = '600 8.5px "JetBrains Mono", monospace';
      ctx.fillStyle = colors.dim;
      ctx.globalAlpha = 0.6;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText(viewMode === 'china' ? 'UEG-GEO // CN 1:110M · COS35' : 'UEG-GEO // GLOBAL 1:110M · EQ1:1', x0 + 5, y0 + mapH - 4);
      ctx.globalAlpha = 1;
    }
  }

  function resolvePointer(ev) {
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(300, Math.round(rect.width || 510));
    const h = Math.max(210, Math.round(rect.height || 242));
    const x = ev.clientX - rect.left;
    const y = ev.clientY - rect.top;
    const layout = getLayout(w, h);
    const inInset = Boolean(
      layout.inset
      && x >= layout.inset.x && x <= layout.inset.x + layout.inset.w
      && y >= layout.inset.y && y <= layout.inset.y + layout.inset.h,
    );
    const coord = inInset ? layout.inset.unproject(x, y) : layout.unproject(x, y);
    return { x, y, coord, layout, inInset };
  }

  function onPointerMove(ev) {
    const { x, y, coord, layout, inInset } = resolvePointer(ev);
    hoverPt = { x, y };
    hoverCity = findNearest(coord.lon, coord.lat, layout, inInset);
    canvas.style.cursor = hoverCity ? 'pointer' : 'crosshair';
    const refTarget = lockedCity || activeCoord;
    const distKm = (refTarget && Number.isFinite(Number(refTarget.lat)) && Number.isFinite(Number(refTarget.lon)))
      ? haversineKm(Number(refTarget.lat), Number(refTarget.lon), hoverCity ? hoverCity.lat : coord.lat, hoverCity ? hoverCity.lon : coord.lon)
      : null;
    onHover?.({ coord, city: hoverCity, distKm });
    redraw();
  }

  function onPointerLeave() {
    hoverPt = null;
    hoverCity = null;
    canvas.style.cursor = 'crosshair';
    onHover?.(null);
    redraw();
  }

  function onClick(ev) {
    const { coord, layout, inInset } = resolvePointer(ev);
    const nearest = findNearest(coord.lon, coord.lat, layout, inInset);
    if (nearest) onPickCity?.(nearest);
  }

  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerleave', onPointerLeave);
  canvas.addEventListener('click', onClick);

  let ro = null;
  if (typeof ResizeObserver === 'function') {
    ro = new ResizeObserver(() => redraw());
    ro.observe(canvas);
  }
  redraw();

  return {
    redraw,
    destroy() {
      destroyed = true;
      ro?.disconnect();
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      canvas.removeEventListener('click', onClick);
    },
  };
}

/**
 * Draw 12-Hour Temperature Polyline + Precipitation Probability Bars on a Canvas2D.
 * Falls back cleanly to multi-day thermal range envelope if hourly array is unavailable.
 */
export function drawWeatherTelemetryChart(canvas, weather, isEn = false) {
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(320, Math.round(rect.width || 680));
  const h = Math.max(136, Math.round(rect.height || 150));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const cs = getComputedStyle(document.documentElement);
  const tok = (k, fb) => cs.getPropertyValue(k).trim() || fb;
  const cBg = tok('--we2-void', '#030507');
  const cLine = tok('--we2-line-1', '#18222c');
  const cRail = tok('--we2-line-2', '#263645');
  const cUeg = tok('--we2-ueg', '#64c8e8');
  const cSig = tok('--we2-signal', '#f5b938');
  const cInk = tok('--we2-ink', '#f5f8fa');
  const cDim = tok('--we2-dim', '#7c8e9e');

  ctx.fillStyle = cBg;
  ctx.fillRect(0, 0, w, h);

  const hourly = Array.isArray(weather?.hourly) ? weather.hourly.slice(0, 12) : [];
  const days = Array.isArray(weather?.days) ? weather.days : [];

  const padL = 40;
  const padR = 38;
  const padT = 22;
  const padB = 24;
  const plotW = Math.max(60, w - padL - padR);
  const plotH = Math.max(40, h - padT - padB);

  // Horizontal grid lines
  ctx.strokeStyle = cLine;
  ctx.lineWidth = 1;
  for (let i = 0; i <= 3; i += 1) {
    const y = Math.round(padT + (plotH * i) / 3) + 0.5;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
    ctx.stroke();
  }

  ctx.font = '600 9px "JetBrains Mono", ui-monospace, monospace';
  ctx.fillStyle = cDim;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(hourly.length ? (isEn ? '12H THERMAL & PRECIP TELEMETRY' : '未来 12 小时气温曲线 · 降水概率柱') : (isEn ? 'MULTI-DAY THERMAL ENVELOPE' : '多日气温包络 · 降水概率'), padL, 5);

  if (hourly.length >= 2) {
    const temps = hourly.map((p) => Number(p.temperature)).filter(Number.isFinite);
    const tMin = Math.floor(Math.min(...temps) - 1);
    const tMax = Math.ceil(Math.max(...temps) + 1);
    const span = Math.max(2, tMax - tMin);

    // Y-axis temperature ticks (left) & precip % (right)
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 3; i += 1) {
      const y = padT + (plotH * i) / 3;
      const tv = tMax - (span * i) / 3;
      ctx.textAlign = 'right';
      ctx.fillStyle = cDim;
      ctx.fillText(`${tv.toFixed(0)}°`, padL - 6, y);
      ctx.textAlign = 'left';
      ctx.fillStyle = cRail;
      ctx.fillText(`${Math.round(100 - (i * 100) / 3)}%`, w - padR + 6, y);
    }

    const stepX = plotW / (hourly.length - 1);
    const barW = Math.max(6, Math.min(18, Math.floor(stepX * 0.42)));

    // 1. Precipitation probability bars (bottom up)
    hourly.forEach((pt, idx) => {
      const pop = Math.max(0, Math.min(100, Number(pt.precipitation_probability) || 0));
      const x = padL + idx * stepX;
      const bh = Math.round((pop / 100) * (plotH * 0.55));
      if (bh > 0) {
        ctx.fillStyle = pop >= 70 ? cSig : cUeg;
        ctx.globalAlpha = pop >= 70 ? 0.24 : 0.16;
        ctx.fillRect(Math.round(x - barW / 2), Math.round(padT + plotH - bh), barW, bh);
        ctx.globalAlpha = 0.72;
        ctx.fillRect(Math.round(x - barW / 2), Math.round(padT + plotH - bh), barW, 1.5);
        ctx.globalAlpha = 1;
      }
    });

    // 2. Temperature polyline
    const pts = hourly.map((pt, idx) => {
      const t = Number(pt.temperature);
      const x = padL + idx * stepX;
      const y = padT + ((tMax - (Number.isFinite(t) ? t : tMin)) / span) * plotH;
      return { x, y, pt };
    });

    ctx.strokeStyle = cUeg;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    pts.forEach((p, idx) => {
      if (idx === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    });
    ctx.stroke();

    // 3. Nodes + labels + X-axis times
    pts.forEach((p, idx) => {
      ctx.fillStyle = cInk;
      ctx.fillRect(Math.round(p.x - 2), Math.round(p.y - 2), 4, 4);
      if (idx % 2 === 0 || idx === pts.length - 1) {
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillStyle = cInk;
        ctx.fillText(`${Number(p.pt.temperature).toFixed(1)}°`, p.x, p.y - 5);
      }
      const hhmm = String(p.pt.time || '').slice(11, 16) || `${idx}h`;
      if (idx % 2 === 0 || idx === pts.length - 1) {
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillStyle = cDim;
        ctx.fillText(hhmm, p.x, padT + plotH + 7);
      }
    });
    return;
  }

  if (days.length) {
    const lows = days.map((d) => Number(d.temperature_min)).filter(Number.isFinite);
    const highs = days.map((d) => Number(d.temperature_max)).filter(Number.isFinite);
    const tMin = Math.floor(Math.min(...lows, 0) - 2);
    const tMax = Math.ceil(Math.max(...highs, 10) + 2);
    const span = Math.max(4, tMax - tMin);
    const stepX = plotW / Math.max(1, days.length);
    days.forEach((d, idx) => {
      const cx = padL + stepX * (idx + 0.5);
      const yHi = padT + ((tMax - Number(d.temperature_max ?? tMax)) / span) * plotH;
      const yLo = padT + ((tMax - Number(d.temperature_min ?? tMin)) / span) * plotH;
      ctx.fillStyle = cUeg;
      ctx.globalAlpha = 0.28;
      ctx.fillRect(Math.round(cx - 10), Math.round(yHi), 20, Math.max(4, Math.round(yLo - yHi)));
      ctx.globalAlpha = 1;
      ctx.fillStyle = cInk;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText(`${Math.round(Number(d.temperature_max))}°`, cx, yHi - 3);
      ctx.textBaseline = 'top';
      ctx.fillStyle = cDim;
      ctx.fillText(`${Math.round(Number(d.temperature_min))}°`, cx, yLo + 3);
      ctx.fillText(String(d.date || '').slice(5), cx, padT + plotH + 7);
    });
  }
}

function buildSegBar(pct, tone = 'ueg', count = 12) {
  const filled = Math.max(0, Math.min(count, Math.round((Math.max(0, Math.min(100, pct)) / 100) * count)));
  let html = `<span class="we2-wx-segs" data-tone="${tone}" aria-hidden="true">`;
  for (let i = 0; i < count; i += 1) {
    html += `<i${i < filled ? ' data-on="true"' : ''}></i>`;
  }
  return `${html}</span>`;
}

/**
 * Compact 2-row Left HUD Meteorological Strip inside #we2-dev-geo.
 */
export function renderLeftGeoHtml(geo, weather, isEn = false) {
  const cur = weather?.current || {};
  const city = String(geo?.city || geo?.name || weather?.city || '').replace(/市$/, '') || (isEn ? 'LOCATING' : '定位中');
  const rawTemp = cur.temperature ?? weather?.temperature_c ?? weather?.temperature;
  const tempTxt = Number.isFinite(Number(rawTemp)) ? `${Math.round(Number(rawTemp))}°C` : '--';
  const cond = wmoCondition(cur.code ?? weather?.code, cur.condition ?? weather?.condition, isEn);
  const aqi = cur.aqi ?? weather?.aqi;
  const aqiText = cur.aqi_text ?? weather?.aqi_text ?? '';
  const feels = cur.apparent_temperature;
  const hum = cur.humidity ?? weather?.humidity;
  const wind = [cur.wind_dir, cur.wind_power].filter(Boolean).join('') || (Number.isFinite(Number(cur.wind_speed)) ? `${Math.round(Number(cur.wind_speed))}km/h` : '');
  const pop = cur.precipitation_probability ?? weather?.precipitation_probability;

  const metaParts = [];
  if (Number.isFinite(Number(feels))) metaParts.push(`${isEn ? 'FL' : '体感'} ${Math.round(Number(feels))}°`);
  if (Number.isFinite(Number(hum))) metaParts.push(`${isEn ? 'RH' : '湿'} ${Math.round(Number(hum))}%`);
  if (wind) metaParts.push(wind);
  if (Number.isFinite(Number(pop))) metaParts.push(`${isEn ? 'POP' : '降水'} ${Math.round(Number(pop))}%`);

  return `
    <span class="we2-wx-mini__top">
      <span class="we2-wx-mini__loc">
        ${weatherIconSvg(cur.code ?? weather?.code, cond, 16)}
        <strong>${escapeHtml(city)}</strong>
        <span class="we2-wx-mini__cond">${escapeHtml(cond)}</span>
      </span>
      <span class="we2-wx-mini__vals">
        <b class="we2-wx-mini__temp">${escapeHtml(tempTxt)}</b>
        ${aqi != null ? `<em class="we2-wx-mini__aqi" data-state="${Number(aqi) <= 100 ? 'ok' : 'warn'}">AQI ${escapeHtml(String(aqi))}${aqiText ? ` ${escapeHtml(aqiText)}` : ''}</em>` : ''}
      </span>
    </span>
    <span class="we2-wx-mini__sub">
      <span>${escapeHtml(metaParts.join(' · ') || (isEn ? 'METEOROLOGICAL TELEMETRY' : '点击展开气象与定位'))}</span>
      <span class="we2-wx-mini__cue">${isEn ? 'FORECAST ▸' : '气象 ▸'}</span>
    </span>`;
}

/**
 * Showpiece WE2 Meteorological Telemetry Dashboard inside #we2-dlg-viewer.
 */
export function renderWeatherForecastModal(container, { weather = {}, geo = {}, isEn = false, onOpenGeoSettings } = {}) {
  if (!container) return;
  const w = weather || {};
  const cur = w.current || {};
  const city = String(cur.station_name || w.city || geo?.city || geo?.name || (isEn ? 'Current Station' : '当前站点')).trim();
  const rawTemp = cur.temperature ?? w.temperature_c ?? w.temperature;
  const tempHero = Number.isFinite(Number(rawTemp)) ? Number(rawTemp).toFixed(1) : '--';
  const cond = wmoCondition(cur.code ?? w.code, cur.condition ?? w.condition, isEn);
  const feels = cur.apparent_temperature;
  const hum = Number(cur.humidity ?? w.humidity);
  const windSpd = Number(cur.wind_speed ?? w.wind_speed);
  const windDir = [cur.wind_dir, cur.wind_power].filter(Boolean).join(' ');
  const pop = Number(cur.precipitation_probability ?? w.precipitation_probability);
  const aqi = cur.aqi ?? w.aqi;
  const aqiText = cur.aqi_text ?? w.aqi_text ?? '';
  const lat = w.latitude ?? geo?.latitude ?? geo?.lat;
  const lon = w.longitude ?? geo?.longitude ?? geo?.lon;
  const days = Array.isArray(w.days) ? w.days : (Array.isArray(w.forecast) ? w.forecast : []);
  const allLows = days.map((d) => Number(d.temperature_min ?? d.temp_low)).filter(Number.isFinite);
  const allHighs = days.map((d) => Number(d.temperature_max ?? d.temp_high)).filter(Number.isFinite);
  const gMin = allLows.length ? Math.min(...allLows) : 0;
  const gMax = allHighs.length ? Math.max(...allHighs) : 20;
  const gSpan = Math.max(1, gMax - gMin);

  container.innerHTML = `
    <div class="we2-wx-modal">
      <section class="we2-wx-hero">
        <div class="we2-wx-hero__left">
          <div class="we2-wx-hero__glyph">${weatherIconSvg(cur.code ?? w.code, cond, 44)}</div>
          <div class="we2-wx-hero__main">
            <div class="we2-wx-hero__station">
              <strong>${escapeHtml(city)}</strong>
              <span class="we2-wx-hero__coord">${escapeHtml(formatCoord(lat, lon))}</span>
            </div>
            <div class="we2-wx-hero__temp-row">
              <span class="we2-wx-hero__temp">${escapeHtml(tempHero)}<small>°C</small></span>
              <span class="we2-wx-hero__cond">${escapeHtml(cond)}</span>
              ${Number.isFinite(Number(feels)) ? `<span class="we2-wx-hero__feels">${isEn ? 'FEELS' : '体感'} ${Number(feels).toFixed(1)}°C</span>` : ''}
            </div>
          </div>
        </div>
        <div class="we2-wx-hero__right">
          <div class="we2-wx-hero__badges">
            ${aqi != null ? `<span class="we2-tag" data-state="${Number(aqi) <= 100 ? 'ok' : 'warn'}">AQI ${escapeHtml(String(aqi))}${aqiText ? ` · ${escapeHtml(aqiText)}` : ''}</span>` : ''}
            <span class="we2-tag" data-state="live">${escapeHtml(w.authority || w.source || 'METEO')}</span>
          </div>
          <div class="we2-wx-hero__meta">
            <span>${escapeHtml(w.sampled_at || cur.publish_time || '--')} · ${escapeHtml(w.timezone || 'UTC+8')}</span>
            ${onOpenGeoSettings ? `<button type="button" class="we2-key we2-moss-key-sm" data-tone="ueg" data-wx-open-geo>${isEn ? 'CHANGE STATION' : '切换定位城市'}</button>` : ''}
          </div>
        </div>
      </section>

      <section class="we2-wx-kpi-grid">
        <div class="we2-wx-kpi">
          <span class="we2-wx-kpi__k">${isEn ? 'HUMIDITY' : '相对湿度 · RH'}</span>
          <strong class="we2-wx-kpi__v">${Number.isFinite(hum) ? `${Math.round(hum)}%` : '--'}</strong>
          ${buildSegBar(Number.isFinite(hum) ? hum : 0, 'ueg', 12)}
        </div>
        <div class="we2-wx-kpi">
          <span class="we2-wx-kpi__k">${isEn ? 'PRECIPITATION' : '降水概率 · POP'}</span>
          <strong class="we2-wx-kpi__v">${Number.isFinite(pop) ? `${Math.round(pop)}%` : '--'}</strong>
          ${buildSegBar(Number.isFinite(pop) ? pop : 0, pop >= 70 ? 'signal' : 'ueg', 12)}
        </div>
        <div class="we2-wx-kpi">
          <span class="we2-wx-kpi__k">${isEn ? 'SURFACE WIND' : '地面风场 · WIND'}</span>
          <strong class="we2-wx-kpi__v">${Number.isFinite(windSpd) ? `${windSpd.toFixed(1)} km/h` : '--'}</strong>
          <small class="we2-wx-kpi__s">${escapeHtml(windDir || (isEn ? 'NOMINAL FLOW' : '实时风速遥测'))}</small>
        </div>
        <div class="we2-wx-kpi">
          <span class="we2-wx-kpi__k">${isEn ? 'AIR QUALITY' : '空气质量 · AQI'}</span>
          <strong class="we2-wx-kpi__v">${aqi != null ? escapeHtml(String(aqi)) : '--'}${aqiText ? ` <small>${escapeHtml(aqiText)}</small>` : ''}</strong>
          ${buildSegBar(aqi != null ? Math.min(100, (Number(aqi) / 200) * 100) : 0, Number(aqi) <= 100 ? 'ok' : 'signal', 12)}
        </div>
      </section>

      <section class="we2-wx-chart-card">
        <canvas class="we2-wx-chart" data-wx-chart height="152"></canvas>
      </section>

      <section class="we2-wx-days-section">
        <div class="we2-section" data-tone="ueg">
          <span class="we2-section__idx">02</span>
          <span class="we2-section__title"><b>${isEn ? 'MULTI-DAY FORECAST' : '多日气象趋势预报'}</b><span>${days.length} DAYS</span></span>
          <span class="we2-section__rule"></span>
        </div>
        <div class="we2-wx-days-grid">
          ${days.map((d, idx) => {
            const lo = Number(d.temperature_min ?? d.temp_low);
            const hi = Number(d.temperature_max ?? d.temp_high);
            const dCond = wmoCondition(d.code, d.condition || d.text, isEn);
            const dPop = Number(d.precipitation_probability);
            const dWind = Number(d.wind_speed);
            const leftPct = Number.isFinite(lo) ? Math.max(0, Math.min(92, ((lo - gMin) / gSpan) * 100)) : 10;
            const widthPct = Number.isFinite(lo) && Number.isFinite(hi) ? Math.max(10, Math.min(100 - leftPct, ((hi - lo) / gSpan) * 100)) : 50;
            return `
              <article class="we2-wx-day-card">
                <div class="we2-wx-day-card__head">
                  <strong>${escapeHtml(formatDayLabel(d.date || d.day, idx, isEn))}</strong>
                  ${weatherIconSvg(d.code, dCond, 22)}
                </div>
                <div class="we2-wx-day-card__cond">${escapeHtml(dCond)}</div>
                <div class="we2-wx-day-card__bar-row">
                  <span>${Number.isFinite(lo) ? `${lo.toFixed(1)}°` : '--'}</span>
                  <span class="we2-wx-range-track"><i style="left:${leftPct.toFixed(1)}%;width:${widthPct.toFixed(1)}%"></i></span>
                  <b>${Number.isFinite(hi) ? `${hi.toFixed(1)}°` : '--'}</b>
                </div>
                <div class="we2-wx-day-card__meta">
                  <span>${isEn ? 'POP' : '降水'} ${Number.isFinite(dPop) ? `${Math.round(dPop)}%` : '--'}</span>
                  <span>${isEn ? 'WIND' : '风速'} ${Number.isFinite(dWind) ? `${dWind.toFixed(0)} km/h` : '--'}</span>
                </div>
              </article>`;
          }).join('') || `<p class="we2-field-hint">${isEn ? 'No multi-day forecast array available.' : '当前气象源仅提供实时遥测数据。'}</p>`}
        </div>
      </section>
    </div>`;

  container.querySelector('[data-wx-open-geo]')?.addEventListener('click', () => onOpenGeoSettings?.());
  const cvs = container.querySelector('[data-wx-chart]');
  if (cvs) {
    requestAnimationFrame(() => drawWeatherTelemetryChart(cvs, w, isEn));
  }
}
