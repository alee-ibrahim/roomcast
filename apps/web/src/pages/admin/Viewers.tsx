import { useQuery, useQueryClient } from "@tanstack/react-query";
import { UsersIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { AdminShell } from "@/components/admin-shell";
import { ConfirmDialog, type ConfirmRequest } from "@/components/confirm-dialog";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, type Viewer } from "@/lib/api";
import { deviceKind, kbps, layerLabel, ms, pct, timeAgo } from "@/lib/format";

/** Everyone watching right now (viewers that reported playback stats in the last 30 s). */
export function ViewersPage() {
  const qc = useQueryClient();
  const viewers = useQuery({ queryKey: ["viewers"], queryFn: () => api<Viewer[]>("/api/admin/viewers"), refetchInterval: 5000 });
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const list = viewers.data ?? [];
  const revoke = (v: Viewer) =>
    setConfirm({
      title: "Disconnect this viewer?",
      description: "Their stream stops now.",
      action: "Disconnect",
      destructive: true,
      onConfirm: () =>
        void api(`/api/admin/viewers/${v.id}`, { method: "DELETE" })
          .then(() => {
            toast.success("Viewer disconnected");
            void qc.invalidateQueries({ queryKey: ["viewers"] });
          })
          .catch(() => toast.error("Could not disconnect the viewer")),
    });

  return (
    <AdminShell>
      <PageHeader title="Viewers" description="Phones watching right now, with the quality and delay each one gets." />
      {viewers.isPending ? (
        <Skeleton className="h-64" />
      ) : !list.length ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <UsersIcon />
            </EmptyMedia>
            <EmptyTitle>Nobody is watching</EmptyTitle>
            <EmptyDescription>Viewers appear here while they have a shared screen open.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <>
          <div className="flex flex-col gap-2 lg:hidden">
            {list.map((v) => (
              <Card key={v.id} size="sm" className="py-3">
                <CardContent className="flex items-start gap-2 px-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">
                      {deviceKind(v.userAgent)} · <span className="font-normal">{v.channelName}</span>
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {layerLabel(v.stats.layer)}
                      {v.stats.route === "relay" ? " · via TURN" : ""} · latency {ms(v.stats.latencyMs)} · loss {pct(v.stats.lossPct)} · {kbps(v.stats.kbps)}
                    </p>
                    <p className="text-xs text-muted-foreground">Watching since {timeAgo(v.firstSeenAt)}</p>
                  </div>
                  <Button variant="ghost" size="icon-sm" aria-label="Disconnect viewer" onClick={() => revoke(v)}>
                    <XIcon />
                  </Button>
                </CardContent>
              </Card>
            ))}
          </div>
          <Card className="hidden py-0 lg:flex">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Viewer</TableHead>
                  <TableHead>Channel</TableHead>
                  <TableHead>Quality</TableHead>
                  <TableHead className="text-right">Latency</TableHead>
                  <TableHead className="text-right">Loss</TableHead>
                  <TableHead className="text-right">Bitrate</TableHead>
                  <TableHead className="hidden xl:table-cell">Since</TableHead>
                  <TableHead className="w-12 pr-4" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.map((v) => (
                  <TableRow key={v.id}>
                    <TableCell className="pl-4">
                      <span className="font-medium">{deviceKind(v.userAgent)}</span>
                      <span className="ml-1.5 font-mono text-xs text-muted-foreground">{v.ip}</span>
                    </TableCell>
                    <TableCell>
                      <Link to={`/admin/machines/${v.machineId}`} className="hover:underline">
                        {v.channelName}
                      </Link>
                    </TableCell>
                    <TableCell>{layerLabel(v.stats.layer)}</TableCell>
                    <TableCell className="text-right tabular-nums">{ms(v.stats.latencyMs)}</TableCell>
                    <TableCell className="text-right tabular-nums">{pct(v.stats.lossPct)}</TableCell>
                    <TableCell className="text-right tabular-nums">{kbps(v.stats.kbps)}</TableCell>
                    <TableCell className="hidden text-muted-foreground xl:table-cell">{timeAgo(v.firstSeenAt)}</TableCell>
                    <TableCell className="pr-4">
                      <Button variant="ghost" size="icon-sm" aria-label="Disconnect viewer" onClick={() => revoke(v)}>
                        <XIcon />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        </>
      )}
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
    </AdminShell>
  );
}
