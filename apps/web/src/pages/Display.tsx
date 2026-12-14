import { KeyRoundIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useParams } from "react-router";
import { QrCode } from "@/components/qr-code";

interface DisplayQr {
  channel: { name: string; code: string };
  url: string;
  link: string;
  /** the link without the PIN */
  base?: string;
  /** pairing code (null with access off) */
  code: string | null;
}

/** Full-screen QR and pairing code for an entrance tablet: /display/<code>#<display key>. Follows code changes. */
export function DisplayPage() {
  const { code: slug = "" } = useParams();
  const [qr, setQr] = useState<DisplayQr | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const key = location.hash.slice(1);
    let timer: number | undefined;
    const load = async () => {
      try {
        const res = await fetch(`/api/display/${encodeURIComponent(slug)}/qr?k=${encodeURIComponent(key)}`, { cache: "no-store" });
        if (!res.ok) throw new Error(String(res.status));
        const q = (await res.json()) as DisplayQr;
        setQr(q);
        setFailed(false);
        timer = window.setTimeout(load, 15_000);
      } catch {
        setFailed(true);
        timer = window.setTimeout(load, 10_000);
      }
    };
    void load();
    return () => window.clearTimeout(timer);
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
            <p className="font-mono text-5xl font-bold tracking-[0.3em] md:text-7xl">{qr.code}</p>
          </div>
        ) : (
          qr && <p className="font-mono text-sm break-all text-neutral-500 md:text-base">{qr.link.replace(/^https?:\/\//, "")}</p>
        )}
      </div>
    </div>
  );
}
