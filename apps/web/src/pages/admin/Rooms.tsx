import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DoorOpenIcon, MonitorUpIcon, PlusIcon, UsersIcon } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Link, useNavigate } from "react-router";
import { toast } from "sonner";
import { AdminShell } from "@/components/admin-shell";
import { PageHeader } from "@/components/page-header";
import { StatusBadge } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError, api, type Room } from "@/lib/api";

export function RoomCard({ r }: { r: Room }) {
  return (
    <Card size="sm" className="gap-2 py-3">
      <CardHeader className="px-3">
        <CardTitle className="truncate text-sm">
          <Link to={`/admin/rooms/${r.id}`} className="hover:underline">
            {r.name}
          </Link>
        </CardTitle>
        <CardDescription className="truncate font-mono text-xs">
          /s/{r.code}
          {r.qr.code ? ` · PIN ${r.qr.code}` : ""}
        </CardDescription>
        <CardAction>
          <StatusBadge tone={r.online ? "live" : "off"}>{r.online ? "Live" : "Idle"}</StatusBadge>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-1.5 px-3 text-xs text-muted-foreground">
        <p className="flex items-center gap-1.5">
          <UsersIcon className="size-3.5" />
          {r.viewers} watching{r.online && r.sourceName ? ` · showing ${r.sourceName}` : ""}
        </p>
        <p className="flex items-center gap-1.5 truncate">
          <MonitorUpIcon className="size-3.5 shrink-0" />
          <span className="truncate">{r.members.length ? r.members.map((m) => m.name).join(", ") : "No machines"}</span>
        </p>
      </CardContent>
    </Card>
  );
}

function NewRoomDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const m = useMutation({
    mutationFn: () => api<Room>("/api/admin/rooms", { method: "POST", json: { name, ...(code ? { code } : {}) } }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["rooms"] });
      toast.success("Room added");
      onOpenChange(false);
      navigate(`/admin/rooms/${r.id}`);
    },
    onError: (err) => toast.error(err instanceof ApiError && err.status === 409 ? "That link is taken" : "Could not add the room"),
  });
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    m.mutate();
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={submit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>Add room</DialogTitle>
            <DialogDescription>A room has its own link, QR and PIN. Put machines in it from their machine page.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="room-name">Name</Label>
            <Input id="room-name" required maxLength={80} placeholder="Main Hall" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="room-code">Link (optional)</Label>
            <Input id="room-code" placeholder="main-hall" value={code} onChange={(e) => setCode(e.target.value.toLowerCase())} />
            <span className="text-xs text-muted-foreground">Leave empty for a short random link.</span>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={m.isPending}>
              Add room
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function RoomsPage() {
  const rooms = useQuery({ queryKey: ["rooms"], queryFn: () => api<Room[]>("/api/admin/rooms"), refetchInterval: 3000 });
  const [adding, setAdding] = useState(false);
  return (
    <AdminShell>
      <PageHeader
        title="Rooms"
        description="Each room has a link, QR and PIN; its machines share into it."
        actions={
          <Button onClick={() => setAdding(true)}>
            <PlusIcon /> Add room
          </Button>
        }
      />
      {rooms.isPending ? (
        <div className="grid gap-2 sm:grid-cols-2 md:grid-cols-1 lg:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} className="h-28" />
          ))}
        </div>
      ) : rooms.data?.length ? (
        <div className="grid gap-2 sm:grid-cols-2 md:grid-cols-1 md:gap-3 lg:grid-cols-2 xl:grid-cols-3">
          {rooms.data.map((r) => (
            <RoomCard key={r.id} r={r} />
          ))}
        </div>
      ) : (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <DoorOpenIcon />
            </EmptyMedia>
            <EmptyTitle>No rooms yet</EmptyTitle>
            <EmptyDescription>A PC that is set up gets its own room; add rooms here for shared spaces.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button onClick={() => setAdding(true)}>
              <PlusIcon /> Add room
            </Button>
          </EmptyContent>
        </Empty>
      )}
      <NewRoomDialog open={adding} onOpenChange={setAdding} />
    </AdminShell>
  );
}
