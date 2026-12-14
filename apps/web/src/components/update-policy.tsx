import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { api, type Machine } from "@/lib/api";

type Policy = "stable" | "beta" | "hold";

const current = (d: Machine): Policy => (d.updateHold || d.updatePin ? "hold" : d.updateChannel);

/** Sender auto-update policy: stable channel, beta channel, or hold at the installed version. */
export function UpdatePolicySelect({ device, className }: { device: Machine; className?: string }) {
  const qc = useQueryClient();
  const m = useMutation({
    mutationFn: (p: Policy) =>
      api<Machine>(`/api/admin/machines/${device.id}`, {
        method: "PATCH",
        json:
          p === "hold"
            ? { updateHold: true, updatePin: device.version ?? null }
            : { updateChannel: p, updateHold: false, updatePin: null },
      }),
    onSuccess: () => {
      toast.success("Update policy saved");
      void qc.invalidateQueries({ queryKey: ["machines"] });
      void qc.invalidateQueries({ queryKey: ["machine", device.id] });
    },
    onError: () => toast.error("Could not save the update policy"),
  });
  return (
    <NativeSelect
      aria-label={`Updates for ${device.name}`}
      value={m.isPending && m.variables ? m.variables : current(device)}
      disabled={m.isPending || Boolean(device.revokedAt)}
      onChange={(e) => m.mutate(e.target.value as Policy)}
      className={className}
      size="sm"
    >
      <NativeSelectOption value="stable">Stable updates</NativeSelectOption>
      <NativeSelectOption value="beta">Beta updates</NativeSelectOption>
      <NativeSelectOption value="hold">{device.updatePin ? `Hold at v${device.updatePin}` : "Hold version"}</NativeSelectOption>
    </NativeSelect>
  );
}

const IDLE_CHOICES = [5, 10, 30, 60];
const WINDOW_CHOICES = ["00:00-02:00", "01:00-03:00", "02:00-04:00", "03:00-05:00", "04:00-06:00", "22:00-24:00"];
const windowText = (w: string | null) => (w ? w.replace("-", "–") : "off");
const idleText = (n: number | null) => (n ? `${n} min` : "off");

/**
 * When a machine that is sharing applies a staged update: after N minutes without viewers, or inside a nightly window
 * (its local time), whichever comes first. "Default" follows the server's UPDATE_IDLE_MINUTES / UPDATE_WINDOW.
 */
export function UpdateWhenSelects({ device }: { device: Machine }) {
  const qc = useQueryClient();
  const m = useMutation({
    mutationFn: (json: { updateIdleMinutes?: number | null; updateWindow?: string | null }) =>
      api<Machine>(`/api/admin/machines/${device.id}`, { method: "PATCH", json }),
    onSuccess: () => {
      toast.success("Update timing saved");
      void qc.invalidateQueries({ queryKey: ["machines"] });
      void qc.invalidateQueries({ queryKey: ["machine", device.id] });
    },
    onError: () => toast.error("Could not save the update timing"),
  });
  const d = device.updateDefaults;
  const idle = device.updateIdleMinutes;
  const win = device.updateWindow;
  const disabled = m.isPending || Boolean(device.revokedAt);
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1.5 text-sm">
        <span className="text-muted-foreground">Update when unwatched</span>
        <NativeSelect
          aria-label={`Update ${device.name} after minutes without viewers`}
          value={idle === null ? "default" : String(idle)}
          disabled={disabled}
          onChange={(e) => m.mutate({ updateIdleMinutes: e.target.value === "default" ? null : Number(e.target.value) })}
          className="ml-auto w-52 shrink-0"
          size="sm"
        >
          <NativeSelectOption value="default">Default ({idleText(d.idleMinutes || null)})</NativeSelectOption>
          {[...new Set([...IDLE_CHOICES, ...(idle ? [idle] : [])])].map((n) => (
            <NativeSelectOption key={n} value={String(n)}>
              After {n} min
            </NativeSelectOption>
          ))}
          <NativeSelectOption value="0">Never</NativeSelectOption>
        </NativeSelect>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1.5 text-sm">
        <span className="text-muted-foreground">Nightly update window</span>
        <NativeSelect
          aria-label={`Nightly update window for ${device.name}`}
          value={win ?? "default"}
          disabled={disabled}
          onChange={(e) => m.mutate({ updateWindow: e.target.value === "default" ? null : e.target.value })}
          className="ml-auto w-52 shrink-0"
          size="sm"
        >
          <NativeSelectOption value="default">Default ({windowText(d.window === "off" ? null : d.window)})</NativeSelectOption>
          {[...new Set([...WINDOW_CHOICES, ...(win && win !== "off" ? [win] : [])])].map((w) => (
            <NativeSelectOption key={w} value={w}>
              {windowText(w)}
            </NativeSelectOption>
          ))}
          <NativeSelectOption value="off">Off</NativeSelectOption>
        </NativeSelect>
      </div>
    </>
  );
}
