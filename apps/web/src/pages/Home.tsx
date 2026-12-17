import { Loader2Icon, QrCodeIcon } from "lucide-react";
import { type FormEvent, useState } from "react";
import { useNavigate } from "react-router";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

/** PIN characters: no 0/O, 1/I/L (read off a screen, typed on a phone). */
const PIN_CHARS = /[^2-9A-HJKMNP-Z]/g;
const PIN_LENGTH = 4;

type PinError = "wrong_code" | "code_changed" | "busy" | "failed";

const MESSAGES: Record<PinError, string> = {
  wrong_code: "No screen has this code. Check the code next to the QR on the screen.",
  code_changed: "That code just changed. Use the new one on the screen.",
  busy: "Too many tries. Wait a minute and try again.",
  failed: "Could not reach the server. Try again.",
};

/**
 * Start page: enter the 4-character code (PIN) shown next to a screen's QR. The PIN alone finds the screen; the phone
 * is paired and lands on /s/<screen> (no code in the address bar). Scanning the QR does the same without typing.
 */
export function HomePage() {
  const navigate = useNavigate();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PinError | null>(null);

  const send = async (pin: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: pin }),
        cache: "no-store",
      });
      const body = (await res.json().catch(() => ({}))) as { channel?: { code: string }; error?: string };
      if (res.ok && body.channel) {
        navigate(`/s/${encodeURIComponent(body.channel.code)}`);
        return;
      }
      setError(body.error === "wrong_code" || body.error === "code_changed" || body.error === "busy" ? body.error : "failed");
    } catch {
      setError("failed");
    } finally {
      setBusy(false);
    }
  };

  const onChange = (value: string) => {
    const pin = value.toUpperCase().replace(PIN_CHARS, "").slice(0, 6);
    setCode(pin);
    setError(null);
    // The PIN on the screen is 4 characters: go as soon as it is complete.
    if (pin.length === PIN_LENGTH && !busy) void send(pin);
  };

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (code.length >= PIN_LENGTH) void send(code);
  };

  return (
    <main className="flex min-h-dvh items-center justify-center bg-muted/40 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader className="items-center text-center">
          <img src="/icon.svg" alt="" className="mx-auto mb-1 size-10" />
          <CardTitle className="text-xl">Watch a screen</CardTitle>
          <CardDescription>Enter the PIN shown next to the QR on the screen. It changes every minute.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit} className="flex flex-col gap-3">
            <Input
              aria-label="Code"
              value={code}
              onChange={(e) => onChange(e.target.value)}
              autoFocus
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="characters"
              spellCheck={false}
              inputMode="text"
              enterKeyHint="go"
              placeholder="7KPH"
              aria-invalid={error === "wrong_code" || undefined}
              className="h-16 text-center font-mono text-4xl tracking-[0.4em] uppercase md:text-4xl"
            />
            {error && (
              <p role="alert" className="text-center text-sm text-destructive">
                {MESSAGES[error]}
              </p>
            )}
            <Button type="submit" className="h-11 w-full" disabled={busy || code.length < PIN_LENGTH}>
              {busy && <Loader2Icon className="animate-spin" />} Watch
            </Button>
          </form>
          <p className="mt-4 flex items-center justify-center gap-2 text-center text-xs text-muted-foreground">
            <QrCodeIcon className="size-4 shrink-0" /> Or scan the QR code with your camera.
          </p>
        </CardContent>
      </Card>
    </main>
  );
}
