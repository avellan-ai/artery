#!/usr/bin/env node
// The artery CLI: Cloudflare Workers in Blood. A project is a Blood workspace whose app
// package (app/) depends on Artery's `artery` package; this tool copies the framework into
// .artery/, writes the Worker's wasm entry, builds, and hands off to `cf` for dev and deploy.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fs.realpathSync(path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;

const USAGE = `artery ${VERSION}: Cloudflare Workers in Blood

Usage:
  artery new <dir>       Make a new app
  artery build [--debug] Build build/app.wasm (--debug keeps function names, for profiles) and build/worker.js
  artery test [args]     Run the app's tests natively (blood test)
  artery dev [args]      Build, run cf dev, rebuild when app/ changes
  artery deploy [args]   Build, then cf deploy

The app's names are in package.json: "artery": { "package", "app", "layer" }.
Needs blood (~/.blood/bin) and Clang 16+ on PATH, or BLOOD and BLOOD_CC set.
`;

class ArteryError extends Error {}
const die = (msg) => { throw new ArteryError(msg); };

// --- Finding things -----------------------------------------------------------

function projectRoot(from = process.cwd()) {
	for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
		if (fs.existsSync(path.join(dir, "workspace.blood")) && fs.existsSync(path.join(dir, "package.json"))) return dir;
		if (path.dirname(dir) === dir) die("not in an artery project (no workspace.blood and package.json above here)");
	}
}

function config(root) {
	const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
	const a = pkg.artery ?? die('package.json has no "artery" section');
	const name = a.package ?? die('package.json "artery" needs "package" (the Blood package in app/)');
	return { package: name, app: a.app ?? `${name}.App`, layer: a.layer ?? `${name}.App.Live`, objects: a.objects ?? {} };
}

// blood and clang: PATH first, then the usual install places.
function toolEnv() {
	const home = process.env.HOME ?? "";
	const extra = [path.join(home, ".blood", "bin")];
	const llvm = path.join(home, ".local", "opt");
	if (fs.existsSync(llvm)) {
		for (const d of fs.readdirSync(llvm).filter((d) => d.startsWith("llvm-")).sort().reverse()) extra.push(path.join(llvm, d, "bin"));
	}
	return { ...process.env, PATH: [process.env.PATH, ...extra].filter(Boolean).join(path.delimiter) };
}

function blood(args, cwd, opts = {}) {
	const r = spawnSync(process.env.BLOOD ?? "blood", args, { cwd, env: toolEnv(), stdio: opts.quiet ? "pipe" : "inherit", encoding: "utf8" });
	if (r.error) die(`couldn't run blood: ${r.error.message} (install it to ~/.blood, or set BLOOD)`);
	return r;
}

// --- The generated parts --------------------------------------------------------

function writeIfChanged(file, text) {
	if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === text) return;
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
}

// A copy of a framework package's .blood files (Blood wants package folders to be real
// directories inside the workspace, so no symlinks). Unchanged files are left alone, which
// keeps Blood's caches warm.
function sync(from, to) {
	fs.mkdirSync(to, { recursive: true });
	const want = new Set(fs.readdirSync(from).filter((f) => f.endsWith(".blood") && !f.endsWith("_tests.blood")));
	for (const f of fs.readdirSync(to)) if (!want.has(f)) fs.rmSync(path.join(to, f), { recursive: true, force: true });
	for (const f of want) writeIfChanged(path.join(to, f), fs.readFileSync(path.join(from, f), "utf8"));
}

// --- Binding services ---------------------------------------------------------------

const KINDS = { Kv: { type: "kv", what: "KV namespace", a: "a KV namespace", cf: 'bindings.kv({ id: "<namespace id>" })', wrangler: "kv_namespaces" },
	R2: { type: "r2", what: "R2 bucket", a: "an R2 bucket", cf: 'bindings.r2({ name: "<bucket>" })', wrangler: "r2_buckets" },
	D1: { type: "d1", what: "D1 database", a: "a D1 database", cf: 'bindings.d1({ name: "<db>", id: "<database id>" })', wrangler: "d1_databases" } };

// Blood source with comments, raw strings (r"..", r#".."#) and block strings ("""..""") blanked,
// so code quoted in a string or a doc comment isn't taken for the real thing. Plain strings stay
// (attributes like @artery.binding("NAME") are made of them); a char literal like '"' is skipped
// whole so its quote doesn't start a string.
function codeOnly(src) {
	let out = "";
	for (let i = 0; i < src.length; ) {
		const c = src[i];
		if (c === "/" && src[i + 1] === "/") {
			while (i < src.length && src[i] !== "\n") i++;
		} else if (c === "r" && !/[\w]/.test(src[i - 1] ?? "") && /^r#*"/.test(src.slice(i, i + 260))) {
			const hashes = /^r(#*)"/.exec(src.slice(i))[1];
			const end = src.indexOf(`"${hashes}`, i + 2 + hashes.length);
			i = end < 0 ? src.length : end + 1 + hashes.length;
			out += '""';
		} else if (src.startsWith('"""', i)) {
			const end = src.indexOf('"""', i + 3);
			i = end < 0 ? src.length : end + 3;
			out += '""';
		} else if (c === '"') {
			let j = i + 1;
			while (j < src.length && src[j] !== '"' && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
			out += src.slice(i, j + 1);
			i = j + 1;
		} else if (c === "'" && /^'(\\.|[^\\'])'/.test(src.slice(i, i + 4))) {
			const m = /^'(\\.|[^\\'])'/.exec(src.slice(i, i + 4))[0];
			out += m;
			i += m.length;
		} else {
			out += c;
			i++;
		}
	}
	return out;
}

// Every `@derive(artery.Kv|R2|D1|DurableObject) @artery.binding("NAME") pub service X` in app/ (tests aside), as
// { service: "pkg.X", kind: "Kv", binding: "NAME", file }. A plain scan of the source, which
// the compiler double-checks: a wrong guess here is a build error, not a silent gap.
function bindingServices(root) {
	const appDir = path.join(root, "app");
	const out = [];
	for (const rel of fs.readdirSync(appDir, { recursive: true }).sort()) {
		if (!rel.endsWith(".blood") || rel.endsWith("_tests.blood") || path.basename(rel) === "package.blood") continue;
		const text = codeOnly(fs.readFileSync(path.join(appDir, rel), "utf8"));
		const ns = /^\s*namespace\s+([\w.]+)/m.exec(text)?.[1] ?? "";
		const item = /((?:@[\w.]+(?:\([^)]*\))?\s*)+)(?:pub\s+|priv\s+)?service\s+([A-Za-z_][\w.]*)/g;
		for (let m; (m = item.exec(text)); ) {
			const attrs = m[1];
			const kind = /@derive\(([^)]*)\)/.exec(attrs)?.[1].split(",").map((x) => x.trim()).map((x) => /^artery\.(Kv|R2|D1|DurableObject)$/.exec(x)?.[1]).find(Boolean);
			if (!kind) continue;
			const binding = /@artery\.binding\(\s*(?:name\s*:\s*)?"([^"]*)"\s*\)/.exec(attrs)?.[1];
			if (binding === undefined) continue; // the compiler says what's missing
			const service = m[2].includes(".") || !ns ? m[2] : `${ns}.${m[2]}`;
			out.push({ service, kind, binding, file: path.join("app", rel) });
		}
	}
	return out;
}

// The Durable Object classes among the binding services, with the JS class each becomes (the
// service's last name: chat.Room -> Room) and the layer that implements it inside the object
// (<service>.Live, or package.json "artery": { "objects": { "chat.Room": "chat.Room.Impl" } }).
function objectClasses(services, cfg) {
	const out = [];
	const seen = new Map();
	for (const s of services) {
		if (s.kind !== "DurableObject") continue;
		const cls = s.service.split(".").pop();
		if (seen.has(cls)) die(`${s.file}: ${s.service} and ${seen.get(cls)} would both export a Durable Object class named ${cls}; rename one`);
		seen.set(cls, s.service);
		out.push({ ...s, cls, layer: cfg.objects?.[s.service] ?? `${s.service}.Live` });
	}
	return out;
}

// The Worker's KV, R2 and D1 bindings by name ({ NAME: "kv" | "r2" | "d1" }) from
// cloudflare.config.{ts,mts,js,mjs} or wrangler.{json,jsonc,toml}, or null if there's no config.
async function configBindings(root) {
	for (const f of ["cloudflare.config.ts", "cloudflare.config.mts", "cloudflare.config.js", "cloudflare.config.mjs"]) {
		const file = path.join(root, f);
		if (!fs.existsSync(file)) continue;
		let mod;
		try { mod = await import(`${pathToFileURL(file).href}?t=${fs.statSync(file).mtimeMs}`); }
		catch (e) { console.error(`artery: couldn't load ${f} to check bindings (${e.message}); skipping the check`); return null; }
		const cfg = typeof mod.default === "function" ? await mod.default() : mod.default;
		const env = cfg?.worker?.env ?? cfg?.env ?? {};
		const got = {}, exportNames = {}, classes = {};
		for (const [k, v] of Object.entries(env)) if (v && typeof v === "object" && typeof v.type === "string") {
			got[k] = v.type;
			if (v.type === "durable-object") exportNames[k] = v.exportName;
		}
		for (const [k, v] of Object.entries(cfg?.worker?.exports ?? {})) if (v?.type === "durable-object" && (v.state === undefined || v.state === "created")) classes[k] = v.storage ?? "";
		return { file: f, bindings: got, exportNames, classes };
	}
	for (const f of ["wrangler.json", "wrangler.jsonc", "wrangler.toml"]) {
		const file = path.join(root, f);
		if (!fs.existsSync(file)) continue;
		const text = fs.readFileSync(file, "utf8");
		const got = {}, exportNames = {}, classes = {};
		if (f.endsWith(".toml")) {
			let table = "", doName = "";
			for (const line of text.split("\n")) {
				const t = /^\s*\[\[\s*([\w.]+)\s*\]\]/.exec(line);
				if (t) { table = t[1]; continue; }
				if (/^\s*\[/.test(line)) { table = ""; continue; }
				const b = /^\s*binding\s*=\s*"([^"]+)"/.exec(line);
				for (const k of Object.values(KINDS)) if (b && table === k.wrangler) got[b[1]] = k.type;
				if (table === "durable_objects.bindings") {
					const n = /^\s*name\s*=\s*"([^"]+)"/.exec(line), c = /^\s*class_name\s*=\s*"([^"]+)"/.exec(line);
					if (n) { got[n[1]] = "durable-object"; doName = n[1]; }
					if (c && doName) exportNames[doName] = c[1];
				}
				if (table === "migrations") {
					const m = /^\s*new_sqlite_classes\s*=\s*\[([^\]]*)\]/.exec(line);
					if (m) for (const c of m[1].matchAll(/"([^"]+)"/g)) classes[c[1]] = "sqlite";
				}
			}
			for (const m of text.matchAll(/^\s*\[exports\.(\w+)\][^[]*?type\s*=\s*"durable-object"/gms)) classes[m[1]] = "sqlite";
		} else {
			let cfg;
			try { cfg = JSON.parse(text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, str) => str ?? "").replace(/,(\s*[}\]])/g, "$1")); }
			catch (e) { console.error(`artery: couldn't parse ${f} to check bindings (${e.message}); skipping the check`); return null; }
			for (const k of Object.values(KINDS)) for (const b of cfg[k.wrangler] ?? []) if (b?.binding) got[b.binding] = k.type;
			for (const b of cfg.durable_objects?.bindings ?? []) if (b?.name) { got[b.name] = "durable-object"; exportNames[b.name] = b.class_name; }
			for (const m of cfg.migrations ?? []) for (const c of [...(m.new_sqlite_classes ?? []), ...(m.new_classes ?? [])]) classes[c] = m.new_sqlite_classes?.includes(c) ? "sqlite" : "legacy-kv";
			for (const [k, v] of Object.entries(cfg.exports ?? {})) if (v?.type === "durable-object") classes[k] = v.storage ?? "";
		}
		return { file: f, bindings: got, exportNames, classes };
	}
	return null;
}

// Each binding service's name must be a binding of its kind in the Worker's config. A Durable
// Object class must be declared (with SQLite storage: that is its migration); its env binding
// may be left out, since the shim falls back to ctx.exports.<Class>, but one that's there must
// name the class.
async function checkBindings(root, services, objects = []) {
	if (!services.length) return;
	const cfg = await configBindings(root);
	if (!cfg) { console.error("artery: no cloudflare.config.ts or wrangler config found; not checking binding names"); return; }
	const problems = [];
	const ts = cfg.file.startsWith("cloudflare.config");
	for (const o of objects) {
		const where = `${o.file}: ${o.service} is a Durable Object class (${o.cls}, @artery.binding("${o.binding}"))`;
		const storage = cfg.classes?.[o.cls];
		if (storage === undefined) {
			problems.push(`${where}, but ${cfg.file} doesn't declare it (${ts ? `add ${o.cls}: exports.durableObject({ storage: "sqlite" }) to worker.exports` : `add "exports": { "${o.cls}": { "type": "durable-object", "storage": "sqlite" } }, or a migration with new_sqlite_classes: ["${o.cls}"]`})`);
		} else if (storage !== "sqlite") {
			problems.push(`${where}, but ${cfg.file} gives it ${storage || "no"} storage; Artery's objects use SQLite storage (storage: "sqlite")`);
		}
		const have = cfg.bindings[o.binding];
		if (have === undefined) continue;
		if (have !== "durable-object") problems.push(`${where}, but ${o.binding} in ${cfg.file} is a "${have}" binding`);
		else if (cfg.exportNames?.[o.binding] && cfg.exportNames[o.binding] !== o.cls) problems.push(`${where}, but ${o.binding} in ${cfg.file} is bound to class ${cfg.exportNames[o.binding]}`);
	}
	for (const s of services) {
		if (s.kind === "DurableObject") continue;
		const k = KINDS[s.kind];
		const have = cfg.bindings[s.binding];
		if (have === k.type) continue;
		const where = `${s.file}: ${s.service} is @artery.binding("${s.binding}"), ${k.a}`;
		if (have) {
			const other = Object.values(KINDS).find((x) => x.type === have)?.a ?? `a "${have}" binding`;
			problems.push(`${where}, but ${s.binding} in ${cfg.file} is ${other}`);
		} else {
			const near = Object.keys(cfg.bindings).filter((n) => cfg.bindings[n] === k.type);
			const hint = cfg.file.startsWith("cloudflare.config") ? `add ${s.binding}: ${k.cf} to worker.env`
				: cfg.file.endsWith(".toml") ? `add a [[${k.wrangler}]] with binding = "${s.binding}"`
				: `add { "binding": "${s.binding}", ... } to ${k.wrangler}`;
			problems.push(`${where}, but ${cfg.file} has no ${s.binding} binding (${hint}${near.length ? `; its ${k.what}s: ${near.join(", ")}` : ""})`);
		}
	}
	if (problems.length) die(`binding names don't match ${cfg.file}:\n  ${problems.join("\n  ")}`);
}

// .artery/artery and .artery/artery_host are copies of this checkout's; .artery/worker is the wasm
// entry, a package of its own because its link flags (--allow-undefined) would break native tests.
function prepare(root) {
	const c = config(root);
	c.services = bindingServices(root);
	c.objectClasses = objectClasses(c.services, c);
	const plain = c.services.filter((x) => x.kind !== "DurableObject");
	const live = plain.map((x) => `${x.service}.Live, `).join("");
	const stubs = c.objectClasses.map((x) => `${x.service}.Stub, `).join("");
	const dir = path.join(root, ".artery");
	fs.mkdirSync(dir, { recursive: true });
	for (const p of ["artery", "artery_host"]) {
		try { if (fs.lstatSync(path.join(dir, p)).isSymbolicLink()) fs.rmSync(path.join(dir, p)); } catch {}
		sync(path.join(ROOT, p), path.join(dir, p));
	}
	writeIfChanged(path.join(dir, "worker", "package.blood"), `/// Written by artery: the Worker's wasm module. Don't edit.
Package {
    name: "${c.package}_worker"
    deps: [
        Dep { name: "artery" }
        Dep { name: "artery_host", allow_ffi: true }
        Dep { name: "${c.package}" }
    ]
    ffi: Ffi {
        symbols: ["artery_handle", "artery_route", "artery_object"]
        common: Link { ld_flags: ["--allow-undefined"] }
    }
}
`);
	writeIfChanged(path.join(dir, "worker", "worker.blood"), `/// Written by artery: each request goes to ${c.app}.handle with the Worker's layers
/// (the host's, and the .Live layer of every binding service in app/).
namespace ${c.package}.worker

@export("artery_handle")
pub fn artery_handle(req: [u8]) -> u32 {
    provide { artery.host.Worker, ${live}${stubs}${c.layer} } {
        artery.host.respond(${c.app}.handle(artery.host.request(req)))
    }
    0
}

/// Which route a request would take, and whether it reads the body, before the shim reads
/// the body (${c.app}.route_info). Pure: no host calls.
@export("artery_route")
pub fn artery_route(req: [u8]) -> u32 {
    ${c.app}.route_info(artery.host.request(req)).to_u32()
}

/// A call to one of the app's Durable Objects, inside it: the class's dispatch, with its own
/// layer (the others' are stubs, so a call to another object goes to that object).
@export("artery_object")
pub fn artery_object(req: [u8]) -> u32 {
    let call: artery.host.ObjectCall = artery.host.object_call(req)
${c.objectClasses.map((o) => `    if call.object.binding == "${o.binding}" {
        provide { artery.host.Worker, ${live}${c.objectClasses.filter((x) => x !== o).map((x) => `${x.service}.Stub, `).join("")}${o.layer} } {
            try {
                artery.host.object_reply(if call.op == "on_bytes" {
                    "\${${o.service}.dispatch_bytes(call.object, artery.Socket { id: call.args.clone() }, call.data)?}"
                } else { ${o.service}.dispatch(call.object, call.op, call.args)? })
            } catch { e => artery.host.object_fail(e) }
        }
        return 0
    }
`).join("")}    provide { artery.host.Sys } {
        artery.host.object_fail(artery.BindingError { binding: call.object.binding.clone(), reason: "no Durable Object class is bound as \\"\${call.object.binding}\\"" })
    }
    0
}
`);
	return c;
}

// build/worker.js: the fetch handler, and a class per Durable Object.
function workerJs(objects) {
	const map = objects.map((o) => `${o.binding}: "${o.cls}"`).join(", ");
	return `// Written by artery build.
${objects.length ? `import { DurableObject } from "cloudflare:workers";\n` : ""}import { blood } from "./shim.mjs";
import app from "./app.wasm";

const handle = blood(app${objects.length ? `, { objects: { ${map} } }` : ""});

export default {
	fetch: (request, env, ctx) => handle(request, env, ctx),
};
${objects.map((o) => `\n/** ${o.service}, implemented by ${o.layer}. */\nexport class ${o.cls} extends handle.objectClass(DurableObject, "${o.binding}") {}\n`).join("")}`;
}

async function build(root, { debug = false, quiet = false } = {}) {
	const c = prepare(root);
	await checkBindings(root, c.services, c.objectClasses);
	const out = path.join(root, "build");
	fs.mkdirSync(out, { recursive: true });
	const wasm = path.join(out, "app.wasm");
	const tmp = `${wasm}.${process.pid}.tmp`;
	const args = ["build", `${c.package}_worker`, "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "-o", tmp];
	if (debug) args.push("--symbols");
	const r = blood(args, root, { quiet });
	if (r.status !== 0) {
		fs.rmSync(tmp, { force: true });
		if (quiet) process.stderr.write(`${r.stdout ?? ""}${r.stderr ?? ""}`);
		die("build failed");
	}
	// Replace only what changed, so a watching cf dev reloads once.
	const bytes = fs.readFileSync(tmp);
	fs.rmSync(tmp);
	if (!fs.existsSync(wasm) || !bytes.equals(fs.readFileSync(wasm))) fs.writeFileSync(wasm, bytes);
	writeIfChanged(path.join(out, "shim.mjs"), fs.readFileSync(path.join(ROOT, "js", "shim.mjs"), "utf8"));
	writeIfChanged(path.join(out, "worker.js"), workerJs(c.objectClasses));
	return { wasm, size: bytes.length };
}

// --- Commands -------------------------------------------------------------------

function newProject(dir) {
	if (!dir) die("new needs a directory: artery new my-app");
	const dest = path.resolve(dir);
	if (fs.existsSync(dest) && fs.readdirSync(dest).length) die(`${dir} isn't empty`);
	const name = path.basename(dest).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "app";
	let pkg = name.replace(/-/g, "_");
	if (!/^[a-z]/.test(pkg)) pkg = `app_${pkg}`;
	const vars = { NAME: name, PKG: pkg, ARTERY_DEP: `file:${ROOT}`, DATE: new Date().toISOString().slice(0, 10) };
	const template = path.join(ROOT, "template");
	for (const rel of fs.readdirSync(template, { recursive: true })) {
		const from = path.join(template, rel);
		const to = path.join(dest, rel.replace(/^_/, ".").replace(/\/_/g, "/."));
		if (fs.statSync(from).isDirectory()) { fs.mkdirSync(to, { recursive: true }); continue; }
		const text = fs.readFileSync(from, "utf8").replace(/\{\{([A-Z_]+)\}\}/g, (m, k) => vars[k] ?? m);
		fs.mkdirSync(path.dirname(to), { recursive: true });
		fs.writeFileSync(to, text);
	}
	console.log(`Made ${dir}. Next:

  cd ${dir}
  npm install
  npx artery test
  npx artery dev
  npx artery deploy`);
}

function cfBin(root) {
	const local = path.join(root, "node_modules", ".bin", "cf");
	return fs.existsSync(local) ? local : "cf";
}

function runCf(root, cmd, args) {
	const r = spawnSync(cfBin(root), [cmd, ...args], { cwd: root, stdio: "inherit", env: toolEnv() });
	if (r.error) die(`couldn't run cf: ${r.error.message}`);
	return r.status ?? 1;
}

// cf dev serves build/worker.js and reloads when it or the wasm changes; this rebuilds them
// when anything in app/ changes (a failed build leaves the last good one running).
async function dev(root, args) {
	const built = await build(root);
	console.error(`artery: built build/app.wasm (${built.size} bytes)`);
	const child = spawn(cfBin(root), ["dev", ...args], { cwd: root, stdio: "inherit", env: toolEnv() });
	let timer = null, running = false, again = false;
	const rebuild = async () => {
		if (running) { again = true; return; }
		running = true;
		try {
			const b = await build(root, { quiet: true });
			console.error(`artery: rebuilt (${b.size} bytes)`);
		} catch (e) {
			if (!(e instanceof ArteryError)) throw e;
			console.error(`artery: ${e.message}; still serving the last good build`);
		}
		running = false;
		if (again) { again = false; await rebuild(); }
	};
	// Polling, not fs.watch: editors that save by renaming a new file into place (vim, sed -i)
	// can leave a recursive inotify watch looking at the old file.
	const appDir = path.join(root, "app");
	const stamp = () => fs.readdirSync(appDir, { recursive: true })
		.filter((f) => f.endsWith(".blood"))
		.sort()
		.map((f) => { const st = fs.statSync(path.join(appDir, f), { throwIfNoEntry: false }); return `${f}:${st?.mtimeMs}:${st?.size}`; })
		.join("|");
	let last = stamp();
	const poll = setInterval(() => {
		const now = stamp();
		if (now === last) return;
		last = now;
		clearTimeout(timer);
		timer = setTimeout(rebuild, 100);
	}, 300);
	const watcher = { close: () => clearInterval(poll) };
	const stop = () => { watcher.close(); child.kill("SIGINT"); };
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	await new Promise((resolve) => child.on("exit", (code) => { watcher.close(); process.exitCode = code ?? 0; resolve(); }));
}

const [cmd, ...args] = process.argv.slice(2);
try {
	switch (cmd) {
		case "new":
			newProject(args[0]);
			break;
		case "build": {
			const root = projectRoot();
			const b = await build(root, { debug: args.includes("--debug") });
			console.error(`artery: built ${path.relative(process.cwd(), b.wasm) || b.wasm} (${b.size} bytes)`);
			break;
		}
		case "test": {
			const root = projectRoot();
			const c = prepare(root);
			process.exitCode = blood(["test", c.package, ...args], root).status ?? 1;
			break;
		}
		case "dev":
			await dev(projectRoot(), args);
			break;
		case "deploy": {
			const root = projectRoot();
			await build(root);
			process.exitCode = runCf(root, "deploy", args);
			break;
		}
		case undefined:
		case "-h":
		case "--help":
		case "help":
			process.stdout.write(USAGE);
			break;
		case "-v":
		case "--version":
			console.log(VERSION);
			break;
		default:
			die(`unknown command ${cmd}; try artery --help`);
	}
} catch (e) {
	if (!(e instanceof ArteryError)) throw e;
	console.error(`artery: ${e.message}`);
	process.exit(1);
}
