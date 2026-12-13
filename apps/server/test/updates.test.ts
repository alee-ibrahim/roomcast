import { describe, expect, it } from "vitest";
import { updateWhen } from "../src/updates.ts";

const defaults = { idleMinutes: 10, window: "03:00-05:00" };

describe("updateWhen", () => {
  it("uses the server defaults when the machine has no override", () => {
    expect(updateWhen(defaults, { update_idle_minutes: null, update_window: null })).toEqual({
      idleMinutes: 10,
      window: "03:00-05:00",
    });
  });

  it("applies per-machine overrides; 0 and 'off' switch a rule off", () => {
    expect(updateWhen(defaults, { update_idle_minutes: 30, update_window: "22:00-02:00" })).toEqual({
      idleMinutes: 30,
      window: "22:00-02:00",
    });
    expect(updateWhen(defaults, { update_idle_minutes: 0, update_window: "off" })).toEqual({ idleMinutes: null, window: null });
  });

  it("treats an off server default as no rule", () => {
    expect(updateWhen({ idleMinutes: 0, window: "off" }, { update_idle_minutes: null, update_window: null })).toEqual({
      idleMinutes: null,
      window: null,
    });
  });
});
