import type { SpawnSyncReturns } from 'node:child_process'

export function execResponse({ stdout, stderr, status, signal }: SpawnSyncReturns<string>) {
  const frames: [string, object][] = [
    ['stdout', { data: stdout }],
    ['stderr', { data: stderr }],
    ['exit', { exitCode: status, signal, durationMs: 0 }]
  ]
  return new Response(
    frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''),
    { headers: { 'Content-Type': 'text/event-stream' } }
  )
}
