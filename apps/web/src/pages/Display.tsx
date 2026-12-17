import { KeyRoundIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useParams } from "react-router";
import { ExpiresIn, PinCountdown } from "@/components/pin-countdown";
import { QrCode } from "@/components/qr-code";

interface DisplayQr {
  channel: { name: string; code: string };
  url: string;
  link: string;
  /** the link without the PIN */
  base?: string;
  /** pairing code (null with access off); rolls every minute */
  code: string | null;
  /** seconds until the next code */
  changesIn?: number | null;
}

/**
 * Full-screen QR and pairing code for an entrance tablet: /display/<code>#<display key>. The code rolls every minute
 * and works only until then: the page shows when it expires (ring + "Expires in N s") and fetches the new one as soon
 * as it changes (and every 15 s as a safety net).
 */
export function DisplayPage() {
  const { code: slug = "" } = useParams();
  const [qr, setQr] = useState<DisplayQr | null>(null);
  const [deadline, setDeadline] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const key = location.hash.slice(1);
    let timer: number | undefined;
    let stopped = false;
    const load = async () => {
      try {
        const res = await fetch(`/api/display/${encodeURIComponent(slug)}/qr?k=${encodeURIComponent(key)}`, { cache: "no-store" });
        if (!res.ok) throw new Error(String(res.status));
        const q = (await res.json()) as DisplayQr;
        if (stopped) return;
        setQr(q);
        setFailed(false);
        const next = q.changesIn != null ? q.changesIn * 1000 : null;
        setDeadline(next != null ? Date.now() + next : null);
        // Right after the code changes (a little late so the server is past the minute too), else every 15 s.
        timer = window.setTimeout(load, next != null ? Math.min(next + 400, 15_000) : 15_000);
      } catch {
        if (stopped) return;
        setFailed(true);
        timer = window.setTimeout(load, 5_000);
      }
    };
    void load();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [slug]);

  if (failed && !qr) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-3 bg-background p-6 text-center">
        <KeyRoundIcon className="size-8 text-muted-foreground" />
        <h1 className="text-lg font-semibold">Display link not valid</h1>
        <p className="max-w-sm text-sm text-muted-foreground">Open the display link from the machine page in the admin again.</p>
      </div>
    );
  }

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-white p-6 text-center text-black landscape:flex-row landscape:gap-12">
      <div className="w-[min(80vw,70vh)] landscape:w-[min(45vw,80vh)]">
        {qr && <QrCode value={qr.url} label={`QR code for ${qr.channel.name}`} />}
      </div>
      <div className="flex max-w-md flex-col gap-2 landscape:text-left">
        <p className="text-sm font-medium tracking-wide text-neutral-500 uppercase">Watch on your phone</p>
        <h1 className="text-3xl font-semibold tracking-tight md:text-5xl">{qr?.channel.name ?? "…"}</h1>
        <p className="text-base text-neutral-600 md:text-xl">Scan with your camera to see the screen up close.</p>
        {qr?.code ? (
          <div className="mt-2 flex flex-col gap-1">
            <p className="text-sm text-neutral-500 md:text-base">
              Or open <span className="font-mono break-all text-neutral-800">{(qr.base ?? qr.link).replace(/^https?:\/\//, "")}</span> and enter the PIN
            </p>
            <div className="flex items-center justify-center gap-3 landscape:justify-start">
              <p className="font-mono text-5xl font-bold tracking-[0.3em] md:text-7xl">{qr.code}</p>
              {deadline !== null && <PinCountdown deadline={deadline} className="text-neutral-500 md:size-12" />}
            </div>
            <p className="text-sm text-neutral-500 md:text-base">
              {deadline !== null ? <ExpiresIn deadline={deadline} /> : null}
              {deadline !== null ? " · a new code appears every minute" : "A new code appears every minute"}
            </p>
          </div>
        ) : (
          qr && <p className="font-mono text-sm break-all text-neutral-500 md:text-base">{qr.link.replace(/^https?:\/\//, "")}</p>
        )}
      </div>
    </div>
  );
}
