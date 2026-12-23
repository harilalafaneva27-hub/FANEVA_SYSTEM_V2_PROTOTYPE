import test from "node:test";
import assert from "node:assert/strict";
import { nextPage } from "./historical-d1-worker-routes-readonly.mjs";

test("uses total_pages when available", () => {
  assert.equal(nextPage({ page: 1, pageLength: 50, totalPages: 2 }), 2);
  assert.equal(nextPage({ page: 2, pageLength: 50, totalPages: 2 }), null);
});

test("derives pagination from total_count and per_page", () => {
  assert.equal(nextPage({ page: 1, pageLength: 50, totalCount: 51, perPage: 50 }), 2);
  assert.equal(nextPage({ page: 2, pageLength: 1, totalCount: 51, perPage: 50 }), null);
});

test("uses a short page as the fallback end marker", () => {
  assert.equal(nextPage({ page: 1, pageLength: 50 }), 2);
  assert.equal(nextPage({ page: 2, pageLength: 9 }), null);
});

test("does not stop on a full page when pagination metadata is absent", () => {
  assert.equal(nextPage({ page: 1, pageLength: 50 }), 2);
});
