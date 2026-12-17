import { KeyRoundIcon, Loader2Icon } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export type PairResult = "ok" | "wrong_code" | "code_changed" | "busy" | "not_found" | "failed";

/** Sends a pairing code for a channel; a right code sets the viewer cookie. */
export async function pair(channel: string, code: string): Promise<PairResult> {
  try {
    const res = await fetch(`/api/channels/${encodeURIComponent(channel)}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
      cache: "no-store",
    });
    if (res.ok) return "ok";
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    return body.error === "wrong_code" || body.error === "code_changed" || body.error === "busy" || body.error === "not_found"
      ? body.error
      : "failed";
  } catch {
    return "failed";
  }
}

const MESSAGES: Record<Exclude<PairResult, "ok">, string> = {
  wrong_code: "That code is not right. Check the PIN on the screen (it changes every minute).",
  code_changed: "That code just changed. Use the new one on the screen (or scan the QR again).",
  busy: "Too many tries. Wait a minute and try again.",
  not_found: "This link does not exist.",
  failed: "Could not reach the server. Try again.",
};

/**
 * Code entry on the viewer page (pairing mode): shown when the phone has no session for this channel yet, or was
 * disconnected. The link with the code (/s/<slug>/<code>, the QR) pairs without it.
 */
export function PairForm({
  channel,
  ended,
  initialError,
  onPaired,
}: {
  channel: string;
  ended: boolean;
  initialError?: PairResult | null;
  onPaired: () => void;
}) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PairResult | null>(initialError ?? null);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true);
    const r = await pair(channel, code);
    setBusy(false);
    if (r === "ok") onPaired();
    else setError(r);
  };

  return (
    <form
      onSubmit={(e) => void submit(e)}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      className="pointer-events-auto flex w-full max-w-xs flex-col items-center gap-3 text-center select-text"
    >
      <KeyRoundIcon className="size-9 text-white/60" />
      <h1 className="text-lg font-semibold text-white">{ended ? "You were disconnected" : "Enter the code on the screen"}</h1>
      <p className="text-sm text-white/60">
        {ended
          ? "Scan the QR code on the screen again, or enter the PIN shown next to it."
          : "Scan the QR code on the screen with your camera, or enter the PIN shown next to it. It changes every minute."}
      </p>
      <Input
        aria-label="Code"
        value={code}
        onChange={(e) => {
          setCode(e.target.value.toUpperCase());
          setError(null);
        }}
        autoFocus
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        maxLength={9}
        placeholder="7KPH"
        className="h-12 border-white/20 bg-white/10 text-center font-mono text-2xl tracking-[0.3em] text-white uppercase placeholder:text-white/25 md:text-2xl"
      />
      {error && error !== "ok" && <p className="text-sm text-red-300">{MESSAGES[error]}</p>}
      <Button type="submit" className="h-11 w-full" disabled={busy || code.replace(/[\s-]/g, "").length < 4}>
        {busy && <Loader2Icon className="animate-spin" />} Watch
      </Button>
    </form>
  );
}
