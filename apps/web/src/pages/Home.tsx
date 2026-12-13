import { QrCodeIcon } from "lucide-react";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";

export function HomePage() {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-background p-6 text-center">
      <img src="/icon.svg" alt="" className="size-12" />
      <h1 className="text-xl font-semibold tracking-tight">roomcast</h1>
      <p className="flex max-w-xs items-center gap-2 text-sm text-muted-foreground">
        <QrCodeIcon className="size-4 shrink-0" /> Scan the QR code in your room to watch the screen on your phone.
      </p>
      <Button variant="outline" nativeButton={false} render={<Link to="/admin" />}>
        Admin
      </Button>
    </div>
  );
}
