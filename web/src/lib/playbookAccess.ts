import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { users } from "./client";
import { playbookAccessKey } from "./permissions";

/**
 * AccessDraft is a playbook's rule as its editor holds it: who in Podium may run it, and what it
 * does for somebody without a Podium account. It is saved with the playbook, by Save playbook.
 */
export type AccessDraft = {
  restricted: boolean;
  /** Role id to "use" or "edit". */
  grants: Record<string, string>;
  /** "", "refuse", "podium" or "service" (internal/server/store). */
  outsiders: string;
  /** The service account a "service" rule runs as. */
  runAs: string;
};

/** sortedGrants drops "none" and orders the keys, so two equal sets compare equal. */
export function sortedGrants(grants: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(grants).sort()) {
    if (grants[k] === "use" || grants[k] === "edit") out[k] = grants[k];
  }
  return out;
}

/**
 * usePlaybookAccess is one playbook's stored rule and the editor's unsaved changes to it. save
 * writes only the parts that changed: who may run it, and what it does for people outside
 * Podium, are separate calls, so one never resets the other.
 */
export function usePlaybookAccess(playbook: string | undefined) {
  const qc = useQueryClient();
  const query = useQuery({ queryKey: playbookAccessKey, queryFn: () => users.listPlaybookAccess({}) });
  const row = playbook ? query.data?.access.find((a) => a.playbook === playbook) : undefined;
  const saved: AccessDraft = {
    restricted: row?.restricted ?? false,
    grants: sortedGrants(row?.grants ?? {}),
    outsiders: row?.outsiders ?? "",
    runAs: row?.runAs ?? "",
  };
  const [edited, setEdited] = useState<AccessDraft | null>(null);
  const draft = edited ?? saved;
  const runAs = draft.outsiders === "service" ? draft.runAs : "";
  const accessDirty =
    draft.restricted !== saved.restricted || JSON.stringify(sortedGrants(draft.grants)) !== JSON.stringify(saved.grants);
  const outsidersDirty = draft.outsiders !== saved.outsiders || runAs !== saved.runAs;
  const problem =
    draft.outsiders === "service" && draft.runAs === ""
      ? "Pick the service account it runs as for people without a Podium account."
      : "";

  return {
    query,
    saved,
    draft,
    dirty: accessDirty || outsidersDirty,
    problem,
    update: (patch: Partial<AccessDraft>) => setEdited({ ...draft, ...patch }),
    /** save writes what changed for the playbook named name, which may be a new one's. */
    save: async (name: string) => {
      if (accessDirty) {
        await users.setPlaybookAccess({
          access: { playbook: name, restricted: draft.restricted, grants: sortedGrants(draft.grants) },
        });
      }
      if (outsidersDirty) {
        await users.setPlaybookOutsiders({ playbook: name, outsiders: draft.outsiders, runAs });
      }
      if (accessDirty || outsidersDirty) {
        await qc.invalidateQueries({ queryKey: playbookAccessKey });
        setEdited(null);
      }
    },
  };
}

export type PlaybookAccessState = ReturnType<typeof usePlaybookAccess>;
