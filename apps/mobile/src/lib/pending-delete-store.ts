import { File, Paths } from 'expo-file-system';
import type { DeleteStore } from './delayed-delete';

function file(): File {
  return new File(Paths.document, 'pending-delete.json');
}

/** Ids only, never what a memory says. */
export const pendingDeleteStore: DeleteStore = {
  load() {
    try {
      const saved = file();
      const ids: unknown = saved.exists ? JSON.parse(saved.textSync()) : [];
      return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return [];
    }
  },
  save(ids) {
    try {
      const saved = file();
      if (ids.length === 0) {
        if (saved.exists) saved.delete();
        return;
      }
      if (!saved.exists) saved.create();
      saved.write(JSON.stringify(ids));
    } catch {
      // The delete still runs while the app stays open.
    }
  },
};
