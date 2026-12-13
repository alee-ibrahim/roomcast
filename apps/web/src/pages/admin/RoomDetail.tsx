import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CopyIcon,
  ExternalLinkIcon,
  LaptopIcon,
  MonitorIcon,
  MonitorSmartphoneIcon,
  PlusIcon,
  ShieldOffIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { toast } from "sonner";
import { AdminShell } from "@/components/admin-shell";
import { ConfirmDialog, type ConfirmRequest } from "@/components/confirm-dialog";
import { PageHeader } from "@/components/page-header";
import { QrCode } from "@/components/qr-code";
import { roomStatus } from "@/components/room-card";
import { SourceSwitch } from "@/components/source-switch";
import { Dot, StatusBadge } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, type Device, type RoomDetail, type Source, type Viewer } from "@/lib/api";
import { deviceKind, kbps, layerLabel, ms, pct, sourceLabel, timeAgo } from "@/lib/format";

function copy(text: string, what: string) {
  void navigator.clipboard.writeText(text).then(
    () => toast.success(`${what} copied`),
    () => toast.error("Copy failed"),
  );
}

function Tile({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-muted/60 px-3 py-2">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-base font-semibold tabular-nums">{value}</p>
    </div>
  );
}

function NewDeviceDialog({ room, open, onOpenChange }: { room: RoomDetail; open: boolean; onOpenChange: (o: boolean) => void }) {
  const qc = useQueryClient();
  const [source, setSource] = useState<Source>("laptop");
  const [name, setName] = useState("");
  const [created, setCreated] = useState<{ token: string; serverUrl: string; room: string; source: Source } | null>(null);
  const m = useMutation({
    mutationFn: () =>
      api<{ token: string; serverUrl: string; room: string; source: Source }>(`/api/admin/rooms/${room.id}/devices`, {
        method: "POST",
        json: { source, name: name || `${room.name} ${sourceLabel(source).toLowerCase()}` },
      }),
    onSuccess: (d) => {
      setCreated(d);
      void qc.invalidateQueries({ queryKey: ["room", room.id] });
    },
    onError: () => toast.error("Could not create the sender"),
  });
  const close = (o: boolean) => {
    onOpenChange(o);
    if (!o) {
      setCreated(null);
      setName("");
    }
  };
  const config = created
    ? `server_url = "${created.serverUrl}"\nroom = "${created.room}"\nsource = "${created.source}"\ndevice_token = "${created.token}"`
    : "";
  const submit = (e: FormEvent) => {
    e.preventDefault();
    m.mutate();
  };
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-lg">
        {created ? (
          <div className="flex min-w-0 flex-col gap-4">
            <DialogHeader>
              <DialogTitle>Sender token</DialogTitle>
              <DialogDescription>
                Copy this into the sender's config (tray → Open config) now. The token is shown only once.
              </DialogDescription>
            </DialogHeader>
            <pre className="overflow-x-auto rounded-lg bg-muted p-3 font-mono text-xs leading-5">{config}</pre>
            <DialogFooter>
              <Button variant="outline" onClick={() => copy(config, "Config")}>
                <CopyIcon /> Copy config
              </Button>
              <Button onClick={() => close(false)}>Done</Button>
            </DialogFooter>
          </div>
        ) : (
          <form onSubmit={submit} className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle>Add sender</DialogTitle>
              <DialogDescription>A sender is the Windows tray app on the room's laptop or media PC.</DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="dev-source">Machine</Label>
              <NativeSelect id="dev-source" value={source} onChange={(e) => setSource(e.target.value as Source)} className="w-full">
                <NativeSelectOption value="laptop">Presentation laptop</NativeSelectOption>
                <NativeSelectOption value="pc">Media PC (Resolume)</NativeSelectOption>
              </NativeSelect>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="dev-name">Name</Label>
              <Input id="dev-name" maxLength={80} placeholder={`${room.name} ${sourceLabel(source).toLowerCase()}`} value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => close(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={m.isPending}>
                Create token
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function DeviceRow({ d, onRevoke }: { d: Device; onRevoke: () => void }) {
  const online = !d.revokedAt && d.lastSeenAt !== null && Date.now() - new Date(d.lastSeenAt).getTime() < 120_000;
  const Icon = d.source === "pc" ? MonitorIcon : LaptopIcon;
  return (
    <div className="flex items-center gap-3 py-2">
      <Icon className="size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{d.name}</p>
        <p className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">
          {d.revokedAt ? (
            "Revoked"
          ) : (
            <>
              <Dot on={online} /> {online ? (d.stats?.status ?? "Online") : `Seen ${timeAgo(d.lastSeenAt)}`}
              {d.version ? ` · v${d.version}` : ""}
              {online && typeof d.stats?.gpuEncodePct === "number" ? ` · GPU ${Math.round(d.stats.gpuEncodePct)} %` : ""}
            </>
          )}
        </p>
      </div>
      {!d.revokedAt && (
        <Button variant="ghost" size="icon-sm" aria-label={`Revoke ${d.name}`} onClick={onRevoke}>
          <Trash2Icon />
        </Button>
      )}
    </div>
  );
}

function ViewerCards({ viewers, onRevoke }: { viewers: Viewer[]; onRevoke: (v: Viewer) => void }) {
  return (
    <div className="flex flex-col divide-y md:hidden">
      {viewers.map((v) => (
        <div key={v.id} className="flex items-start gap-2 py-2">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">
              {deviceKind(v.userAgent)} <span className="font-normal text-muted-foreground">· {layerLabel(v.stats.layer)}</span>
            </p>
            <p className="text-xs text-muted-foreground">
              Latency {ms(v.stats.latencyMs)} · RTT {ms(v.stats.rttMs)} · loss {pct(v.stats.lossPct)} · {kbps(v.stats.kbps)}
            </p>
            <p className="text-xs text-muted-foreground">Watching since {timeAgo(v.firstSeenAt)}</p>
          </div>
          <Button variant="ghost" size="icon-sm" aria-label="Disconnect viewer" onClick={() => onRevoke(v)}>
            <XIcon />
          </Button>
        </div>
      ))}
    </div>
  );
}

function ViewerTable({ viewers, onRevoke }: { viewers: Viewer[]; onRevoke: (v: Viewer) => void }) {
  return (
    <div className="hidden md:block">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Viewer</TableHead>
            <TableHead>Quality</TableHead>
            <TableHead className="text-right">Latency</TableHead>
            <TableHead className="text-right">RTT</TableHead>
            <TableHead className="text-right">Loss</TableHead>
            <TableHead className="text-right">Bitrate</TableHead>
            <TableHead className="hidden text-right lg:table-cell">Reconnects</TableHead>
            <TableHead className="w-10" />
          </TableRow>
        </TableHeader>
        <TableBody>
          {viewers.map((v) => (
            <TableRow key={v.id}>
              <TableCell>
                <span className="font-medium">{deviceKind(v.userAgent)}</span>
                <span className="ml-1.5 text-xs text-muted-foreground">{v.ip}</span>
              </TableCell>
              <TableCell>{layerLabel(v.stats.layer)}</TableCell>
              <TableCell className="text-right tabular-nums">{ms(v.stats.latencyMs)}</TableCell>
              <TableCell className="text-right tabular-nums">{ms(v.stats.rttMs)}</TableCell>
              <TableCell className="text-right tabular-nums">{pct(v.stats.lossPct)}</TableCell>
              <TableCell className="text-right tabular-nums">{kbps(v.stats.kbps)}</TableCell>
              <TableCell className="hidden text-right tabular-nums lg:table-cell">{v.stats.reconnects ?? 0}</TableCell>
              <TableCell>
                <Button variant="ghost" size="icon-sm" aria-label="Disconnect viewer" onClick={() => onRevoke(v)}>
                  <XIcon />
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

export function RoomDetailPage() {
  const { id = "" } = useParams();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const room = useQuery({ queryKey: ["room", id], queryFn: () => api<RoomDetail>(`/api/admin/rooms/${id}`), refetchInterval: 3000 });
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [addingDevice, setAddingDevice] = useState(false);
  const [displayUrl, setDisplayUrl] = useState<string | null>(null);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["room", id] });
    void qc.invalidateQueries({ queryKey: ["rooms"] });
  };
  const call = (path: string, method: string, json?: unknown, ok?: string) =>
    api(path, { method, json })
      .then(() => {
        if (ok) toast.success(ok);
        refresh();
      })
      .catch(() => toast.error("Something went wrong"));

  const r = room.data;
  if (!r) {
    return (
      <AdminShell crumb="…">
        <Skeleton className="h-12 w-64" />
        <div className="grid gap-3 lg:grid-cols-3">
          <Skeleton className="h-64 lg:col-span-2" />
          <Skeleton className="h-64" />
        </div>
      </AdminShell>
    );
  }
  const st = roomStatus(r);
  const activeDevices = r.devices.filter((d) => !d.revokedAt);
  const revoke = (v: Viewer) =>
    setConfirm({
      title: "Disconnect this viewer?",
      description: r.qr.rotating
        ? "Their stream stops now; they can watch again only by scanning the QR code in the room."
        : "Their stream stops now. In local mode anyone on the venue network can open the room again.",
      action: "Disconnect",
      destructive: true,
      onConfirm: () => void call(`/api/admin/viewers/${v.id}`, "DELETE", undefined, "Viewer disconnected"),
    });

  return (
    <AdminShell crumb={r.name}>
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            {r.name} <StatusBadge tone={st.tone}>{st.label}</StatusBadge>
          </span>
        }
        description={`/r/${r.slug} · ${r.viewers} watching now`}
        actions={
          <>
            <Button variant="outline" nativeButton={false} render={<a href={`/r/${r.slug}?diag=1`} target="_blank" rel="noreferrer" />}>
              <ExternalLinkIcon /> Viewer
            </Button>
            {r.qr.rotating && (
              <Button
                variant="destructive"
                onClick={() =>
                  setConfirm({
                    title: `Revoke every viewer in ${r.name}?`,
                    description: "All phones stop now and must scan the QR code in the room again. Only needed if a link leaked.",
                    action: "Revoke all",
                    destructive: true,
                    onConfirm: () => void call(`/api/admin/rooms/${r.id}/revoke-viewers`, "POST", undefined, "All viewers revoked"),
                  })
                }
              >
                <ShieldOffIcon /> Revoke all viewers
              </Button>
            )}
          </>
        }
      />

      <div className="grid min-w-0 gap-3 lg:grid-cols-3 lg:gap-4">
        <div className="flex min-w-0 flex-col gap-3 lg:col-span-2 lg:gap-4">
          <Card size="sm">
            <CardHeader>
              <CardTitle>Live source</CardTitle>
              <CardDescription>
                Showing <span className="font-medium text-foreground">{sourceLabel(r.effectiveSource).toLowerCase()}</span>
                {r.reason ? ` (${r.reason})` : ""}. Auto picks the laptop while it is connected to the wall, else the PC.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <SourceSwitch room={r} className="max-w-md" />
              <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:gap-6">
                {r.liveSource === "auto" && (
                  <label className="flex min-h-11 flex-wrap items-center gap-2 text-sm sm:min-h-0">
                    <span>Hand over to the PC when the laptop picture is unchanged for</span>
                    <NativeSelect
                      size="sm"
                      aria-label="Laptop idle hand-over"
                      value={String(r.autoIdleMinutes)}
                      onChange={(e) => void call(`/api/admin/rooms/${r.id}`, "PATCH", { autoIdleMinutes: Number(e.target.value) })}
                    >
                      <NativeSelectOption value="0">never</NativeSelectOption>
                      <NativeSelectOption value="5">5 min</NativeSelectOption>
                      <NativeSelectOption value="10">10 min</NativeSelectOption>
                      <NativeSelectOption value="20">20 min</NativeSelectOption>
                      <NativeSelectOption value="30">30 min</NativeSelectOption>
                    </NativeSelect>
                  </label>
                )}
                <label className="flex min-h-11 items-center gap-2 text-sm sm:min-h-0">
                  <Switch
                    checked={r.overlayEnabled}
                    onCheckedChange={(v) => void call(`/api/admin/rooms/${r.id}`, "PATCH", { overlayEnabled: v })}
                  />
                  QR code on the wall
                </label>
              </div>
            </CardContent>
          </Card>

          <Card size="sm">
            <CardHeader>
              <CardTitle>Viewers</CardTitle>
              <CardDescription>
                {r.viewers} connected now · quality {Object.entries(r.stats.layers).map(([l, n]) => `${layerLabel(l)} ${n}`).join(", ") || "–"}
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
                <Tile label="Latency avg" value={ms(r.stats.latencyAvgMs)} />
                <Tile label="Latency p95" value={ms(r.stats.latencyP95Ms)} />
                <Tile label="RTT avg" value={ms(r.stats.rttAvgMs)} />
                <Tile label="Loss avg" value={pct(r.stats.lossAvgPct)} />
                <Tile label="Bitrate avg" value={kbps(r.stats.kbpsAvg)} />
                <Tile label="Reconnects" value={String(r.stats.reconnects)} />
              </div>
              {r.viewerList.length ? (
                <>
                  <ViewerCards viewers={r.viewerList} onRevoke={revoke} />
                  <ViewerTable viewers={r.viewerList} onRevoke={revoke} />
                </>
              ) : (
                <p className="py-4 text-center text-sm text-muted-foreground">Nobody is watching yet.</p>
              )}
            </CardContent>
          </Card>
        </div>

        <div className="flex min-w-0 flex-col gap-3 lg:gap-4">
          <Card size="sm">
            <CardHeader>
              <CardTitle>QR code</CardTitle>
              <CardDescription>
                {r.qr.rotating ? "Rolling: changes every 30 seconds; a scan keeps working while the room is in use." : "Static: anyone on the venue network can watch."}
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <div className="mx-auto w-full max-w-56">
                <QrCode value={r.qr.url} label={`QR code for ${r.name}`} />
              </div>
              <p className="truncate text-center font-mono text-xs text-muted-foreground">{r.qr.url}</p>
              <div className="grid grid-cols-2 gap-2">
                <Button variant="outline" size="sm" onClick={() => copy(r.qr.url, "Link")}>
                  <CopyIcon /> Copy link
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
            </CardContent>
          </Card>

          <Card size="sm">
            <CardHeader>
              <CardTitle>Senders</CardTitle>
              <CardDescription>{activeDevices.length} active</CardDescription>
              <CardAction>
                <Button size="sm" variant="outline" onClick={() => setAddingDevice(true)}>
                  <PlusIcon /> Add
                </Button>
              </CardAction>
            </CardHeader>
            <CardContent className="flex flex-col divide-y">
              {r.devices.length ? (
                r.devices.map((d) => (
                  <DeviceRow
                    key={d.id}
                    d={d}
                    onRevoke={() =>
                      setConfirm({
                        title: `Revoke ${d.name}?`,
                        description: "The sender can no longer go live with this token. Running streams continue until they reconnect.",
                        action: "Revoke",
                        destructive: true,
                        onConfirm: () => void call(`/api/admin/devices/${d.id}`, "DELETE", undefined, "Sender revoked"),
                      })
                    }
                  />
                ))
              ) : (
                <p className="py-3 text-sm text-muted-foreground">No senders yet. Add the laptop and the media PC.</p>
              )}
            </CardContent>
          </Card>

          <Button
            variant="ghost"
            className="self-start text-destructive"
            onClick={() =>
              setConfirm({
                title: `Delete ${r.name}?`,
                description: "Its senders, viewers and QR codes are deleted too. This cannot be undone.",
                action: "Delete room",
                destructive: true,
                onConfirm: () =>
                  void api(`/api/admin/rooms/${r.id}`, { method: "DELETE" }).then(() => {
                    void qc.invalidateQueries({ queryKey: ["rooms"] });
                    navigate("/admin/rooms");
                  }),
              })
            }
          >
            <Trash2Icon /> Delete room
          </Button>
        </div>
      </div>

      <NewDeviceDialog room={r} open={addingDevice} onOpenChange={setAddingDevice} />
      <Dialog open={displayUrl !== null} onOpenChange={(o) => !o && setDisplayUrl(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Entrance display link</DialogTitle>
            <DialogDescription>Open this on the tablet at the door. Creating a new link disables the previous one.</DialogDescription>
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
