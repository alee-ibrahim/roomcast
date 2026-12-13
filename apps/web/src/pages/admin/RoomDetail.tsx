import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CopyIcon,
  ExternalLinkIcon,
  LaptopIcon,
  MonitorIcon,
  MonitorSmartphoneIcon,
  PlayIcon,
  PlusIcon,
  SquareIcon,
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
import { api, type Device, type RoomDetail, type Source, type ViewerSession } from "@/lib/api";
import { deviceKind, kbps, ms, pct, sourceLabel, timeAgo, timeLeft } from "@/lib/format";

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
              <Dot on={online} /> {online ? "Online" : `Seen ${timeAgo(d.lastSeenAt)}`} · {d.version ? `v${d.version}` : d.tokenPrefix + "…"}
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

function SessionCards({ sessions, onRevoke }: { sessions: ViewerSession[]; onRevoke: (s: ViewerSession) => void }) {
  return (
    <div className="flex flex-col divide-y md:hidden">
      {sessions.map((s) => (
        <div key={s.id} className="flex items-start gap-2 py-2">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">
              {deviceKind(s.userAgent)} <span className="font-normal text-muted-foreground">· {s.ip ?? "–"}</span>
            </p>
            <p className="text-xs text-muted-foreground">
              Latency {ms(s.stats?.latencyMs)} · RTT {ms(s.stats?.rttMs)} · loss {pct(s.stats?.lossPct)} · {kbps(s.stats?.kbps)}
            </p>
            <p className="text-xs text-muted-foreground">Joined {timeAgo(s.createdAt)} · ends in {timeLeft(s.expiresAt)}</p>
          </div>
          <Button variant="ghost" size="icon-sm" aria-label="Revoke viewer" onClick={() => onRevoke(s)}>
            <XIcon />
          </Button>
        </div>
      ))}
    </div>
  );
}

function SessionTable({ sessions, onRevoke }: { sessions: ViewerSession[]; onRevoke: (s: ViewerSession) => void }) {
  return (
    <div className="hidden md:block">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Viewer</TableHead>
            <TableHead className="text-right">Latency</TableHead>
            <TableHead className="text-right">RTT</TableHead>
            <TableHead className="text-right">Loss</TableHead>
            <TableHead className="text-right">Bitrate</TableHead>
            <TableHead className="text-right">Reconnects</TableHead>
            <TableHead>Joined</TableHead>
            <TableHead className="w-10" />
          </TableRow>
        </TableHeader>
        <TableBody>
          {sessions.map((s) => (
            <TableRow key={s.id}>
              <TableCell>
                <span className="font-medium">{deviceKind(s.userAgent)}</span>
                <span className="ml-1.5 text-xs text-muted-foreground">{s.ip}</span>
              </TableCell>
              <TableCell className="text-right tabular-nums">{ms(s.stats?.latencyMs)}</TableCell>
              <TableCell className="text-right tabular-nums">{ms(s.stats?.rttMs)}</TableCell>
              <TableCell className="text-right tabular-nums">{pct(s.stats?.lossPct)}</TableCell>
              <TableCell className="text-right tabular-nums">{kbps(s.stats?.kbps)}</TableCell>
              <TableCell className="text-right tabular-nums">{s.stats?.reconnects ?? 0}</TableCell>
              <TableCell className="text-muted-foreground">{timeAgo(s.createdAt)}</TableCell>
              <TableCell>
                <Button variant="ghost" size="icon-sm" aria-label="Revoke viewer" onClick={() => onRevoke(s)}>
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
  const revoke = (s: ViewerSession) =>
    setConfirm({
      title: "Remove this viewer?",
      description: "Their stream stops now; they can rejoin only by scanning the QR code again.",
      action: "Remove",
      destructive: true,
      onConfirm: () => void call(`/api/admin/sessions/${s.id}`, "DELETE", undefined, "Viewer removed"),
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
            {r.open ? (
              <Button
                variant="destructive"
                onClick={() =>
                  setConfirm({
                    title: `End the session in ${r.name}?`,
                    description: "Every phone stops playing now and all QR codes shown so far stop working. Start a new session to let people in again.",
                    action: "End session",
                    destructive: true,
                    onConfirm: () => void call(`/api/admin/rooms/${r.id}/end-session`, "POST", undefined, "Session ended"),
                  })
                }
              >
                <SquareIcon /> End session
              </Button>
            ) : (
              <Button onClick={() => void call(`/api/admin/rooms/${r.id}/start-session`, "POST", undefined, "Session started")}>
                <PlayIcon /> Start session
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
              <CardDescription>Phones switch within a second, without a black gap.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <SourceSwitch room={r} className="max-w-md" />
              <div className="flex flex-col gap-2 sm:flex-row sm:gap-6">
                <label className="flex min-h-11 items-center gap-2 text-sm sm:min-h-0">
                  <Switch
                    checked={r.failover}
                    onCheckedChange={(v) => void call(`/api/admin/rooms/${r.id}`, "PATCH", { failover: v })}
                  />
                  Fall back to the other source when this one is offline
                </label>
                <label className="flex min-h-11 items-center gap-2 text-sm sm:min-h-0">
                  <Switch
                    checked={r.overlayEnabled}
                    onCheckedChange={(v) => void call(`/api/admin/rooms/${r.id}`, "PATCH", { overlayEnabled: v })}
                  />
                  QR overlay on the wall
                </label>
              </div>
            </CardContent>
          </Card>

          <Card size="sm">
            <CardHeader>
              <CardTitle>Viewers</CardTitle>
              <CardDescription>
                {r.sessions.length} active · {r.stats.reporting} reporting stats in the last 30 s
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
              {r.sessions.length ? (
                <>
                  <SessionCards sessions={r.sessions} onRevoke={revoke} />
                  <SessionTable sessions={r.sessions} onRevoke={revoke} />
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
              <CardDescription>{r.qr.rotating ? "Rolling: changes every 30 seconds." : "Static: works for anyone on the venue network."}</CardDescription>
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
