// Sequential HTTP latency against a running Worker: node js/bench.mjs BASE_URL [n]
const base = process.argv[2] ?? "http://127.0.0.1:8411";
const n = Number(process.argv[3] ?? 300);
const routes = [["GET", "/hello/bench"], ["GET", "/"], ["GET", "/nope"]];
const pct = (xs, p) => xs[Math.min(xs.length - 1, Math.floor(xs.length * p))];
for (const [method, path] of routes) {
  for (let i = 0; i < 20; i++) await (await fetch(base + path, { method })).arrayBuffer();
  const times = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    const r = await fetch(base + path, { method });
    await r.arrayBuffer();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  console.log(`${method} ${path.padEnd(14)} p50 ${pct(times, 0.5).toFixed(2)} ms  p90 ${pct(times, 0.9).toFixed(2)} ms  p99 ${pct(times, 0.99).toFixed(2)} ms`);
}
