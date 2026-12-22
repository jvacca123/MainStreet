#!/usr/bin/env node
import { readFileSync, existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Resy, defaultPaymentId } from './resy.mjs';
import { validate, zonedToEpoch, sleepUntil, snipe, rank } from './snipe.mjs';

const here = (f) => fileURLToPath(new URL(f, import.meta.url));
const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string', default: here('config.json') },
      'dry-run': { type: 'boolean', default: false },
      now: { type: 'boolean', default: false },
    },
  });
  const command = positionals[0];
  if (!['check', 'run'].includes(command)) {
    console.log('Usage: node cli.mjs check | run [--dry-run] [--now] [--config file]');
    process.exitCode = 2;
    return;
  }
  if (existsSync(here('.env'))) process.loadEnvFile(here('.env'));
  const config = validate(JSON.parse(readFileSync(values.config, 'utf8')));
  const env = process.env;
  const resy = new Resy({
    apiKey: env.RESY_API_KEY,
    token: env.RESY_AUTH_TOKEN,
    email: env.RESY_EMAIL,
    password: env.RESY_PASSWORD,
    baseUrl: env.RESY_BASE_URL || undefined,
  });

  const user = await resy.user();
  const skew = Date.parse(resy.lastDateHeader) - Date.now();
  if (Math.abs(skew) > 2000) log(`WARNING: your clock differs from Resy's by ~${Math.round(skew / 1000)}s. Turn on automatic time sync.`);
  const venueId = await resy.venueId(config.venue);
  const paymentId = config.allowCardOnFile ? defaultPaymentId(user) : undefined;
  if (config.allowCardOnFile && !paymentId) throw new Error('allowCardOnFile is true but your Resy account has no saved card');
  const dropAt = zonedToEpoch(config.dropAt, config.dropTimezone);
  log(`Logged in. Venue ${venueId}, party of ${config.partySize}, ${config.date} ${config.earliest}-${config.latest}`);
  log(`Card on file: ${paymentId ? 'WILL be used if the restaurant asks (deposits and no-show fees may apply)' : 'not used'}`);
  log(`Drop: ${new Date(dropAt).toISOString()} (${config.dropAt} ${config.dropTimezone})`);

  if (command === 'check') {
    const slots = await resy.find({ venueId, date: config.date, partySize: config.partySize });
    log(`${slots.length} slot(s) open right now, ${rank(slots, config).length} matching`);
    for (const s of slots) console.log(`  ${s.start}  ${s.type}`);
    return;
  }

  if (!values.now) {
    if (dropAt < Date.now()) throw new Error('dropAt is in the past. Use --now to start immediately.');
    log('Waiting for the drop. Keep this machine awake and online.');
    await sleepUntil(dropAt - 60_000);
    await resy.user(); // renew the login if it expired while waiting
    await sleepUntil(dropAt - 1500);
    await resy.user().catch(() => {}); // open the connection before it matters
    await sleepUntil(dropAt - 200);
  }
  log('Polling');
  const result = await snipe(resy, config, { venueId, paymentId, dryRun: values['dry-run'], log });
  if (!result) {
    log('No table: nothing matching could be booked in the window.');
    process.exitCode = 1;
  } else if (result.dryRun) {
    log(`DRY RUN: would have booked ${result.slot.start} ${result.slot.type}`);
  } else {
    log(`BOOKED ${result.slot.start} ${result.slot.type} (reservation ${result.confirmation.reservation_id ?? 'id not returned'})`);
  }
}

main().catch((err) => {
  console.error(`ERROR: ${err.message}`);
  process.exitCode = 1;
});
