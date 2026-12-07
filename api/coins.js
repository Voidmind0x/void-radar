// VOID Radar - API: cari koin dari beberapa sumber, ambil data DexScreener, hitung skor.
// Jalan di Vercel (gratis). Hasil di-cache 60 detik supaya aman dari batas rate API.
const API = "https://api.dexscreener.com";
const GECKO = "https://api.geckoterminal.com/api/v2";
const CHAINS = { solana: "SOL", ethereum: "ETH", bsc: "BSC" };
const GECKO_NET = { solana: "solana", ethereum: "eth", bsc: "bsc" };
const WHALE = Number(process.env.WHALE_USD) || 5000; // ambang whale (USD), bisa diubah lewat Environment Variable WHALE_USD
const SB = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SK = process.env.SUPABASE_SECRET_KEY || "";
let sbErr = "";
const SKIP = new Set(["SOL","WSOL","ETH","WETH","BTC","WBTC","CBBTC","BTCB","USDC","USDT","DAI","USDE","STETH","WSTETH","WBNB","BNB","SUSDE"]);

const getJson = async (url, headers = {}, ms = 8000) => {
  const r = await fetch(url, { headers: { accept: "application/json", ...headers }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(url.split("?")[0].replace(GECKO, "gecko").replace(API, "dex") + " -> " + r.status);
  return r.json();
};
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const n = (x) => Number(x) || 0;

function analyze(p) {
  const h1 = p.txns?.h1 || {};
  const buys = n(h1.buys), sells = n(h1.sells), tx = buys + sells;
  const ratio = tx ? buys / tx : 0.5;
  const vol1 = n(p.volume?.h1), vol6 = n(p.volume?.h6);
  const accel = vol6 > 0 ? vol1 / (vol6 / 6) : 1;
  const liq = n(p.liquidity?.usd);
  const avg = tx ? vol1 / tx : 0;
  const pc24 = n(p.priceChange?.h24);

  // Skor 0-100: tekanan beli 35, akselerasi volume 25, likuiditas 20, ukuran transaksi 10, kesehatan harga 10
  const sBuy = clamp((ratio - 0.4) / 0.35, 0, 1) * 35;
  const sAcc = clamp((accel - 0.7) / 1.3, 0, 1) * 25;
  const sLiq = clamp((Math.log10(Math.max(liq, 1)) - 4) / 2, 0, 1) * 20;
  const sAvg = clamp(Math.log10(Math.max(avg, 1)) - 1.7, 0, 1) * 10;
  const sHealth = pc24 > 500 ? 0 : pc24 > 300 ? 4 : pc24 < -50 ? 3 : 10;
  const score = Math.round(sBuy + sAcc + sLiq + sAvg + sHealth);

  const why = [];
  if (ratio >= 0.58) why.push(`Pembeli mendominasi: ${Math.round(ratio * 100)}% transaksi 1 jam terakhir adalah beli.`);
  else if (ratio < 0.45) why.push(`Penjual mendominasi: hanya ${Math.round(ratio * 100)}% transaksi 1 jam terakhir adalah beli.`);
  else why.push("Pembeli dan penjual masih seimbang.");
  if (accel >= 1.5) why.push(`Volume 1 jam terakhir ${accel.toFixed(1)}x di atas rata-rata 6 jam.`);
  else if (accel < 0.7) why.push("Volume sedang melemah dibanding 6 jam terakhir.");
  if (avg >= 300) why.push(`Rata-rata transaksi sekitar $${Math.round(avg)}, ada tanda pemain besar ikut masuk.`);
  if (liq < 30000) why.push("Likuiditas tipis, harga mudah bergerak dan likuiditas mudah ditarik.");
  if (pc24 > 300) why.push("Sudah naik tajam dalam 24 jam, risiko membeli di pucuk.");

  return { score, ratio, accel, liq, avg, pc24, why: why.join(" ") };
}


// ---- Supabase (cache hasil pemindaian whale + daftar wallet kurasi) ----
const sbHeaders = () => {
  const h = { apikey: SK, "content-type": "application/json" };
  if (SK.startsWith("eyJ")) h.authorization = "Bearer " + SK; // kunci lama berbentuk JWT
  return h;
};
const sbGet = async (path) => {
  if (!SB || !SK) return [];
  try {
    const r = await fetch(`${SB}/rest/v1/${path}`, { headers: sbHeaders(), signal: AbortSignal.timeout(6000) });
    if (!r.ok) { sbErr = "GET " + path.split("?")[0] + " -> " + r.status + " " + (await r.text()).slice(0, 120); return []; }
    return r.json();
  } catch (e) { sbErr = "GET " + path.split("?")[0] + " -> " + String(e.message || e).slice(0, 100); return []; }
};
const sbUpsert = async (rows) => {
  if (!SB || !SK || !rows.length) return;
  try {
    const r = await fetch(`${SB}/rest/v1/whale_cache?on_conflict=k`, {
      method: "POST", headers: { ...sbHeaders(), prefer: "resolution=merge-duplicates" },
      body: JSON.stringify(rows), signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) sbErr = "UPSERT -> " + r.status + " " + (await r.text()).slice(0, 120);
  } catch (e) { sbErr = "UPSERT -> " + String(e.message || e).slice(0, 100); }
};

// ---- Analisis transaksi whale ----
function summarize(trades, tracked) {
  const buyers = {}, sellers = new Set();
  let bu = 0, su = 0, cnt = 0;
  for (const t of trades) {
    const a = t.attributes || {}, v = n(a.volume_in_usd), w = String(a.tx_from_address || "").toLowerCase();
    if (v < WHALE || !w) continue;
    cnt++;
    if (a.kind === "buy") { bu += v; buyers[w] = (buyers[w] || 0) + 1; }
    else if (a.kind === "sell") { su += v; sellers.add(w); }
  }
  const bw = Object.keys(buyers);
  return { bu: Math.round(bu), su: Math.round(su), nb: bw.length, ns: sellers.size,
    rp: bw.filter((w) => buyers[w] >= 2).length, cu: bw.filter((w) => tracked.has(w)).length, cnt };
}
// Skor whale 0-100: dominasi beli 35, nilai beli 20, jumlah wallet pembeli 20, beli berulang 15, wallet kurasi 10
function whaleScore(w) {
  const tot = w.bu + w.su, dom = tot ? (w.bu - w.su) / tot : 0;
  return Math.round((tot ? ((dom + 1) / 2) * 35 : 0) + clamp(w.bu / 100000, 0, 1) * 20 +
    clamp(w.nb / 6, 0, 1) * 20 + clamp(w.rp / 3, 0, 1) * 15 + clamp(w.cu / 2, 0, 1) * 10);
}
const usd = (x) => "$" + (x >= 1000 ? Math.round(x / 1000) + "k" : Math.round(x));
function whaleText(w) {
  if (!w) return "";
  if (!w.cnt) return `Tidak ada transaksi di atas ${usd(WHALE)} dalam 24 jam terakhir.`;
  let s = `Transaksi besar (di atas ${usd(WHALE)}, 24 jam): beli ${usd(w.bu)} dari ${w.nb} wallet, jual ${usd(w.su)} dari ${w.ns} wallet.`;
  if (w.rp) s += ` ${w.rp} wallet membeli berulang, tanda akumulasi bertahap.`;
  if (w.cu) s += ` ${w.cu} wallet kurasi ikut membeli.`;
  return s;
}

module.exports = async (req, res) => {
  try {
    sbErr = "";
    const now = Date.now();
    const cache = {}, rows = [], errs = [];
    const dbRows = await sbGet("whale_cache?select=k,data,updated_at&limit=500");
    dbRows.forEach((r) => (cache[r.k] = r));
    const ageOf = (k) => (cache[k] ? now - new Date(cache[k].updated_at).getTime() : 1e12);

    // Penemuan koin dari GeckoTerminal: di-cache 5 menit supaya tidak kena batas permintaan
    let geckoList = [];
    if (ageOf("_discover") < 5 * 60 * 1000 && cache["_discover"].data?.list) geckoList = cache["_discover"].data.list;
    else {
      for (const [chain, net] of Object.entries(GECKO_NET)) {
        const parts = await Promise.all(["trending_pools?duration=1h", "new_pools", "pools?sort=h24_volume_usd_desc"].map((path) =>
          getJson(`${GECKO}/networks/${net}/${path}`, { accept: "application/json;version=20230302" })
            .then((d) => (d.data || []).map((x) => [chain, String(x.relationships?.base_token?.data?.id || "").split("_").slice(1).join("_")]))
            .catch((e) => { errs.push(String(e.message || e).slice(0, 100)); return []; })));
        geckoList.push(...parts.flat());
      }
      if (geckoList.length) {
        const row = { k: "_discover", data: { list: geckoList }, updated_at: new Date().toISOString() };
        cache["_discover"] = row; rows.push(row);
      } else if (cache["_discover"]?.data?.list) geckoList = cache["_discover"].data.list;
    }
    const dexLists = await Promise.all(["token-profiles/latest/v1", "token-boosts/latest/v1", "token-boosts/top/v1"].map((path) =>
      getJson(`${API}/${path}`).then((l) => l.map((t) => [t.chainId, t.tokenAddress])).catch(() => [])));

    const byChain = {};
    [...geckoList, ...dexLists.flat()].forEach(([chain, addr]) => {
      if (CHAINS[chain] && addr) (byChain[chain] = byChain[chain] || new Set()).add(addr);
    });

    // Data pair lengkap dari DexScreener, dibatch 30 token per panggilan
    const calls = [];
    for (const chain of Object.keys(byChain)) {
      const addrs = [...byChain[chain]];
      for (let i = 0; i < addrs.length; i += 30) {
        calls.push(getJson(`${API}/tokens/v1/${chain}/${addrs.slice(i, i + 30).join(",")}`).catch(() => []));
      }
    }
    const pairs = (await Promise.all(calls)).flat();

    // Satu pair terbaik (likuiditas tertinggi) per token
    const best = {};
    pairs.forEach((p) => {
      const key = p.chainId + ":" + p.baseToken?.address;
      if (!best[key] || n(p.liquidity?.usd) > n(best[key].liquidity?.usd)) best[key] = p;
    });

    const base = Object.values(best)
      .filter((p) => CHAINS[p.chainId] && !SKIP.has(String(p.baseToken?.symbol || "").toUpperCase()) &&
        n(p.liquidity?.usd) >= 8000 && n(p.volume?.h24) >= 10000 &&
        (n(p.txns?.h1?.buys) + n(p.txns?.h1?.sells)) >= 10)
      .map((p) => ({ p, a: analyze(p), k: p.chainId + ":" + p.baseToken.address }))
      .sort((x, y) => y.a.score - x.a.score)
      .slice(0, 60);

    // Pemindaian whale: pelan-pelan (3 koin per permintaan, satu per satu) supaya tidak kena batas API
    const tracked = new Set((await sbGet("tracked_wallets?select=address&limit=1000")).map((r) => String(r.address).toLowerCase()));
    const toScan = base.slice(0, 20).filter((c) => c.p.pairAddress && ageOf(c.k) > 15 * 60 * 1000)
      .sort((x, y) => ageOf(y.k) - ageOf(x.k)).slice(0, 3);
    let blocked = false;
    for (const c of toScan) {
      if (blocked) break;
      try {
        const d = await getJson(`${GECKO}/networks/${GECKO_NET[c.p.chainId]}/pools/${c.p.pairAddress}/trades?trade_volume_in_usd_greater_than=${WHALE}`,
          { accept: "application/json;version=20230302" }, 15000);
        const row = { k: c.k, data: summarize(d.data || [], tracked), updated_at: new Date().toISOString() };
        cache[c.k] = row; rows.push(row);
      } catch (e) {
        const m = String(e.message || e).slice(0, 140);
        errs.push(m);
        if (m.includes("429")) blocked = true;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    await sbUpsert(rows);

    const coins = base.map(({ p, a, k }) => {
      const w = cache[k]?.data || null;
      const sc = Math.round(0.5 * a.score + 0.5 * (w ? whaleScore(w) : 0));
      let lb = "Menunggu data whale", t = "flat";
      if (w) {
        if (w.bu > w.su && w.nb >= 2 && sc >= 60) { lb = "Akumulasi whale"; t = "up"; }
        else if (w.su > w.bu && w.ns >= 2) { lb = "Distribusi whale"; t = "down"; }
        else lb = "Netral";
      }
      return {
        k, s: String(p.baseToken.symbol || "?").slice(0, 16), n: String(p.baseToken.name || "").slice(0, 40),
        c: CHAINS[p.chainId],
        a: p.pairCreatedAt ? Math.max(0, Math.round((Date.now() - p.pairCreatedAt) / 36e5)) : 9999,
        sc, m: a.score, lb, t, wh: w, b: a.ratio, x: a.accel, l: a.liq, v: a.avg, p: a.pc24,
        r: (a.why + " " + whaleText(w)).trim(), u: p.url,
      };
    }).sort((x, y) => y.sc - x.sc).slice(0, 60);

    res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=120");
    res.status(200).json({ updated: Date.now(), coins,
      dbg: { ambang: WHALE, envSupabase: !!(SB && SK), dipindai: toScan.length, berhasil: rows.filter((r) => r.k !== "_discover").length,
        dariCache: dbRows.length, error: errs.slice(0, 3), supabase: sbErr || "ok" } });
  } catch (e) {
    res.status(502).json({ error: "Gagal mengambil data", detail: String(e.message || e) });
  }
};
