import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import {
  GROUPS_CHANGED_CHANNEL,
  NO_GROUP_FILTER,
  isTrackerProjectVisible,
  type GroupFilter,
  type GroupsRpcContract,
} from "./contract.js";

// Shared across mounts so a reopened panel filters at once instead of
// flashing every project while the first request runs.
let lastFilter: GroupFilter | undefined;

export interface GroupFilterState {
  /** Undefined until the first answer arrives. */
  filter: GroupFilter | undefined;
  isVisible: (project: { linkedBbProjectId: string | null }) => boolean;
}

export function useGroupFilter(): GroupFilterState {
  const rpc = useRpc<GroupsRpcContract>();
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const [filter, setFilter] = useState<GroupFilter | undefined>(lastFilter);
  const seqRef = useRef(0);

  const refresh = useCallback(() => {
    const seq = ++seqRef.current;
    rpcRef.current
      .call("groupFilter", null)
      .catch(() => NO_GROUP_FILTER)
      .then((next) => {
        if (seq !== seqRef.current) return;
        lastFilter = next;
        setFilter(next);
      });
  }, []);

  useEffect(() => {
    refresh();
    return () => {
      seqRef.current += 1;
    };
  }, [refresh]);
  const connectionState = useRealtimeConnectionState();
  const previousConnectionState = useRef(connectionState);
  useEffect(() => {
    const reconnected =
      previousConnectionState.current !== "connected" &&
      connectionState === "connected";
    previousConnectionState.current = connectionState;
    if (reconnected) refresh();
  }, [connectionState, refresh]);
  useRealtime(GROUPS_CHANGED_CHANNEL, refresh);

  const isVisible = useMemo(() => {
    const hidden = new Set(filter?.hiddenBbProjectIds ?? []);
    return (project: { linkedBbProjectId: string | null }) =>
      isTrackerProjectVisible(project, hidden);
  }, [filter]);
  return { filter, isVisible };
}
