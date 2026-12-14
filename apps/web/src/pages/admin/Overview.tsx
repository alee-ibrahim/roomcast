import { useQuery } from "@tanstack/react-query";
import { ArrowRightIcon, MonitorUpIcon, RadioIcon, ServerIcon, UsersIcon } from "lucide-react";
import { Link } from "react-router";
import { AdminShell } from "@/components/admin-shell";
import { PageHeader } from "@/components/page-header";
import { StatusBadge } from "@/components/status";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { api, type Machine, type Overview } from "@/lib/api";
import { MachineCard } from "./Machines";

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
  const machines = useQuery({ queryKey: ["machines"], queryFn: () => api<Machine[]>("/api/admin/machines"), refetchInterval: 3000 });
  const live = (machines.data ?? []).filter((m) => m.live);

  return (
    <AdminShell>
      <PageHeader
        title="Overview"
        description="Who is sharing right now and how many phones are watching."
        actions={
          ov.data && <StatusBadge tone={ov.data.relayOk ? "live" : "bad"}>{ov.data.relayOk ? "Relay connected" : "Relay unreachable"}</StatusBadge>
        }
      />
      {ov.data && !ov.data.relayOk && (
        <Alert variant="destructive">
          <AlertTitle>The media relay is not answering</AlertTitle>
          <AlertDescription>Machines cannot share and phones cannot play until the LiveKit server is reachable from the app.</AlertDescription>
        </Alert>
      )}
      <div className="grid grid-cols-2 gap-2 md:gap-3 lg:grid-cols-4">
        {ov.data ? (
          <>
            <Stat label="Sharing now" value={ov.data.liveShares} icon={RadioIcon} />
            <Stat label="Watching now" value={ov.data.viewers} icon={UsersIcon} />
            <Stat label="Machines online" value={`${ov.data.machinesOnline} / ${ov.data.machines}`} icon={MonitorUpIcon} />
            <Stat
              label="Server"
              value={ov.data.mode === "local" ? "Local" : "Cloud"}
              icon={ServerIcon}
              hint={ov.data.accessMode === "pairing" ? "Pairing codes" : "Open links"}
            />
          </>
        ) : (
          Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-[76px]" />)
        )}
      </div>
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold">Sharing now</h2>
        <Button variant="ghost" size="sm" nativeButton={false} render={<Link to="/admin/machines" />}>
          All machines <ArrowRightIcon />
        </Button>
      </div>
      {machines.isPending ? (
        <div className="grid gap-2 sm:grid-cols-2 md:grid-cols-1 lg:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 3 }, (_, i) => (
            <Skeleton key={i} className="h-32" />
          ))}
        </div>
      ) : live.length ? (
        <div className="grid gap-2 sm:grid-cols-2 md:grid-cols-1 md:gap-3 lg:grid-cols-2 xl:grid-cols-3">
          {live.map((m) => (
            <MachineCard key={m.id} m={m} />
          ))}
        </div>
      ) : (
        <Card size="sm" className="py-6">
          <CardContent className="text-center text-sm text-muted-foreground">Nobody is sharing. Shares appear here as soon as a machine goes live.</CardContent>
        </Card>
      )}
    </AdminShell>
  );
}
