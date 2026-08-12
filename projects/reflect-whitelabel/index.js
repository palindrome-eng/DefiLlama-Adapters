const { getProvider } = require("../helper/solana");
const { PublicKey } = require("@solana/web3.js");

// Reflect Whitelabel (https://reflect.money) — the Reflect Proxy Program lets integrators launch
// branded, yield-bearing stablecoins backed by a whitelisted underlying (e.g. USDC+). Each
// deployment is a ProxyState PDA whose underlying is held in a Vault (the ProxyState PDA's ATA).
// TVL = the underlying held across every proxy vault. Pinocchio program (no discriminators;
// accounts identified by data size). Underlyings are Reflect's own yield-bearing stablecoins
// (not DefiLlama-priced), so each vault is valued via its on-chain oracle (Pyth/Doppler) and
// injected as USD. Those dollars are already counted by the underlying protocols -> doublecounted.
const PROXY_PROGRAM = new PublicKey("pRoxYU64BSjv8HbhENna8a7LVCrkzzNrnvbYuTwas8C");
// RLP: used only to identify tranche-senior proxies (an RLP pool's protected_vault), which are
// excluded here so they are counted solely by the reflect-tranches adapter (no double dashboard).
const RLP_PROGRAM = new PublicKey("JrXLmS6aYJNJDVxdAfjNJE5wikT8ubf3TA9iL2JA9Av");
const RLP_POOL_DISC = Buffer.from([66, 38, 17, 64, 188, 80, 68, 129]);
// Live Reflect Tranches pools (LiquidityPool.index @ offset 9). Only these are real tranche
// pairs, so only their senior proxies are excluded here. Keep in sync with reflect-tranches.
const TRANCHE_POOL_INDICES = new Set([4]);

const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const DOPPLER_ORACLE = new PublicKey("PRicevBH6BaeaE8qmrxrwGBZ5hSZ9vjBNue5Ygot1ML");
const PYTH_ORACLE = new PublicKey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");

const PROXY_STATE_SIZE = 156; // branded_mint,stablecoin_mint,fee,principal,commission,authority,bump,frozen,deposit_cap,pending_authority
const PROXY_ASSET_SIZE = 98; // stablecoin_mint[0..32], oracle[32..64], active, bump, feed_id[66..98]

const ataFor = (mint, owner) =>
  PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN_PROGRAM.toBuffer(), mint.toBuffer()], ATA_PROGRAM)[0];

// USD-per-whole-token from a fetched oracle account, dispatched by owner program.
// Doppler (17 bytes): slot(u64) price(u64) precision(u8) -> price * 10^-precision.
// Pyth PriceUpdateV2: disc(8) write_authority(32) VerificationLevel(1 Full | 2 Partial)
//   then PriceFeedMessage { feed_id(32) price(i64) conf(u64) exponent(i32) ... } -> price * 10^exponent.
function parseOraclePrice(info) {
  if (!info) return null;
  const d = info.data;
  if (info.owner.equals(DOPPLER_ORACLE)) {
    if (d.length < 17) return null;
    return Number(d.readBigUInt64LE(8)) / 10 ** d[16];
  }
  if (info.owner.equals(PYTH_ORACLE)) {
    const base = 8 + 32;
    const pfm = base + (d[base] === 1 ? 1 : 2);
    return Number(d.readBigInt64LE(pfm + 32)) * 10 ** d.readInt32LE(pfm + 48);
  }
  return null;
}

async function getMultipleAccounts(connection, pubkeys) {
  const out = [];
  for (let i = 0; i < pubkeys.length; i += 100) {
    out.push(...(await connection.getMultipleAccountsInfo(pubkeys.slice(i, i + 100))));
  }
  return out;
}

async function tvl(api) {
  const connection = getProvider().connection;

  // mint -> oracle account, from the proxy Asset registry
  const mintToOracle = {};
  const assets = await connection.getProgramAccounts(PROXY_PROGRAM, { filters: [{ dataSize: PROXY_ASSET_SIZE }] });
  for (const { account: { data } } of assets) {
    mintToOracle[new PublicKey(data.slice(0, 32)).toBase58()] = new PublicKey(data.slice(32, 64));
  }

  // Exclude tranche-senior proxies (those a live RLP pool backstops via protected_vault);
  // they belong to the reflect-tranches adapter, not whitelabel.
  const excluded = new Set();
  const rlpAccounts = await connection.getProgramAccounts(RLP_PROGRAM);
  for (const { account: { data } } of rlpAccounts) {
    if (!data.slice(0, 8).equals(RLP_POOL_DISC) || !TRANCHE_POOL_INDICES.has(data[9])) continue;
    // LiquidityPool: cooldown_duration ends @58; deposit_cap Option; asset_count; assets[4]; protected_vault Option
    let o = 58;
    const capTag = data[o]; o += 1; // deposit_cap Option tag
    if (capTag === 1) o += 8; // deposit_cap value (Some)
    o += 1; // asset_count
    o += 4; // assets[4]
    const pvTag = data[o]; o += 1; // protected_vault Option tag
    if (pvTag === 1) excluded.add(new PublicKey(data.slice(o, o + 32)).toBase58());
  }

  // every non-tranche ProxyState -> its vault (ATA of the ProxyState PDA for its stablecoin_mint)
  const proxies = await connection.getProgramAccounts(PROXY_PROGRAM, { filters: [{ dataSize: PROXY_STATE_SIZE }] });
  const holdings = [];
  for (const { pubkey, account: { data } } of proxies) {
    if (excluded.has(pubkey.toBase58())) continue;
    const mint = new PublicKey(data.slice(32, 64)).toBase58();
    holdings.push({ tokenAccount: ataFor(new PublicKey(mint), pubkey), mint });
  }
  if (!holdings.length) return;

  // read vault balances, then price each via its oracle
  const accInfos = await getMultipleAccounts(connection, holdings.map((h) => h.tokenAccount));
  const priced = [];
  const oracleSet = new Set();
  accInfos.forEach((info, i) => {
    if (!info || info.data.length < 72) return;
    const amount = info.data.readBigUInt64LE(64);
    if (amount === 0n) return;
    const oracle = mintToOracle[holdings[i].mint];
    if (!oracle) return;
    oracleSet.add(oracle.toBase58());
    priced.push({ mint: holdings[i].mint, amount, oracle });
  });

  const oracleList = [...oracleSet].map((s) => new PublicKey(s));
  const oracleInfos = await getMultipleAccounts(connection, oracleList);
  const priceByOracle = {};
  oracleList.forEach((o, i) => { priceByOracle[o.toBase58()] = parseOraclePrice(oracleInfos[i]); });

  const mints = [...new Set(priced.map((p) => p.mint))].map((m) => new PublicKey(m));
  const mintInfos = await getMultipleAccounts(connection, mints);
  const decimalsByMint = {};
  mints.forEach((m, i) => { decimalsByMint[m.toBase58()] = mintInfos[i] ? mintInfos[i].data[44] : 6; });

  for (const { mint, amount, oracle } of priced) {
    const price = priceByOracle[oracle.toBase58()];
    if (!price) continue;
    const usd = (Number(amount) / 10 ** decimalsByMint[mint]) * price;
    if (usd > 0) api.addUSDValue(usd);
  }
}

module.exports = {
  timetravel: false,
  doublecounted: true,
  methodology:
    "Reflect Whitelabel TVL is the underlying held across Reflect Proxy Program (pRoxYU64BSjv8HbhENna8a7LVCrkzzNrnvbYuTwas8C) deployments. For each ProxyState the underlying sits in the ProxyState PDA's associated token account (the vault); each vault balance is valued via the asset's on-chain oracle (Pyth PriceUpdateV2 or Doppler) and added as USD. Proxies that are the senior tranche of a Reflect Tranches pair (referenced by an RLP pool's protected_vault) are excluded here, since they are counted by the Reflect Tranches adapter. Underlyings are Reflect's own yield-bearing stablecoins already counted by the underlying protocols, so TVL is marked doublecounted.",
  solana: { tvl },
};
