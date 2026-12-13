import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MonitorPlayIcon, PlusIcon } from "lucide-react";
import { type FormEvent, useState } from "react";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { AdminShell } from "@/components/admin-shell";
import { PageHeader } from "@/components/page-header";
import { RoomCard } from "@/components/room-card";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError, api, type Room } from "@/lib/api";

const slugify = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);

export function NewRoomDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [touched, setTouched] = useState(false);
  const m = useMutation({
    mutationFn: () => api<Room>("/api/admin/rooms", { method: "POST", json: { name, slug } }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["rooms"] });
      onOpenChange(false);
      setName("");
      setSlug("");
      setTouched(false);
      navigate(`/admin/rooms/${r.id}`);
    },
    onError: (e) => toast.error(e instanceof ApiError && e.code === "slug_taken" ? "That address is already used" : "Could not create the room"),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    m.mutate();
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={submit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>New room</DialogTitle>
            <DialogDescription>Each room has its own QR code and one laptop and one media PC sender.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="room-name">Name</Label>
            <Input
              id="room-name"
              required
              maxLength={80}
              placeholder="Main Hall"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (!touched) setSlug(slugify(e.target.value));
              }}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="room-slug">Address</Label>
            <Input
              id="room-slug"
              required
              pattern="[a-z0-9][a-z0-9\-]{0,38}[a-z0-9]"
              placeholder="main-hall"
              value={slug}
              onChange={(e) => {
                setTouched(true);
                setSlug(e.target.value.toLowerCase());
              }}
            />
            <p className="text-xs text-muted-foreground">Viewers open /r/{slug || "main-hall"}. Lowercase letters, digits and dashes.</p>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={m.isPending}>
              Create room
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function RoomsPage() {
  const rooms = useQuery({ queryKey: ["rooms"], queryFn: () => api<Room[]>("/api/admin/rooms"), refetchInterval: 3000 });
  const [creating, setCreating] = useState(false);
  return (
    <AdminShell>
      <PageHeader
        title="Rooms"
        description="Switch what phones show and open a room for its QR code, senders and viewers."
        actions={
          <Button onClick={() => setCreating(true)}>
            <PlusIcon /> New room
          </Button>
        }
      />
      {rooms.isPending ? (
        <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} className="h-40" />
          ))}
        </div>
      ) : rooms.data?.length ? (
        <div className="grid gap-2 md:grid-cols-2 md:gap-3 xl:grid-cols-3">
          {rooms.data.map((r) => (
            <RoomCard key={r.id} room={r} />
          ))}
        </div>
      ) : (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <MonitorPlayIcon />
            </EmptyMedia>
            <EmptyTitle>No rooms yet</EmptyTitle>
            <EmptyDescription>Create a room, then add its laptop and media PC senders.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button onClick={() => setCreating(true)}>
              <PlusIcon /> New room
            </Button>
          </EmptyContent>
        </Empty>
      )}
      <NewRoomDialog open={creating} onOpenChange={setCreating} />
    </AdminShell>
  );
}
