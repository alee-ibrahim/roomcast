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
import { api, type ViewerSession } from "@/lib/api";
import { deviceKind, kbps, ms, pct, timeAgo, timeLeft } from "@/lib/format";

export function SessionsPage() {
  const qc = useQueryClient();
  const sessions = useQuery({ queryKey: ["sessions"], queryFn: () => api<ViewerSession[]>("/api/admin/sessions"), refetchInterval: 5000 });
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const list = sessions.data ?? [];
  const revoke = (s: ViewerSession) =>
    setConfirm({
      title: "Remove this viewer?",
      description: "Their stream stops now; they can rejoin only by scanning the QR code again.",
      action: "Remove",
      destructive: true,
      onConfirm: () =>
        void api(`/api/admin/sessions/${s.id}`, { method: "DELETE" })
          .then(() => {
            toast.success("Viewer removed");
            void qc.invalidateQueries({ queryKey: ["sessions"] });
          })
          .catch(() => toast.error("Could not remove the viewer")),
    });

  return (
    <AdminShell>
      <PageHeader title="Viewers" description="Active viewer sessions in every room, with their latest playback stats." />
      {sessions.isPending ? (
        <Skeleton className="h-64" />
      ) : !list.length ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <UsersIcon />
            </EmptyMedia>
            <EmptyTitle>Nobody is watching</EmptyTitle>
            <EmptyDescription>Viewers appear here after they scan a room's QR code.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <>
          <div className="flex flex-col gap-2 md:hidden">
            {list.map((s) => (
              <Card key={s.id} size="sm" className="py-3">
                <CardContent className="flex items-start gap-2 px-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">
                      {deviceKind(s.userAgent)} · <span className="font-normal">{s.roomName}</span>
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Latency {ms(s.stats?.latencyMs)} · loss {pct(s.stats?.lossPct)} · {kbps(s.stats?.kbps)}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Joined {timeAgo(s.createdAt)} · ends in {timeLeft(s.expiresAt)}
                    </p>
                  </div>
                  <Button variant="ghost" size="icon-sm" aria-label="Remove viewer" onClick={() => revoke(s)}>
                    <XIcon />
                  </Button>
                </CardContent>
              </Card>
            ))}
          </div>
          <Card className="hidden py-0 md:flex">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Viewer</TableHead>
                  <TableHead>Room</TableHead>
                  <TableHead className="text-right">Latency</TableHead>
                  <TableHead className="text-right">Loss</TableHead>
                  <TableHead className="text-right">Bitrate</TableHead>
                  <TableHead>Joined</TableHead>
                  <TableHead>Ends in</TableHead>
                  <TableHead className="w-12 pr-4" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.map((s) => (
                  <TableRow key={s.id}>
                    <TableCell className="pl-4">
                      <span className="font-medium">{deviceKind(s.userAgent)}</span>
                      <span className="ml-1.5 font-mono text-xs text-muted-foreground">{s.ip}</span>
                    </TableCell>
                    <TableCell>
                      <Link to={`/admin/rooms/${s.roomId}`} className="hover:underline">
                        {s.roomName}
                      </Link>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{ms(s.stats?.latencyMs)}</TableCell>
                    <TableCell className="text-right tabular-nums">{pct(s.stats?.lossPct)}</TableCell>
                    <TableCell className="text-right tabular-nums">{kbps(s.stats?.kbps)}</TableCell>
                    <TableCell className="text-muted-foreground">{timeAgo(s.createdAt)}</TableCell>
                    <TableCell className="text-muted-foreground">{timeLeft(s.expiresAt)}</TableCell>
                    <TableCell className="pr-4">
                      <Button variant="ghost" size="icon-sm" aria-label="Remove viewer" onClick={() => revoke(s)}>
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
