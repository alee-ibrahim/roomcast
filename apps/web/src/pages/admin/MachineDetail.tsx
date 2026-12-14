import { useQuery, useQueryClient } from "@tanstack/react-query";
import { DoorOpenIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { toast } from "sonner";
import { AdminShell } from "@/components/admin-shell";
import { ConfirmDialog, type ConfirmRequest } from "@/components/confirm-dialog";
import { PageHeader } from "@/components/page-header";
import { StatusBadge } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { UpdatePolicySelect, UpdateWhenSelects } from "@/components/update-policy";
import { api, type MachineDetail, type Room, type SenderScreen } from "@/lib/api";
import { ms, timeAgo } from "@/lib/format";
import { isOnline, machineState, watchingText } from "./Machines";

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between gap-3 py-1 text-sm">
      <span className="text-muted-foreground">{k}</span>
      <span className="min-w-0 truncate text-right">{v}</span>
    </div>
  );
}

export function MachineDetailPage() {
  const { id = "" } = useParams();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const q = useQuery({ queryKey: ["machine", id], queryFn: () => api<MachineDetail>(`/api/admin/machines/${id}`), refetchInterval: 3000 });
  const rooms = useQuery({ queryKey: ["rooms"], queryFn: () => api<Room[]>("/api/admin/rooms") });
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["machine", id] });
    void qc.invalidateQueries({ queryKey: ["machines"] });
    void qc.invalidateQueries({ queryKey: ["rooms"] });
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

  return (
    <AdminShell crumb={m.name}>
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            {m.name} <StatusBadge tone={st.tone}>{st.label}</StatusBadge>
          </span>
        }
        description={`${m.roomName ? `Room: ${m.roomName}` : "No room"} · ${watchingText(m)}`}
        actions={
          m.roomId ? (
            <Button variant="outline" nativeButton={false} render={<Link to={`/admin/rooms/${m.roomId}`} />}>
              <DoorOpenIcon /> Open room
            </Button>
          ) : undefined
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
              <label className="flex min-h-11 items-start gap-2 text-sm sm:min-h-0">
                <Switch
                  className="mt-0.5"
                  checked={m.autoStart}
                  onCheckedChange={(v) => void patch({ autoStart: v }, v ? "Starts sharing with Windows" : "Starts only when someone shares")}
                />
                <span className="flex flex-col gap-0.5">
                  <span className="font-medium">Start sharing automatically when Windows starts</span>
                  <span className="text-xs text-muted-foreground">For PCs that always show their screen (LED wall, lounge). Stop sharing in the tray still stops it.</span>
                </span>
              </label>
              <label className="flex flex-col gap-1.5 text-sm">
                <span className="font-medium">Room</span>
                <NativeSelect className="w-full max-w-md" value={m.roomId ?? ""} onChange={(e) => void patch({ roomId: e.target.value }, "Room saved")}>
                  {!m.roomId && <NativeSelectOption value="">No room</NativeSelectOption>}
                  {(rooms.data ?? []).map((r) => (
                    <NativeSelectOption key={r.id} value={r.id}>
                      {r.name} (/s/{r.code})
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <span className="text-xs text-muted-foreground">
                  Its link, QR and PIN. Several machines can share one room (a wall PC and a laptop): the one that started sharing last is shown.
                </span>
              </label>
              <ScreenPicker m={m} onPick={(screenId) => void patch({ screenId }, "Screen saved")} />
            </CardContent>
          </Card>
        </div>

        <div className="flex min-w-0 flex-col gap-3 lg:gap-4">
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
              <UpdateWhenSelects device={m} />
            </CardContent>
          </Card>

          <Button
            variant="ghost"
            className="self-start text-destructive"
            onClick={() =>
              setConfirm({
                title: `Remove ${m.name}?`,
                description: "Its token stops working. The tray app has to be set up again. Its room stays.",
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

/** Pinned screen: what Start sharing and auto-start share, from the screens the machine reports (by stable id). */
function ScreenPicker({ m, onPick }: { m: MachineDetail; onPick: (screenId: string | null) => void }) {
  const screens = m.stats?.screens ?? [];
  const missing = m.screenId !== null && !screens.some((s) => s.id === m.screenId);
  return (
    <label className="flex flex-col gap-1.5 text-sm">
      <span className="font-medium">Pinned screen</span>
      <NativeSelect className="w-full max-w-md" value={m.screenId ?? ""} onChange={(e) => onPick(e.target.value || null)}>
        <NativeSelectOption value="">Not pinned: the tray's choice, following a slideshow</NativeSelectOption>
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
