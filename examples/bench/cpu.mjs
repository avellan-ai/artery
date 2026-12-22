// CPU and wall time per request for each phase load.mjs ran, from Workers analytics (GraphQL).
// CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Account Analytics read; cf's OAuth token works).
//   node cpu.mjs <blood worker> <js worker>
import fs from "node:fs";

const [...workers] = process.argv.slice(2);
const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
const windows = JSON.parse(fs.readFileSync(new URL("./windows.json", import.meta.url), "utf8"));
const query = `query ($account: String!, $worker: String!, $since: Time!, $until: Time!) {
	viewer { accounts(filter: { accountTag: $account }) {
		workersInvocationsAdaptive(limit: 1, filter: { scriptName: $worker, datetime_geq: $since, datetime_leq: $until }) {
			sum { requests errors }
			quantiles { cpuTimeP50 cpuTimeP90 cpuTimeP99 wallTimeP50 wallTimeP90 wallTimeP99 }
		}
	} }
}`;
const ms = (us) => (us / 1000).toFixed(2).padStart(7);
console.log("route  worker            requests err |  CPU p50    p90    p99 ms | wall p50    p90    p99 ms");
for (const w of windows) {
	for (const worker of workers) {
		const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
			method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: JSON.stringify({ query, variables: { account, worker, since: w.start.replace(/\.\d+Z$/, "Z"), until: w.end.replace(/\.\d+Z$/, "Z") } }),
		});
		const body = await res.json();
		if (body.errors?.length) throw new Error(JSON.stringify(body.errors));
		const [row] = body.data.viewer.accounts[0].workersInvocationsAdaptive;
		if (!row) { console.log(w.route.padEnd(6), worker.padEnd(17), "no data yet"); continue; }
		const q = row.quantiles;
		console.log(w.route.padEnd(6), worker.padEnd(17), String(row.sum.requests).padStart(8), String(row.sum.errors).padStart(3), "|",
			ms(q.cpuTimeP50), ms(q.cpuTimeP90), ms(q.cpuTimeP99), "   |", ms(q.wallTimeP50), ms(q.wallTimeP90), ms(q.wallTimeP99));
	}
}
