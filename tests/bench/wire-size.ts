import { LyraBundle } from '../../src/bundle';
import { generateTicketArray } from '../tickets.fixture';
import { testConfig } from '../test-config';

const tickets = generateTicketArray(100_000);
const bundle = await LyraBundle.create(tickets, testConfig);
const json = bundle.toJSON();
const wire = JSON.stringify(json);
const bin = bundle.serialize('binary');

function fmt(byteCount: number) {
  return `${(byteCount / 1024 / 1024).toFixed(2)} MB (${byteCount.toLocaleString()} bytes)`;
}
// eslint-disable-next-line no-console
console.log('v3.1 JSON wire size :', fmt(new TextEncoder().encode(wire).byteLength));
// eslint-disable-next-line no-console
console.log('v4 binary size      :', fmt(bin.byteLength));
// eslint-disable-next-line no-console
console.log('binary / json ratio :', `${((bin.byteLength / new TextEncoder().encode(wire).byteLength) * 100).toFixed(1)}%`);
