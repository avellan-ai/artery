// Streaming, checked from the outside: runs `artery dev` on this app and reads its answers as a
// visitor does, with the time each piece arrived. A stand-in for a model runs beside it, which
// notes what it sent and when its connections closed.
//   node check.mjs [pieces|model|edges|sockets|slow ..] (default: all, one after the other; PORT, default 8791)
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import zlib from "node:zlib";

const port = Number(process.env.PORT ?? 8791);
const parts = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
function check(ok, what) {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (!ok) failed++;
}

// One request on a connection of its own: { status, headers, pieces: [[ms, text]], end, ms, t0 }.
// `leave` hangs up that many ms after the first piece.
function get(path, { headers = {}, method = "GET", leave = null } = {}) {
	return new Promise((resolve) => {
		const t0 = performance.now(), pieces = [];
		const now = () => Math.round(performance.now() - t0);
		const done = (res, end) => resolve({ status: res?.statusCode, headers: res?.headers ?? {}, pieces, text: pieces.map((p) => p[1]).join(""), end, ms: now(), t0 });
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

// The model. /say/N/MS sends N words MS apart; /quiet one word and then nothing for a minute;
// /flood/MB as much as is taken; /gzip a compressed answer; /cut half of one; /parts two pieces of
// a known length, with headers meant for this connection only; /none/STATUS no body.
const calls = [];
const model = http.createServer(async (req, res) => {
	const [, what, a, b] = req.url.split("/");
	const call = { what, t0: performance.now(), sent: [], bytes: 0, closed: null, whole: false };
	const now = () => Math.round(performance.now() - call.t0);
	calls.push(call);
	res.on("close", () => { call.closed = now(); call.whole = res.writableFinished; });
	res.setHeader("x-model", "stand-in");
	const say = (s) => { call.sent.push(now()); res.write(s); };
	if (what === "say") {
		for (let i = 0; i < Number(a) && !res.destroyed; i++) { if (i) await sleep(Number(b)); say(`word${i} `); }
		res.end();
	} else if (what === "quiet") {
		say("hm ");
	} else if (what === "flood") {
		const piece = Buffer.alloc(65536, 120);
		let go = () => {};
		res.on("drain", () => go()).on("close", () => go());
		for (let i = 0; i < Number(a) * 16 && !res.destroyed; i++) {
			call.bytes += piece.length;
			if (!res.write(piece)) await new Promise((r) => { go = r; });
		}
		res.end();
	} else if (what === "parts") {
		res.writeHead(200, { "content-length": "10", connection: "x-hop", "x-hop": "secret", "proxy-authorization": "secret" });
		say("first");
		await sleep(100);
		res.end("rest.");
	} else if (what === "none") {
		res.writeHead(Number(a)).end();
	} else if (what === "gzip") {
		res.setHeader("content-encoding", "gzip");
		res.end(zlib.gzipSync("squeezed ".repeat(1000)));
	} else {
		say("half");
		await sleep(100);
		res.destroy();
	}
}).listen(0, "127.0.0.1");
await new Promise((r) => model.once("listening", r));
const last = () => calls[calls.length - 1];
async function until(f, ms) { for (const t = performance.now(); performance.now() - t < ms && !f(); ) await sleep(10); return f(); }

let log = "";
const env = { ...process.env, MODEL_URL: `http://127.0.0.1:${model.address().port}` };
const dev = spawn("node", ["../../bin/artery.mjs", "dev", "--port", String(port)], { cwd: import.meta.dirname, detached: true, env });
for (const s of [dev.stdout, dev.stderr]) s.on("data", (d) => { log += d; });
const stop = () => { try { process.kill(-dev.pid, "SIGKILL"); } catch {} };
process.on("exit", stop);
dev.on("exit", (c) => { console.log(`artery dev stopped (${c})\n${log}`); process.exit(1); });
for (let i = 0; ; i++) {
	try { if ((await fetch(`${base}/hello`)).ok) break; } catch {}
	if (i > 150) { console.log(`artery dev isn't answering\n${log}`); process.exit(1); }
	await sleep(200);
}

const checks = {};

// Answers sent piece by piece.
checks.pieces = async () => {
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
};

// A fetched answer, relayed or passed on while it arrives.
checks.model = async () => {
	for (const how of ["relay", "tokens", "pass"]) {
		const r = await get(`/${how}/say/10/200`);
		const words = how === "tokens" ? r.pieces.filter((p) => p[1].includes("word")) : r.pieces;
		const late = words.map((p, i) => Math.round(r.t0 + p[0] - last().t0 - last().sent[i]));
		check(words.length === 10 && r.end === "whole" && r.text.includes("word9"), `${how}: ten pieces, as the model sends them`);
		console.log(`     each reached the visitor ${late.join(", ")} ms after the model sent it`);
		if (how === "pass") check(r.headers["x-model"] === "stand-in", "pass: with the model's headers");
	}
	for (const how of ["relay", "pass"]) {
		const z = await get(`/${how}/gzip`);
		const plain = z.headers["content-encoding"] === "gzip" ? zlib.gunzipSync(Buffer.from(z.text, "latin1")).toString() : z.text;
		check(plain === "squeezed ".repeat(1000), `${how}: a compressed answer (${z.headers["content-encoding"] ?? "sent plain"}, ${z.text.length} bytes)`);
		const cut = await get(`/${how}/cut`);
		check(cut.end === "broken" && cut.text === "half", `${how}: a model that hangs up halfway ("${cut.text}", ${cut.end})`);
	}
	// The visitor leaves while the model is talking, and while it is silent.
	for (const how of ["relay", "pass"]) {
		await get(`/${how}/say/50/200`, { leave: 500 });
		const call = last(), left = Math.round(performance.now() - call.t0);
		check(await until(() => call.closed !== null, 3000) && !call.whole, `${how}: the visitor left at ${left} ms and the model's connection closed at ${call.closed} ms, ${call.sent.length} of 50 words sent`);
	}
	await get("/tokens/quiet", { leave: 300 });
	const call = last(), left = Math.round(performance.now() - call.t0);
	check(await until(() => call.closed !== null, 3000), `tokens: the visitor left a silent model at ${left} ms and its connection closed at ${call.closed} ms (a comment every 1000 ms)`);
	check((await get("/ticks/2/10")).text === "0 -\n1 -\n", "and the Worker still answers");
};

// Answers without a body, half-read ones, ones that can't be made, and waits longer than a timer.
checks.edges = async () => {
	for (const path of ["/relay/none/204", "/relay/none/205", "/relay/none/304", "/pass/none/204", "/as/205/parts"]) {
		const r = await get(path);
		check(String(r.status) === /\d+/.exec(path)[0] && r.end === "whole" && r.text === "", `${path} has no body (${r.status}, ${r.end})`);
	}
	const whole = await get("/pass/parts");
	check(whole.text === "firstrest." && !whole.headers["x-hop"] && !whole.headers["proxy-authorization"] && whole.headers["x-model"], "pass: without the headers meant for the model's own connection");
	const rest = await get("/rest/parts");
	check(rest.status === 200 && rest.end === "whole" && rest.text === "rest." && !rest.headers["content-length"], `rest: what is left after the first piece ("${rest.text}", ${rest.end})`);
	await get("/rest/say/50/200", { leave: 500 });
	check(await until(() => last().closed !== null, 3000) && !last().whole && last().sent.length > 1, `rest: the model's connection closed when the visitor left, ${last().sent.length} of 50 words sent`);
	const odd = await get("/as/600/say/50/200");
	check(odd.status === 500 && !odd.text.includes("hung"), `an answer that can't be made fails, and says why (${odd.status}, ${odd.text.split("\n")[0].slice(0, 90)})`);
	check(await until(() => last().closed !== null, 1000) && !last().whole, "and its fetch is stopped");
	const long = await get("/ticks/2/4294967295", { leave: 500 }), quiet = await get("/events/2/500?beat=4294967295");
	check(long.pieces.length === 1 && !quiet.text.includes(":\n\n"), `the longest pause and beat don't come round at once (${long.pieces.length} piece, ${quiet.pieces.length} events)`);
};

// Bytes over WebSockets, both ways.
checks.sockets = async () => {
	const open = (path) => new Promise((resolve, reject) => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`), got = [];
		ws.binaryType = "arraybuffer";
		ws.onmessage = (e) => got.push(typeof e.data === "string" ? e.data : Buffer.from(e.data));
		ws.onopen = () => resolve({ ws, got });
		ws.onerror = () => reject(new Error(`no socket at ${path}`));
	});
	const all = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
	const a = await open("/wires/w"), b = await open("/wires/w"), other = await open("/wires/x");
	a.ws.send(all);
	await until(() => a.got.length && b.got.length, 2000);
	check(a.got.length === 1 && Buffer.isBuffer(a.got[0]) && a.got[0].equals(all), `bytes 0 to 255 come back the same, as a binary message (${a.got[0]?.length} bytes)`);
	check(b.got.length === 1 && all.equals(b.got[0]) && other.got.length === 0, "and reach the wire's other socket, and no other wire's");
	a.ws.send(new Uint8Array(1));
	a.ws.send(all);
	await until(() => a.got.length === 2, 2000);
	check(a.got.length === 2 && all.equals(Buffer.from(a.got[1])), "a message the class fails on, whatever its reason says, doesn't change how the next is read");
	const large = Buffer.alloc(1024 * 1024, all);
	a.got.length = 0;
	const t0 = performance.now();
	a.ws.send(large);
	a.ws.send(new Uint8Array(0));
	a.ws.send("plain text");
	for (let i = 0; i < 200; i++) a.ws.send(new Uint8Array(960).fill(i));
	await until(() => a.got.length === 203, 5000);
	check(large.equals(a.got[0]) && a.got[1]?.length === 0 && a.got[2] === "plain text", "1 MiB, an empty message and a text one, each as it was sent");
	check(a.got.slice(3).length === 200 && a.got.slice(3).every((m, i) => m.length === 960 && m.every((x) => x === i)), `then 200 messages of 960 bytes in order (all in ${Math.round(performance.now() - t0)} ms)`);
	const e = await open("/echoes/e");
	e.ws.send(Buffer.from("héllo"));
	e.ws.send("again");
	await until(() => e.got.length === 2, 2000);
	check(e.got[0] === "héllo" && e.got[1] === "again", "a class without on_bytes gets a binary message as text, as before");
	for (const s of [a, b, other, e]) s.ws.close();
};

// Memory stays flat when the reader is slower than the route, or than the model.
checks.slow = async () => {
	const mb = 100, perMs = 12800; // 12.8 MB/s, far less than either sender could do
	const slowly = (path) => new Promise((resolve) => {
		let got = 0, peak = 0;
		const t0 = performance.now(), before = memory();
		http.get(base + path, { agent: false }, (res) => {
			res.on("data", (d) => {
				got += d.length;
				const early = got / perMs - (performance.now() - t0);
				if (early > 1) { res.pause(); setTimeout(() => res.resume(), early); }
				peak = Math.max(peak, memory());
			});
			res.on("end", () => resolve({ got, before, peak, s: ((performance.now() - t0) / 1000).toFixed(1) }));
		});
	});
	for (const how of ["big", "relay/flood", "pass/flood"]) {
		const r = await slowly(`/${how}/${mb}`);
		check(r.got === mb * 1024 * 1024 && r.peak - r.before < 60, `${how}: ${mb} MB in ${r.s} s, the runtime's memory went from ${r.before} to ${r.peak} MB at most`);
	}
	// A reader who takes the first piece and then stops: how far does the model get?
	for (const how of ["relay", "pass"]) {
		const res = await new Promise((r) => http.get(`${base}/${how}/flood/${mb}`, { agent: false }, r));
		await new Promise((r) => res.once("readable", r));
		await sleep(1000);
		const at = last().bytes;
		await sleep(1000);
		check(last().bytes === at && at < 40 * 1024 * 1024, `${how}: with the reader stopped, the model stopped too, ${(at / 1048576).toFixed(1)} of ${mb} MB sent`);
		res.destroy();
		check(await until(() => last().closed !== null, 3000), `${how}: and its connection closed when that reader left`);
	}
};

for (const [name, run] of Object.entries(checks)) if (!parts.length || parts.includes(name)) await run();

dev.removeAllListeners("exit");
stop();
if (failed) console.log(`\n${log}`);
console.log(failed ? `${failed} failed` : "all ok");
process.exit(failed ? 1 : 0);
