import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const API = "https://api.cloudflare.com/client/v4";
const TARGETS = Object.freeze([
  { name: "faneva-v2-disposable-20261128-test02", id: "81760fc4-8540-4bb9-baf6-81c2a7f4237c" },
  { name: "faneva-v2-disposable-46070296564-1", id: "0bdd3a3c-aa2b-4bf5-ad54-6f9cb92de467" },
  { name: "faneva-v2-disposable-46055147554-1", id: "398245e4-b98b-4348-a5d4-57b67cefda83" },
]);


export function nextInventoryPage({ page, pageLength, pageSize = 100, totalPages, totalCount, perPage }) {
  if (Number.isSafeInteger(totalPages) && totalPages >= 1) {
    return page < totalPages ? page + 1 : null;
  }
  if (Number.isSafeInteger(totalCount) && totalCount >= 0 &&
      Number.isSafeInteger(perPage) && perPage > 0) {
    const pages = Math.max(1, Math.ceil(totalCount / perPage));
    return page < pages ? page + 1 : null;
  }
  // Some valid API responses omit result_info. Continue while the page is full;
  // a short page is the only safe end marker when no count metadata is present.
  return pageLength === pageSize ? page + 1 : null;
}

export function findTargetBindings(scripts) {
  assert.ok(Array.isArray(scripts), "Worker script inventory must be an array");
  const results = Object.fromEntries(TARGETS.map(target => [target.id, []]));
  for (const script of scripts) {
    assert.ok(script && typeof script.name === "string", "Worker name missing");
    assert.ok(Array.isArray(script.bindings), `Bindings missing for Worker ${script.name}`);
    for (const binding of script.bindings) {
      if (binding?.type !== "d1") continue;
      // Cloudflare's canonical D1 field is database_id; id is deprecated but
      // accepted for older response shapes.
      const databaseId = binding.database_id ?? binding.id;
      assert.ok(typeof databaseId === "string" && databaseId.length > 0,
        `D1 database identifier missing for Worker ${script.name}`);
      if (Object.hasOwn(results, databaseId)) results[databaseId].push(script.name);
    }
  }
  return results;
}

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing protected environment value: ${name}`);
  return value;
}

async function request(path) {
  const response = await fetch(API + path, {
    signal: AbortSignal.timeout(20000),
    headers: { authorization: `Bearer ${required("CLOUDFLARE_WORKER_READ_TOKEN")}` },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success !== true) {
    throw new Error(`Cloudflare read-only API failed (HTTP ${response.status}); details suppressed.`);
  }
  return body;
}

async function main() {
  const account = required("CLOUDFLARE_ACCOUNT_ID");
  assert.match(account, /^[0-9a-f]{32}$/i, "Invalid Cloudflare account ID");
  const base = `/accounts/${account}`;

  // Cloudflare documents result_info as optional. Use its counts when available;
  // otherwise continue until a short page proves the inventory is exhausted.
  const pageSize = 100;
  const first = await request(`${base}/workers/scripts-search?per_page=${pageSize}&page=1`);
  assert.ok(Array.isArray(first.result), "Worker inventory result is invalid");
  const scripts = [...first.result];
  let page = 1;
  let pageLength = first.result.length;
  let nextPage = nextInventoryPage({
    page, pageLength, pageSize,
    totalPages: first.result_info?.total_pages,
    totalCount: first.result_info?.total_count,
    perPage: first.result_info?.per_page,
  });
  while (nextPage !== null) {
    assert.ok(nextPage <= 1000, "Worker inventory exceeded the 1000-page safety limit");
    const next = await request(`${base}/workers/scripts-search?per_page=${pageSize}&page=${nextPage}`);
    assert.ok(Array.isArray(next.result), `Worker inventory page ${nextPage} is invalid`);
    scripts.push(...next.result);
    page = nextPage;
    pageLength = next.result.length;
    nextPage = nextInventoryPage({
      page, pageLength, pageSize,
      totalPages: next.result_info?.total_pages,
      totalCount: next.result_info?.total_count,
      perPage: next.result_info?.per_page,
    });
  }
  assert.ok(scripts.length > 0, "No Worker scripts returned; absence cannot be asserted");

  const inspected = [];
  for (const item of scripts) {
    const scriptName = item.script_name;
    assert.equal(typeof scriptName, "string", "Worker script identifier missing");
    const settings = await request(`${base}/workers/scripts/${encodeURIComponent(scriptName)}/settings`);
    const bindings = settings.result?.bindings;
    assert.ok(Array.isArray(bindings), `Bindings unavailable for Worker ${scriptName}; audit incomplete`);
    inspected.push({ name: scriptName, bindings });
  }

  const matches = findTargetBindings(inspected);
  console.log("WORKER_SCRIPT_COUNT=" + scripts.length);
  console.log("WORKER_SETTINGS_INSPECTED=" + inspected.length);
  for (const target of TARGETS) {
    const names = matches[target.id];
    console.log(`TARGET_D1=${target.name};UUID=${target.id};BINDING_COUNT=${names.length}`);
    for (const worker of names) console.log(`TARGET_D1_BOUND_WORKER=${worker}`);
  }
  console.log("WORKER_BINDING_AUDIT=COMPLETE");
  console.log("MODE=READ_ONLY");
  console.log("NO_D1_QUERY_OR_WRITE=YES");
  console.log("NO_WORKER_DEPLOYMENT=YES");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
