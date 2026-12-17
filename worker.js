// 쿠팡 파트너스 Open API 프록시 (HMAC 서명). 키는 코드에 넣지 않고 Secret으로만 보관.
const HOST = "https://api-gateway.coupang.com";
const PATH = "/v2/providers/affiliate_open_api/apis/openapi/v1/products/search";

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function sign(env, query) {
  const d = new Date().toISOString().replace(/[-:]/g, "").split(".")[0] + "Z"; // 20261217T123456Z
  const signedDate = d.slice(2); // yyMMddTHHmmssZ
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(env.SECRET_KEY),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signedDate + "GET" + PATH + query)));
  return `CEA algorithm=HmacSHA256, access-key=${env.ACCESS_KEY}, signed-date=${signedDate}, signature=${sig}`;
}

async function search(env, keyword) {
  const query = `keyword=${encodeURIComponent(keyword)}&limit=10`;
  const res = await fetch(`${HOST}${PATH}?${query}`, { headers: { Authorization: await sign(env, query) } });
  if (!res.ok) throw new Error(`coupang ${res.status}`);
  const json = await res.json();
  return json?.data?.productData ?? [];
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const kw = (url.searchParams.get("q") || "").trim();
    if (url.pathname !== "/api/search" || !kw) return new Response("bad request", { status: 400 });

    // 1시간 캐시 (API 호출 한도 보호)
    const cache = caches.default;
    const cacheKey = new Request(url.origin + "/api/search?q=" + encodeURIComponent(kw));
    const hit = await cache.match(cacheKey);
    if (hit) return hit;

    try {
      // 1회 최대 10개 제한 → 키워드 변형 3개를 병렬 호출해 결과 확장
      const variants = [kw, `${kw} 대용량`, `${kw} 묶음`];
      const lists = await Promise.allSettled(variants.map((v) => search(env, v)));
      const seen = new Map();
      for (const l of lists) if (l.status === "fulfilled") for (const p of l.value) seen.set(p.productId, p);
      if (!seen.size) throw new Error("no results");

      const items = [...seen.values()].map((p) => ({
        id: p.productId, name: p.productName, price: p.productPrice, image: p.productImage,
        url: p.productUrl, rocket: !!p.isRocket, free: !!p.isFreeShipping, category: p.categoryName,
      }));
      const out = new Response(JSON.stringify({ items }), {
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=3600" },
      });
      ctx.waitUntil(cache.put(cacheKey, out.clone()));
      return out;
    } catch (e) {
      return new Response(JSON.stringify({ error: String(e.message || e) }), {
        status: 502, headers: { "content-type": "application/json" },
      });
    }
  },
};
