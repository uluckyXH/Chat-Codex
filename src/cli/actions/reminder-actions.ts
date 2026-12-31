import fs from "node:fs";
import path from "node:path";
import { GroupAccessService } from "../../group-access/service.js";
import { ReminderManager } from "../../reminders/manager.js";
import { localReminderPanel, matchesReminderOwner, type ReminderPanel } from "../../reminders/panel.js";
import { ReminderStore } from "../../reminders/store.js";
import { FileStateStore } from "../../state/file-state-store.js";
import type { ChannelActions } from "./channel-actions.js";

export const reminderFile = (root: string) => path.join(root, "reminders.sqlite");

/** A launcher never runs the scheduler. A queued resend is claimed by the
 * normal service after its own authorization check, even across restarts. */
export function launcherReminderPanel(channels: ChannelActions, cwd: string): ReminderPanel {
  const rootDir = channels.configStore.bridgeDir;
  const file = reminderFile(rootDir);
  function access<T>(readOnly: boolean, empty: T, run: (panel: ReminderPanel) => T): T {
    if (!fs.existsSync(file)) return empty;
    const store = new ReminderStore(file, { readOnly });
    try {
      let state: FileStateStore | undefined;
      const current = () => state ??= new FileStateStore({ rootDir });
      return run(localReminderPanel({
        manager: new ReminderManager(store),
        cwd,
        chatName: d => current().getTrustedRoute(d.routeKey)?.displayName,
        authorize: d => {
          const record = channels.listChannelInstances().find(c => c.id === d.channelId);
          if (!record || !channels.reminderEnabled(d)) return false;
          const groups = new GroupAccessService({ state: current() });
          return matchesReminderOwner(d, current().currentPairing(d.routeKey), channels.createRuntimeAdapter(record),
            (route, actor) => !groups.error() && groups.canManage(route, actor).allowed);
        },
      }));
    } finally {
      store.close();
    }
  }
  return {
    list: includeCancelled => access(true, [], panel => panel.list(includeCancelled)),
    history: (id, page) => access(true, { rows: [], more: false }, panel => panel.history(id, page)),
    apply: (item, action) => access(false, "任务已变化，请重新选择。", panel => panel.apply(item, action)),
  };
}
