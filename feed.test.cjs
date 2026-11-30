'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { ENDPOINTS, refreshFeed, run, isFresh, defaultEndAt, SourceUnavailable } = require('./feed.cjs');

const formalDate = '2026-11-29';
const today = '2026-11-30';
const now = '2026-11-30T12:21:00+08:00';
const success = (...pairs) => ({ status: 0, data: pairs.map(([sj, price]) => ({ sj, price })) });
const down = () => { throw new SourceUnavailable('Upstream connection timed out'); };

function upstream(overrides) {
  const calls = [];
  const read = async (url, body) => {
    const status = url === ENDPOINTS.formal ? 'formal' : 'temporary';
    assert.equal(url, ENDPOINTS[status]);
    assert.deepEqual(body, { pdate: body.pdate, name: '', list: [] });
    const id = `${body.pdate}/${status}`;
    calls.push(id);
    if (!Object.hasOwn(overrides,id)) return down();
    return overrides[id];
  };
  return { read,calls };
}

async function inTestDirectory(callback) {
  const directory = await fs.mkdtemp(path.join(__dirname,'.check-'));
  const outputPath = path.join(directory,'latest.json');
  try {
    await callback(outputPath);
  } finally {
    for (const name of await fs.readdir(directory)) await fs.unlink(path.join(directory,name));
    await fs.rmdir(directory);
  }
}

test('preserves numeric zero and negative official values, masks future hours, and requests recent dates only', async () => {
  const {read,calls} = upstream({
    [`${today}/temporary`]:success(['00:00','92'],['01:00','0'],['02:00','-80.00'],['11:00',' '],['12:00',102.38],['13:00','888'],['24:00','777']),
    [`${formalDate}/formal`]:success(['23:00','-51.25'],['24:00','12.84'])
  });
  const feed = await refreshFeed({ now, read });
  assert.deepEqual(calls.sort(), [`${formalDate}/formal`,`${today}/temporary`]);
  assert.equal(feed.state,'available');
  assert.equal(feed.todayState,'available');
  assert.equal(feed.yesterdayState,'available');
  assert.equal(feed.checkedAt,'2026-11-30T04:21:00.000Z');
  assert.equal(feed.source.unit,'CNY/MWh');
  assert.deepEqual(feed.series.map(row => row.date),[formalDate,today]);
  const [previous,current] = feed.series;
  assert.equal(previous.status,'formal');
  assert.equal(previous.prices[23],12.84);
  assert.equal(current.prices[0],0);
  assert.equal(current.prices[1],-80);
  assert.equal(current.prices[10],null);
  assert.equal(current.prices[11],102.38);
  assert.equal(current.prices.length,24);
  assert.ok(current.prices.slice(12).every(price => price === null));
  assert.equal(isFresh(feed,'2026-11-30T12:50:59+08:00'),true);
  assert.equal(isFresh(feed,'2026-11-30T12:51:00+08:00'),false);
  assert.equal(isFresh(feed,'2026-11-30T12:20:59+08:00'),false);
});

test('at China midnight 24:00 belongs to yesterday and 01:00 becomes available at the next full hour', async () => {
  const {read} = upstream({
    '2026-11-28/formal':success(),
    '2026-11-28/temporary':success(),
    '2026-11-29/temporary':success(['23:00','40'],['24:00','57']),
    '2026-11-30/temporary':success(['01:00','-12'],['02:00','18']),
    '2026-11-29/formal':success(['23:00','41'],['24:00','58'])
  });
  const before = await refreshFeed({ now:'2026-11-29T15:59:59Z',read });
  assert.equal(before.series[0].prices[23],null);
  assert.equal(before.freshUntil,'2026-11-29T16:00:00.000Z');
  assert.equal(isFresh(before,'2026-11-29T16:00:00Z'),false);
  const midnight = await refreshFeed({ now:'2026-11-29T16:00:00Z', read });
  assert.equal(midnight.todayState,'unavailable');
  assert.equal(midnight.series.length,1);
  assert.equal(midnight.series[0].date,formalDate);
  assert.equal(midnight.series[0].prices[23],58);
  const next = await refreshFeed({ now:'2026-11-29T17:00:00Z', read });
  assert.equal(next.todayState,'available');
  assert.equal(next.series[1].prices[0],-12);
  assert.equal(next.series[1].prices[1],null);
});

test('uses the previous-day temporary table when the formal one is unavailable and does not downgrade a known formal record', async () => {
  const temporaryOnly = {
    [`${formalDate}/formal`]:success(),
    [`${formalDate}/temporary`]:success(['01:00','41']),
    [`${today}/temporary`]:success(['01:00','42'])
  };
  const firstRequest = upstream(temporaryOnly);
  const first = await refreshFeed({ now, read:firstRequest.read });
  assert.equal(first.series[0].status,'temporary');
  assert.ok(firstRequest.calls.includes(`${formalDate}/formal`));
  const formal = await refreshFeed({now,read:upstream({[`${formalDate}/formal`]:success(['01:00','-75']),[`${today}/temporary`]:success()}).read});
  const tried = upstream(temporaryOnly);
  const current = await refreshFeed({now,read:tried.read,previous:formal});
  assert.equal(tried.calls.includes(`${formalDate}/temporary`),false);
  assert.deepEqual(current.series.map(row => row.date),[today]);
  assert.equal(current.yesterdayState,'unavailable');
  const repeated = upstream(temporaryOnly);
  const afterInterruption = await refreshFeed({now,read:repeated.read,previous:current});
  assert.equal(repeated.calls.includes(`${formalDate}/temporary`),false);
  assert.equal(afterInterruption.yesterdayState,'unavailable');
  await assert.rejects(refreshFeed({now,read:upstream({[`${formalDate}/temporary`]:temporaryOnly[`${formalDate}/temporary`]}).read,previous:formal}),/No elapsed official prices/);
});

test('preserves the published bytes on network failures, including one-day failures and future-only disclosures', async () => {
  await inTestDirectory(async (outputPath) => {
    const priorFixture = upstream({[`${today}/temporary`]:success(['01:00','77']),[`${formalDate}/formal`]:success(['24:00','85'])});
    const prior = await run({now,outputPath,read:priorFixture.read});
    assert.equal(prior.state,'available');
    const contents = await fs.readFile(outputPath,'utf8');
    const later = '2026-11-30T14:21:00+08:00';
    const missing = [
      {},
      {[`${today}/temporary`]:success(['01:00','88'])},
      {[`${formalDate}/formal`]:success(),[`${today}/temporary`]:success(['15:00','88'])},
    ];
    for (const response of missing) {
      const unavailable = await run({now:later,outputPath,read:upstream(response).read});
      assert.equal(unavailable.state,'unavailable');
      assert.equal(await fs.readFile(outputPath,'utf8'),contents);
    }
    assert.equal(isFresh(JSON.parse(contents),later),false);
  });
});

test('schema revisions and HTTP rejection are still failing runs even when one table is usable', async () => {
  await inTestDirectory(async (outputPath) => {
    const priorFixture = upstream({[`${today}/temporary`]:success(['01:00','77']),[`${formalDate}/formal`]:success(['24:00','85'])});
    await run({now,outputPath,read:priorFixture.read});
    const contents = await fs.readFile(outputPath,'utf8');
    const errors = [
      {status:1,data:[{sj:'01:00',price:'88'}]},
      {status:0,data:[{hour:'01:00',price:'88'}]},
      success(['01:00','88'],['02:00','not a price']),
      success(['01:00','88'],['01:00','99']),
    ];
    for (const current of errors) {
      const read = upstream({[`${formalDate}/formal`]:success(['24:00','85']),[`${today}/temporary`]:current}).read;
      await assert.rejects(run({now,outputPath,read}),/Invalid|Unexpected/);
      assert.equal(await fs.readFile(outputPath,'utf8'),contents);
    }
    await assert.rejects(run({now,outputPath,read:async () => { throw new Error('Official disclosure returned HTTP 403'); }}),/HTTP 403/);
    assert.equal(await fs.readFile(outputPath,'utf8'),contents);
  });
});

test('cuts off official calls before the two upper bounds and leaves the archive in place', async () => {
  assert.equal(defaultEndAt,'2026-12-08T04:00:00Z');
  await inTestDirectory(async (outputPath) => {
    const before = '2026-11-30T00:30:00Z';
    const begin = '2026-11-30T00:25:00Z';
    const end = '2026-12-08T00:30:00Z';
    const read = upstream({[`${today}/temporary`]:success(['01:00',24]),[`${formalDate}/formal`]:success(['24:00',85])}).read;
    const fresh = await run({now:before,startAt:begin,endAt:end,outputPath,read});
    assert.equal(fresh.expiresAt,'2026-12-07T00:25:00.000Z');
    const bytes = await fs.readFile(outputPath,'utf8');
    const unreachable = () => assert.fail('No upstream request allowed at cutoff');
    const expired = await run({now:'2026-12-07T00:25:00Z',endAt:end,outputPath,read:unreachable});
    assert.equal(expired.state,'expired');
    assert.equal(await fs.readFile(outputPath,'utf8'),bytes);
    const globalExpiry = await run({now:defaultEndAt,outputPath:path.join(path.dirname(outputPath),'absent.json'),read:unreachable});
    assert.equal(globalExpiry.state,'expired');
    await assert.rejects(fs.stat(path.join(path.dirname(outputPath),'absent.json')), {code:'ENOENT'});
  });
});
