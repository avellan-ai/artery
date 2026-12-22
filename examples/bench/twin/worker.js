// artery-bench-js: the bench's measured routes as a plain JavaScript Worker, same output.
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const text = (s, status = 200) => new Response(s, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

function page() {
	let rows = "";
	for (let i = 0; i < 20; i++) {
		rows += `<tr><td><a href="/items/${encodeURIComponent(`item-${i}`)}">${esc(`Item <${i}> & co`)}</a></td><td>${100 + i * 7}</td></tr>`;
	}
	const content = `<main>\n  <h1>Twenty items</h1>\n  <table>${rows}</table>\n</main>\n`;
	const html = `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>Bench</title></head><body>${content}</body></html>\n`;
	return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const p = url.pathname;
		let m;
		if (request.method === "GET" && (m = p.match(/^\/hello\/([^/]+)$/))) return text(`Hello, ${decodeURIComponent(m[1])}!\n`);
		if (request.method === "GET" && p === "/page") return page();
		if (request.method === "GET" && p === "/kv") {
			const n = (parseInt((await env.KV.get("count")) ?? "0", 10) || 0) + 1;
			const key = `hit-${request.headers.get("cf-ray") ?? "local"}`;
			await env.KV.put(key, String(n));
			return text(`count ${n}, wrote ${key}\n`);
		}
		if (request.method === "GET" && (m = p.match(/^\/d1\/(-?\d+)$/))) {
			const r = await env.DB.prepare("SELECT id, name, price FROM items WHERE id = ?").bind(Number(m[1])).first();
			if (!r) return text("Not Found\n", 404);
			return new Response(`{"id":${r.id},"name":"${r.name}","price":${r.price}}`, { headers: { "content-type": "application/json" } });
		}
		return text("Not Found\n", 404);
	},
};
