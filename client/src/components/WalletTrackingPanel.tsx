import { useEffect, useState } from "react";
import { ExternalLink, Eye, EyeOff, Play, Square, Trash2, Wallet, X, Zap } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { WalletMintEvent, WalletTrackingState } from "@shared/wallet-tracking";

interface WalletTrackingPanelProps {
  states: WalletTrackingState[];
  traderReady: boolean;
  openMints: Set<string>;
  errors: string[];
  onSaveAddress: (slot: number, address: string, thresholdUsd?: number, waitMinutes?: number) => void;
  onRemoveToken: (slot: number, mintAddress: string) => void;
  onToggleWatching: (slot: number, enabled: boolean) => void;
  onToggleAutoBuy: (slot: number, enabled: boolean) => void;
  onBuy: (slot: number, token: WalletMintEvent) => void;
  onClear: (slot: number) => void;
}

const trackingLabel: Record<NonNullable<WalletMintEvent["trackingStatus"]>, string> = {
  tracking: "Bekleniyor",
  rugged: "Rug (likidite çekildi)",
  replaced: "Yeni token çıktı, kapatıldı",
  matured: "Süre doldu",
  stale: "Süre doldu (izleme kapalıydı)",
};

function formatRemaining(ms: number) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

const buyStatusLabel: Record<WalletMintEvent["autoBuyStatus"], string> = {
  watch_only: "Yalnızca izleniyor",
  waiting: "Filtreler / likidite bekleniyor",
  bought: "Otomatik alındı",
  skipped: "Filtre nedeniyle atlandı",
  failed: "Alım başarısız",
};

export function WalletTrackingPanel({
  states,
  traderReady,
  openMints,
  errors,
  onSaveAddress,
  onRemoveToken,
  onToggleWatching,
  onToggleAutoBuy,
  onBuy,
  onClear,
}: WalletTrackingPanelProps) {
  const [addresses, setAddresses] = useState(["", ""]);
  const savedAddress1 = states[0]?.walletAddress ?? "";
  const savedAddress2 = states[1]?.walletAddress ?? "";
  const savedThreshold1 = states[0]?.transferThresholdUsd ?? 100;
  const savedThreshold2 = states[1]?.transferThresholdUsd ?? 100;
  const [thresholds, setThresholds] = useState(["100", "100"]);
  const savedWait1 = states[0]?.waitMinutes ?? 20;
  const savedWait2 = states[1]?.waitMinutes ?? 20;
  const [waitMinutes, setWaitMinutes] = useState(["20", "20"]);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    setWaitMinutes([String(savedWait1), String(savedWait2)]);
  }, [savedWait1, savedWait2]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    setThresholds([String(savedThreshold1), String(savedThreshold2)]);
  }, [savedThreshold1, savedThreshold2]);

  useEffect(() => {
    setAddresses([savedAddress1, savedAddress2]);
  }, [savedAddress1, savedAddress2]);

  return (
    <div className="grid gap-5 lg:grid-cols-2">
      {states.map((state, slot) => (
        <div key={slot} className="space-y-5">
      <Card className="space-y-5 p-5" data-testid={`panel-wallet-tracking-${slot + 1}`}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Wallet className="h-5 w-5 text-primary" />
              <h2 className="text-lg font-semibold">Cüzdan {slot + 1} Takibi</h2>
              <Badge variant={state.isWatching ? "default" : "secondary"}>
                {state.isWatching ? "İzleniyor" : "Durduruldu"}
              </Badge>
            </div>
            <p className="text-sm text-muted-foreground">
              Kaydedilen cüzdanın oluşturduğu yeni token mintlerini takip edin.
            </p>
          </div>
          <Badge variant={state.autoBuyRunning ? "default" : "outline"}>
            {state.autoBuyRunning ? "Otomatik alım açık" : "Otomatik alım kapalı"}
          </Badge>
        </div>

        <div className="space-y-2">
          <Label htmlFor={`watched-wallet-address-${slot + 1}`}>İzlenecek Solana cüzdan adresi</Label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              id={`watched-wallet-address-${slot + 1}`}
              value={addresses[slot]}
              onChange={(event) => setAddresses((current) => current.map((value, index) => index === slot ? event.target.value : value))}
              placeholder="Cüzdan adresini girin"
              disabled={state.isWatching}
              className="font-mono"
              data-testid={`input-watched-wallet-${slot + 1}`}
            />
            <Button
              variant="outline"
              onClick={() => onSaveAddress(slot, addresses[slot], state.followMode ? Number(thresholds[slot]) : undefined, state.waitMode ? Number(waitMinutes[slot]) : undefined)}
              disabled={state.isWatching || !addresses[slot].trim() || (state.followMode === true && !(Number(thresholds[slot]) > 0)) || (state.waitMode === true && !(Number(waitMinutes[slot]) >= 1))}
              data-testid={`button-wallet-save-${slot + 1}`}
            >
              Cüzdanı Kaydet
            </Button>
          </div>
          {state.waitMode && (
            <div className="space-y-2 pt-2">
              <Label htmlFor={`wallet-wait-minutes-${slot + 1}`}>Bekleme süresi (dakika)</Label>
              <Input
                id={`wallet-wait-minutes-${slot + 1}`}
                type="number"
                min="1"
                max="1440"
                value={waitMinutes[slot]}
                onChange={(event) => setWaitMinutes((current) => current.map((value, index) => index === slot ? event.target.value : value))}
                disabled={state.isWatching}
                className="font-mono sm:w-40"
                data-testid={`input-wallet-wait-minutes-${slot + 1}`}
              />
              <p className="text-xs text-muted-foreground">
                Cüzdan token çıkarınca likidite 40 saniyede bir kontrol edilir. Likidite 1.000 doların altına düşerse (2 kontrolde) veya cüzdan yeni token çıkarıp eskisi rug görünürse takip bırakılır.
                Süre rug olmadan dolarsa, otomatik alım açıksa token alınır. Veri alınamaması tek başına rug sayılmaz.
              </p>
            </div>
          )}
          {state.followMode && (
            <div className="space-y-2 pt-2">
              <Label htmlFor={`wallet-follow-threshold-${slot + 1}`}>Transfer eşiği (USD)</Label>
              <Input
                id={`wallet-follow-threshold-${slot + 1}`}
                type="number"
                min="1"
                value={thresholds[slot]}
                onChange={(event) => setThresholds((current) => current.map((value, index) => index === slot ? event.target.value : value))}
                disabled={state.isWatching}
                className="font-mono sm:w-40"
                data-testid={`input-wallet-follow-threshold-${slot + 1}`}
              />
              <p className="text-xs text-muted-foreground">
                Cüzdan bu tutarın üstünde SOL/USDC/USDT gönderirse alıcı cüzdan da izlenir. Takip edilen cüzdanda son 1 dakikada token çıkmışsa bildirilir, alım açıksa alınır.
              </p>
              {state.watchedWallets && state.watchedWallets.length > 1 && (
                <div className="space-y-1 text-xs text-muted-foreground" data-testid={`list-followed-wallets-${slot + 1}`}>
                  <p>İzlenen zincir ({state.watchedWallets.length} cüzdan)</p>
                  {state.watchedWallets.map((wallet) => (
                    <code key={wallet} className="block break-all rounded bg-muted p-1 font-mono text-foreground">{wallet}</code>
                  ))}
                </div>
              )}
            </div>
          )}
          {errors[slot] && <p className="text-xs text-destructive" data-testid={`text-wallet-error-${slot + 1}`}>{errors[slot]}</p>}
        </div>

        <div className="flex flex-wrap gap-2 border-t border-border/60 pt-4">
          <Button
            onClick={() => onToggleWatching(slot, true)}
            disabled={state.isWatching || !state.walletAddress}
            data-testid={`button-start-wallet-watch-${slot + 1}`}
          >
            <Eye className="mr-2 h-4 w-4" />
            İzle
          </Button>
          <Button
            onClick={() => onToggleWatching(slot, false)}
            disabled={!state.isWatching}
            variant="outline"
            data-testid={`button-stop-wallet-watch-${slot + 1}`}
          >
            <EyeOff className="mr-2 h-4 w-4" />
            İzlemeyi Durdur
          </Button>
          <Button
            onClick={() => onToggleAutoBuy(slot, true)}
            disabled={!state.isWatching || state.autoBuyRunning || !traderReady}
            className="bg-emerald-600 hover:bg-emerald-700"
            data-testid={`button-start-wallet-auto-buy-${slot + 1}`}
            title={!traderReady ? "Trader cüzdanı hazır değil" : undefined}
          >
            <Play className="mr-2 h-4 w-4" />
            Başlat
          </Button>
          <Button
            onClick={() => onToggleAutoBuy(slot, false)}
            disabled={!state.autoBuyRunning}
            variant="destructive"
            data-testid={`button-stop-wallet-auto-buy-${slot + 1}`}
          >
            <Square className="mr-2 h-4 w-4" />
            Durdur
          </Button>
        </div>

        <p className="text-xs text-muted-foreground">
          Başlat yalnızca bu cüzdanın izleme başladıktan sonra oluşturduğu yeni mintlerde otomatik alım dener.
          Whitelist ve aynı sembol filtresinden bağımsızdır; Otomatik Ticaret likidite ve pozisyon sınırı filtreleri uygulanır.
          Solscan doğrulaması olmayan tokenlerde otomatik alım yapılmaz. Durdur yeni alım denemelerini keser.
        </p>
      </Card>

      <div className="flex items-center justify-between">
        <h3 className="font-semibold">İzlenen cüzdandan yeni tokenler</h3>
        <div className="flex items-center gap-2">
          <Badge variant="outline">{state.tokens.length}/{state.waitMode ? 4 : 5}</Badge>
          <Button
            size="sm"
            variant="outline"
            disabled={state.tokens.length === 0}
            onClick={() => onClear(slot)}
            data-testid={`button-clear-wallet-mints-${slot + 1}`}
          >
            <Trash2 className="mr-1.5 h-3.5 w-3.5" />
            Tümünü Sil
          </Button>
        </div>
      </div>

      {state.tokens.length === 0 ? (
        <Card className="p-8 text-center text-sm text-muted-foreground">
          Yeni mint tespit edilmedi. İzleme başladığında bu cüzdanın oluşturduğu tokenler burada görünür.
        </Card>
      ) : (
        <div className="grid gap-3">
          {state.tokens.map((token) => {
            const hasPosition = openMints.has(token.mintAddress);
            return (
              <Card key={token.id} className="space-y-4 p-4" data-testid={`card-wallet-mint-${slot + 1}-${token.mintAddress}`}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h4 className="truncate font-semibold">{token.name}</h4>
                    <p className="text-sm text-muted-foreground">{token.symbol}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge variant={token.autoBuyStatus === "bought" ? "default" : "secondary"}>
                      {buyStatusLabel[token.autoBuyStatus]}
                    </Badge>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-7 w-7"
                      onClick={() => onRemoveToken(slot, token.mintAddress)}
                      title="Listeden sil"
                      data-testid={`button-remove-wallet-mint-${slot + 1}-${token.mintAddress}`}
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
                {token.trackingStatus && (
                  <div className="space-y-1 text-xs">
                    <Badge variant={token.trackingStatus === "tracking" || token.trackingStatus === "matured" ? "default" : "destructive"}>
                      {trackingLabel[token.trackingStatus]}
                      {token.trackingStatus === "tracking" && token.waitUntil ? ` · ${formatRemaining(token.waitUntil - now)}` : ""}
                    </Badge>
                    {token.trackingMessage && <p className="text-muted-foreground">{token.trackingMessage}</p>}
                  </div>
                )}
                <div className="space-y-1 text-xs text-muted-foreground">
                  <p>Mint adresi</p>
                  <code className="block break-all rounded bg-muted p-2 font-mono text-foreground">
                    {token.mintAddress}
                  </code>
                  <p>
                    {new Date(token.detectedAt).toLocaleString("tr-TR")}
                    {token.liquidityUsd !== undefined && ` · Likidite $${token.liquidityUsd.toLocaleString("tr-TR", { maximumFractionDigits: 0 })}`}
                  </p>
                  <p className={token.solscanVerified ? "text-emerald-500" : "text-amber-400"}>
                    {token.solscanMessage}
                  </p>
                  {token.autoBuyMessage && <p className="text-amber-400">{token.autoBuyMessage}</p>}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    disabled={!traderReady || hasPosition}
                    onClick={() => onBuy(slot, token)}
                    data-testid={`button-wallet-mint-buy-${slot + 1}-${token.mintAddress}`}
                  >
                    <Zap className="mr-1.5 h-3.5 w-3.5" />
                    {hasPosition ? "Pozisyon açık" : "Jupiter ile Al"}
                  </Button>
                  {[
                    ["Jupiter", token.jupiterUrl],
                    ["DEX", token.dexscreenerUrl],
                    ["Pump.fun", token.pumpfunUrl],
                  ].map(([label, url]) => (
                    <Button key={label} size="sm" variant="outline" asChild>
                      <a href={url} target="_blank" rel="noopener noreferrer">
                        {label}
                        <ExternalLink className="ml-1 h-3 w-3" />
                      </a>
                    </Button>
                  ))}
                </div>
              </Card>
            );
          })}
        </div>
      )}
        </div>
      ))}
    </div>
  );
}
