// Load for the deployed bench: checks that the Blood Worker and its JS twin answer alike,
// then runs each route as its own phase (both Workers at once, 8 requests in flight each)
// and writes each phase's time window to windows.json for cpu.mjs.
//   node load.mjs <blood base URL> <js base URL> [scale]
import fs from "node:fs";

const [blood, js, scaleArg] = process.argv.slice(2);
if (!blood || !js) { console.error("usage: node load.mjs <blood url> <js url> [scale]"); process.exit(1); }
const scale = Number(scaleArg ?? 1);
const ROUTES = [
	{ name: "hello", path: (i) => `/hello/bench${i}`, n: 600 },
	{ name: "page", path: () => "/page", n: 600 },
	{ name: "kv", path: () => "/kv", n: 150 },
	{ name: "d1", path: (i) => `/d1/${1 + (i % 20)}`, n: 400 },
];

async function get(base, path) {
	const t0 = performance.now();
	const res = await fetch(base + path);
	const t1 = performance.now(); // headers in: time to first byte
	const body = await res.text();
	return { status: res.status, type: res.headers.get("content-type"), body, ttfb: t1 - t0 };
}

for (const p of ["/hello/same", "/page", "/d1/3", "/nope"]) {
	const [a, b] = await Promise.all([get(blood, p), get(js, p)]);
	const same = a.status === b.status && a.type === b.type && a.body === b.body;
	console.log(`${same ? "same" : "DIFFERENT"} ${p} (${a.status}, ${a.body.length} bytes)`);
	if (!same && p !== "/nope") { console.log(JSON.stringify(a.body), "\n", JSON.stringify(b.body)); }
}

async function phase(base, route, n) {
	const ttfb = [];
	let errors = 0, next = 0;
	async function worker() {
		while (next < n) {
			const i = next++;
			try {
				const r = await get(base, route.path(i));
				if (r.status !== 200) errors++;
				ttfb.push(r.ttfb);
			} catch { errors++; }
		}
	}
	await Promise.all(Array.from({ length: 8 }, worker));
	ttfb.sort((x, y) => x - y);
	const q = (f) => ttfb[Math.min(ttfb.length - 1, Math.floor(f * ttfb.length))].toFixed(1);
	return { n, errors, p50: q(0.5), p90: q(0.9), p99: q(0.99) };
}

const windows = [];
for (const route of ROUTES) {
	const n = Math.round(route.n * scale);
	await Promise.all([get(blood, route.path(0)), get(js, route.path(0))]); // warm
	const start = new Date();
	const [a, b] = await Promise.all([phase(blood, route, n), phase(js, route, n)]);
	const end = new Date();
	windows.push({ route: route.name, start: start.toISOString(), end: end.toISOString() });
	console.log(`${route.name.padEnd(6)} blood: ${n} req, ${a.errors} errors, TTFB p50 ${a.p50} p90 ${a.p90} p99 ${a.p99} ms | js: ${b.errors} errors, TTFB p50 ${b.p50} p90 ${b.p90} p99 ${b.p99} ms`);
	await new Promise((r) => setTimeout(r, 5000)); // a gap between windows
}
fs.writeFileSync(new URL("./windows.json", import.meta.url), JSON.stringify(windows, null, 2));
console.log("windows in windows.json; run cpu.mjs once analytics catch up (a few minutes)");
