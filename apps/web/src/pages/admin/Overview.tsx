import { useQuery } from "@tanstack/react-query";
import { ArrowRightIcon, CpuIcon, MonitorPlayIcon, RadioIcon, UsersIcon } from "lucide-react";
import { Link } from "react-router";
import { AdminShell } from "@/components/admin-shell";
import { PageHeader } from "@/components/page-header";
import { RoomCard } from "@/components/room-card";
import { StatusBadge } from "@/components/status";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { api, type Overview, type Room } from "@/lib/api";

function Stat({ label, value, icon: Icon, hint }: { label: string; value: string | number; icon: typeof UsersIcon; hint?: string }) {
  return (
    <Card size="sm" className="gap-1 py-3">
      <CardContent className="flex items-start justify-between gap-2 px-3">
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">{label}</p>
          <p className="text-xl font-semibold tabular-nums md:text-2xl">{value}</p>
          {hint && <p className="truncate text-xs text-muted-foreground">{hint}</p>}
        </div>
        <Icon className="size-4 shrink-0 text-muted-foreground" />
      </CardContent>
    </Card>
  );
}

export function OverviewPage() {
  const ov = useQuery({ queryKey: ["overview"], queryFn: () => api<Overview>("/api/admin/overview"), refetchInterval: 3000 });
  const rooms = useQuery({ queryKey: ["rooms"], queryFn: () => api<Room[]>("/api/admin/rooms"), refetchInterval: 3000 });
  const live = (rooms.data ?? []).filter((r) => r.sources.laptop.online || r.sources.pc.online);

  return (
    <AdminShell>
      <PageHeader
        title="Overview"
        description="What is live right now and who is watching."
        actions={
          ov.data && (
            <StatusBadge tone={ov.data.relayOk ? "live" : "bad"}>{ov.data.relayOk ? "Relay connected" : "Relay unreachable"}</StatusBadge>
          )
        }
      />
      {ov.data && !ov.data.relayOk && (
        <Alert variant="destructive">
          <AlertTitle>The media relay is not answering</AlertTitle>
          <AlertDescription>Senders cannot go live and phones cannot play until MediaMTX is reachable from the app.</AlertDescription>
        </Alert>
      )}
      <div className="grid grid-cols-2 gap-2 md:gap-3 lg:grid-cols-4">
        {ov.data ? (
          <>
            <Stat label="Live rooms" value={`${ov.data.liveRooms} / ${ov.data.rooms}`} icon={RadioIcon} />
            <Stat label="Watching now" value={ov.data.viewers} icon={UsersIcon} hint={`${ov.data.sessions} active sessions`} />
            <Stat label="Senders online" value={`${ov.data.devicesOnline} / ${ov.data.devices}`} icon={CpuIcon} />
            <Stat
              label="Mode"
              value={ov.data.mode === "local" ? "Local" : "Cloud"}
              icon={MonitorPlayIcon}
              hint={ov.data.qrRotation ? "Rolling QR codes" : "Static QR codes"}
            />
          </>
        ) : (
          Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-[76px]" />)
        )}
      </div>
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold">Live now</h2>
        <Button variant="ghost" size="sm" nativeButton={false} render={<Link to="/admin/rooms" />}>
          All rooms <ArrowRightIcon />
        </Button>
      </div>
      {rooms.isPending ? (
        <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 3 }, (_, i) => (
            <Skeleton key={i} className="h-40" />
          ))}
        </div>
      ) : live.length ? (
        <div className="grid gap-2 md:grid-cols-2 md:gap-3 xl:grid-cols-3">
          {live.map((r) => (
            <RoomCard key={r.id} room={r} />
          ))}
        </div>
      ) : (
        <Card size="sm" className="py-6">
          <CardContent className="text-center text-sm text-muted-foreground">
            No room is live. Rooms go live as soon as a sender starts streaming.
          </CardContent>
        </Card>
      )}
    </AdminShell>
  );
}
