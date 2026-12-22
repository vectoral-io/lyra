import { readFileSync } from 'node:fs';

export function linuxResidentMemory(status: string) {
  function bytes(field: string) {
    const match = status.match(new RegExp(`^${field}:\\s+(\\d+) kB$`, 'm'));
    if (!match) throw new Error(`Missing Linux ${field} memory counter`);
    return Number(match[1]) * 1024;
  }
  return { rssBytes: bytes('VmRSS'), peakRssBytes: bytes('VmHWM') };
}

export function peakBytes(raw: number, bun: boolean, platform: string) {
  // Bun 1.3.6 exposes raw ru_maxrss: bytes on Darwin, KiB on Linux.
  // Node normalizes ru_maxrss to KiB on both platforms.
  return raw * (bun && platform === 'darwin' ? 1 : 1024);
}

export function residentMemory() {
  if (process.platform === 'linux') {
    // ru_maxrss survives exec and can inherit the coordinator's peak when
    // spawned via vfork. VmHWM belongs to this executable's address space.
    const current = linuxResidentMemory(readFileSync('/proc/self/status', 'utf8'));
    const after = linuxResidentMemory(readFileSync('/proc/self/status', 'utf8'));
    return { rssBytes: current.rssBytes, peakRssBytes: after.peakRssBytes };
  }
  if (process.platform !== 'darwin') throw new Error('Native resident-memory probes require Linux or macOS');
  // Read current FIRST. Reading the counters can itself fault in a page, so a
  // previously read high-water value can be smaller than a later current RSS.
  const rssBytes = process.memoryUsage.rss();
  return { rssBytes, peakRssBytes: peakBytes(process.resourceUsage().maxRSS, typeof Bun !== 'undefined', process.platform) };
}
