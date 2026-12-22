import { performance } from 'node:perf_hooks';

const minutes = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

export function validate(c) {
  const errors = [];
  const time = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!c.venue) errors.push('venue is required');
  if (!Number.isInteger(c.partySize) || c.partySize < 1) errors.push('partySize must be a positive integer');
  if (!/^\d{4}-\d\d-\d\d$/.test(c.date ?? '')) errors.push('date must be YYYY-MM-DD');
  for (const k of ['earliest', 'latest', 'ideal']) if (!time.test(c[k] ?? '')) errors.push(`${k} must be HH:MM (24h)`);
  if (!errors.length && !(c.earliest <= c.ideal && c.ideal <= c.latest)) errors.push('need earliest <= ideal <= latest');
  if (c.tableTypes !== undefined && !Array.isArray(c.tableTypes)) errors.push('tableTypes must be a list');
  if (c.allowCardOnFile !== undefined && typeof c.allowCardOnFile !== 'boolean') errors.push('allowCardOnFile must be true or false');
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?$/.test(c.dropAt ?? '')) errors.push('dropAt must be YYYY-MM-DDTHH:MM:SS, no offset');
  try {
    if (!c.dropTimezone) throw 0;
    new Intl.DateTimeFormat('en-US', { timeZone: c.dropTimezone });
  } catch {
    errors.push('dropTimezone must be an IANA name such as America/New_York');
  }
  const { pollMs = 250, windowSeconds = 30 } = c;
  if (!(pollMs >= 200)) errors.push('pollMs must be at least 200');
  if (!(windowSeconds > 0 && windowSeconds <= 120)) errors.push('windowSeconds must be 1-120');
  if (errors.length) throw new Error(`Bad config:\n  - ${errors.join('\n  - ')}`);
  return { tableTypes: [], allowCardOnFile: false, ...c, pollMs, windowSeconds };
}

/** Convert a wall-clock time in an IANA zone to epoch ms (DST-aware). */
export function zonedToEpoch(local, timeZone) {
  const wanted = Date.parse(`${local}Z`);
  const fmt = new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'medium' });
  const offset = (t) => Date.parse(`${fmt.format(t).replace(' ', 'T')}Z`) - t;
  const guess = wanted - offset(wanted);
  return wanted - offset(guess);
}

/** Slots inside the time window, closest to ideal first; ties go by tableTypes order. */
export function rank(slots, c) {
  const types = c.tableTypes.map((t) => t.toLowerCase());
  const at = (s) => minutes(s.start.slice(11, 16));
  const typeRank = (s) => types.indexOf(s.type.toLowerCase());
  return slots
    .filter((s) => s.start.startsWith(c.date))
    .filter((s) => at(s) >= minutes(c.earliest) && at(s) <= minutes(c.latest))
    .filter((s) => !types.length || typeRank(s) >= 0)
    .sort((a, b) => Math.abs(at(a) - minutes(c.ideal)) - Math.abs(at(b) - minutes(c.ideal)) || typeRank(a) - typeRank(b));
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

export async function sleepUntil(epoch) {
  // setTimeout overflows past ~24.8 days, and wall time can shift while asleep.
  for (let left; (left = epoch - Date.now()) > 0; ) await sleep(Math.min(left, 60_000));
}

/**
 * Poll until a matching slot appears, then book it. Books at most one table:
 * bookings are sent one at a time, and any ambiguous outcome stops the run.
 */
export async function snipe(resy, c, { venueId, paymentId, dryRun = false, log = console.log }) {
  const deadline = performance.now() + c.windowSeconds * 1000;
  const query = { venueId, date: c.date, partySize: c.partySize };
  while (performance.now() < deadline) {
    const pollStart = performance.now();
    let wait = c.pollMs;
    let slots = [];
    try {
      slots = rank(await resy.find(query), c);
    } catch (err) {
      if ([400, 401, 402, 403, 419].includes(err.status)) throw err; // retrying cannot help
      if (err.status === 429) wait = Math.max(err.retryAfterMs, 3000);
      log(`find failed: ${err.message}`);
    }

    if (slots.length) {
      const top = slots.slice(0, 3);
      log(`${slots.length} matching slot(s): ${top.map((s) => `${s.start.slice(11, 16)} ${s.type}`).join(', ')}`);
      if (dryRun) return { dryRun: true, slot: top[0] };

      // Fetch book tokens in parallel (this reserves nothing), then book in order.
      const pending = top.map((s) => resy.bookToken(s, query).then((token) => ({ token }), (error) => ({ error })));
      for (const [i, slot] of top.entries()) {
        const { token, error } = await pending[i];
        if (error) {
          if (error.status === 429) wait = Math.max(wait, error.retryAfterMs, 3000);
          log(`details failed for ${slot.start}: ${error.message}`);
          continue;
        }
        try {
          return { slot, confirmation: await resy.book(token, paymentId) };
        } catch (err) {
          if (err.status === 402) {
            throw new Error('This restaurant requires a card. Set allowCardOnFile to true, and have a card saved in Resy.');
          }
          if (err.status === 429) {
            wait = Math.max(wait, err.retryAfterMs, 3000);
            log('rate-limited while booking; backing off');
            break;
          }
          // Only these mean "definitely not booked": slot gone, or refused.
          if (![404, 409, 410, 412].includes(err.status)) {
            throw new Error(`Booking outcome unknown, so stopping to avoid a double booking. CHECK YOUR RESY ACCOUNT. (${err.message})`);
          }
          log(`lost ${slot.start}: ${err.message}`);
        }
      }
    }
    await sleep(wait - (performance.now() - pollStart));
  }
  return null;
}
