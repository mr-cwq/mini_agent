import type { Approver } from "@mini-agent/core";

/** Approves each state-changing call once; eval runs are unattended. */
export const allowOnceApprover: Approver = {
  async request() {
    return { scope: "once" };
  },
};
