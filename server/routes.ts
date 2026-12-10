import type { Express } from "express";
import { createServer, type Server } from "http";
import { WebSocketServer, WebSocket } from "ws";
import { HeliusMonitor } from "./helius-monitor";
import { JupiterTrader } from "./jupiter-trader";
import { TradeStore } from "./trade-store";
import { PositionPricer } from "./position-pricer";
import { AutoTraderConfigStore } from "./auto-trader-config";
import { AutoTraderEngine } from "./auto-trader-engine";
import { saveSecrets, secrets } from "./secrets-loader";
import { WhitelistManager } from "./whitelist-manager";
import fs from "fs";
import path from "path";
import { EventStore } from "./event-store";
import { LiquidityMonitor } from "./liquidity-monitor";
import { PhantomMonitor } from "./phantom-monitor";
import { TokenBalancePoller } from "./token-balance-poller";
import { sendRugPullAlert, sendWalletMintAlert } from "./telegram-service";
import { WalletTrackingMonitor } from "./wallet-tracking-monitor";
import type { WalletMintEvent } from "@shared/wallet-tracking";

const ROOT = process.cwd();

// ─── Utility: Token metadata (Helius getAsset) ────────────────────────────────
// Bot'un HeliusMonitor.fetchTokenMetadata() ile aynı kaynak ve mantık.
async function fetchTokenMetadata(mintAddress: string): Promise<{ name: string; symbol: string } | null> {
  try {
    const heliusUrl = `https://mainnet.helius-rpc.com/?api-key=${secrets.HELIUS_API_KEY}`;
    const res = await fetch(heliusUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getAsset",
        params: { id: mintAddress },
      }),
    });
    const data = await res.json();
    const result = data.result;
    if (!result) return null;
    const name   = result.content?.metadata?.name   || "Bilinmiyor";
    const symbol = result.content?.metadata?.symbol || "?";
    if (name === "Bilinmiyor" && symbol === "?") return null;
    return { name, symbol };
  } catch (err) {
    console.warn(`⚠️ fetchTokenMetadata hatası:`, err);
    return null;
  }
}
// ─────────────────────────────────────────────────────────────────────────────

const ALLOWED_FILES = [
  "data/whitelist.txt",
];

function safeResolvePath(filePath: string): string | null {
  const resolved = path.resolve(ROOT, filePath);
  if (!resolved.startsWith(ROOT)) return null;
  const rel = path.relative(ROOT, resolved).replace(/\\/g, "/");
  if (!ALLOWED_FILES.includes(rel)) return null;
  return resolved;
}


// ---- Console log yakalayıcı ----
// Tüm console çıktılarını hem terminale hem istemcilere iletir.
// _broadcasting flag döngüyü önler.
let _broadcasting = false;
const _origLog   = console.log.bind(console);
const _origWarn  = console.warn.bind(console);
const _origError = console.error.bind(console);

let _broadcast: ((level: "info" | "warn" | "error", msg: string) => void) | null = null;

const capture = (level: "info" | "warn" | "error", orig: (...a: any[]) => void, args: any[]) => {
  orig(...args);
  if (_broadcasting || !_broadcast) return;
  const msg = args
    .map((a) => (typeof a === "string" ? a : a instanceof Error ? a.message : JSON.stringify(a)))
    .join(" ");
  // Çok gürültülü client connect/disconnect satırlarını filtrele
  if (msg.includes("Yeni client") || msg.includes("Client bağlantısı")) return;
  _broadcasting = true;
  _broadcast(level, msg);
  _broadcasting = false;
};

console.log   = (...a) => capture("info",  _origLog,   a);
console.warn  = (...a) => capture("warn",  _origWarn,  a);
console.error = (...a) => capture("error", _origError, a);
// --------------------------------

export async function registerRoutes(app: Express): Promise<Server> {
  const httpServer = createServer(app);

  const whitelistManager = new WhitelistManager();

  const wss = new WebSocketServer({ server: httpServer, path: "/ws" });

  const clients = new Set<WebSocket>();

  // Persistent event store (server-side)
  const eventStore = new EventStore();

  const broadcastToClients = (message: any) => {
    // message expected: { type: string, data: any }
    try {
      const stored = eventStore.append(message.type || "unknown", message.data ?? null);
      const payload = JSON.stringify(stored);
      clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
          client.send(payload);
        }
      });
    } catch (err) {
      _origError("❌ broadcastToClients error:", err);
    }
  };

  // Console yakalayıcıya broadcast fonksiyonunu bağla
  _broadcast = (level, message) => {
    broadcastToClients({
      type: "server_log",
      data: { level, message, timestamp: Date.now() },
    });
  };

  // ---- Cüzdan Takibi API ----
  const WALLET_TRACKING_SLOTS = 4;
  const MAX_WALLET_MINT_CARDS = 16;
  const pendingWalletAutoBuys = new Set<string>();
  let autoBuyWatchedWalletMint: ((token: WalletMintEvent, generation: number, slot: number) => Promise<void>) | undefined;
  const walletTrackingMonitors: WalletTrackingMonitor[] = [];
  const trimWalletMintCards = () => {
    const tokens = walletTrackingMonitors.flatMap((walletMonitor, slot) =>
      walletMonitor.getState().tokens.map((token) => ({ token, walletMonitor, slot })),
    ).sort((left, right) => left.token.expiresAt - right.token.expiresAt);
    while (tokens.length > MAX_WALLET_MINT_CARDS) {
      const oldest = tokens.shift();
      if (oldest) oldest.walletMonitor.removeToken(oldest.token.mintAddress);
    }
  };
  for (let slot = 0; slot < WALLET_TRACKING_SLOTS; slot++) {
    const monitor = new WalletTrackingMonitor((event, data) => {
      if (event === "wallet_tracking_state") {
        broadcastToClients({
          type: event,
          data: walletTrackingMonitors.map((walletMonitor) => walletMonitor.getState()),
        });
      } else if (event === "wallet_mint_matured") {
        // 20 dk bekleme doldu: bu noktada alım akışı başlar.
        const token = data as WalletMintEvent;
        broadcastToClients({ type: "wallet_mint_updated", data: { slot, token } });
        if (monitor.getState().autoBuyRunning && autoBuyWatchedWalletMint) {
          const generation = monitor.getAutoBuyGeneration();
          void autoBuyWatchedWalletMint(token, generation, slot).catch((error) => {
            console.error(`İzlenen cüzdan ${slot + 1} tokeni alım akışı başarısız:`, error);
          });
        }
      } else if (event === "wallet_mint_detected" || event === "wallet_mint_updated") {
        const token = data as WalletMintEvent;
        if (event === "wallet_mint_detected") trimWalletMintCards();
        if (event === "wallet_mint_detected") void sendWalletMintAlert(slot, token);
        broadcastToClients({ type: event, data: { slot, token } });
        if (
          (event === "wallet_mint_detected" && !monitor.getState().waitMode) &&
          monitor.getState().autoBuyRunning && autoBuyWatchedWalletMint
        ) {
          const generation = monitor.getAutoBuyGeneration();
          void autoBuyWatchedWalletMint(token, generation, slot).catch((error) => {
            console.error(`İzlenen cüzdan ${slot + 1} tokeni alım akışı başarısız:`, error);
          });
        }
      }
    }, slot);
    walletTrackingMonitors.push(monitor);
  }
  const getWalletMonitor = (slot: unknown = 0) => {
    const index = Number(slot);
    if (!Number.isInteger(index) || index < 0 || index >= walletTrackingMonitors.length) {
      throw new Error("Cüzdan takip alanı geçersiz.");
    }
    return walletTrackingMonitors[index];
  };
  const walletStates = () => walletTrackingMonitors.map((monitor) => monitor.getState());
  const walletState = (slot: unknown = 0) => {
    const state = getWalletMonitor(slot).getState();
    return { success: true, ...state, running: state.isWatching, wallets: walletStates() };
  };
  const walletErrorState = (slot: unknown = 0) => {
    try {
      return walletState(slot);
    } catch {
      return { success: false, wallets: walletStates() };
    }
  };
  app.get("/api/wallet-tracking", (_req, res) => res.json(walletState()));
  app.post("/api/wallet-tracking/address", (req, res) => {
    try {
      const slot = req.body?.slot ?? 0;
      getWalletMonitor(slot).saveWalletAddress(String(req.body?.walletAddress ?? ""), req.body?.thresholdUsd, req.body?.waitMinutes);
      res.json(walletState(slot));
    } catch (error) {
      res.status(400).json({
        ...walletErrorState(req.body?.slot ?? 0),
        success: false,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
  app.post("/api/wallet-tracking/start", async (req, res) => {
    try {
      const slot = req.body?.slot ?? 0;
      await getWalletMonitor(slot).startWatching();
      res.json(walletState(slot));
    } catch (error) {
      res.status(400).json({
        ...walletErrorState(req.body?.slot ?? 0),
        success: false,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
  app.post("/api/wallet-tracking/stop", (req, res) => {
    const slot = req.body?.slot ?? 0;
    getWalletMonitor(slot).stopWatching();
    res.json(walletState(slot));
  });
  app.post("/api/wallet-tracking/auto-buy/start", (req, res) => {
    try {
      const slot = req.body?.slot ?? 0;
      getWalletMonitor(slot).setAutoBuyRunning(true);
      res.json(walletState(slot));
    } catch (error) {
      res.status(400).json({
        ...walletErrorState(req.body?.slot ?? 0),
        success: false,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
  app.post("/api/wallet-tracking/auto-buy/stop", (req, res) => {
    const slot = req.body?.slot ?? 0;
    getWalletMonitor(slot).setAutoBuyRunning(false);
    res.json(walletState(slot));
  });
  app.post("/api/wallet-tracking/clear", (req, res) => {
    try {
      const slot = req.body?.slot ?? 0;
      getWalletMonitor(slot).clearTokens();
      res.json(walletState(slot));
    } catch (error) {
      res.status(400).json({
        ...walletErrorState(req.body?.slot ?? 0),
        success: false,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // ---- Dosya Editörü API ----
  app.get("/api/files/list", (_req, res) => {
    res.json({ files: ALLOWED_FILES });
  });

  app.get("/api/files/read", (req, res) => {
    const filePath = req.query.path as string;
    if (!filePath) return res.status(400).json({ error: "path gerekli" });
    const resolved = safeResolvePath(filePath);
    if (!resolved) return res.status(403).json({ error: "İzin verilmeyen dosya" });
    try {
      const content = fs.readFileSync(resolved, "utf-8");
      res.json({ content });
    } catch {
      res.status(404).json({ error: "Dosya bulunamadı" });
    }
  });

  app.post("/api/files/write", (req, res) => {
    const { path: filePath, content } = req.body as { path: string; content: string };
    if (!filePath || content === undefined) return res.status(400).json({ error: "path ve content gerekli" });
    const resolved = safeResolvePath(filePath);
    if (!resolved) return res.status(403).json({ error: "İzin verilmeyen dosya" });
    try {
      fs.writeFileSync(resolved, content, "utf-8");
      _origLog(`📝 Dosya güncellendi: ${filePath}`);

      // Whitelist dosyası güncellenirse, whitelist manager'ı yenile
      // Dosya zaten yazıldı — sadece bellekteki listeyi yenile (iki bölümlü format korunur)
      if (filePath === "data/whitelist.txt") {
        whitelistManager.reloadFromFile();
      }

      res.json({ ok: true });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Yeni endpoint: kaçırılan (persisted) eventleri al
  app.get("/api/events", (req, res) => {
    const afterId = Number(req.query.afterId || 0) || 0;
    try {
      const events = eventStore.getAfter(afterId);
      res.json({ events });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Yeni endpoint: son 100 mint detected event'i al
  app.get("/api/recent-mints", (req, res) => {
    try {
      const allEvents = eventStore.getLast(100);
      const mints = allEvents
        .filter((e) => e.type === "mint_detected")
        .reverse(); // en yeni ilk
      res.json({ mints });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Yeni endpoint: tüm aktif (süresi dolmamış) tokenları ve LP loglarını döndür
  app.get("/api/active-tokens", (_req, res) => {
    try {
      const now = Date.now();
      const allEvents = eventStore.getAfter(0);
      // Aynı id için en son kaydı tut (Map üzerine yaz)
      const mintMap = new Map<string, { data: any; timestamp: number }>();
      const lpMap = new Map<string, { data: any; timestamp: number }>();
      for (const ev of allEvents) {
        if (ev.type === "mint_detected" && ev.data?.id) {
          mintMap.set(ev.data.id, { data: ev.data, timestamp: ev.timestamp });
        } else if (ev.type === "lp_detected" && ev.data?.id) {
          lpMap.set(ev.data.id, { data: ev.data, timestamp: ev.timestamp });
        }
      }
      const tokens = Array.from(mintMap.values())
        .filter(({ data: t }) => t.expiresAt && t.expiresAt > now)
        .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
        .map(({ data }) => data);
      const lpLogs = Array.from(lpMap.values())
        .filter(({ data: l }) => l.expiresAt && l.expiresAt > now)
        .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
        .map(({ data }) => data);
      res.json({ tokens, lpLogs });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post("/api/update-secrets", (req, res) => {
    const { HELIUS_API_KEY, SOLSCAN_API_KEY, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, TRADER_PRIVATE_KEY, PHANTOM_WALLET_ADDRESS } = req.body || {};
    try {
      if (HELIUS_API_KEY !== undefined || SOLSCAN_API_KEY !== undefined || TELEGRAM_BOT_TOKEN !== undefined || TELEGRAM_CHAT_ID !== undefined || TRADER_PRIVATE_KEY !== undefined || PHANTOM_WALLET_ADDRESS !== undefined) {
        const updates: Record<string, string> = {};
        if (typeof HELIUS_API_KEY === "string") updates.HELIUS_API_KEY = HELIUS_API_KEY;
        if (typeof SOLSCAN_API_KEY === "string") updates.SOLSCAN_API_KEY = SOLSCAN_API_KEY;
        if (typeof TELEGRAM_BOT_TOKEN === "string") updates.TELEGRAM_BOT_TOKEN = TELEGRAM_BOT_TOKEN;
        if (typeof TELEGRAM_CHAT_ID === "string") updates.TELEGRAM_CHAT_ID = TELEGRAM_CHAT_ID;
        if (typeof TRADER_PRIVATE_KEY === "string") updates.TRADER_PRIVATE_KEY = TRADER_PRIVATE_KEY;
        if (typeof PHANTOM_WALLET_ADDRESS === "string") updates.PHANTOM_WALLET_ADDRESS = PHANTOM_WALLET_ADDRESS;
        if (Object.keys(updates).length > 0) {
          saveSecrets(updates);
          _origLog("🔐 Secrets güncellendu (⚠️ Restart gerekli)");
          res.json({ ok: true, message: "Secrets güncellendi. Değişikliklerin etkili olması için uygulamayı yeniden başlatın." });
        } else {
          res.status(400).json({ error: "Güncellenecek alan bulunamadı" });
        }
      } else {
        res.status(400).json({ error: "En az bir secret alanı gerekli" });
      }
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // ---- Trade store + Jupiter ----
  const tradeStore = new TradeStore();

  // Active liquidity monitors keyed by positionId
  const liquidityMonitors = new Map<string, LiquidityMonitor>();

  const trader = new JupiterTrader(tradeStore, (event, data) => {
    if (event === "position_update") {
      broadcastToClients({ type: "position_update", data });
      
      // Auto-trader'a pozisyon güncellemesini bildir
      if (data.status === "open" && data.buyTxSignature) {
        autoTraderEngine.updateRecordAfterBuy(
          data.mintAddress,
          data.buyTxSignature,
          data.buyPriceSol,
          data.buyTokenAmount
        );

        // Start liquidity monitoring for this position
        if (!liquidityMonitors.has(data.id)) {
          const monitor = new LiquidityMonitor(
            data.id,
            data.mintAddress,
            data.symbol,
            (positionId: string) => {
              // Rug pull detected by liquidity drop — close the position
              const pos = tradeStore.getById(positionId);
              if (pos && (pos.status === "open" || pos.status === "pending_buy" || pos.status === "pending_sell")) {
                const rugLoss = -(pos.buySolAmount ?? 0);
                const closed = {
                  ...pos,
                  status: "closed" as const,
                  sellTimestamp: Date.now(),
                  sellSolAmount: 0,
                  sellPriceSol: 0,
                  pnlSol: rugLoss,
                  pnlPct: -100,
                  error: "Rug Pull",
                };
                tradeStore.upsert(closed);
                autoTraderEngine.markRecordClosed(pos.mintAddress);
                broadcastToClients({ type: "position_update", data: closed });
                void sendRugPullAlert(
                  pos.symbol,
                  pos.mintAddress,
                  Math.abs(pos.buySolAmount ?? 0),
                );
                console.log(`🚨 [LiquidityMonitor] ${pos.symbol} likidite düşüşü nedeniyle rug pull olarak kapatıldı (-%100)`);
              }
              liquidityMonitors.delete(positionId);
            },
          );
          liquidityMonitors.set(data.id, monitor);
        }
      }
      if (data.status === "closed" && data.sellTxSignature) {
        autoTraderEngine.updateRecordAfterSell(
          data.mintAddress,
          data.sellTxSignature,
          data.sellPriceSol,
          data.pnlSol,
          data.pnlPct
        );
      }
      // Manuel satış veya rug pull tespiti — auto-trader record'unu kapat
      if (data.status === "closed") {
        // Bakiye sıfırı / RUG_PULL nedeniyle kapanan pozisyonlar.
        if (data.error === "Rug Pull Detected") {
          void sendRugPullAlert(
            data.symbol,
            data.mintAddress,
            Math.abs(data.buySolAmount ?? 0),
          );
        }
        autoTraderEngine.markRecordClosed(data.mintAddress);
        // Stop liquidity monitoring when position closes
        const lm = liquidityMonitors.get(data.id);
        if (lm) {
          lm.stop();
          liquidityMonitors.delete(data.id);
        }
      }
    } else if (event === "trade_config_update") {
      broadcastToClients({ type: "trade_config_update", data });
    } else if (event === "rug_pull_detected") {
      // Satış 3 denemede başarısız — rug pull olarak işaretle
      const { positionId, mintAddress, symbol, reason } = data as {
        positionId: string;
        mintAddress: string;
        symbol: string;
        reason: string;
      };
      autoTraderEngine.markRecordRugDetected(mintAddress, reason);
      // Stop liquidity monitoring if still running
      const lmFailed = liquidityMonitors.get(positionId);
      if (lmFailed) {
        lmFailed.stop();
        liquidityMonitors.delete(positionId);
      }
      const failedPosition = tradeStore.getById(positionId);
      void sendRugPullAlert(
        symbol,
        mintAddress,
        Math.abs(failedPosition?.buySolAmount ?? 0),
      );
      broadcastToClients({ type: "rug_pull_detected", data: { positionId, mintAddress, symbol, reason } });
      console.error(`🚨 [Routes] ${symbol} — satış 3 denemede başarısız, rug pull olarak işaretlendi`);
    }
  });

  const sendPositionsSnapshot = (ws: WebSocket) => {
    ws.send(
      JSON.stringify({
        type: "positions_snapshot",
        data: {
          positions: tradeStore.getAll(),
          config: tradeStore.getConfig(),
          autoTraderConfig: autoTraderConfigStore.getConfig(),
          autoTraderRunning: autoTraderEngine.getIsRunning(),
          traderPublicKey: trader.getPublicKey(),
          traderReady: trader.isReady(),
          solPriceUsd: monitor.getSolPriceUsd(),
        },
      }),
    );
  };
  // -------------------------------

  // ---- Auto Trader Kurulum ----
  const autoTraderConfigStore = new AutoTraderConfigStore();
  const autoTraderEngine = new AutoTraderEngine(
    autoTraderConfigStore,
    tradeStore,
    (event: string, data: any) => {
      if (event === "auto_trade_record_updated") {
        broadcastToClients({ type: "auto_trade_record_updated", data });
      } else if (event === "auto_buy_ready") {
        // Otomatik alım — LP tespit edildi, token satın al
        const { mintAddress, name, symbol, dex } = data;
        const nm = name || "Bilinmiyor";
        const sym = symbol || "?";
        const autoConfig = autoTraderConfigStore.getConfig();
        const solAmount = autoConfig.solAmountPerTrade;
        console.log(`⏳ [Auto-Trader] ${sym} 750ms bekleniyor... (${mintAddress}) | DEX: ${dex || "jupiter"} | SOL: ${solAmount}`);
        setTimeout(() => {
          console.log(`🤖 [Auto-Trader] Alım başlatılıyor: ${sym} (${mintAddress}) | DEX: ${dex || "jupiter"} | SOL: ${solAmount}`);
          if (dex === "pumpswap") {
            trader.buyPumpSwap({ mintAddress, name: nm, symbol: sym, solAmount, isAuto: true })
              .catch((err) => {
                console.error("Auto-buy (PumpSwap) hatası:", err);
                autoTraderEngine.markRecordFailed(mintAddress, String(err));
              });
          } else {
            trader.buy({ mintAddress, name: nm, symbol: sym, solAmount, isAuto: true })
              .catch((err) => {
                console.error("Auto-buy hatası:", err);
                autoTraderEngine.markRecordFailed(mintAddress, String(err));
              });
          }
        }, 750);

      } else if (event === "auto_sell_ready") {
        // Otomatik satış yapılacak pozisyon
        trader.sell(data.positionId).catch((err) => console.error("Auto-sell hatası:", err));
      } else if (event === "auto_sell_at_updated") {
        // Position'a autoSellAt bilgisini ekle ve yayınla
        const { mintAddress, autoSellAt } = data as { mintAddress: string; autoSellAt: number };
        const pos = tradeStore.getByMint(mintAddress);
        if (pos) {
          const updated = { ...pos, autoSellAt };
          tradeStore.upsert(updated);
          broadcastToClients({ type: "position_update", data: updated });
        }
      }
    },
    trader  // Direkt satış için trader referansı
  );


  // Satış kontrolcüsü her zaman çalışsın (manuel alımlar da otomatik satılsın)
  // enabled flag sadece LP tespitinde otomatik alımı kontrol eder
  autoTraderEngine.start();
  // ----------------------------

  autoBuyWatchedWalletMint = async (token, generation, slot) => {
    const walletMonitor = getWalletMonitor(slot);
    const isCurrentRun = () => walletMonitor.isAutoBuyGenerationActive(generation);
    const setStatus = (status: WalletMintEvent["autoBuyStatus"], message?: string) =>
      walletMonitor.updateAutoBuyStatus(token.mintAddress, status, message);

    if (!isCurrentRun()) return;
    
    if (!trader.isReady()) {
      setStatus("failed", "Trader cüzdanı hazır değil.");
      return;
    }
    if (pendingWalletAutoBuys.has(token.mintAddress)) return;
    pendingWalletAutoBuys.add(token.mintAddress);

    try {
      for (let attempt = 0; attempt < 30; attempt++) {
        if (!isCurrentRun()) return;
        if (tradeStore.getByMint(token.mintAddress)) {
          setStatus("skipped", "Bu mint için zaten açık veya bekleyen bir pozisyon var.");
          return;
        }

        const config = autoTraderConfigStore.getConfig();
        const openCount = tradeStore.getAll().filter(
          (position) => ["open", "pending_buy", "pending_sell"].includes(position.status),
        ).length;
        if (openCount + pendingWalletAutoBuys.size - 1 >= config.maxTokensHeld) {
          setStatus("skipped", `Açık pozisyon sınırı (${config.maxTokensHeld}) dolu.`);
          return;
        }

        let liquidityUsd = token.liquidityUsd;
        try {
          liquidityUsd = await walletMonitor.refreshLiquidity(token.mintAddress) ?? liquidityUsd;
        } catch (error) {
          console.warn(`Cüzdan tokeni likiditesi kontrol edilemedi (${token.symbol}):`, error);
        }
        if (!isCurrentRun()) return;

        if (config.minLiquidityUsd > 0 && liquidityUsd === undefined) {
          setStatus("waiting", "DEX likiditesi henüz bulunamadı; yeniden kontrol ediliyor.");
          await new Promise((resolve) => setTimeout(resolve, 3_000));
          continue;
        }
        if (config.minLiquidityUsd > 0 && liquidityUsd! < config.minLiquidityUsd) {
          setStatus(
            "skipped",
            `Likidite ($${liquidityUsd!.toFixed(0)}) minimum $${config.minLiquidityUsd.toFixed(0)} eşiğinin altında.`,
          );
          return;
        }

        const position = await trader.buy({
          mintAddress: token.mintAddress,
          name: token.name,
          symbol: token.symbol,
          solAmount: config.solAmountPerTrade,
          isAuto: true,
        });
        if (position?.status !== "open") {
          setStatus("failed", position?.error || "Jupiter alımı tamamlanamadı.");
          return;
        }

        autoTraderEngine.createRecordForManualBuy(
          token.mintAddress,
          token.name,
          token.symbol,
          config.holdDurationMs,
          position.buyTimestamp,
        );
        setStatus("bought", `${config.solAmountPerTrade} SOL ile Jupiter üzerinden alındı.`);
        return;
      }

      if (isCurrentRun()) setStatus("skipped", "Belirlenen sürede uygun likidite oluşmadı.");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`İzlenen cüzdan tokeni alımı başarısız (${token.symbol}):`, reason);
      setStatus("failed", reason);
    } finally {
      pendingWalletAutoBuys.delete(token.mintAddress);
    }
  };

  const monitor = new HeliusMonitor((event: string, data: any) => {
    if (event === "mint_detected") {
      broadcastToClients({ type: "mint_detected", data });
    } else if (event === "lp_detected") {
      broadcastToClients({ type: "lp_detected", data });

      // Otomatik trader enabled ise direkt alım yap (hızlı)
      const autoConfig = autoTraderConfigStore.getConfig();
      if (autoConfig.enabled) {
        const { mintAddress, name, symbol, dex, tvlUsd } = data;
        const nm = name || "Bilinmiyor";
        const sym = symbol || "?";
        const solAmount = autoConfig.solAmountPerTrade;

        // Whitelist kontrol et
        if (!whitelistManager.isWhitelisted(sym)) {
          console.log(`⏭️ [Fast-Buy] ${sym} whitelist'te yok, atlanıyor`);
          return;
        }

        // Whitelist'teki token'ler likidite eşiğini geçmese bile alınsın
        const MIN_TVL_FOR_WHITELIST = 0; // Whitelist'teki token'ler için likidite eşiği yok
        if ((tvlUsd ?? 0) < MIN_TVL_FOR_WHITELIST) {
          console.log(`⏭️ [Fast-Buy] ${sym} likidite eşiğini geçmedi (TVL=${tvlUsd?.toFixed(0) ?? "?"}), atlanıyor`);
          return;
        }

        // Whitelist Bölüm 2: token için özel tutma süresi var mı?
        const customHoldDurationMs = whitelistManager.getCustomHoldDurationMs(sym);
        if (customHoldDurationMs !== undefined) {
          console.log(`⏱️ [Fast-Buy] ${sym} özel tutma süresi: ${(customHoldDurationMs / 1000).toFixed(0)}s (whitelist Bölüm 2)`);
        }

        // Auto-trader'a bildir (record tutması için) — özel süreyi data'ya ekle
        autoTraderEngine.onLPDetected({ ...data, customHoldDurationMs }).catch((err) => console.error("Auto-trader LP hatası:", err));

        // Yeni token ise 300ms bekle ve sonra direkt alım yap
        console.log(`⏳ [Fast-Buy] ${sym} 300ms bekleniyor... (${mintAddress})`);

        setTimeout(() => {
          console.log(`⚡ [Fast-Buy] Direkt alım başlatılıyor: ${sym} | TVL=${tvlUsd?.toFixed(0) ?? "?"} | SOL: ${solAmount}${customHoldDurationMs !== undefined ? ` | Özel süre: ${(customHoldDurationMs / 1000).toFixed(0)}s` : ""}`);

          const buyOpts = { mintAddress, name: nm, symbol: sym, solAmount, customHoldDurationMs, isAuto: true };
          if (dex === "pumpswap") {
            trader.buyPumpSwap(buyOpts)
              .then((pos: any) => {
                if (pos && customHoldDurationMs !== undefined) {
                  const updated = { ...pos, customHoldDurationMs };
                  tradeStore.upsert(updated);
                  broadcastToClients({ type: "position_update", data: updated });
                }
              })
              .catch((err: any) => {
                console.error("Fast-buy (PumpSwap) hatası:", err);
              });
          } else {
            trader.buy(buyOpts)
              .then((pos: any) => {
                if (pos && customHoldDurationMs !== undefined) {
                  const updated = { ...pos, customHoldDurationMs };
                  tradeStore.upsert(updated);
                  broadcastToClients({ type: "position_update", data: updated });
                }
              })
              .catch((err: any) => {
                console.error("Fast-buy hatası:", err);
              });
          }
        }, 300);
      }
    } else if (event === "connection_status") {
      broadcastToClients({ type: "connection_status", data });
    } else if (event === "monitoring_state") {
      broadcastToClients({ type: "monitoring_state", data });
    } else if (event === "sol_price_updated") {
      broadcastToClients({ type: "sol_price_updated", data });
    } else if (event === "error") {
      broadcastToClients({ type: "error", data });
    } else if (event === "token_skipped") {
      broadcastToClients({ type: "token_skipped", data });
    }

  });

  monitor.start();

  // ---- Phantom Cüzdan Monitor ----
  // Phantom cüzdanındaki tokenları her 5 saniyede bir polling yaparak takip eder.
  // Yeni token tespit edilince mint_detected event'i olarak broadcast edilir.
  // Otomatik satış yapılmaz — tamamen manuel kontrol.
  const phantomWalletAddress = secrets.PHANTOM_WALLET_ADDRESS;
  const phantomMonitor = new PhantomMonitor(phantomWalletAddress, broadcastToClients);
  phantomMonitor.start();
  // --------------------------------

  // Canlı fiyat güncelleme (açık pozisyonlar için)
  const pricer = new PositionPricer(
    tradeStore,
    () => monitor.getSolPriceUsd(),
    (event: string, data: any) => {
      if (event === "position_update") broadcastToClients({ type: "position_update", data });
    },
    (positionId: string) => {
      trader.sell(positionId).catch((err) => console.error("auto-sell hatası:", err));
    },
    (positionId: string) => {
      trader.sellHalf(positionId, 35).catch((err) => console.error("half-sell hatası:", err));
    },
    autoTraderConfigStore,
  );
  pricer.start();

  // ---- Token Bakiye Poller ----
  // Açık pozisyonların token bakiyesini 30sn aralıkla Helius'tan çeker.
  // Başka bir bot veya manuel işlem sonucu bakiye değişirse P&L doğru kalır.
  const tokenBalancePoller = new TokenBalancePoller(
    tradeStore,
    (event, data) => {
      if (event === "position_update") broadcastToClients({ type: "position_update", data });
    },
    secrets.HELIUS_API_KEY,
  );
  tokenBalancePoller.start();
  // ----------------------------

  wss.on("connection", (ws: WebSocket) => {
    _origLog("👤 Yeni client bağlandı");
    clients.add(ws);

    ws.send(
      JSON.stringify({
        type: "monitoring_state",
        data: { isMonitoring: monitor.getState() },
      })
    );
    ws.send(JSON.stringify({
      type: "wallet_tracking_state",
      data: walletStates(),
    }));
    sendPositionsSnapshot(ws);

    // Auto-trader config'i gönder
    ws.send(
      JSON.stringify({
        type: "auto_trader_config_snapshot",
        data: {
          config: autoTraderConfigStore.getConfig(),
          records: autoTraderEngine.getRecords(),
        },
      })
    );



    ws.on("message", async (data: Buffer) => {
      try {
        const message = JSON.parse(data.toString());
        if (message.type === "request_wallet_tracking_state") {
          ws.send(JSON.stringify({
            type: "wallet_tracking_state",
            data: walletStates(),
          }));
        } else if (message.type === "wallet_tracking_save") {
          const slot = message.data?.slot ?? 0;
          try {
            getWalletMonitor(slot).saveWalletAddress(message.data?.walletAddress ?? "", message.data?.thresholdUsd, message.data?.waitMinutes);
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            ws.send(JSON.stringify({ type: "wallet_tracking_error", data: { slot: Number(slot), message: reason } }));
          }
        } else if (message.type === "wallet_tracking_toggle") {
          const slot = message.data?.slot ?? 0;
          try {
            const walletMonitor = getWalletMonitor(slot);
            if (message.data?.enabled === true) await walletMonitor.startWatching();
            else walletMonitor.stopWatching();
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            ws.send(JSON.stringify({ type: "wallet_tracking_error", data: { slot: Number(slot), message: reason } }));
          }
        } else if (message.type === "wallet_auto_buy_toggle") {
          const slot = message.data?.slot ?? 0;
          try {
            if (typeof message.data?.enabled !== "boolean") {
              throw new Error("Otomatik alım durumu geçersiz.");
            }
            getWalletMonitor(slot).setAutoBuyRunning(message.data.enabled);
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            ws.send(JSON.stringify({ type: "wallet_tracking_error", data: { slot: Number(slot), message: reason } }));
          }
        } else if (message.type === "wallet_token_remove") {
          const slot = message.data?.slot ?? 0;
          try {
            getWalletMonitor(slot).removeToken(String(message.data?.mintAddress ?? ""));
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            ws.send(JSON.stringify({ type: "wallet_tracking_error", data: { slot: Number(slot), message: reason } }));
          }
        } else if (message.type === "wallet_tracking_clear") {
          const slot = message.data?.slot ?? 0;
          try {
            getWalletMonitor(slot).clearTokens();
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            ws.send(JSON.stringify({ type: "wallet_tracking_error", data: { slot: Number(slot), message: reason } }));
          }
        } else if (message.type === "get_balance") {
          const publicKey = message.data.publicKey;
          try {
            const balance = await monitor.getWalletBalance(publicKey);
            ws.send(JSON.stringify({ type: "balance_update", data: { balance, publicKey } }));
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            console.error("get_balance hatası:", reason);
            // İstemcinin yükleme durumunu temizleyebilmesi için balance:null dönüyoruz
            ws.send(JSON.stringify({ type: "balance_update", data: { balance: null, publicKey, error: reason } }));
            ws.send(JSON.stringify({
              type: "error",
              data: { message: `Bakiye çekilemedi: ${reason}` },
            }));
          }
        } else if (message.type === "buy_token") {
          const { mintAddress, name, symbol, dex, solAmount: msgSolAmount } = message.data || {};
          if (mintAddress) {
            const config = tradeStore.getConfig();
            const solAmount = (typeof msgSolAmount === "number" && msgSolAmount > 0)
              ? msgSolAmount
              : config.solAmount;

            // Eğer name/symbol yoksa Helius'tan çek
            let nm = name || "Bilinmiyor";
            let sym = symbol || "?";

            if (!name || !symbol) {
              try {
                console.log(`🔍 [Buy] Mint info çekiliyor: ${mintAddress}`);
                const metadata = await fetchTokenMetadata(mintAddress);
                if (metadata) {
                  nm = metadata.name;
                  sym = metadata.symbol;
                  console.log(`✅ [Buy] Mint info çekildi: ${sym} (${nm})`);
                }
              } catch (err) {
                console.warn(`⚠️ [Buy] Mint info çekilemedi, default değerler kullanılıyor:`, err);
              }
            }

            const manualBuyHandler = () => {
              // Manuel alım — otomatik trader ayarlarından bağımsız
              // Sadece customHoldDurationMs varsa auto-trader record'u oluştur
              const pos = tradeStore.getByMint(mintAddress);
              if (pos?.customHoldDurationMs) {
                // Özel tutma süresi varsa auto-trader record'u oluştur
                autoTraderEngine.createRecordForManualBuy(
                  mintAddress,
                  nm,
                  sym,
                  pos.customHoldDurationMs,
                  pos.buyTimestamp  // ✅ Gerçek alım zamanını kullan — sayaç doğru başlasın
                );
                console.log(
                  `📝 [Manual-Buy] ${sym} özel tutma süresi ile auto-trader record'u oluşturuldu`
                );
              } else {
                // Özel tutma süresi yoksa — manuel satış için bekleme (otomatik trader ayarlarından bağımsız)
                console.log(
                  `📝 [Manual-Buy] ${sym} manuel alım — otomatik trader ayarlarından bağımsız`
                );
              }
            };

            // Alım kesin tetiklensin — retry logic ile (3 deneme)
            const executeBuyWithRetry = async (retryCount = 0) => {
              try {
                if (dex === "pumpswap") {
                  await trader.buyPumpSwap({ mintAddress, name: nm, symbol: sym, solAmount });
                } else {
                  await trader.buy({ mintAddress, name: nm, symbol: sym, solAmount });
                }
                console.log(`✅ [Buy] Alım başarılı: ${sym} | ${solAmount} SOL`);
                manualBuyHandler();
              } catch (err) {
                if (retryCount < 2) {
                  console.warn(`⚠️ [Buy] Alım başarısız, tekrar deneniyor (${retryCount + 1}/3): ${err}`);
                  setTimeout(() => executeBuyWithRetry(retryCount + 1), 2000);
                } else {
                  console.error(`❌ [Buy] Alım 3 denemede başarısız: ${err}`);
                }
              }
            };

            executeBuyWithRetry();
          }
        } else if (message.type === "additional_buy") {
          // Mevcut pozisyona ek alım — yeni position oluşturmaz
          // trader.additionalBuy() swap'ı çalıştırır, buySolAmount ve buyTokenAmount güncellenir
          const { positionId, mintAddress, symbol, dex, solAmount: addSolAmount } = message.data || {};
          if (positionId && mintAddress && typeof addSolAmount === "number" && addSolAmount > 0) {
            const pos = tradeStore.getById(positionId);
            if (!pos || pos.status !== "open") {
              console.warn(`⚠️ [AdditionalBuy] Pozisyon bulunamadı veya açık değil: ${positionId}`);
            } else {
              console.log(`🔄 [AdditionalBuy] ${symbol} ek alım başlatılıyor: +${addSolAmount} SOL (mevcut: ${pos.buySolAmount} SOL)`);

              trader.additionalBuy({
                positionId,
                mintAddress,
                symbol: pos.symbol,
                dex: (dex === "pumpswap" ? "pumpswap" : "jupiter") as "jupiter" | "pumpswap",
                solAmount: addSolAmount,
              }).then((result) => {
                if (result) {
                  // Güncel pozisyonu tekrar oku (arada değişmiş olabilir)
                  const currentPos = tradeStore.getById(positionId);
                  if (currentPos && currentPos.status === "open") {
                    // tokensReceived = cüzdandaki toplam bakiye (eski + yeni)
                    // buySolAmount = toplam harcanan SOL
                    const updatedPos = {
                      ...currentPos,
                      buySolAmount: currentPos.buySolAmount + addSolAmount,
                      buyTokenAmount: result.tokensReceived, // Toplam cüzdan bakiyesi
                    };
                    tradeStore.upsert(updatedPos);
                    broadcastToClients({ type: "position_update", data: updatedPos });
                    console.log(`✅ [AdditionalBuy] ${symbol} ek alım tamam: toplam ${updatedPos.buySolAmount.toFixed(4)} SOL | ${updatedPos.buyTokenAmount?.toFixed(0)} token`);
                  }
                } else {
                  console.error(`❌ [AdditionalBuy] ${symbol} ek alım başarısız`);
                }
              }).catch((err) => {
                console.error(`❌ [AdditionalBuy] ${symbol} ek alım hatası:`, err);
              });
            }
          }
        } else if (message.type === "sell_token") {
          const { positionId, percentage } = message.data || {};
          if (positionId) {
            const pct = typeof percentage === "number" && percentage > 0 && percentage <= 100 ? percentage : 100;
            console.log(`📊 Manual satış: ${pct}% - positionId: ${positionId}`);
            trader.sell(positionId, pct).then((result) => {
              if (result && result.status === "closed") {
                // Satış başarılı → auto-trader record'unu kapat
                const pos = tradeStore.getById(positionId);
                if (pos) {
                  autoTraderEngine.markRecordClosed(pos.mintAddress);
                }
              }
            }).catch((err) => console.error("sell_token hatası:", err));
          }
        } else if (message.type === "trade_config_update") {
          const { solAmount, slippageBps, priorityFeeManualMicroLamports, priorityFeeAutoMicroLamports, takeProfitPct } = message.data || {};
          const partial: Record<string, number> = {};
          if (typeof solAmount === "number" && solAmount > 0) partial.solAmount = solAmount;
          if (typeof slippageBps === "number" && slippageBps >= 50) partial.slippageBps = slippageBps;
          if (typeof priorityFeeManualMicroLamports === "number" && priorityFeeManualMicroLamports >= 0) partial.priorityFeeManualMicroLamports = priorityFeeManualMicroLamports;
          if (typeof priorityFeeAutoMicroLamports === "number" && priorityFeeAutoMicroLamports >= 0) partial.priorityFeeAutoMicroLamports = priorityFeeAutoMicroLamports;
          if (typeof takeProfitPct === "number" && takeProfitPct >= 0) partial.takeProfitPct = takeProfitPct;
          if (Object.keys(partial).length) {
            const updatedConfig = tradeStore.updateConfig(partial as any);
            broadcastToClients({
              type: "trade_config_update",
              data: { config: updatedConfig },
            });
          }

        } else if (message.type === "auto_trader_config_update") {
          // Otomatik trader konfigürasyonu güncelle
          const { solAmountPerTrade, maxTokensHeld, holdDurationMs, profitTargetPct, stopLossPct, slippageBps, priorityFeeMicroLamports, minLiquidityUsd, enabled, halfSellTarget1, halfSellTarget2, halfSellTarget3 } = message.data || {};
          const partial: Record<string, any> = {};
          if (typeof solAmountPerTrade === "number" && solAmountPerTrade > 0) partial.solAmountPerTrade = solAmountPerTrade;
          if (typeof maxTokensHeld === "number" && maxTokensHeld > 0) partial.maxTokensHeld = maxTokensHeld;
          if (typeof holdDurationMs === "number" && holdDurationMs > 0) partial.holdDurationMs = holdDurationMs;
          if (typeof profitTargetPct === "number" && profitTargetPct >= 0) partial.profitTargetPct = profitTargetPct;
          if (typeof stopLossPct === "number" && stopLossPct >= 0) partial.stopLossPct = stopLossPct;
          if (typeof slippageBps === "number" && slippageBps >= 50) partial.slippageBps = slippageBps;
          if (typeof priorityFeeMicroLamports === "number" && priorityFeeMicroLamports >= 0) partial.priorityFeeMicroLamports = priorityFeeMicroLamports;
          if (typeof minLiquidityUsd === "number" && minLiquidityUsd >= 0) partial.minLiquidityUsd = minLiquidityUsd;
          if (typeof halfSellTarget1 === "number" && halfSellTarget1 >= 0) partial.halfSellTarget1 = halfSellTarget1;
          if (typeof halfSellTarget2 === "number" && halfSellTarget2 >= 0) partial.halfSellTarget2 = halfSellTarget2;
          if (typeof halfSellTarget3 === "number" && halfSellTarget3 >= 0) partial.halfSellTarget3 = halfSellTarget3;
          if (typeof enabled === "boolean") {
            // Satış kontrolcüsü her zaman çalışır; enabled sadece otomatik alımı etkiler
            if (!autoTraderEngine.getIsRunning()) {
              autoTraderEngine.start();
            }
            partial.enabled = enabled;
          }
          
          const updatedConfig = autoTraderConfigStore.updateConfig(partial);
          broadcastToClients({
            type: "auto_trader_config_updated",
            data: { config: updatedConfig },
          });
        } else if (message.type === "toggle_auto_trader") {
          // Otomatik trader'i aç/kapat (sadece otomatik alım; satış kontrolcüsü her zaman çalışır)
          const { enabled } = message.data || {};
          if (typeof enabled === "boolean") {
            autoTraderConfigStore.updateConfig({ enabled });
            // Satış kontrolcüsü her zaman çalışır; enabled sadece otomatik alımı etkiler
            if (!autoTraderEngine.getIsRunning()) {
              autoTraderEngine.start();
            }
            broadcastToClients({
              type: "auto_trader_config_updated",
              data: { config: autoTraderConfigStore.getConfig() },
            });
            broadcastToClients({
              type: "auto_trader_state",
              data: { running: autoTraderEngine.getIsRunning() },
            });
          }
        } else if (message.type === "mark_rug_pull") {
          // Rug Pull: pozisyonu "closed" olarak işaretle, pnlPct=-100, silme
          const { positionId } = message.data || {};
          if (positionId) {
            const pos = tradeStore.getById(positionId);
            if (pos && (pos.status === "open" || pos.status === "pending_buy" || pos.status === "pending_sell")) {
              const rugLoss = -(pos.buySolAmount ?? 0);
              const closed = {
                ...pos,
                status: "closed" as const,
                sellTimestamp: Date.now(),
                sellSolAmount: 0,
                sellPriceSol: 0,
                pnlSol: rugLoss,
                pnlPct: -100,
                error: "Rug Pull",
              };
              tradeStore.upsert(closed);
              autoTraderEngine.markRecordClosed(pos.mintAddress);
              // Stop liquidity monitor if running
              const lmRug = liquidityMonitors.get(positionId);
              if (lmRug) { lmRug.stop(); liquidityMonitors.delete(positionId); }
              broadcastToClients({ type: "position_update", data: closed });
              console.log(`🚨 [Rug Pull] ${pos.symbol} manuel rug pull olarak kapatıldı (-%100)`);
            }
          }
        } else if (message.type === "delete_position") {
          const { positionId } = message.data || {};
          if (positionId) {
            const pos = tradeStore.getById(positionId);
            if (pos && (pos.status === "pending_buy" || pos.status === "pending_sell")) {
              trader.cancel(positionId);
            }
            tradeStore.delete(positionId);
            broadcastToClients({
              type: "positions_snapshot",
              data: {
                positions: tradeStore.getAll(),
                config: tradeStore.getConfig(),
                autoTraderConfig: autoTraderConfigStore.getConfig(),
                autoTraderRunning: autoTraderEngine.getIsRunning(),
                traderPublicKey: trader.getPublicKey(),
                traderReady: trader.isReady(),
                solPriceUsd: monitor.getSolPriceUsd(),
              },
            });
          }
        } else if (message.type === "update_position_hold_duration") {
          // Token başına özel tutma süresi güncelle
          const { positionId, holdDurationMs } = message.data || {};
          if (positionId && typeof holdDurationMs === "number" && holdDurationMs > 0) {
            const pos = tradeStore.getById(positionId);
            if (pos && (pos.status === "open" || pos.status === "pending_buy")) {
              const updated = { ...pos, customHoldDurationMs: holdDurationMs };
              tradeStore.upsert(updated);
              broadcastToClients({ type: "position_update", data: updated });
              // Auto-trader engine'de mevcut kaydı güncelle (autoSellAt yeniden hesapla)
              autoTraderEngine.updatePositionHoldDuration(pos.mintAddress, holdDurationMs);
              // Eğer bu pozisyon için henüz auto-trader kaydı yoksa (manuel alım), yeni kayıt oluştur
              // Böylece satış kontrolcüsü süre dolduğunda satışı tetikler
              if (autoTraderEngine.getShouldSellAt(pos.mintAddress) === undefined) {
                autoTraderEngine.createRecordForManualBuy(
                  pos.mintAddress,
                  pos.name ?? pos.symbol ?? "Bilinmiyor",
                  pos.symbol ?? "?",
                  holdDurationMs,
                  pos.buyTimestamp  // ✅ Gerçek alım zamanını kullan — updatePositionHoldDuration da doğru hesaplasın
                );
                console.log(`📝 [Routes] ${pos.symbol} için auto-trader satış kaydı oluşturuldu: ${(holdDurationMs / 1000).toFixed(0)}s`);
              } else {
                console.log(`⏱️ [Routes] ${pos.symbol} özel tutma süresi: ${(holdDurationMs / 1000).toFixed(0)}s`);
              }
            }
          }
        } else if (message.type === "request_positions") {
          sendPositionsSnapshot(ws);
        } else if (message.type === "request_auto_trader_status") {
          ws.send(
            JSON.stringify({
              type: "auto_trader_config_snapshot",
              data: {
                config: autoTraderConfigStore.getConfig(),
                records: autoTraderEngine.getRecords(),
              },
            })
          );
        } else if (message.type === "request_recent_mints") {
          const allEvents = eventStore.getLast(100);
          const mints = allEvents
            .filter((e) => e.type === "mint_detected")
            .reverse() // en yeni ilk
            .map((e) => e.data);
          ws.send(
            JSON.stringify({
              type: "recent_mints_snapshot",
              data: { mints },
            })
          );
        } else if (message.type === "request_active_tokens") {
          // Arayüz açıldığında sunucudaki tüm aktif (süresi dolmamış) tokenları gönder
          const now = Date.now();
          const allEvents = eventStore.getAfter(0);
          const mintMap = new Map<string, { data: any; timestamp: number }>();
          const lpMap = new Map<string, { data: any; timestamp: number }>();
          for (const ev of allEvents) {
            if (ev.type === "mint_detected" && ev.data?.id) {
              mintMap.set(ev.data.id, { data: ev.data, timestamp: ev.timestamp });
            } else if (ev.type === "lp_detected" && ev.data?.id) {
              lpMap.set(ev.data.id, { data: ev.data, timestamp: ev.timestamp });
            }
          }
          const activeTokens = Array.from(mintMap.values())
            .filter(({ data: t }) => t.expiresAt && t.expiresAt > now)
            .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
            .map(({ data }) => data);
          const activeLpLogs = Array.from(lpMap.values())
            .filter(({ data: l }) => l.expiresAt && l.expiresAt > now)
            .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
            .map(({ data }) => data);
          ws.send(
            JSON.stringify({
              type: "active_tokens_snapshot",
              data: { tokens: activeTokens, lpLogs: activeLpLogs },
            })
          );
        }
      } catch {
        // ignore
      }
    });

    ws.on("close", () => {
      _origLog("👋 Client bağlantısı kesildi");
      clients.delete(ws);
    });

    ws.on("error", () => {
      clients.delete(ws);
    });
  });

  wss.on("error", (error) => {
    _origError("❌ WebSocket Server hatası:", error);
  });

  // ---- Yarı Satış API ----
  app.post("/api/sell-half", async (req, res) => {
    const { positionId } = req.body || {};
    if (!positionId || typeof positionId !== "string") {
      return res.status(400).json({ error: "positionId gerekli" });
    }
    const pos = tradeStore.getById(positionId);
    if (!pos) {
      return res.status(404).json({ error: "Pozisyon bulunamadı" });
    }
    try {
      const result = await trader.sellHalf(positionId);
      if (!result) {
        return res.status(500).json({ error: "Yarı satış başlatılamadı" });
      }
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });
  // ------------------------

  // ---- Tüm Pozisyonları Sil API ----
  app.post("/api/clear-all-positions", (req, res) => {
    try {
      const allPositions = tradeStore.getAll();
      const count = allPositions.length;

      // Tüm pozisyonları sil
      for (const pos of allPositions) {
        tradeStore.delete(pos.id);
        autoTraderEngine.markRecordClosed(pos.mintAddress);
        const lm = liquidityMonitors.get(pos.id);
        if (lm) {
          lm.stop();
          liquidityMonitors.delete(pos.id);
        }
      }

      // Event store'u sıfırla (log geçmişi)
      eventStore.clear();

      // Arayüzü güncelle — positions_snapshot gönder (boş liste)
      broadcastToClients({
        type: "positions_snapshot",
        data: {
          positions: [],
          config: tradeStore.getConfig(),
          autoTraderConfig: autoTraderConfigStore.getConfig(),
          autoTraderRunning: autoTraderEngine.getIsRunning(),
          traderPublicKey: trader.getPublicKey(),
          traderReady: trader.isReady(),
          solPriceUsd: monitor.getSolPriceUsd(),
        },
      });

      console.log(`🗑️ [API] Tüm veriler sıfırlandı (${count} pozisyon, log geçmişi)`);
      res.json({ ok: true, message: `Tüm veriler sıfırlandı (${count} pozisyon silindi)` });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });
  // -----------------------------------

  process.on("SIGTERM", () => { monitor.stop(); walletTrackingMonitors.forEach((walletMonitor) => walletMonitor.stop()); phantomMonitor.stop(); autoTraderEngine.stop(); tokenBalancePoller.stop(); wss.close(); });
  process.on("SIGINT",  () => { monitor.stop(); walletTrackingMonitors.forEach((walletMonitor) => walletMonitor.stop()); phantomMonitor.stop(); autoTraderEngine.stop(); tokenBalancePoller.stop(); wss.close(); });

  return httpServer;
}
