import { useQuery } from "@tanstack/react-query";
import { CpuIcon, LaptopIcon, MonitorIcon } from "lucide-react";
import { Link } from "react-router";
import { AdminShell } from "@/components/admin-shell";
import { PageHeader } from "@/components/page-header";
import { Dot, StatusBadge } from "@/components/status";
import { Card, CardContent } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { UpdatePolicySelect } from "@/components/update-policy";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, type Device } from "@/lib/api";
import { sourceLabel, timeAgo } from "@/lib/format";

/** "GPU 6 % · CPU 2 % · 5 ms" from the sender's heartbeat. */
const load = (d: Device) => {
  const st = d.stats;
  if (!st || !isOnline(d)) return "–";
  const parts = [
    typeof st.gpuEncodePct === "number" ? `GPU ${Math.round(st.gpuEncodePct)} %` : null,
    typeof st.cpuPct === "number" ? `CPU ${st.cpuPct.toFixed(1)} %` : null,
    typeof st.encodeMs === "number" ? `${st.encodeMs.toFixed(1)} ms` : null,
  ].filter(Boolean);
  return parts.join(" · ") || "–";
};

const isOnline = (d: Device) => !d.revokedAt && d.lastSeenAt !== null && Date.now() - new Date(d.lastSeenAt).getTime() < 120_000;

function State({ d }: { d: Device }) {
  if (d.revokedAt) return <StatusBadge tone="off">Revoked</StatusBadge>;
  return isOnline(d) ? <StatusBadge tone="live">Online</StatusBadge> : <StatusBadge tone="warn">Offline</StatusBadge>;
}

export function DevicesPage() {
  const devices = useQuery({ queryKey: ["devices"], queryFn: () => api<Device[]>("/api/admin/devices"), refetchInterval: 5000 });
  const list = devices.data ?? [];
  return (
    <AdminShell>
      <PageHeader title="Senders" description="The tray app on each room's laptop and media PC: status, version and auto-update policy." />
      {devices.isPending ? (
        <Skeleton className="h-64" />
      ) : !list.length ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <CpuIcon />
            </EmptyMedia>
            <EmptyTitle>No senders yet</EmptyTitle>
            <EmptyDescription>Open a room and add its laptop and media PC.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <>
          <div className="flex flex-col gap-2 md:hidden">
            {list.map((d) => {
              const Icon = d.source === "pc" ? MonitorIcon : LaptopIcon;
              return (
                <Card key={d.id} size="sm" className="gap-2 py-3">
                  <CardContent className="flex items-center gap-3 px-3">
                    <Icon className="size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{d.name}</p>
                      <p className="truncate text-xs text-muted-foreground">
                        <Link to={`/admin/rooms/${d.roomId}`} className="underline-offset-2 hover:underline">
                          {d.roomName}
                        </Link>{" "}
                        · seen {timeAgo(d.lastSeenAt)}
                      </p>
                    </div>
                    <State d={d} />
                  </CardContent>
                  <CardContent className="flex items-center justify-between gap-2 px-3">
                    <span className="min-w-0 truncate text-xs text-muted-foreground">
                      {d.version ? `v${d.version}` : "version unknown"} · {load(d)}
                    </span>
                    <UpdatePolicySelect device={d} className="w-44" />
                  </CardContent>
                </Card>
              );
            })}
          </div>
          <Card className="hidden py-0 md:flex">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Sender</TableHead>
                  <TableHead>Room</TableHead>
                  <TableHead className="hidden lg:table-cell">Machine</TableHead>
                  <TableHead className="hidden lg:table-cell">Last seen</TableHead>
                  <TableHead>Load</TableHead>
                  <TableHead className="hidden xl:table-cell">Address</TableHead>
                  <TableHead>Version</TableHead>
                  <TableHead>Updates</TableHead>
                  <TableHead className="pr-4">State</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.map((d) => (
                  <TableRow key={d.id}>
                    <TableCell className="pl-4">
                      <span className="flex items-center gap-2 font-medium">
                        <Dot on={isOnline(d)} /> {d.name}
                      </span>
                    </TableCell>
                    <TableCell>
                      <Link to={`/admin/rooms/${d.roomId}`} className="hover:underline">
                        {d.roomName}
                      </Link>
                    </TableCell>
                    <TableCell className="hidden lg:table-cell">{sourceLabel(d.source)}</TableCell>
                    <TableCell className="hidden text-muted-foreground lg:table-cell">{timeAgo(d.lastSeenAt)}</TableCell>
                    <TableCell className="text-xs whitespace-nowrap tabular-nums">{load(d)}</TableCell>
                    <TableCell className="hidden font-mono text-xs text-muted-foreground xl:table-cell">{d.lastIp ?? "–"}</TableCell>
                    <TableCell className="font-mono text-xs">{d.version ?? "–"}</TableCell>
                    <TableCell>
                      <UpdatePolicySelect device={d} className="w-40" />
                    </TableCell>
                    <TableCell className="pr-4">
                      <State d={d} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        </>
      )}
    </AdminShell>
  );
}
