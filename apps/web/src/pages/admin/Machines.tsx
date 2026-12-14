import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRightLeftIcon, CopyIcon, MonitorUpIcon, PlusIcon, UsersIcon } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { AdminShell } from "@/components/admin-shell";
import { PageHeader } from "@/components/page-header";
import { Dot, StatusBadge } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { ApiError, api, type Machine, type Overview, type Room } from "@/lib/api";
import { timeAgo } from "@/lib/format";

export const isOnline = (m: Machine) =>
  !m.revokedAt && m.lastSeenAt !== null && Date.now() - new Date(m.lastSeenAt).getTime() < 120_000;

export function machineState(m: Machine): { tone: "live" | "warn" | "off" | "bad"; label: string } {
  if (m.revokedAt) return { tone: "off", label: "Revoked" };
  if (!isOnline(m)) return { tone: "off", label: "Offline" };
  if (m.live) return { tone: "live", label: "Live" };
  if (m.stats?.status?.startsWith("Retrying")) return { tone: "bad", label: "Problem" };
  return { tone: "warn", label: "Idle" };
}

/** "GPU 6 % · CPU 2 %" from the sender's heartbeat. */
export function load(m: Machine) {
  const st = m.stats;
  if (!st || !isOnline(m)) return null;
  const parts = [
    typeof st.gpuEncodePct === "number" ? `GPU ${Math.round(st.gpuEncodePct)} %` : null,
    typeof st.cpuPct === "number" ? `CPU ${st.cpuPct.toFixed(1)} %` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

/** "12 watching", or where it is shown when it shares into another room. */
export function watchingText(m: Machine) {
  if (m.live && m.sharingRoomName) return `${m.watching} watching in ${m.sharingRoomName}`;
  if (m.live) return `${m.watching} watching`;
  return `not on screen`;
}

export function copy(text: string, what: string) {
  void navigator.clipboard.writeText(text).then(
    () => toast.success(`${what} copied`),
    () => toast.error("Copy failed"),
  );
}

function NewMachineDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [autoStart, setAutoStart] = useState(false);
  const [code, setCode] = useState("");
  // "" = a new room named after the machine
  const [roomId, setRoomId] = useState("");
  const rooms = useQuery({ queryKey: ["rooms"], queryFn: () => api<Room[]>("/api/admin/rooms"), enabled: open });
  const [created, setCreated] = useState<{ token: string; serverUrl: string; code: string } | null>(null);
  const m = useMutation({
    mutationFn: () =>
      api<{ token: string; serverUrl: string; code: string }>("/api/admin/machines", {
        method: "POST",
        json: { name, autoStart, ...(roomId ? { roomId } : code ? { code } : {}) },
      }),
    onSuccess: (d) => {
      setCreated(d);
      void qc.invalidateQueries({ queryKey: ["machines"] });
      void qc.invalidateQueries({ queryKey: ["rooms"] });
    },
    onError: (e) => toast.error(e instanceof ApiError && e.code === "code_taken" ? "That link is already used" : "Could not add the machine"),
  });
  const close = (o: boolean) => {
    onOpenChange(o);
    if (!o) {
      setCreated(null);
      setName("");
      setCode("");
      setRoomId("");
    }
  };
  const config = created ? `server_url = "${created.serverUrl}"\ndevice_token = "${created.token}"` : "";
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
              <DialogTitle>Machine added</DialogTitle>
              <DialogDescription>
                Paste this into the tray app's config (tray → Open config). The token is shown only once. Its room's link is /s/{created.code}.
              </DialogDescription>
            </DialogHeader>
            <pre className="rounded-lg bg-muted p-3 font-mono text-xs leading-5 break-all whitespace-pre-wrap">{config}</pre>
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
              <DialogTitle>Add machine</DialogTitle>
              <DialogDescription>A machine runs the roomcast tray app and shares into its room (link, QR, PIN).</DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="m-name">Name</Label>
              <Input id="m-name" required maxLength={80} placeholder="Main Hall media PC" value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            <label className="flex min-h-11 items-center gap-2 text-sm sm:min-h-0">
              <Switch checked={autoStart} onCheckedChange={setAutoStart} />
              Start sharing automatically when Windows starts (wall / lounge PCs)
            </label>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="m-room">Room</Label>
              <NativeSelect id="m-room" className="w-full" value={roomId} onChange={(e) => setRoomId(e.target.value)}>
                <NativeSelectOption value="">New room named after the machine</NativeSelectOption>
                {(rooms.data ?? []).map((r) => (
                  <NativeSelectOption key={r.id} value={r.id}>
                    {r.name} (/s/{r.code})
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            {!roomId && (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="m-code">Room link (optional)</Label>
              <Input
                id="m-code"
                placeholder="random, e.g. k7m2"
                pattern="[a-z0-9][a-z0-9\-]{1,38}[a-z0-9]"
                value={code}
                onChange={(e) => setCode(e.target.value.toLowerCase())}
              />
              <p className="text-xs text-muted-foreground">Viewers open /s/{code || "k7m2"}. Leave empty for a short random code.</p>
            </div>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => close(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={m.isPending}>
                Add machine
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function MachineCard({ m }: { m: Machine }) {
  const st = machineState(m);
  const l = load(m);
  return (
    <Card size="sm" className="gap-2 py-3">
      <CardHeader className="px-3">
        <CardTitle className="truncate text-sm">
          <Link to={`/admin/machines/${m.id}`} className="hover:underline">
            {m.name}
          </Link>
        </CardTitle>
        <CardDescription className="truncate text-xs">{m.roomName ? `Room: ${m.roomName}` : "No room"}</CardDescription>
        <CardAction>
          <StatusBadge tone={st.tone}>{st.label}</StatusBadge>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-1.5 px-3 text-xs text-muted-foreground">
        <p className="flex items-center gap-1.5">
          <UsersIcon className="size-3.5" />
          {watchingText(m)}
        </p>
        {m.sharingRoomName && (
          <p className="flex items-center gap-1.5">
            <ArrowRightLeftIcon className="size-3.5" /> Sharing to {m.sharingRoomName}
          </p>
        )}
        <p className="flex items-center gap-1.5">
          <Dot on={isOnline(m)} />
          {m.autoStart ? "Auto-start · " : ""}
          {isOnline(m) ? (l ?? "online") : `seen ${timeAgo(m.lastSeenAt)}`}
          {m.version ? ` · v${m.version}` : ""}
        </p>
      </CardContent>
    </Card>
  );
}

/** Enrolment link for the tray app's first-run setup (server address + ENROLL_KEY); shown when enrolment is on. */
function EnrollLinkCard() {
  const ov = useQuery({ queryKey: ["overview"], queryFn: () => api<Overview>("/api/admin/overview") });
  const link = ov.data?.enrollLink;
  if (!link) return null;
  return (
    <Card size="sm" className="mt-3">
      <CardHeader>
        <CardTitle>Set up a new PC</CardTitle>
        <CardDescription>Install the tray app, then paste this link into its setup window. The PC appears here by itself.</CardDescription>
        <CardAction>
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              void navigator.clipboard.writeText(link).then(
                () => toast.success("Enrol link copied"),
                () => toast.error("Could not copy"),
              )
            }
          >
            <CopyIcon /> Copy
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        <p className="truncate font-mono text-xs text-muted-foreground" title="Contains the enrolment key: share it only with staff who set up PCs">
          {link.replace(/#k=.*/, "#k=•••••••")}
        </p>
      </CardContent>
    </Card>
  );
}

export function MachinesPage() {
  const machines = useQuery({ queryKey: ["machines"], queryFn: () => api<Machine[]>("/api/admin/machines"), refetchInterval: 3000 });
  const [adding, setAdding] = useState(false);
  return (
    <AdminShell>
      <PageHeader
        title="Machines"
        description="Each machine runs the tray app and has a permanent link and QR code."
        actions={
          <Button onClick={() => setAdding(true)}>
            <PlusIcon /> Add machine
          </Button>
        }
      />
      {machines.isPending ? (
        <div className="grid gap-2 sm:grid-cols-2 md:grid-cols-1 lg:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} className="h-32" />
          ))}
        </div>
      ) : machines.data?.length ? (
        <div className="grid gap-2 sm:grid-cols-2 md:grid-cols-1 md:gap-3 lg:grid-cols-2 xl:grid-cols-3">
          {machines.data.map((m) => (
            <MachineCard key={m.id} m={m} />
          ))}
        </div>
      ) : (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <MonitorUpIcon />
            </EmptyMedia>
            <EmptyTitle>No machines yet</EmptyTitle>
            <EmptyDescription>Add a machine, then paste its config into the tray app (or let tray apps enrol with ENROLL_KEY).</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button onClick={() => setAdding(true)}>
              <PlusIcon /> Add machine
            </Button>
          </EmptyContent>
        </Empty>
      )}
      <EnrollLinkCard />
      <NewMachineDialog open={adding} onOpenChange={setAdding} />
    </AdminShell>
  );
}
