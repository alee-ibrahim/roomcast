import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CopyIcon, ExternalLinkIcon, MonitorSmartphoneIcon, MonitorUpIcon, PrinterIcon, RefreshCwIcon, ShieldOffIcon, Trash2Icon } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { toast } from "sonner";
import { AdminShell } from "@/components/admin-shell";
import { ConfirmDialog, type ConfirmRequest } from "@/components/confirm-dialog";
import { PageHeader } from "@/components/page-header";
import { ExpiresIn, PinCountdown, useSecondsLeft } from "@/components/pin-countdown";
import { QrCode } from "@/components/qr-code";
import { Dot, StatusBadge } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { ViewersCard } from "@/components/viewer-list";
import { ApiError, api, type RoomDetail, type Viewer } from "@/lib/api";
import { copy } from "./Machines";

const bare = (url: string) => url.replace(/^https?:\/\//, "");

export function RoomDetailPage() {
  const { id = "" } = useParams();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const q = useQuery({ queryKey: ["room", id], queryFn: () => api<RoomDetail>(`/api/admin/rooms/${id}`), refetchInterval: 3000 });
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [displayUrl, setDisplayUrl] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["room", id] });
    void qc.invalidateQueries({ queryKey: ["rooms"] });
  };

  const r = q.data;
  if (!r) {
    return (
      <AdminShell crumb="…">
        <Skeleton className="h-12 w-64" />
        <div className="grid gap-3 xl:grid-cols-3">
          <Skeleton className="h-64 xl:col-span-2" />
          <Skeleton className="h-64" />
        </div>
      </AdminShell>
    );
  }
  const disconnectAll = (newCode: boolean) =>
    setConfirm({
      title: newCode ? "Disconnect everyone and make a new link?" : "Disconnect everyone?",
      description: r.qr.code
        ? `Every phone stops now and needs ${newCode ? "the new link, QR or PIN" : "the link, QR or PIN"} to watch again.`
        : "Every phone stops now (they reconnect by opening the link again).",
      action: newCode ? "Disconnect + new link" : "Disconnect everyone",
      destructive: true,
      onConfirm: () =>
        void api<{ removed: number }>(`/api/admin/rooms/${r.id}/disconnect-viewers`, { method: "POST", json: { newCode } }).then((x) => {
          toast.success(`${x.removed} disconnected`);
          refresh();
        }),
    });
  const removeViewer = (v: Viewer) =>
    setConfirm({
      title: "Disconnect this viewer?",
      description: r.qr.code ? "Their stream stops now; they need the link, QR or PIN to watch again." : "Their stream stops now.",
      action: "Disconnect",
      destructive: true,
      onConfirm: () =>
        void api(`/api/admin/viewers/${v.id}`, { method: "DELETE" }).then(() => {
          toast.success("Viewer disconnected");
          refresh();
        }),
    });

  return (
    <AdminShell crumb={r.name}>
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            {r.name} <StatusBadge tone={r.online ? "live" : "off"}>{r.online ? "Live" : "Nothing shared"}</StatusBadge>
          </span>
        }
        description={`/s/${r.code} · ${r.viewers} watching${r.online && r.sourceName ? ` · showing ${r.sourceName}` : ""}`}
        actions={
          <>
            <Button variant="outline" nativeButton={false} render={<a href={`${r.qr.url}?diag=1`} target="_blank" rel="noreferrer" />}>
              <ExternalLinkIcon /> Open viewer
            </Button>
            <Button variant="destructive" onClick={() => disconnectAll(false)}>
              <ShieldOffIcon /> Disconnect everyone
            </Button>
          </>
        }
      />

      <div className="grid min-w-0 gap-3 lg:gap-4 xl:grid-cols-3">
        <div className="flex min-w-0 flex-col gap-3 lg:gap-4 xl:col-span-2">
          <Card size="sm">
            <CardHeader>
              <CardTitle>Machines</CardTitle>
              <CardDescription>
                PCs in this room. When several share, the one that started last is shown; any PC can also share here from its
                tray (Share to).
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col divide-y">
              {r.members.length ? (
                r.members.map((m) => (
                  <Link key={m.id} to={`/admin/machines/${m.id}`} className="flex min-h-11 items-center gap-2 py-2 text-sm hover:underline">
                    <MonitorUpIcon className="size-4 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate">{m.name}</span>
                    {m.live && (
                      <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                        <Dot on /> on screen
                      </span>
                    )}
                  </Link>
                ))
              ) : (
                <p className="py-3 text-sm text-muted-foreground">No machines. Move one here on its machine page, or share to this room from a tray.</p>
              )}
            </CardContent>
          </Card>

          <ViewersCard count={r.viewers} summary={r.viewerStats} viewers={r.viewerList} onRemove={removeViewer} />
        </div>

        <div className="flex min-w-0 flex-col gap-3 lg:gap-4">
          <Card size="sm">
            <CardHeader>
              <CardTitle>Link and QR code</CardTitle>
              <CardDescription>
                {!r.qr.code
                  ? "Permanent: print it or show it on a screen."
                  : "The PIN and QR change every minute; a code works only until then. Anyone already watching stays on."}
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <div className="mx-auto w-full max-w-56">
                <QrCode value={r.qr.url} label={`QR code for ${r.name}`} />
              </div>
              <p className="text-center font-mono text-xs break-all text-muted-foreground">{bare(r.qr.link)}</p>
              {r.qr.code && (
                <>
                  <div className="flex items-center justify-center gap-3 rounded-lg border p-2">
                    <span className="text-xs text-muted-foreground">PIN</span>
                    <span className="font-mono text-2xl font-semibold tracking-[0.25em]" aria-label={`PIN ${r.qr.code.split("").join(" ")}`}>
                      {r.qr.code}
                    </span>
                    {r.qr.changesIn != null && (
                      <PinCountdown deadline={q.dataUpdatedAt + r.qr.changesIn * 1000} className="text-muted-foreground" />
                    )}
                  </div>
                  <div className="-mt-1 text-center text-xs text-muted-foreground">
                    {r.qr.changesIn != null && <ExpiresIn deadline={q.dataUpdatedAt + r.qr.changesIn * 1000} />}
                  </div>
                  <p className="text-center text-xs text-muted-foreground">
                    QR not scanning? Open <span className="font-mono break-all">{bare(r.qr.base ?? r.qr.link)}</span> and type the PIN.
                  </p>
                  <div className="flex flex-wrap gap-2 [&>*]:flex-1">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        void api(`/api/admin/rooms/${r.id}/new-code`, { method: "POST" }).then(() => {
                          toast.success("New link");
                          refresh();
                        })
                      }
                    >
                      <RefreshCwIcon /> New link
                    </Button>
                    <Button variant="outline" size="sm" className="text-destructive" onClick={() => disconnectAll(true)}>
                      <ShieldOffIcon /> Disconnect + new link
                    </Button>
                  </div>
                </>
              )}
              <div className="grid grid-cols-2 gap-2">
                <Button variant="outline" size="sm" onClick={() => copy(r.qr.link, "Link")}>
                  <CopyIcon />{" "}
                  {r.qr.code && r.qr.changesIn != null ? (
                    <CopyLinkLabel deadline={q.dataUpdatedAt + r.qr.changesIn * 1000} />
                  ) : (
                    "Copy link"
                  )}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    void api<{ url: string }>(`/api/admin/rooms/${r.id}/display-key`, { method: "POST" }).then((d) => {
                      setDisplayUrl(d.url);
                      refresh();
                    })
                  }
                >
                  <MonitorSmartphoneIcon /> Display link
                </Button>
              </div>
              {!r.qr.code && (
                <Button variant="ghost" size="sm" onClick={() => window.print()}>
                  <PrinterIcon /> Print the QR code
                </Button>
              )}
            </CardContent>
          </Card>

          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => setEditing(true)}>
              Rename / change link
            </Button>
            <Button
              variant="ghost"
              className="text-destructive"
              disabled={r.members.length > 0}
              onClick={() =>
                setConfirm({
                  title: `Delete ${r.name}?`,
                  description: "Its link, QR and PIN stop working. Phones watching it are disconnected.",
                  action: "Delete room",
                  destructive: true,
                  onConfirm: () =>
                    void api(`/api/admin/rooms/${r.id}`, { method: "DELETE" })
                      .then(() => {
                        void qc.invalidateQueries({ queryKey: ["rooms"] });
                        navigate("/admin/rooms");
                      })
                      .catch(() => toast.error("Move its machines to another room first")),
                })
              }
            >
              <Trash2Icon /> Delete room
            </Button>
          </div>
          {r.members.length > 0 && <p className="text-xs text-muted-foreground">A room with machines cannot be deleted; move them first.</p>}
        </div>
      </div>

      <EditRoomDialog key={`${r.id}-${editing}`} open={editing} onOpenChange={setEditing} room={r} onSaved={refresh} />
      <Dialog open={displayUrl !== null} onOpenChange={(o) => !o && setDisplayUrl(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Entrance display link</DialogTitle>
            <DialogDescription>Open this on a tablet at the door. Creating a new link disables the previous one.</DialogDescription>
          </DialogHeader>
          <p className="rounded-lg bg-muted p-3 font-mono text-xs break-all">{displayUrl}</p>
          <DialogFooter>
            <Button variant="outline" onClick={() => displayUrl && copy(displayUrl, "Link")}>
              <CopyIcon /> Copy
            </Button>
            <Button onClick={() => setDisplayUrl(null)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
    </AdminShell>
  );
}

function EditRoomDialog({
  open,
  onOpenChange,
  room,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  room: RoomDetail;
  onSaved: () => void;
}) {
  const [name, setName] = useState(room.name);
  const [code, setCode] = useState(room.code);
  const [error, setError] = useState<string | null>(null);
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void api(`/api/admin/rooms/${room.id}`, { method: "PATCH", json: { name, code } })
      .then(() => {
        toast.success("Room saved");
        onSaved();
        onOpenChange(false);
      })
      .catch((err: unknown) => setError(err instanceof ApiError && err.status === 409 ? "That link is taken." : "Could not save."));
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={submit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>Room</DialogTitle>
            <DialogDescription>A new link stops printed QR codes with the old one from working.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="r-name">Name</Label>
            <Input id="r-name" required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="r-code">Link</Label>
            <Input id="r-code" required value={code} onChange={(e) => setCode(e.target.value.toLowerCase())} />
            <span className="text-xs text-muted-foreground">/s/{code || "…"}</span>
          </div>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit">Save</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** "Copy link (valid 42 s)": the link carries the rolling code, which works until the minute ends. */
function CopyLinkLabel({ deadline }: { deadline: number }) {
  const left = useSecondsLeft(deadline) ?? 0;
  return <span className="tabular-nums">Copy link (valid {left} s)</span>;
}
