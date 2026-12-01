import { expect, it, vi } from "vite-plus/test";

import * as HostProcess from "./HostProcess.ts";

it.skipIf(HostProcess.Platform.defaultValue() === "linux")(
  "does not ask Node for a diagnostic report to find the libc off Linux",
  () => {
    const getReport = vi.spyOn(process.report, "getReport");
    try {
      expect(HostProcess.LinuxLibc.defaultValue()).toBe("gnu");
      expect(getReport).not.toHaveBeenCalled();
    } finally {
      getReport.mockRestore();
    }
  },
);
