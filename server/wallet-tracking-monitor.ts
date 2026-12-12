import fs from "fs";
import path from "path";
import { PublicKey } from "@solana/web3.js";
import { secrets } from "./secrets-loader";
import type {
  WalletMintBuyStatus,
  WalletMintEvent,
  WalletTrackingState,
} from "@shared/wallet-tracking";

type EventEmitter = (event: string, data: unknown) => void;

const DATA_DIR = path.resolve(process.cwd(), "data");
const POLL_INTERVAL_MS = 5_000;
const RPC_MAX_RETRIES = 4;
const RATE_LIMIT_COOLDOWN_MS = 30_000;
const TOKEN_TTL_MS = 4 * 60 * 1_000;
const TOKEN_EXPIRY_CHECK_MS = 1_000;
const MAX_TOKENS = 5;
const WAIT_MODE_MAX_TOKENS = 4;
const DEFAULT_WAIT_MINUTES = 20;
const LIQUIDITY_CHECK_MS = 40_000;
const MIN_LIQUIDITY_USD = 1_000;
const RECHECK_DELAY_MS = 3_000;
const STALE_AFTER_MATURITY_MS = 2 * 60_000;
const NEVER_EXPIRES = Number.MAX_SAFE_INTEGER;

type LiquidityCheck = { kind: "ok"; usd: number } | { kind: "none" } | { kind: "error" };
const FOLLOW_FRESH_MS = 60_000;
const FOLLOW_CONFIRM_DELAY_MS = 2_000;
const DEFAULT_TRANSFER_THRESHOLD_USD = 100;
const STABLE_MINTS = new Set([
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
]);
const WSOL_MINT = "So11111111111111111111111111111111111111112";

interface WatchedWalletEntry {
  lastSeen?: string;
  backfill: boolean;
}

export class WalletTrackingMonitor {
  private readonly emit: EventEmitter;
  private readonly configPath: string;
  private walletAddress = "";
  private isWatching = false;
  private autoBuyRunning = false;
  private autoBuyGeneration = 0;
  private lastSeenSignature: string | undefined;
  private pollTimer: NodeJS.Timeout | null = null;
  private expiryTimer: NodeJS.Timeout;
  private polling = false;
  private backoffUntil = 0;
  private tokens: WalletMintEvent[] = [];
  private readonly followMode: boolean;
  private transferThresholdUsd = DEFAULT_TRANSFER_THRESHOLD_USD;
  private watched = new Map<string, WatchedWalletEntry>();
  private solPrice: { usd: number; at: number } | null = null;
  private pendingConfirm = new Set<string>();
  private readonly waitMode: boolean;
  private waitMinutes = DEFAULT_WAIT_MINUTES;
  private nextLiquidityCheck = new Map<string, number>();
  private checkingLiquidity = new Set<string>();

  constructor(emit: EventEmitter, slot = 0) {
    this.emit = emit;
    // Tüm cüzdan alanları bekleme modunda çalışır (20 dk, likidite/rug kontrolü).
    // Cüzdan 3 ve 4 ayrıca eşik üstü transferleri zincirleme takip eder.
    this.waitMode = true;
    this.followMode = slot >= 2; // yalnızca Cüzdan 3 ve 4 transfer zincirini takip eder
    this.configPath = path.join(DATA_DIR, slot === 0 ? "wallet-tracking.json" : `wallet-tracking-${slot + 1}.json`);
    this.loadConfig();
    this.expiryTimer = setInterval(() => {
      this.pruneExpiredTokens();
      this.tickWaitMode();
    }, TOKEN_EXPIRY_CHECK_MS);
    this.expiryTimer.unref?.();
  }

  stop() {
    this.stopWatching();
    clearInterval(this.expiryTimer);
  }

  private pruneExpiredTokens() {
    const now = Date.now();
    const retainedTokens = this.tokens.filter((token) => token.expiresAt > now);
    if (retainedTokens.length === this.tokens.length) return;
    this.tokens = retainedTokens;
    this.emitState();
  }

  private loadConfig() {
    try {
      if (!fs.existsSync(this.configPath)) return;
      const saved = JSON.parse(fs.readFileSync(this.configPath, "utf-8")) as {
        walletAddress?: unknown;
        transferThresholdUsd?: unknown;
        waitMinutes?: unknown;
        tokens?: unknown;
      };
      if (typeof saved.waitMinutes === "number" && saved.waitMinutes >= 1) this.waitMinutes = saved.waitMinutes;
      if (this.waitMode && Array.isArray(saved.tokens)) {
        this.tokens = (saved.tokens as WalletMintEvent[])
          .filter((token) => typeof token?.mintAddress === "string")
          .slice(0, WAIT_MODE_MAX_TOKENS);
      }
      if (typeof saved.transferThresholdUsd === "number" && saved.transferThresholdUsd > 0) {
        this.transferThresholdUsd = saved.transferThresholdUsd;
      }
      if (typeof saved.walletAddress === "string") {
        this.walletAddress = new PublicKey(saved.walletAddress).toBase58();
      }
    } catch (error) {
      console.error("Cüzdan takibi ayarları yüklenemedi:", error);
    }
  }

  private saveConfig() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(this.configPath, JSON.stringify({
      walletAddress: this.walletAddress,
      transferThresholdUsd: this.transferThresholdUsd,
      waitMinutes: this.waitMinutes,
      tokens: this.waitMode ? this.tokens : undefined,
    }, null, 2), "utf-8");
  }

  getState(): WalletTrackingState {
    return {
      walletAddress: this.walletAddress,
      isWatching: this.isWatching,
      autoBuyRunning: this.autoBuyRunning,
      tokens: this.tokens.map((token) => ({ ...token })),
      followMode: this.followMode,
      waitMode: this.waitMode,
      waitMinutes: this.waitMinutes,
      transferThresholdUsd: this.transferThresholdUsd,
      watchedWallets: Array.from(this.watched.keys()),
    };
  }

  getAutoBuyGeneration() {
    return this.autoBuyGeneration;
  }

  isAutoBuyGenerationActive(generation: number) {
    return this.autoBuyRunning && generation === this.autoBuyGeneration;
  }

  private emitState() {
    if (this.waitMode) {
      try { this.saveConfig(); } catch (error) { console.warn("Cüzdan takibi durumu kaydedilemedi:", error); }
    }
    this.emit("wallet_tracking_state", this.getState());
  }

  saveWalletAddress(address: string, thresholdUsd?: unknown, waitMinutes?: unknown) {
    if (this.isWatching) throw new Error("Cüzdan adresini değiştirmek için önce izlemeyi durdurun.");
    if (waitMinutes !== undefined && waitMinutes !== null && waitMinutes !== "") {
      const minutes = Number(waitMinutes);
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1_440) {
        throw new Error("Bekleme süresi 1 ile 1440 dakika arasında olmalı.");
      }
      this.waitMinutes = minutes;
    }
    if (thresholdUsd !== undefined && thresholdUsd !== null && thresholdUsd !== "") {
      const threshold = Number(thresholdUsd);
      if (!Number.isFinite(threshold) || threshold <= 0) throw new Error("Dolar eşiği 0'dan büyük bir sayı olmalı.");
      this.transferThresholdUsd = threshold;
    }
    const trimmed = address.trim();
    if (!trimmed) throw new Error("Cüzdan adresi gerekli.");
    this.walletAddress = new PublicKey(trimmed).toBase58();
    this.saveConfig();
    this.emitState();
    return this.getState();
  }

  async startWatching() {
    if (!this.walletAddress) throw new Error("Önce bir cüzdan adresi kaydedin.");
    if (this.isWatching) return this.getState();

    const signatures = await this.rpc<Array<{ signature: string }>>("getSignaturesForAddress", [
      this.walletAddress,
      { limit: 1, commitment: "confirmed" },
    ]);
    this.lastSeenSignature = signatures[0]?.signature;
    this.watched.clear();
    this.watched.set(this.walletAddress, { lastSeen: signatures[0]?.signature, backfill: false });
    this.isWatching = true;
    this.pollTimer = setInterval(() => void this.poll(), POLL_INTERVAL_MS);
    this.pollTimer.unref?.();
    this.emitState();
    return this.getState();
  }

  stopWatching() {
    this.isWatching = false;
    this.watched.clear();
    this.pendingConfirm.clear();
    this.setAutoBuyRunning(false);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.emitState();
    return this.getState();
  }

  setAutoBuyRunning(enabled: boolean) {
    if (enabled && !this.isWatching) {
      throw new Error("Otomatik alımı başlatmak için önce cüzdanı izlemeye başlayın.");
    }
    this.autoBuyGeneration++;
    this.autoBuyRunning = enabled;
    if (!enabled) {
      for (const token of this.tokens) {
        if (token.autoBuyStatus === "waiting") {
          token.autoBuyStatus = "watch_only";
          token.autoBuyMessage = "Otomatik alım durduruldu.";
          this.emit("wallet_mint_updated", { ...token });
        }
      }
    }
    this.emitState();
    return this.getState();
  }

  updateAutoBuyStatus(
    mintAddress: string,
    status: WalletMintBuyStatus,
    message?: string,
  ) {
    const token = this.tokens.find((item) => item.mintAddress === mintAddress);
    if (!token) return;
    token.autoBuyStatus = status;
    token.autoBuyMessage = message;
    this.emit("wallet_mint_updated", { ...token });
  }

  removeToken(mintAddress: string) {
    const tokenIndex = this.tokens.findIndex((token) => token.mintAddress === mintAddress);
    if (tokenIndex < 0) return;
    this.tokens.splice(tokenIndex, 1);
    this.emitState();
  }

  clearTokens() {
    if (this.tokens.length === 0) return;
    this.tokens = [];
    this.emitState();
  }

  async refreshLiquidity(mintAddress: string): Promise<number | undefined> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4_000);
    try {
      const response = await fetch(
        `https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(mintAddress)}`,
        { signal: controller.signal },
      );
      if (!response.ok) throw new Error(`DexScreener yanıtı: ${response.status}`);
      const result = await response.json() as { pairs?: Array<{ chainId?: string; liquidity?: { usd?: number } }> };
      const liquidity = result.pairs
        ?.filter((pair) => pair.chainId === "solana")
        .reduce((max, pair) => Math.max(max, pair.liquidity?.usd ?? 0), 0);
      const token = this.tokens.find((item) => item.mintAddress === mintAddress);
      if (token && liquidity && liquidity > 0) {
        token.liquidityUsd = liquidity;
        this.emit("wallet_mint_updated", { ...token });
      }
      return liquidity && liquidity > 0 ? liquidity : undefined;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async verifySolscanMint(
    mintAddress: string,
    signature: string,
    wallet: string = this.walletAddress,
  ): Promise<{ verified: boolean; name?: string; symbol?: string; message: string }> {
    if (!secrets.SOLSCAN_API_KEY) {
  return {
    verified: true,
    message: "Solscan doğrulaması devre dışı.",
  };
}

    const url = new URL("https://pro-api.solscan.io/v2.0/token/meta");
    url.searchParams.set("address", mintAddress);
    let failureMessage = "Solscan minti doğrulayamadı.";

    for (let attempt = 0; attempt < 3; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5_000);
      try {
        const response = await fetch(url, {
          headers: { token: secrets.SOLSCAN_API_KEY },
          signal: controller.signal,
        });
        if (!response.ok) {
          failureMessage = `Solscan yanıtı: ${response.status}`;
          if (response.status === 400 || response.status === 401 || response.status === 403) break;
        } else {
          const result = await response.json() as {
            success?: boolean;
            data?: {
              address?: string;
              create_tx?: string;
              creator?: string;
              mint_authority?: string | null;
              name?: string;
              symbol?: string;
            };
          };
          const tokenData = result.data;
          if (!result.success || !tokenData || tokenData.address !== mintAddress) {
            failureMessage = "Solscan mint adresini doğrulayamadı.";
            break;
          }
          if (tokenData.create_tx !== signature) {
            failureMessage = "Solscan oluşturma işlemi Helius işlemiyle eşleşmedi.";
          } else if (tokenData.creator !== wallet && tokenData.mint_authority !== wallet) {
            failureMessage = "Solscan token yaratıcısını izlenen cüzdanla eşleştiremedi.";
          } else {
            return {
              verified: true,
              name: tokenData.name,
              symbol: tokenData.symbol,
              message: "Mint adresi ve oluşturma işlemi Solscan ile doğrulandı.",
            };
          }
        }
      } catch (error) {
        failureMessage = error instanceof Error ? error.message : String(error);
      } finally {
        clearTimeout(timeout);
      }

      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 1_500));
    }

    console.warn(`Solscan mint doğrulaması başarısız (${mintAddress}):`, failureMessage);
    return { verified: false, message: failureMessage };
  }

  private async rpc<T>(method: string, params: unknown): Promise<T> {
    const url = `https://mainnet.helius-rpc.com/?api-key=${secrets.HELIUS_API_KEY}`;
    let response: Response | undefined;
    for (let attempt = 0; attempt <= RPC_MAX_RETRIES; attempt++) {
      response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: method, method, params }),
      });
      if (response.status !== 429 || attempt === RPC_MAX_RETRIES) break;
      const retryAfter = Number(response.headers.get("retry-after"));
      const delay = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1_000, 10_000)
        : Math.min(1_000 * 2 ** attempt, 8_000);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    if (!response || !response.ok) {
      if (response?.status === 429) this.backoffUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
      throw new Error(`Helius RPC ${method} yanıtı: ${response?.status}`);
    }
    const body = await response.json() as { result?: T; error?: { message?: string } };
    if (body.error) throw new Error(`Helius RPC ${method}: ${body.error.message ?? "Bilinmeyen hata"}`);
    return body.result as T;
  }

  private async poll() {
    if (!this.isWatching || this.polling || !this.walletAddress || Date.now() < this.backoffUntil) return;
    this.polling = true;
    try {
      for (const [wallet, entry] of Array.from(this.watched.entries())) {
        if (!this.isWatching) return;
        await this.pollWallet(wallet, entry);
      }
    } catch (error) {
      console.error("İzlenen cüzdan işlemleri alınamadı:", error);
    } finally {
      this.polling = false;
    }
  }

  private async pollWallet(wallet: string, entry: WatchedWalletEntry) {
    const signatures = await this.rpc<Array<{ signature: string }>>("getSignaturesForAddress", [
      wallet,
      { limit: 25, until: entry.lastSeen, commitment: "confirmed" },
    ]);
    if (signatures.length === 0) return;

    // Oldest first; advance the cursor after each loaded transaction so a
    // rate-limit failure midway does not re-fetch everything next poll.
    let allTransactionsLoaded = true;
    for (const { signature } of signatures.slice().reverse()) {
      if (!this.isWatching) return;
      const transaction = await this.rpc<any>("getTransaction", [
        signature,
        { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" },
      ]);
      if (!transaction) {
        allTransactionsLoaded = false;
        continue;
      }
      await this.processTransaction(signature, transaction, wallet, entry.backfill);
      if (allTransactionsLoaded) entry.lastSeen = signature;
    }
    entry.backfill = false;
  }

  private async getSolPriceUsd(): Promise<number> {
    if (this.solPrice && Date.now() - this.solPrice.at < 60_000) return this.solPrice.usd;
    const attempts: Array<() => Promise<number | undefined>> = [
      async () => {
        const r = await fetch(`https://lite-api.jup.ag/price/v3?ids=${WSOL_MINT}`, { signal: AbortSignal.timeout(4_000) });
        if (!r.ok) return undefined;
        const body = await r.json() as Record<string, { usdPrice?: number }>;
        return body[WSOL_MINT]?.usdPrice;
      },
      async () => {
        const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd", { signal: AbortSignal.timeout(4_000) });
        if (!r.ok) return undefined;
        const body = await r.json() as { solana?: { usd?: number } };
        return body.solana?.usd;
      },
    ];
    for (const attempt of attempts) {
      try {
        const usd = await attempt();
        if (usd && usd > 0) {
          this.solPrice = { usd, at: Date.now() };
          return usd;
        }
      } catch { /* sıradaki kaynağı dene */ }
    }
    if (this.solPrice) return this.solPrice.usd;
    throw new Error("SOL fiyatı alınamadı.");
  }

  /** İzlenen cüzdandan eşik üstü giden transferlerin alıcı cüzdanlarını bulur. */
  private async findLargeTransfers(wallet: string, transaction: any, instructions: any[]): Promise<string[]> {
    const accountKeys: any[] = transaction.transaction?.message?.accountKeys ?? [];
    const keyOf = (key: any) => key?.pubkey?.toString?.() ?? String(key?.pubkey ?? key);
    const postBalances: any[] = transaction.meta?.postTokenBalances ?? [];
    const ownerOfTokenAccount = (account: string): string | undefined => {
      const index = accountKeys.findIndex((key) => keyOf(key) === account);
      return postBalances.find((balance) => balance.accountIndex === index)?.owner;
    };
    const destinations = new Map<string, number>();
    const add = (destination: string | undefined, usd: number) => {
      if (!destination || destination === wallet) return;
      destinations.set(destination, (destinations.get(destination) ?? 0) + usd);
    };
    let solLamportsByDestination = new Map<string, number>();
    // SOL, geçici bir WSOL hesabına konup closeAccount ile asıl alıcıya açılabiliyor.
    const closedTo = new Map<string, string>();
    for (const instruction of instructions) {
      if (
        (instruction.program === "spl-token" || instruction.program === "spl-token-2022") &&
        instruction.parsed?.type === "closeAccount" && instruction.parsed.info?.destination
      ) {
        closedTo.set(instruction.parsed.info.account, instruction.parsed.info.destination);
      }
    }
    const resolveDestination = (destination: string): string => {
      const seen = new Set<string>();
      while (closedTo.has(destination) && !seen.has(destination)) {
        seen.add(destination);
        destination = closedTo.get(destination)!;
      }
      return destination;
    };
    for (const instruction of instructions) {
      const type = instruction.parsed?.type;
      const info = instruction.parsed?.info;
      if (!info) continue;
      if (instruction.program === "system" && (type === "transfer" || type === "transferWithSeed") && info.source === wallet) {
        const destination = resolveDestination(info.destination);
        solLamportsByDestination.set(destination, (solLamportsByDestination.get(destination) ?? 0) + Number(info.lamports ?? 0));
      } else if (
        (instruction.program === "spl-token" || instruction.program === "spl-token-2022") &&
        type === "transferChecked" && info.authority === wallet && (STABLE_MINTS.has(info.mint) || info.mint === WSOL_MINT)
      ) {
        const amount = Number(info.tokenAmount?.uiAmount ?? 0);
        const owner = ownerOfTokenAccount(info.destination);
        if (info.mint === WSOL_MINT) {
          const lamports = Math.round(amount * 1e9);
          if (owner) solLamportsByDestination.set(owner, (solLamportsByDestination.get(owner) ?? 0) + lamports);
        } else {
          add(owner, amount);
        }
      }
    }
    if (solLamportsByDestination.size > 0) {
      const price = await this.getSolPriceUsd();
      for (const [destination, lamports] of solLamportsByDestination) add(destination, (lamports / 1e9) * price);
    }
    return Array.from(destinations.entries())
      .filter(([, usd]) => usd >= this.transferThresholdUsd)
      .sort((left, right) => right[1] - left[1])
      .map(([destination]) => destination);
  }

  private async processTransaction(signature: string, transaction: any, wallet: string = this.walletAddress, requireFresh = false) {
    if (transaction.meta?.err) return;
    const txTimeMs = transaction.blockTime ? transaction.blockTime * 1000 : Date.now();
    const isFresh = Date.now() - txTimeMs <= FOLLOW_FRESH_MS;
    // Takip modunda yalnızca son 1 dakikada çıkan tokenler bildirilir.
    if (requireFresh && !isFresh) return;
    const message = transaction.transaction?.message;
    const instructions = [
      ...(message?.instructions ?? []),
      ...(transaction.meta?.innerInstructions ?? []).flatMap((item: any) => item.instructions ?? []),
    ];
    const accountKeys = message?.accountKeys ?? [];
    const walletSigned = accountKeys.some((key: any) =>
      (key.pubkey?.toString?.() ?? String(key.pubkey ?? key)) === wallet && key.signer === true,
    );
    const mintInstructions = instructions.filter((instruction: any) => {
      const type = instruction.parsed?.type;
      const info = instruction.parsed?.info;
      return (
        (instruction.program === "spl-token" || instruction.program === "spl-token-2022") &&
        (type === "initializeMint" || type === "initializeMint2") &&
        typeof info?.mint === "string" &&
        (info.mintAuthority === wallet || walletSigned)
      );
    });

    for (const instruction of mintInstructions) {
      const mintAddress = instruction.parsed.info.mint as string;
      if (this.tokens.some((token) => token.mintAddress === mintAddress)) continue;
      const [metadata, solscan] = await Promise.all([
        this.getMetadata(mintAddress),
        this.verifySolscanMint(mintAddress, signature, wallet),
      ]);
      const name = solscan.name || metadata.name;
      const symbol = solscan.symbol || metadata.symbol;
      const unknownName = !name || /^(unknown|bilinmeyen token)$/i.test(name.trim());
      const unknownSymbol = !symbol || symbol.trim() === "?" || /^unknown$/i.test(symbol.trim());
      if (unknownName || unknownSymbol) {
        console.warn(`Bilinmeyen token atlandı (${mintAddress}).`);
        continue;
      }
      const detectedAt = transaction.blockTime ? transaction.blockTime * 1000 : Date.now();
      const token: WalletMintEvent = {
        id: `${signature}-${mintAddress}`,
        mintAddress,
        name,
        symbol,
        creator: wallet,
        detectedAt,
        expiresAt: this.waitMode ? NEVER_EXPIRES : Date.now() + TOKEN_TTL_MS,
        jupiterUrl: `https://jup.ag/swap/SOL-${mintAddress}`,
        dexscreenerUrl: `https://dexscreener.com/solana/${mintAddress}`,
        pumpfunUrl: `https://pump.fun/${mintAddress}`,
        solscanVerified: solscan.verified,
        solscanMessage: solscan.message,
        autoBuyStatus: this.waitMode
          ? "watch_only"
          : this.autoBuyRunning
            ? solscan.verified ? "waiting" : "skipped"
            : "watch_only",
        autoBuyMessage: this.waitMode
          ? `${this.waitMinutes} dk bekleniyor; süre dolunca alım denenir.`
          : this.autoBuyRunning && !solscan.verified
            ? `Solscan doğrulaması başarısız: ${solscan.message}`
            : undefined,
        ...(this.waitMode ? {
          trackingStatus: "tracking" as const,
          trackingMessage: "Likidite 40 saniyede bir kontrol ediliyor.",
          waitUntil: detectedAt + this.waitMinutes * 60_000,
        } : {}),
      };
      this.tokens.unshift(token);
      const maxTokens = this.waitMode ? WAIT_MODE_MAX_TOKENS : MAX_TOKENS;
      if (this.tokens.length > maxTokens) this.tokens.length = maxTokens;
      try {
        token.liquidityUsd = await this.refreshLiquidity(mintAddress);
      } catch (error) {
        console.warn(`Likidite bilgisi alınamadı (${mintAddress}):`, error);
      }
      if (this.waitMode && token.liquidityUsd) token.peakLiquidityUsd = token.liquidityUsd;
      this.emit("wallet_mint_detected", { ...token });
      this.emitState();
      if (this.waitMode) void this.closeOlderTokens(mintAddress, wallet);
    }

    // Takip modu: bu işlemde token çıkmadıysa ve eşik üstü transfer varsa 2 sn sonra
    // cüzdanın en son eşik üstü transferini doğrulayıp onun alıcısını izle.
    if (this.followMode && mintInstructions.length === 0 && isFresh && !this.pendingConfirm.has(wallet)) {
      try {
        const targets = await this.findLargeTransfers(wallet, transaction, instructions);
        if (targets.length > 0) {
          this.pendingConfirm.add(wallet);
          const timer = setTimeout(() => void this.confirmLatestTransfer(wallet, signature, targets[0]), FOLLOW_CONFIRM_DELAY_MS);
          timer.unref?.();
        }
      } catch (error) {
        console.warn("Transfer analizi başarısız:", error);
      }
    }
  }

  private async checkLiquidity(mintAddress: string): Promise<LiquidityCheck> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4_000);
    try {
      const response = await fetch(
        `https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(mintAddress)}`,
        { signal: controller.signal },
      );
      if (!response.ok) return { kind: "error" };
      const result = await response.json() as { pairs?: Array<{ chainId?: string; liquidity?: { usd?: number } }> | null };
      const pairs = (result.pairs ?? []).filter((pair) => pair.chainId === "solana");
      if (pairs.length === 0) return { kind: "none" };
      return { kind: "ok", usd: pairs.reduce((max, pair) => Math.max(max, pair.liquidity?.usd ?? 0), 0) };
    } catch {
      return { kind: "error" };
    } finally {
      clearTimeout(timeout);
    }
  }

  private formatUsd(value: number) {
    return `$${Math.round(value).toLocaleString("en-US")}`;
  }

  private isLiquidityHealthy(token: WalletMintEvent, usd: number) {
  return usd >= MIN_LIQUIDITY_USD;
}

  private markClosed(token: WalletMintEvent, status: "rugged" | "replaced", message: string) {
    token.trackingStatus = status;
    token.trackingMessage = message;
    token.autoBuyStatus = "skipped";
    token.autoBuyMessage = "Takip bırakıldı; alım yapılmayacak.";
    this.nextLiquidityCheck.delete(token.mintAddress);
    this.emit("wallet_mint_updated", { ...token });
  }

  /** Cüzdan yeni token çıkardı: hâlâ izlenen eski tokenlere son bir likidite kontrolü yapar. */
  private async closeOlderTokens(newMint: string, creator: string) {
    const olderTokens = this.tokens.filter(
      (token) => token.mintAddress !== newMint && token.trackingStatus === "tracking" && token.creator === creator,
    );
    for (const token of olderTokens) {
      const result = await this.checkLiquidity(token.mintAddress);
      if (token.trackingStatus !== "tracking") continue;
      if (result.kind === "ok") {
        token.liquidityUsd = result.usd;
        token.peakLiquidityUsd = Math.max(token.peakLiquidityUsd ?? 0, result.usd);
        if (this.isLiquidityHealthy(token, result.usd)) {
          this.emit("wallet_mint_updated", { ...token });
          continue;
        }
        this.markClosed(token, "replaced", `Cüzdan yeni token çıkardı; likidite ${this.formatUsd(result.usd)} (rug kabul edildi).`);
      } else {
        this.markClosed(token, "replaced", "Cüzdan yeni token çıkardı; likidite verisi yok (rug kabul edildi).");
      }
    }
    this.emitState();
  }

  private tickWaitMode() {
    if (!this.waitMode || !this.isWatching) return;
    const now = Date.now();
    let changed = false;
    for (const token of this.tokens) {
      if (token.trackingStatus !== "tracking") continue;
      if (now >= (token.waitUntil ?? 0)) {
        this.matureToken(token, now);
        changed = true;
        continue;
      }
      if (this.checkingLiquidity.has(token.mintAddress) || now < (this.nextLiquidityCheck.get(token.mintAddress) ?? 0)) continue;
      this.nextLiquidityCheck.set(token.mintAddress, now + LIQUIDITY_CHECK_MS);
      void this.runLiquidityCheck(token.mintAddress);
    }
    if (changed) this.emitState();
  }

  private async runLiquidityCheck(mintAddress: string) {
    this.checkingLiquidity.add(mintAddress);
    try {
      let result = await this.checkLiquidity(mintAddress);
      const isHealthy = (check: LiquidityCheck) => check.kind === "ok" && check.usd >= MIN_LIQUIDITY_USD;
      if (!isHealthy(result)) {
        // Veri gelmedi veya likidite düşük göründü: 1 kez daha kontrol et.
        await new Promise((resolve) => setTimeout(resolve, RECHECK_DELAY_MS));
        result = await this.checkLiquidity(mintAddress);
      }
      const token = this.tokens.find((item) => item.mintAddress === mintAddress);
      // Tekrar kontrolde de veri gelmezse (API hatası) rug sayılmaz; yalnızca gelen veri eşiğin altındaysa.
      if (!token || token.trackingStatus !== "tracking" || result.kind !== "ok") return;
      token.liquidityUsd = result.usd;
      token.peakLiquidityUsd = Math.max(token.peakLiquidityUsd ?? 0, result.usd);
      if (!this.isLiquidityHealthy(token, result.usd)) {
        this.markClosed(
          token,
          "rugged",
          `Likidite ${this.formatUsd(result.usd)}, ${this.formatUsd(MIN_LIQUIDITY_USD)} altında (2 kontrol); rug kabul edildi, takip bırakıldı.`,
        );
        this.emitState();
      } else {
        this.emit("wallet_mint_updated", { ...token });
      }
    } finally {
      this.checkingLiquidity.delete(mintAddress);
    }
  }

  private matureToken(token: WalletMintEvent, now: number) {
    this.nextLiquidityCheck.delete(token.mintAddress);
    if (now - (token.waitUntil ?? now) > STALE_AFTER_MATURITY_MS) {
      token.trackingStatus = "stale";
      token.trackingMessage = "Süre doldu ama izleme kapalıydı; alım yapılmadı.";
      token.autoBuyStatus = "skipped";
      token.autoBuyMessage = token.trackingMessage;
      this.emit("wallet_mint_updated", { ...token });
      return;
    }
    token.trackingStatus = "matured";
    token.trackingMessage = `${this.waitMinutes} dk doldu, rug görülmedi.`;
    if (!this.autoBuyRunning) {
      token.autoBuyMessage = "Süre doldu; otomatik alım kapalı.";
      this.emit("wallet_mint_updated", { ...token });
    } else if (!token.solscanVerified) {
      token.autoBuyStatus = "skipped";
      token.autoBuyMessage = `Solscan doğrulaması başarısız: ${token.solscanMessage ?? ""}`;
      this.emit("wallet_mint_updated", { ...token });
    } else {
      token.autoBuyStatus = "waiting";
      token.autoBuyMessage = "Süre doldu; alım deneniyor.";
      this.emit("wallet_mint_matured", { ...token });
    }
  }

  private followWallet(from: string, target: string) {
    if (this.watched.has(target)) return;
    this.watched.set(target, { backfill: true });
    console.log(`Cüzdan takibi: ${from} -> ${target} eşik üstü transfer, yeni cüzdan izleniyor.`);
    this.emitState();
  }

  /** Aynı anda birden çok transfer olabilir: en son eşik üstü transferin alıcısını baz alır. */
  private async confirmLatestTransfer(wallet: string, detectedSignature: string, detectedTarget: string) {
    let target = detectedTarget;
    try {
      if (!this.isWatching) return;
      const signatures = await this.rpc<Array<{ signature: string; err?: unknown }>>("getSignaturesForAddress", [
        wallet,
        { limit: 5, commitment: "confirmed" },
      ]);
      // En yeni önce. Tespit edilen işleme gelinceye kadar daha yeni bir eşik üstü transfer var mı?
      for (const { signature, err } of signatures) {
        if (signature === detectedSignature) break;
        if (err) continue;
        const transaction = await this.rpc<any>("getTransaction", [
          signature,
          { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" },
        ]);
        if (!transaction || transaction.meta?.err) continue;
        const instructions = [
          ...(transaction.transaction?.message?.instructions ?? []),
          ...(transaction.meta?.innerInstructions ?? []).flatMap((item: any) => item.instructions ?? []),
        ];
        const isMint = instructions.some((instruction: any) =>
          (instruction.program === "spl-token" || instruction.program === "spl-token-2022") &&
          (instruction.parsed?.type === "initializeMint" || instruction.parsed?.type === "initializeMint2"),
        );
        if (isMint) continue;
        const targets = await this.findLargeTransfers(wallet, transaction, instructions);
        if (targets.length > 0) {
          target = targets[0];
          break;
        }
      }
    } catch (error) {
      console.warn("Son transfer doğrulaması başarısız, ilk tespit kullanılıyor:", error);
    } finally {
      this.pendingConfirm.delete(wallet);
    }
    if (this.isWatching) this.followWallet(wallet, target);
  }

  private async getMetadata(mintAddress: string): Promise<{ name: string; symbol: string }> {
    try {
      const asset = await this.rpc<any>("getAsset", { id: mintAddress });
      return {
        name: asset?.content?.metadata?.name || "Bilinmeyen Token",
        symbol: asset?.content?.metadata?.symbol || "?",
      };
    } catch (error) {
      console.warn(`Token bilgisi alınamadı (${mintAddress}):`, error);
      return { name: "Bilinmeyen Token", symbol: "?" };
    }
  }
}
