import type { ForgetReach as DomainForgetReach } from '@northkeep/domain';
import type { MemoryEntry } from './types.js';

export {
  TIDY_ITEMS_MAX,
  TIDY_MEMORIES_MAX,
  TIDY_SET_ASIDE_MAX,
  TIDY_RETIRE_MAX,
  TIDY_COMBINE_MAX,
  TIDY_TEXT_MAX,
  TIDY_REASON_MAX,
  TIDY_DAY_MAX,
  TIDY_CHANGES_KEPT,
  TIDY_PAGE,
  TIDY_EXCERPT,
  TIDY_LONG,
  TIDY_NOT_LIVE,
  TIDY_ALONE,
  TIDY_DAY_FULL,
  TidyRefusedError,
  tidyShape,
  numberTokens,
  inventedNumber,
  tidyRowsProblem,
  tidySortText,
  looksLikeArchive,
  tidyRows,
  tidyExcerpt,
  parseTidyChanges,
  tidiedOn,
  type TidyKind,
  type TidyItem,
  type TidyShape,
  type TidyChange,
  type TidyRow,
  type CloudTidyIn,
  type CloudTidyTakeIn,
  type TidyCaller,
  type TidyItemResult,
  type TidyUndoResult,
} from '@northkeep/domain';

/** What a yes to a Cloud forget erases (ADR 0093 section 6). */
export type ForgetReach = DomainForgetReach<MemoryEntry>;
