// Streaming, checked from the outside: runs `artery dev` on this app and reads its answers as a
// visitor does, with the time each piece arrived.   node check.mjs [port]
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";

const port = Number(process.argv[2] ?? 8791);
const base = `http://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
function check(ok, what) {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (!ok) failed++;
}

// One request on a connection of its own: { status, headers, pieces: [[ms, text]], end, ms }.
// `leave` hangs up that many ms after the first piece.
function get(path, { headers = {}, method = "GET", leave = null } = {}) {
	return new Promise((resolve) => {
		const t0 = performance.now(), pieces = [];
		const now = () => Math.round(performance.now() - t0);
		const done = (res, end) => resolve({ status: res?.statusCode, headers: res?.headers ?? {}, pieces, text: pieces.map((p) => p[1]).join(""), end, ms: now() });
		const req = http.request(base + path, { headers, method, agent: false }, (res) => {
			res.on("data", (d) => {
				if (!pieces.length && leave !== null) setTimeout(() => req.destroy(), leave);
				pieces.push([now(), d.toString("latin1")]);
			});
			res.on("end", () => done(res, "whole"));
			res.on("error", () => done(res, "broken"));
		});
		req.on("error", () => done(null, "broken"));
		req.end();
	});
}
const gaps = (pieces) => pieces.slice(1).map((p, i) => p[0] - pieces[i][0]);
const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];

// Memory of the runtime (every workerd under this process), in MB.
function memory() {
	let kb = 0;
	for (const pid of fs.readdirSync("/proc").filter((f) => /^\d+$/.test(f))) {
		try {
			if (!/workerd/.test(fs.readFileSync(`/proc/${pid}/comm`, "utf8"))) continue;
			kb += Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"))[1]);
		} catch {}
	}
	return Math.round(kb / 1024);
}

let log = "";
const dev = spawn("node", ["../../bin/artery.mjs", "dev", "--port", String(port)], { cwd: import.meta.dirname, detached: true });
for (const s of [dev.stdout, dev.stderr]) s.on("data", (d) => { log += d; });
const stop = () => { try { process.kill(-dev.pid, "SIGKILL"); } catch {} };
process.on("exit", stop);
dev.on("exit", (c) => { console.log(`artery dev stopped (${c})\n${log}`); process.exit(1); });
for (let i = 0; ; i++) {
	try { if ((await fetch(`${base}/hello`)).ok) break; } catch {}
	if (i > 150) { console.log(`artery dev isn't answering\n${log}`); process.exit(1); }
	await sleep(200);
}

// --- Pieces ---------------------------------------------------------------------------------

const ten = await get("/ticks/10/200", { headers: { "x-who": "ada" } });
console.log(`     arrived at ${ten.pieces.map((p) => p[0]).join(", ")} ms`);
check(ten.pieces.length === 10 && ten.end === "whole" && ten.text === Array.from({ length: 10 }, (_, i) => `${i} ada\n`).join(""), "ten pieces arrive one by one");
check(gaps(ten.pieces).every((g) => g > 150 && g < 300), `200 ms apart (gaps ${gaps(ten.pieces).join(", ")})`);

const alone = [];
for (let i = 0; i < 100; i++) alone.push((await get("/hello")).ms);
const streams = Array.from({ length: 10 }, (_, i) => get("/ticks/10/200", { headers: { "x-who": `visitor-${i}` } }));
await sleep(300);
const beside = [];
for (let t = performance.now(); performance.now() - t < 1200; ) beside.push((await get("/hello")).ms);
const all = await Promise.all(streams);
check(all.every((r, i) => r.end === "whole" && r.pieces.length === 10 && r.text === Array.from({ length: 10 }, (_, k) => `${k} visitor-${i}\n`).join("")), "ten streams at once, each reading its own request's header for every piece");
check(Math.max(...all.map((r) => r.ms)) < 2600, `ten streams take as long as one (${all.map((r) => r.ms).join(", ")} ms)`);
check(pct(beside, 0.5) <= pct(alone, 0.5) + 5, `ordinary requests meanwhile: p50 ${pct(beside, 0.5)} ms, p90 ${pct(beside, 0.9)} ms of ${beside.length} (alone: ${pct(alone, 0.5)}, ${pct(alone, 0.9)} ms)`);

const ev = await get("/events/2/2500");
check(ev.headers["content-type"] === "text/event-stream; charset=utf-8" && ev.text.replaceAll(":\n\n", "") === "event: tick\nid: 0\ndata: 0\n\nevent: tick\nid: 1\ndata: 1\n\n", "server-sent events");
check(ev.pieces.filter((p) => p[1] === ":\n\n").length === 2, "a comment every second while the route is quiet");

const broke = await get("/breaks");
check(broke.end === "broken" && broke.status === 200 && broke.text === "half", `a failure after the first piece breaks the connection off (${broke.status}, "${broke.text}", ${broke.end})`);
const head = await get("/ticks/10/200", { method: "HEAD" });
check(head.status === 200 && head.pieces.length === 0 && head.ms < 200, `HEAD gets the headers and runs none of it (${head.ms} ms)`);

// --- A slow reader ----------------------------------------------------------------------------

const before = memory();
const big = await new Promise((resolve) => {
	let got = 0, peak = 0;
	const t0 = performance.now();
	http.get(`${base}/big/100`, { agent: false }, (res) => {
		res.on("data", (d) => {
			got += d.length;
			res.pause();
			setTimeout(() => res.resume(), 2); // about 25 MB a second at most
			peak = Math.max(peak, memory());
		});
		res.on("end", () => resolve({ got, peak, s: (performance.now() - t0) / 1000 }));
	});
});
check(big.got === 100 * 1024 * 1024 && big.peak - before < 60, `100 MB to a slow reader in ${big.s.toFixed(1)} s: the runtime's memory went from ${before} to ${big.peak} MB at most`);

dev.removeAllListeners("exit");
stop();
if (failed) console.log(`\n${log}`);
console.log(failed ? `${failed} failed` : "all ok");
process.exit(failed ? 1 : 0);
