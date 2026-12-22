import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Resy, defaultPaymentId } from './resy.mjs';
import { validate, zonedToEpoch, rank, snipe } from './snipe.mjs';

const base = {
  venue: 1, partySize: 2, date: '2027-01-20', earliest: '18:00', latest: '21:00', ideal: '19:30',
  dropAt: '2027-01-06T10:00:00', dropTimezone: 'America/New_York', windowSeconds: 1, pollMs: 200,
};
const slot = (time, type = 'Dining Room') => ({ config: { token: `t-${time}`, type }, date: { start: `2027-01-20 ${time}:00` } });

/** Fake Resy. `book(n, form)` returns the status for the nth booking attempt. */
async function fake(t, { emptyPolls = 0, slots = [slot('19:30'), slot('20:00')], book = () => 200, find } = {}) {
  const calls = { find: 0, book: [], login: 0 };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, 'http://x');
    const send = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (url.pathname === '/4/auth/password') { calls.login++; return send(200, { token: 'fresh' }); }
    if (url.pathname === '/2/user') return req.headers['x-resy-auth-token'] === 'fresh' ? send(200, { id: 1 }) : send(419, {});
    if (url.pathname === '/3/venue') return send(200, { id: { resy: url.searchParams.get('url_slug') === 'foo' ? 77 : 0 } });
    if (url.pathname === '/4/find') {
      calls.find++;
      if (find) return send(find, {});
      return send(200, { results: { venues: [{ slots: calls.find > emptyPolls ? slots : [] }] } });
    }
    if (url.pathname === '/3/details') return send(200, { book_token: { value: `b-${url.searchParams.get('config_id')}` } });
    if (url.pathname === '/3/book') {
      const form = Object.fromEntries(new URLSearchParams(body));
      calls.book.push(form);
      const status = book(calls.book.length, form);
      if (status === 'drop') return req.socket.destroy();
      return send(status, { reservation_id: 9 });
    }
    send(404, {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const resy = new Resy({ apiKey: 'k', token: 'old', email: 'e', password: 'p', baseUrl: `http://127.0.0.1:${server.address().port}` });
  return { calls, resy };
}
const go = (resy, extra = {}) => snipe(resy, validate(base), { venueId: 1, log() {}, ...extra });

test('timezone conversion handles DST', () => {
  assert.equal(zonedToEpoch('2027-01-06T10:00:00', 'America/New_York'), Date.UTC(2027, 0, 6, 15));
  assert.equal(zonedToEpoch('2027-07-06T10:00:00', 'America/New_York'), Date.UTC(2027, 6, 6, 14));
});

test('ranking filters by window and type, closest to ideal first', () => {
  const s = [['17:00', 'Bar'], ['18:00', 'Bar'], ['19:45', 'Patio'], ['19:15', 'Bar'], ['19:30', 'Counter']]
    .map(([h, type]) => ({ start: `2027-01-20 ${h}:00`, type }));
  const got = rank(s, validate({ ...base, tableTypes: ['bar', 'patio'] })).map((x) => x.start.slice(11, 16));
  assert.deepEqual(got, ['19:15', '19:45', '18:00']);
});

test('bad config is rejected', () => {
  assert.throws(() => validate({ ...base, pollMs: 10 }), /pollMs/);
  assert.throws(() => validate({ ...base, allowCardOnFile: 'false' }), /allowCardOnFile/);
});

test('expired token triggers login; URL resolves to a venue id', async (t) => {
  const { resy, calls } = await fake(t);
  assert.equal((await resy.user()).id, 1);
  assert.equal(calls.login, 1);
  assert.equal(await resy.venueId('https://resy.com/cities/new-york-ny/venues/foo?date=x'), 77);
});

test('polls until slots appear, books the ideal one once, without a card', async (t) => {
  const { resy, calls } = await fake(t, { emptyPolls: 2 });
  const r = await go(resy);
  assert.equal(r.slot.start, '2027-01-20 19:30:00');
  assert.equal(calls.find, 3);
  assert.equal(calls.book.length, 1);
  assert.equal(calls.book[0].book_token, 'b-t-19:30');
  assert.ok(!('struct_payment_method' in calls.book[0]));
});

test('sends the card only when given one', async (t) => {
  const { resy, calls } = await fake(t);
  await go(resy, { paymentId: defaultPaymentId({ payment_methods: [{ id: 1 }, { id: 5, is_default: true }] }) });
  assert.equal(calls.book[0].struct_payment_method, '{"id":5}');
});

test('falls through to the next slot when the first is taken', async (t) => {
  const { resy, calls } = await fake(t, { book: (n) => (n === 1 ? 404 : 200) });
  assert.equal((await go(resy)).slot.start, '2027-01-20 20:00:00');
  assert.equal(calls.book.length, 2);
});

for (const outcome of [500, 'drop']) {
  test(`stops after an ambiguous booking result (${outcome})`, async (t) => {
    const { resy, calls } = await fake(t, { book: () => outcome });
    await assert.rejects(go(resy), /CHECK YOUR RESY ACCOUNT/);
    assert.equal(calls.book.length, 1);
  });
}

test('402 explains the card setting', async (t) => {
  const { resy } = await fake(t, { book: () => 402 });
  await assert.rejects(go(resy), /allowCardOnFile/);
});

test('dry run never books', async (t) => {
  const { resy, calls } = await fake(t);
  assert.equal((await go(resy, { dryRun: true })).dryRun, true);
  assert.equal(calls.book.length, 0);
});

test('backs off when rate-limited; gives up at the end of the window', async (t) => {
  const { resy, calls } = await fake(t, { find: 429 });
  assert.equal(await go(resy), null);
  assert.equal(calls.find, 1);
});
