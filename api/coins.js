// VOID Radar - API: ambil data DexScreener, hitung skor, kirim sebagai JSON.
// Jalan di Vercel (gratis). Hasil di-cache 60 detik supaya aman dari batas rate DexScreener.
const API = "https://api.dexscreener.com";
const CHAINS = { solana: "SOL", ethereum: "ETH" };

const getJson = async (url) => {
  const r = await fetch(url, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(url + " -> " + r.status);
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

module.exports = async (req, res) => {
  try {
    const lists = await Promise.all([
      getJson(API + "/token-profiles/latest/v1"),
      getJson(API + "/token-boosts/latest/v1"),
      getJson(API + "/token-boosts/top/v1"),
    ].map((p) => p.catch(() => [])));

    const byChain = {};
    lists.flat().forEach((t) => {
      if (CHAINS[t.chainId] && t.tokenAddress) (byChain[t.chainId] = byChain[t.chainId] || new Set()).add(t.tokenAddress);
    });

    const pairs = [];
    for (const chain of Object.keys(byChain)) {
      const addrs = [...byChain[chain]];
      for (let i = 0; i < addrs.length; i += 30) {
        const d = await getJson(`${API}/tokens/v1/${chain}/${addrs.slice(i, i + 30).join(",")}`).catch(() => []);
        pairs.push(...d);
      }
    }

    // Satu pair terbaik (likuiditas tertinggi) per token
    const best = {};
    pairs.forEach((p) => {
      const key = p.chainId + ":" + p.baseToken?.address;
      if (!best[key] || n(p.liquidity?.usd) > n(best[key].liquidity?.usd)) best[key] = p;
    });

    const coins = Object.values(best)
      .filter((p) => CHAINS[p.chainId] && n(p.liquidity?.usd) >= 10000 && n(p.volume?.h24) >= 20000 &&
        (n(p.txns?.h1?.buys) + n(p.txns?.h1?.sells)) >= 20)
      .map((p) => {
        const a = analyze(p);
        return {
          k: p.chainId + ":" + p.baseToken.address,
          s: String(p.baseToken.symbol || "?").slice(0, 16),
          n: String(p.baseToken.name || "").slice(0, 40),
          c: CHAINS[p.chainId],
          a: p.pairCreatedAt ? Math.max(0, Math.round((Date.now() - p.pairCreatedAt) / 36e5)) : 9999,
          sc: a.score, b: a.ratio, x: a.accel, l: a.liq, v: a.avg, p: a.pc24, r: a.why,
          u: p.url,
        };
      })
      .sort((x, y) => y.sc - x.sc)
      .slice(0, 40);

    res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=120");
    res.status(200).json({ updated: Date.now(), coins });
  } catch (e) {
    res.status(502).json({ error: "Gagal mengambil data DexScreener", detail: String(e.message || e) });
  }
};
