import engines from "./assets/engines.json" with { type: "json" };

const bangs = new Map(engines.flatMap(e => [e.t, ...(e.ts || [])].map(bang => [bang, { url: e.u, domain: e.d, subs: new Map(e.sb?.map(sb => [sb.b, sb])), fmt: e.fmt || [] }])));

function resolve(query) {
  if (!query?.trim()) return null;

  let primary = null;

  const words = query.split(/\s+/);
  const search = [];
  const params = new Map();

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const name = word.replace(/^!|!$/g, "").toLowerCase();

    if (!word.startsWith("!") && !word.endsWith("!")) {
      search.push(word);
      continue;
    }

    if (!primary && bangs.has(name)) {
      primary = name;
      continue;
    }

    if (primary) {
      const engine = bangs.get(primary);

      const sub = engine.subs.get(name);
      if (!sub) continue;

      let value;
      if (sub.l === -1) {
        value = words.slice(i + 1).join(" ");
        i = words.length;
      } else if (sub.l > 0) {
        value = words.slice(i + 1, i + 1 + sub.l).join(" ");
        i += sub.l;
      } else value = sub.v || sub.d || "";

      params.set(name, value);
    }
  }

  if (!primary) return null;

  const engine = bangs.get(primary);

  if (search.length === 0 && params.size === 0) return `https://${engine.domain}`;

  const url = new URL(engine.url.replace("{{{s}}}", "placeholder"));

  params.forEach((value, key) => {
    const sub = engine.subs.get(key);
    if (sub?.u) url.searchParams.set(sub.u, value);
  });

  return url
    .toString()
    .replace(
      "placeholder",
      encodeURIComponent(search.join(" "))
        .replace(
          !engine.fmt.includes("url_encode_placeholder") ? /%2F/g : null,
          "/"
        )
        .replace(
          engine.fmt.includes("url_encode_space_to_plus") ? /%20/g : null,
          "+"
        )
    );
}

function fill(template, query) {
  if (!template) return query;

  return template.includes("%s") ? template.replace(/%s/g, query) : template + query;
}

const cache = new Map();

async function checkHealth(template, env) {
  const CACHE_TTL = parseInt(env.CACHE_TTL) || 60000;
  const HEALTH_TIMEOUT = parseInt(env.HEALTH_TIMEOUT) || 2000;

  const now = Date.now();

  let url;
  try {
    url = new URL(template);
  } catch {
    return false;
  }

  const cached = cache.get(url.origin);
  if (cached && (now - cached.timestamp < CACHE_TTL)) return cached.healthy;

  try {
    const controller = new AbortController();

    const timeout = setTimeout(() => controller.abort(), HEALTH_TIMEOUT);

    const response = await fetch(url.origin, {
      method: "HEAD",
      redirect: "manual",
      signal: controller.signal
    });

    clearTimeout(timeout);

    const healthy = response?.status < 400;

    cache.set(url.origin, { healthy, timestamp: now });

    return healthy;
  } catch {
    cache.set(url.origin, { healthy: false, timestamp: now });

    return false;
  }
}

function expand(template, instances, domain) {
  template = template.replaceAll("{domain}", domain);

  if (!template.includes("{host}")) {
    if (!template.includes("://")) throw new Error(`Invalid endpoint "${template}" — use {host}/web?s=%s`);
    return [{ url: template, weight: 1 }];
  }

  const hosts = (instances || "")
    .split(",")
    .map(host => host.trim().replaceAll("{domain}", domain).replace(/\/+$/, ""))
    .filter(Boolean)
    .map(host => {
      const weighted = host.match(/^(.*)=(\d+)$/);
      return weighted ? { host: weighted[1], weight: Math.max(1, Number(weighted[2])) } : { host, weight: 1 };
    });

  if (!hosts.length) throw new Error("Instance list is empty — set DEFAULT_INSTANCES (or SEARCH_INSTANCES / COMPLETE_INSTANCES)");

  return hosts.map(({ host, weight }) => ({ url: template.replaceAll("{host}", host), weight }));
}

function pick(endpoints, mode, count) {
  if (mode === "random" || mode === "weighted" || mode === "ordered") {
    const weights = endpoints.map((endpoint, index) => {
      if (mode === "random") return 1;
      if (mode === "ordered") return count - endpoint.index;
      return endpoint.weight;
    });
    let n = Math.random() * weights.reduce((sum, weight) => sum + weight, 0);

    for (let i = 0; i < endpoints.length; i++) {
      if ((n -= weights[i]) < 0) return endpoints[i];
    }
  }

  return endpoints[0];
}

async function select(endpoints, env) {
  const checks = endpoints.map(async ({ url, weight, index }) => ({ url, weight, index, healthy: await checkHealth(url, env) }));

  const healthy = (await Promise.all(checks)).filter(result => result.healthy);
  return healthy.length ? pick(healthy, env.BALANCE_MODE, endpoints.length).url : null;
}

async function getEngine(input, instances, fallbacks, env, domain) {
  let templates = input;

  if (typeof templates === "string") {
    try {
      templates = JSON.parse(templates);
    } catch {}
  }

  if (!Array.isArray(templates)) templates = [templates];

  const endpoints = templates.flatMap(t => expand(t, instances, domain)).map((endpoint, index) => ({ ...endpoint, index }));

  const selected = await select(endpoints, env);
  if (selected) return selected;

  if (fallbacks?.trim()) {
    const backup = templates.flatMap(t => expand(t, fallbacks, domain)).map((endpoint, index) => ({ ...endpoint, index }));

    const fallback = await select(backup, env);
    if (fallback) return fallback;
  }

  return endpoints[endpoints.length - 1].url;
}

export default {
  async fetch(request, env, ctx) {
    const context = new URL(request.url);
    const path = context.pathname;

    const host = context.hostname;
    const domain = host.split(".").slice(1).join(".") || host;

    if (path === "/s" || path === "/c") {
      const search = context.searchParams.get("q");
      const custom = context.searchParams.get("s");
      const encoded = encodeURIComponent(search || "");

      const instances = path === "/s"
        ? (env.SEARCH_INSTANCES ?? env.DEFAULT_INSTANCES)
        : (env.COMPLETE_INSTANCES ?? env.DEFAULT_INSTANCES);

      const fallbacks = path === "/s"
        ? (env.SEARCH_FALLBACK_INSTANCES ?? env.FALLBACK_INSTANCES)
        : (env.COMPLETE_FALLBACK_INSTANCES ?? env.FALLBACK_INSTANCES);

      const engine = path === "/s"
        ? resolve(search) || fill(custom || await getEngine(env.DEFAULT_SEARCH, instances, fallbacks, env, domain), encoded)
        : fill(custom || await getEngine(env.DEFAULT_COMPLETE, instances, fallbacks, env, domain), encoded);

      const target = new URL(engine);

      for (const [key, value] of context.searchParams) {
        if (key !== "q" && key !== "s") target.searchParams.set(key, value);
      }

      return Response.redirect(target, 302);
    }

    const response = await env.ASSETS.fetch(request);

    const type = response.headers.get("content-type") || "";
    if (!type.includes("text/") && !type.includes("xml")) return response;

    const text = await response.text();

    return new Response(text.replaceAll("{domain}", domain), {
      status: response.status,
      headers: response.headers
    });
  },
};
