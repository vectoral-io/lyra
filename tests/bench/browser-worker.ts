import { createInterface } from 'node:readline';
import { browserClient } from './browser-client';
import type { ClientOptions } from './clients';

// Run Playwright in its supported Node host. Keeping the coordinator in Bun
// must not make browser pipe handling depend on Bun's child-process emulation.
const worker = await browserClient(JSON.parse(process.env.BENCH_BROWSER_OPTIONS!) as ClientOptions);
process.once('SIGTERM', () => {
  void worker.close().finally(() => process.exit()); 
});
process.stdout.write(JSON.stringify({ id: 0, result: await worker.ready }) + '\n');
try {
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    try {
      if (request.command === 'shutdown') {
        process.stdout.write(JSON.stringify({ id: request.id, result: null }) + '\n'); break;
      }
      const result = await worker.request(request.command, request.name, request.count);
      process.stdout.write(JSON.stringify({ id: request.id, result }) + '\n');
    }
    catch(error) {
      process.stdout.write(JSON.stringify({ id: request.id, error: String(error) }) + '\n');
      process.exitCode = 1; break;
    }
  }
}
finally {
  await worker.close();
  process.stdin.destroy();
}
