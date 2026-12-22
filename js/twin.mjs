// A plain-JavaScript Worker doing what the Blood notes Worker does, for comparing latency
// under the same local workerd. Not part of the framework.
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const page = (title, content) => new Response(`<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title></head><body>${content}</body></html>`, { headers: { "content-type": "text/html; charset=utf-8" } });
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") {
      const visits = Number((await env.NOTES.get("visits")) ?? "0") + 1;
      await env.NOTES.put("visits", String(visits));
      const text = (await env.NOTES.get("notes")) ?? "";
      const notes = text ? text.split("\n") : [];
      const name = "Blood & <friends>";
      return page("Notes", `<main>\n  <h1>${esc(env.GREETING ?? "Notes")}</h1>\n  <p>You are visitor number ${visits}.</p>\n  <form method="post" action="/notes"><input name="text" placeholder="A note"> <button>Add</button></form>\n  ${notes.length ? `<ul>${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : "<p>No notes yet.</p>"}\n  <p><a href="/hello/${encodeURIComponent(name)}">Say hello to ${esc(name)}</a></p>\n</main>`);
    }
    const m = /^\/hello\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && m) return page("Hello", `<main><h1>Hello, ${esc(decodeURIComponent(m[1]))}!</h1><p><a href="/">Back</a></p></main>`);
    return new Response("Not Found\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  },
};
