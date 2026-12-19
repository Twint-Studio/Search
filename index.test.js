import assert from "node:assert/strict";
import worker from "./index.js";
import test from "node:test";

const base = {
  DEFAULT_SEARCH: "{host}/web?s=%s",
  CACHE_TTL: "60000",
  HEALTH_TIMEOUT: "2000"
};

async function redirect(mode, instances, random, down = []) {
  const env = { ...base, BALANCE_MODE: mode, DEFAULT_INSTANCES: instances };
  const originalFetch = globalThis.fetch;
  const originalRandom = Math.random;

  globalThis.fetch = async url => new Response(null, { status: down.includes(new URL(url).origin) ? 500 : 200 });
  Math.random = () => random;

  try {
    const response = await worker.fetch(new Request("https://search.example.com/s?q=hello"), env, {});
    return response.headers.get("location");
  } finally {
    globalThis.fetch = originalFetch;
    Math.random = originalRandom;
  }
}

test("failover keeps the first healthy instance and ignores weights", async () => {
  const location = await redirect("failover", "https://a-failover.example.com=1,https://b-failover.example.com=9", 0.9);
  assert.equal(location, "https://a-failover.example.com/web?s=hello");
});

test("weighted mode picks by weight and strips the suffix", async () => {
  const instances = "https://a-weight.example.com=3,https://b-weight.example.com=1";

  assert.equal(await redirect("weighted", instances, 0.5), "https://a-weight.example.com/web?s=hello");
  assert.equal(await redirect("weighted", instances, 0.9), "https://b-weight.example.com/web?s=hello");
});

test("random mode ignores weights", async () => {
  const instances = "https://a-random.example.com=3,https://b-random.example.com=1";
  assert.equal(await redirect("random", instances, 0.6), "https://b-random.example.com/web?s=hello");
});

test("ordered mode weights by original list position", async () => {
  const instances = "https://a-ordered.example.com,https://b-ordered.example.com,https://c-ordered.example.com";

  assert.equal(await redirect("ordered", instances, 0.1), "https://a-ordered.example.com/web?s=hello");
  assert.equal(await redirect("ordered", instances, 0.6), "https://b-ordered.example.com/web?s=hello");
  assert.equal(await redirect("ordered", instances, 0.95), "https://c-ordered.example.com/web?s=hello");
});

test("ordered mode keeps the rank of instances after an unhealthy one", async () => {
  const instances = "https://a-rank.example.com,https://b-rank.example.com,https://c-rank.example.com,https://d-rank.example.com";
  assert.equal(await redirect("ordered", instances, 0.5, ["https://b-rank.example.com"]), "https://a-rank.example.com/web?s=hello");
});

test("unhealthy instances are never selected", async () => {
  const instances = "https://a-down.example.com=9,https://b-down.example.com=1";
  assert.equal(await redirect("weighted", instances, 0.1, ["https://a-down.example.com"]), "https://b-down.example.com/web?s=hello");
});