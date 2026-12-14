import { XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { Viewer, ViewerSummary } from "@/lib/api";
import { deviceKind, kbps, layerLabel, ms, pct, timeAgo } from "@/lib/format";

export function Tile({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-muted/60 px-3 py-2">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-base font-semibold tabular-nums">{value}</p>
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

/** Viewers of a room: summary tiles and the list (disconnect one). */
export function ViewersCard({
  count,
  summary,
  viewers,
  onRemove,
}: {
  count: number;
  summary: ViewerSummary;
  viewers: Viewer[];
  onRemove: (v: Viewer) => void;
}) {
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>Viewers</CardTitle>
        <CardDescription>
          {count} watching · quality {Object.entries(summary.layers).map(([l, n]) => `${layerLabel(l)} ${n}`).join(", ") || "–"}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
          <Tile label="Latency avg" value={ms(summary.latencyAvgMs)} />
          <Tile label="Latency p95" value={ms(summary.latencyP95Ms)} />
          <Tile label="RTT avg" value={ms(summary.rttAvgMs)} />
          <Tile label="Loss avg" value={pct(summary.lossAvgPct)} />
          <Tile label="Bitrate avg" value={kbps(summary.kbpsAvg)} />
          <Tile label="Reconnects" value={String(summary.reconnects)} />
        </div>
        {viewers.length ? (
          <ViewerList viewers={viewers} onRemove={onRemove} />
        ) : (
          <p className="py-4 text-center text-sm text-muted-foreground">Nobody is watching.</p>
        )}
      </CardContent>
    </Card>
  );
}
