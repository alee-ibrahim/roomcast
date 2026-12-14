import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CopyIcon, ExternalLinkIcon, MonitorSmartphoneIcon, PrinterIcon, RefreshCwIcon, ShieldOffIcon, Trash2Icon, XIcon } from "lucide-react";
import { useState } from "react";
import { useNavigate, useParams } from "react-router";
import { toast } from "sonner";
import { AdminShell } from "@/components/admin-shell";
import { ConfirmDialog, type ConfirmRequest } from "@/components/confirm-dialog";
import { PageHeader } from "@/components/page-header";
import { QrCode } from "@/components/qr-code";
import { StatusBadge } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { UpdatePolicySelect, UpdateWhenSelects } from "@/components/update-policy";
import { api, type Machine, type MachineDetail, type SenderScreen, type Viewer } from "@/lib/api";
import { deviceKind, kbps, layerLabel, ms, pct, timeAgo } from "@/lib/format";
import { copy, isOnline, machineState, watchingText } from "./Machines";

function Tile({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-muted/60 px-3 py-2">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-base font-semibold tabular-nums">{value}</p>
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between gap-3 py-1 text-sm">
      <span className="text-muted-foreground">{k}</span>
      <span className="min-w-0 truncate text-right">{v}</span>
    </div>
  );
}

function ViewerList({ viewers, onRemove }: { viewers: Viewer[]; onRemove: (v: Viewer) => void }) {
  return (
    <>
      <div className="flex flex-col divide-y md:hidden">
        {viewers.map((v) => (
          <div key={v.id} className="flex items-start gap-2 py-2">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">
                {deviceKind(v.userAgent)} <span className="font-normal text-muted-foreground">
                  · {layerLabel(v.stats.layer)}
                  {v.stats.route === "relay" ? " · via TURN" : ""}
                </span>
              </p>
              <p className="text-xs text-muted-foreground">
                Latency {ms(v.stats.latencyMs)} · loss {pct(v.stats.lossPct)} · {kbps(v.stats.kbps)}
              </p>
            </div>
            <Button variant="ghost" size="icon-sm" aria-label="Disconnect viewer" onClick={() => onRemove(v)}>
              <XIcon />
            </Button>
          </div>
        ))}
      </div>
      <div className="hidden md:block">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Viewer</TableHead>
              <TableHead>Quality</TableHead>
              <TableHead className="text-right">Latency</TableHead>
              <TableHead className="text-right">Loss</TableHead>
              <TableHead className="text-right">Bitrate</TableHead>
              <TableHead className="hidden 2xl:table-cell">Since</TableHead>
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
                <TableCell className="text-right tabular-nums">{pct(v.stats.lossPct)}</TableCell>
                <TableCell className="text-right tabular-nums">{kbps(v.stats.kbps)}</TableCell>
                <TableCell className="hidden text-muted-foreground 2xl:table-cell">{timeAgo(v.firstSeenAt)}</TableCell>
                <TableCell>
                  <Button variant="ghost" size="icon-sm" aria-label="Disconnect viewer" onClick={() => onRemove(v)}>
                    <XIcon />
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </>
  );
}

export function MachineDetailPage() {
  const { id = "" } = useParams();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const q = useQuery({ queryKey: ["machine", id], queryFn: () => api<MachineDetail>(`/api/admin/machines/${id}`), refetchInterval: 3000 });
  const all = useQuery({ queryKey: ["machines"], queryFn: () => api<Machine[]>("/api/admin/machines") });
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [displayUrl, setDisplayUrl] = useState<string | null>(null);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["machine", id] });
    void qc.invalidateQueries({ queryKey: ["machines"] });
  };
  const patch = (json: Record<string, unknown>, ok = "Saved") =>
    api(`/api/admin/machines/${id}`, { method: "PATCH", json })
      .then(() => {
        toast.success(ok);
        refresh();
      })
      .catch(() => toast.error("Could not save"));

  const m = q.data;
  if (!m) {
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
  const st = machineState(m);
  // Takeover targets: other machines that do not themselves take over another channel.
  const targets = (all.data ?? []).filter((x) => x.id !== m.id && !x.publishInto && !x.revokedAt);
  const disconnectAll = (newCode: boolean) =>
    setConfirm({
      title: newCode ? "Disconnect all viewers and change the link?" : "Disconnect all viewers?",
      description: m.qr.code
        ? `Every phone stops now and needs ${newCode ? "the new link or QR" : "the link or QR"} to watch again.`
        : "Every phone stops now (they reconnect by opening the link again).",
      action: newCode ? "Disconnect all + new link" : "Disconnect all",
      destructive: true,
      onConfirm: () =>
        void api<{ removed: number }>(`/api/admin/machines/${m.id}/disconnect-viewers`, { method: "POST", json: { newCode } }).then((r) => {
          toast.success(`${r.removed} disconnected`);
          refresh();
        }),
    });
  const removeViewer = (v: Viewer) =>
    setConfirm({
      title: "Disconnect this viewer?",
      description: m.qr.code ? "Their stream stops now; they need the link or QR to watch again." : "Their stream stops now.",
      action: "Disconnect",
      destructive: true,
      onConfirm: () =>
        void api(`/api/admin/viewers/${v.id}`, { method: "DELETE" }).then(() => {
          toast.success("Viewer disconnected");
          refresh();
        }),
    });

  return (
    <AdminShell crumb={m.name}>
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            {m.name} <StatusBadge tone={st.tone}>{st.label}</StatusBadge>
          </span>
        }
        description={`/s/${m.code} · ${watchingText(m)}`}
        actions={
          <>
            <Button
              variant="outline"
              nativeButton={false}
              render={<a href={`${m.qr.url}?diag=1`} target="_blank" rel="noreferrer" />}
            >
              <ExternalLinkIcon /> Open viewer
            </Button>
            <Button variant="destructive" onClick={() => disconnectAll(false)}>
              <ShieldOffIcon /> Disconnect all viewers
            </Button>
          </>
        }
      />

      <div className="grid min-w-0 gap-3 lg:gap-4 xl:grid-cols-3">
        <div className="flex min-w-0 flex-col gap-3 lg:gap-4 xl:col-span-2">
          <Card size="sm">
            <CardHeader>
              <CardTitle>Setup</CardTitle>
              <CardDescription>How this machine shares. Staff never need to change this during an event.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <label className="flex flex-col gap-1.5 text-sm">
                <span className="font-medium">Mode</span>
                <NativeSelect className="w-full max-w-md" value={m.mode} onChange={(e) => void patch({ mode: e.target.value }, "Mode saved")}>
                  <NativeSelectOption value="presenter">Presenter: Share / Stop in the tray</NativeSelectOption>
                  <NativeSelectOption value="auto">Always on: shares its screen all the time</NativeSelectOption>
                </NativeSelect>
              </label>
              <label className="flex flex-col gap-1.5 text-sm">
                <span className="font-medium">Takeover</span>
                <NativeSelect
                  className="w-full max-w-md"
                  value={m.publishInto ?? ""}
                  onChange={(e) => void patch({ publishInto: e.target.value || null }, "Takeover saved")}
                >
                  <NativeSelectOption value="">Own link only</NativeSelectOption>
                  {targets.map((t) => (
                    <NativeSelectOption key={t.id} value={t.id}>
                      Take over /s/{t.code} ({t.name})
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <span className="text-xs text-muted-foreground">
                  For a wall with a laptop and a PC: set the laptop to take over the PC's link, so one printed QR shows the laptop while it shares and the PC otherwise.
                </span>
              </label>
              {m.mode === "auto" && <ScreenPicker m={m} onPick={(screenId) => void patch({ screenId }, "Screen saved")} />}
              {m.takers.length > 0 && (
                <p className="text-sm text-muted-foreground">
                  Taken over by: {m.takers.map((t) => `${t.name}${t.live ? " (live now)" : ""}`).join(", ")}
                </p>
              )}
              <label className="flex min-h-11 items-center gap-2 text-sm sm:min-h-0">
                <Switch checked={m.overlayEnabled} onCheckedChange={(v) => void patch({ overlayEnabled: v }, "Saved")} />
                Show the QR code on this machine's screen while sharing (never in the stream)
              </label>
            </CardContent>
          </Card>

          <Card size="sm">
            <CardHeader>
              <CardTitle>Viewers</CardTitle>
              <CardDescription>
                {m.channel.viewers} on this link · quality{" "}
                {Object.entries(m.viewerStats.layers).map(([l, n]) => `${layerLabel(l)} ${n}`).join(", ") || "–"}
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
                <Tile label="Latency avg" value={ms(m.viewerStats.latencyAvgMs)} />
                <Tile label="Latency p95" value={ms(m.viewerStats.latencyP95Ms)} />
                <Tile label="RTT avg" value={ms(m.viewerStats.rttAvgMs)} />
                <Tile label="Loss avg" value={pct(m.viewerStats.lossAvgPct)} />
                <Tile label="Bitrate avg" value={kbps(m.viewerStats.kbpsAvg)} />
                <Tile label="Reconnects" value={String(m.viewerStats.reconnects)} />
              </div>
              {m.viewerList.length ? (
                <ViewerList viewers={m.viewerList} onRemove={removeViewer} />
              ) : (
                <p className="py-4 text-center text-sm text-muted-foreground">Nobody is watching.</p>
              )}
            </CardContent>
          </Card>
        </div>

        <div className="flex min-w-0 flex-col gap-3 lg:gap-4">
          <Card size="sm">
            <CardHeader>
              <CardTitle>Link and QR code</CardTitle>
              <CardDescription>
                {!m.qr.code
                  ? "Permanent: print it or show it on a screen."
                  : m.mode === "auto"
                    ? "Scan the QR or open the link. New link every day; anyone already watching stays on."
                    : "Scan the QR or open the link. New link each time sharing starts."}
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <div className="mx-auto w-full max-w-56">
                <QrCode value={m.qr.url} label={`QR code for ${m.name}`} />
              </div>
              <p className="text-center font-mono text-xs break-all text-muted-foreground">{m.qr.link.replace(/^https?:\/\//, "")}</p>
              {m.qr.code && (
                <>
                  <div className="flex items-center justify-center gap-3 rounded-lg border p-2">
                    <span className="text-xs text-muted-foreground">PIN</span>
                    <span className="font-mono text-2xl font-semibold tracking-[0.25em]" aria-label={`PIN ${m.qr.code.split("").join(" ")}`}>
                      {m.qr.code}
                    </span>
                  </div>
                  <p className="text-center text-xs text-muted-foreground">
                    QR not scanning? Open <span className="font-mono break-all">{(m.qr.base ?? m.qr.link).replace(/^https?:\/\//, "")}</span> and type the PIN.
                  </p>
                  <div className="flex flex-wrap gap-2 [&>*]:flex-1">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        void api(`/api/admin/machines/${m.id}/new-code`, { method: "POST" }).then(() => {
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
                <Button variant="outline" size="sm" onClick={() => copy(m.qr.link, "Link")}>
                  <CopyIcon /> Copy link
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    void api<{ url: string }>(`/api/admin/machines/${m.id}/display-key`, { method: "POST" }).then((d) => {
                      setDisplayUrl(d.url);
                      refresh();
                    })
                  }
                >
                  <MonitorSmartphoneIcon /> Display link
                </Button>
              </div>
              {!m.qr.code && (
                <Button variant="ghost" size="sm" onClick={() => window.print()}>
                  <PrinterIcon /> Print the QR code
                </Button>
              )}
            </CardContent>
          </Card>

          <Card size="sm">
            <CardHeader>
              <CardTitle>Health</CardTitle>
              <CardDescription>{isOnline(m) ? (m.stats?.status ?? "Online") : `Last seen ${timeAgo(m.lastSeenAt)}`}</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col divide-y">
              <Row k="Sharing" v={sharingText(m)} />
              <Row k="GPU video encode" v={typeof m.stats?.gpuEncodePct === "number" ? `${m.stats.gpuEncodePct} %` : "–"} />
              <Row k="CPU" v={typeof m.stats?.cpuPct === "number" ? `${m.stats.cpuPct} %` : "–"} />
              <Row k="Encode time" v={ms(m.stats?.encodeMs)} />
              <Row k="Layers" v={m.stats?.layers?.map((l) => `${Math.min(l.width, l.height)}p`).join(" · ") || "–"} />
              <Row k="Encoder" v={m.stats?.encoder ?? "–"} />
              <Row k="Version" v={m.version ? `v${m.version}` : "–"} />
              <div className="flex items-center justify-between gap-3 py-1.5 text-sm">
                <span className="text-muted-foreground">Updates</span>
                <UpdatePolicySelect device={m} className="w-44" />
              </div>
              {m.mode === "auto" && <UpdateWhenSelects device={m} />}
            </CardContent>
          </Card>

          <Button
            variant="ghost"
            className="self-start text-destructive"
            onClick={() =>
              setConfirm({
                title: `Remove ${m.name}?`,
                description: "Its token stops working and its link goes offline. The tray app has to be set up again.",
                action: "Remove machine",
                destructive: true,
                onConfirm: () =>
                  void api(`/api/admin/machines/${m.id}`, { method: "DELETE" }).then(() => {
                    void qc.invalidateQueries({ queryKey: ["machines"] });
                    navigate("/admin/machines");
                  }),
              })
            }
          >
            <Trash2Icon /> Remove machine
          </Button>
        </div>
      </div>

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

const screenText = (s: SenderScreen) => `${s.name}${s.primary ? ", primary" : ""} (${s.width}×${s.height})`;

/** What is shared, with the screen state: chosen screen not connected (sharing the primary), or following a slideshow. */
function sharingText(m: MachineDetail): string {
  const st = m.stats;
  if (!st?.sharing) return "–";
  if (st.screenFallback) return `${st.sharing} (chosen screen not connected)`;
  if (st.following) return `${st.sharing} (following the slideshow)`;
  return st.sharing;
}

/** Always-on machines: which screen to share, from the screens the machine reports (by stable id). */
function ScreenPicker({ m, onPick }: { m: MachineDetail; onPick: (screenId: string | null) => void }) {
  const screens = m.stats?.screens ?? [];
  const missing = m.screenId !== null && !screens.some((s) => s.id === m.screenId);
  return (
    <label className="flex flex-col gap-1.5 text-sm">
      <span className="font-medium">Screen</span>
      <NativeSelect className="w-full max-w-md" value={m.screenId ?? ""} onChange={(e) => onPick(e.target.value || null)}>
        <NativeSelectOption value="">From the machine's config (primary by default)</NativeSelectOption>
        {screens.map((s) => (
          <NativeSelectOption key={s.id} value={s.id}>
            {screenText(s)}
          </NativeSelectOption>
        ))}
        {missing && <NativeSelectOption value={m.screenId ?? ""}>Chosen screen (not connected)</NativeSelectOption>}
      </NativeSelect>
      <span className="text-xs text-muted-foreground">
        {missing
          ? "The chosen screen is not connected: the machine shares its primary screen until it is back."
          : "Kept by monitor, not by Windows' numbering: replugging or reordering screens does not switch it."}
      </span>
    </label>
  );
}
