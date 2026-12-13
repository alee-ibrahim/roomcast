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
