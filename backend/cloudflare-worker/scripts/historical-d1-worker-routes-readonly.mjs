import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const API = "https://api.cloudflare.com/client/v4";

export function nextPage({ page, pageLength, pageSize = 50, totalPages, totalCount, perPage }) {
  if (Number.isSafeInteger(totalPages) && totalPages >= 1) return page < totalPages ? page + 1 : null;
  if (Number.isSafeInteger(totalCount) && totalCount >= 0 && Number.isSafeInteger(perPage) && perPage > 0) {
    return page < Math.max(1, Math.ceil(totalCount / perPage)) ? page + 1 : null;
  }
  return pageLength === pageSize ? page + 1 : null;
}

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing protected environment value: ${name}`);
  return value;
}

async function request(path) {
  const response = await fetch(API + path, {
    signal: AbortSignal.timeout(20000),
    headers: { authorization: `Bearer ${required("CLOUDFLARE_ZONE_ROUTE_READ_TOKEN")}` },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success !== true) {
    throw new Error(`Cloudflare read-only API failed (HTTP ${response.status}); details suppressed.`);
  }
  return body;
}

async function listAll(pathForPage, pageSize, label) {
  const all = [];
  let page = 1;
  while (true) {
    assert.ok(page <= 1000, `${label} exceeded the 1000-page safety limit`);
    const body = await request(pathForPage(page));
    assert.ok(Array.isArray(body.result), `${label} response is invalid`);
    all.push(...body.result);
    const next = nextPage({
      page, pageLength: body.result.length, pageSize,
      totalPages: body.result_info?.total_pages,
      totalCount: body.result_info?.total_count,
      perPage: body.result_info?.per_page,
    });
    if (next === null) return all;
    page = next;
  }
}

async function main() {
  const account = required("CLOUDFLARE_ACCOUNT_ID");
  assert.match(account, /^[0-9a-f]{32}$/i, "Invalid Cloudflare account ID");
  const zones = await listAll(
    page => `/zones?account.id=${encodeURIComponent(account)}&per_page=50&page=${page}`,
    50, "Zone inventory",
  );
  assert.ok(zones.length > 0, "No zones returned; route audit cannot assert absence");
  const routeInventory = [];
  for (const zone of zones) {
    assert.equal(typeof zone.id, "string", "Zone ID missing");
    const routes = await listAll(
      page => `/zones/${encodeURIComponent(zone.id)}/workers/routes?per_page=100&page=${page}`,
      100, `Worker routes for zone ${zone.name ?? zone.id}`,
    );
    for (const route of routes) {
      assert.equal(typeof route.pattern, "string", "Worker route pattern missing");
      assert.equal(typeof route.script, "string", "Worker route script missing");
      routeInventory.push({ zone: zone.name ?? zone.id, pattern: route.pattern, script: route.script });
    }
  }

  const scripts = [...new Set(routeInventory.map(route => route.script))].sort();
  console.log("ZONE_COUNT=" + zones.length);
  console.log("WORKER_ROUTE_COUNT=" + routeInventory.length);
  console.log("ROUTED_WORKER_COUNT=" + scripts.length);
  for (const route of routeInventory.sort((a, b) => a.zone.localeCompare(b.zone) || a.pattern.localeCompare(b.pattern))) {
    console.log(`WORKER_ROUTE=ZONE:${route.zone};PATTERN:${route.pattern};SCRIPT:${route.script}`);
  }
  console.log("WORKER_ROUTE_AUDIT=COMPLETE");
  console.log("MODE=READ_ONLY");
  console.log("NO_DNS_RECORDS_READ=YES");
  console.log("NO_D1_QUERY_OR_WRITE=YES");
  console.log("NO_WORKER_ROUTE_OR_DEPLOYMENT_MUTATION=YES");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
