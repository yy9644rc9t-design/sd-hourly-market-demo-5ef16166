'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const marketEndpoint = 'https://pmos.sd.sgcc.com.cn/px-phbsd-settlement-infpubdisclosure/etrade-non/queryActualMarketTradePrice';
const ENDPOINTS = Object.freeze({ formal: marketEndpoint, temporary: marketEndpoint + 'Temporary' });
const source = Object.freeze({
  name: '山东电力交易中心 · 现货统一结算点公开小时表',
  url: 'https://pmos.sd.sgcc.com.cn/pxf-phbsd-settlement-infpubdisclosure/#/pxf-phbsd-settlement-infpubdisclosure/homePage/index',
  formalEndpoint: ENDPOINTS.formal,
  temporaryEndpoint: ENDPOINTS.temporary,
  unit: 'CNY/MWh',
  timeZone: 'Asia/Shanghai',
});

const hour = 60 * 60 * 1000;
const day = 24 * hour;
const duration = 7 * day;
const freshness = 30 * 60 * 1000;
const defaultEndAt = '2026-12-08T04:00:00Z';
const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const unavailableNotice = '未取得源数据，未发布，保留原取数时间';
const networkErrors = new Set([
  'EAI_AGAIN','ENOTFOUND','ECONNRESET','ECONNREFUSED','ETIMEDOUT','EHOSTUNREACH','ENETUNREACH','EPIPE',
  'UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','UND_ERR_SOCKET',
]);

class SourceUnavailable extends Error {}

function instant(value, label) {
  const timestamp = new Date(value).getTime();
  if (!Number.isFinite(timestamp)) throw new Error(`${label} must be a valid timestamp`);
  return timestamp;
}

function daysAt(timestamp) {
  const date = new Date(timestamp + 8 * hour);
  return {
    today: date.toISOString().slice(0,10),
    yesterday: new Date(date.getTime() - day).toISOString().slice(0,10),
  };
}

function isRecord(row) {
  return row && /^\d{4}-\d{2}-\d{2}$/.test(row.date) && ['formal','temporary'].includes(row.status)
    && Number.isFinite(Date.parse(row.fetchedAt)) && Array.isArray(row.prices) && row.prices.length === 24
    && row.prices.every(price => price === null || Number.isFinite(price)) && row.prices.some(Number.isFinite);
}

function parseDisclosure(payload, date, status, checkedAt) {
  if (!payload || ![0,'0'].includes(payload.status) || !Array.isArray(payload.data)) {
    throw new Error('Unexpected official disclosure envelope');
  }
  const prices = Array(24).fill(null);
  const closesFrom = Date.parse(`${date}T00:00:00+08:00`);
  for (const point of payload.data) {
    const match = /^(0[1-9]|1\d|2[0-4]):00$/.exec(point?.sj);
    if (point?.sj === '00:00') continue;
    if (!match) throw new Error('Unexpected hour in official disclosure');
    const endHour = Number(match[1]);
    if (closesFrom + endHour * hour > checkedAt) continue;
    if (!Object.hasOwn(point,'price')) throw new Error('Unexpected price field in official disclosure');
    const { price } = point;
    if (price == null || (typeof price === 'string' && !price.trim())) continue;
    if (typeof price !== 'number' && (typeof price !== 'string' || !decimal.test(price.trim()))) {
      throw new Error('Invalid price in official disclosure');
    }
    const numeric = Number(price);
    if (!Number.isFinite(numeric) || prices[endHour - 1] !== null) throw new Error('Invalid or duplicate price in official disclosure');
    prices[endHour - 1] = numeric;
  }
  return prices.some(Number.isFinite) ? { date,status,fetchedAt:new Date(checkedAt).toISOString(),prices } : null;
}

function describeTransportError(error) {
  if (error?.name === 'TimeoutError') return new SourceUnavailable('Official disclosure transport: timeout');
  const cause = error?.cause || error;
  const codes = Array.isArray(cause?.errors) ? cause.errors.map(item => item.code) : [cause?.code];
  const safeCodes = codes.filter(code => typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/.test(code));
  const message = `Official disclosure transport: ${safeCodes.join(', ') || 'request failed'}`;
  return codes.length > 0 && codes.every(code => networkErrors.has(code))
    ? new SourceUnavailable(message) : new Error(message);
}

async function readOfficial(url, body) {
  let result;
  try {
    result = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json;charset=UTF-8' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
  } catch (error) {
    throw describeTransportError(error);
  }
  if (result.status !== 200) throw new Error(`Official disclosure returned HTTP ${result.status}`);
  try {
    const payload = await result.json();
    const version = url === ENDPOINTS.formal ? 'formal' : 'temporary';
    console.log(`Official disclosure HTTP 200 JSON ${body.pdate}/${version}`);
    return payload;
  } catch (error) {
    const transport = describeTransportError(error);
    if (transport instanceof SourceUnavailable) throw transport;
    const type = result.headers.get('content-type')?.split(';')[0]?.trim();
    const media = type && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(type) ? type : 'unspecified media type';
    throw new Error(`Official disclosure returned non-JSON content (${media})`);
  }
}

async function refreshFeed({ now = new Date(), read = readOfficial, previous } = {}) {
  const at = instant(now,'Refresh time');
  const { today,yesterday } = daysAt(at);
  const previousFormal = (previous?.series || []).filter(row => isRecord(row) && row.status === 'formal').map(row => row.date);
  const alreadyFormal = new Set([...previousFormal,...(previous?.formalDates || [])].filter(date => date === today || date === yesterday));
  const diagnostics = [];
  let hadNetworkFailure = false;

  async function get(date, status) {
    try {
      const result = await read(ENDPOINTS[status], { pdate:date,name:'',list:[] });
      const record = parseDisclosure(result,date,status,at);
      if (!record) diagnostics.push(`${date}/${status}: no usable hours in disclosure`);
      return record;
    } catch (error) {
      if (!(error instanceof SourceUnavailable)) throw new Error(`${date}/${status}: ${error.message}`);
      hadNetworkFailure = true;
      diagnostics.push(`${date}/${status}: ${error.message}`);
      return null;
    }
  }

  const [current,prior] = await Promise.all([
    alreadyFormal.has(today) ? get(today,'formal') : get(today,'temporary'),
    get(yesterday,'formal').then(formal => formal || (!alreadyFormal.has(yesterday) ? get(yesterday,'temporary') : null)),
  ]);
  const series = [prior,current].filter(Boolean);
  if (!series.length) {
    throw new SourceUnavailable(`No elapsed official prices from the latest two trading dates. ${diagnostics.join(' | ')}`);
  }
  if (hadNetworkFailure && series.length < 2) {
    throw new SourceUnavailable(`Only one recent trading day was verified. ${diagnostics.join(' | ')}`);
  }
  for (const row of series) {
    if (row.status === 'formal') alreadyFormal.add(row.date);
  }
  const nextMidnight = Date.parse(`${today}T00:00:00+08:00`) + day;
  return {
    schemaVersion: 1,
    state: 'available',
    checkedAt: new Date(at).toISOString(),
    freshUntil: new Date(Math.min(at + freshness,nextMidnight)).toISOString(),
    todayState: current ? 'available' : 'unavailable',
    yesterdayState: prior ? 'available' : 'unavailable',
    formalDates: [...alreadyFormal].sort(),
    source,
    series,
  };
}

function isFresh(packet, now = new Date()) {
  const at = instant(now,'Read time');
  return packet?.state === 'available' && Date.parse(packet.checkedAt) <= at && at < Date.parse(packet.freshUntil)
    && (!packet.expiresAt || at < Date.parse(packet.expiresAt))
    && Array.isArray(packet.series) && packet.series.some(isRecord);
}

async function loadPrevious(file) {
  try {
    const data = JSON.parse(await fs.readFile(file,'utf8'));
    if (!data || !Array.isArray(data.series)) throw new Error('Existing snapshot has an unexpected format');
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function writeSnapshot(file, packet) {
  const temporary = `${file}.tmp-${process.pid}`;
  let written = false;
  try {
    await fs.writeFile(temporary, JSON.stringify(packet,null,2) + '\n', { encoding:'utf8',flag:'wx' });
    written = true;
    await fs.rename(temporary,file);
  } catch (error) {
    if (written) await fs.unlink(temporary);
    throw error;
  }
}

async function run({ now, read = readOfficial, outputPath = path.join(__dirname,'latest.json'), startAt, endAt = defaultEndAt } = {}) {
  const clock = () => now === undefined ? Date.now() : instant(now,'Refresh time');
  const at = clock();
  const requestedEnd = instant(endAt, 'FEED_END_AT');
  if (at >= requestedEnd) return { state:'expired' };
  const previous = await loadPrevious(outputPath);
  const starts = [startAt,previous?.windowStartedAt].filter(Boolean).map(value => instant(value,'Feed window start'));
  const windowStart = starts.length ? Math.min(...starts) : at;
  const cutoff = Math.min(requestedEnd,windowStart + duration);
  if (at >= cutoff) return { state:'expired' };
  if (at < windowStart) return { state:'waiting' };

  let result;
  try {
    result = await refreshFeed({now:at,read,previous});
  } catch (error) {
    if (!(error instanceof SourceUnavailable)) throw error;
    if (clock() >= cutoff) return { state:'expired' };
    return { state:'unavailable',reason:error.message };
  }
  if (clock() >= cutoff) return { state:'expired' };
  result.windowStartedAt = new Date(windowStart).toISOString();
  result.expiresAt = new Date(cutoff).toISOString();
  result.freshUntil = new Date(Math.min(Date.parse(result.freshUntil),cutoff)).toISOString();
  await writeSnapshot(outputPath,result);
  return result;
}

async function main() {
  const local = process.argv.slice(2).includes('--probe');
  const outputPath = path.join(__dirname,local ? 'latest.local.json' : 'latest.json');
  const result = await run({outputPath,startAt:process.env.FEED_START_AT || undefined,endAt:process.env.FEED_END_AT || defaultEndAt});
  if (process.env.GITHUB_OUTPUT) await fs.appendFile(process.env.GITHUB_OUTPUT, `state=${result.state}\n`);
  if (result.state === 'unavailable') {
    if (process.env.GITHUB_STEP_SUMMARY) {
      await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, `### 采集结果\n\n${unavailableNotice}\n`);
    }
    console.log(process.env.GITHUB_ACTIONS === 'true' ? `::notice::${unavailableNotice}` : unavailableNotice);
    console.log(result.reason);
    return;
  }
  if (result.state !== 'available') {
    console.log(`Feed window ${result.state}. No snapshot was changed.`);
    return;
  }
  console.log(JSON.stringify({
    state:result.state, checkedAt:result.checkedAt, freshUntil:result.freshUntil, expiresAt:result.expiresAt,
    rows:result.series.map(row => ({date:row.date,status:row.status,elapsedPrices:row.prices.filter(Number.isFinite).length})),
  }));
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });

module.exports = { ENDPOINTS, refreshFeed, run, isFresh, defaultEndAt, SourceUnavailable };
