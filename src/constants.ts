export { default as ClockCrewConstants } from "./constants/data/ClockCrewConstants.ts";
export {
  default as MessageConstant,
  APRIL_FOOLS_MODE,
} from "./constants/MessageConstants.ts";
export {
  MILLISECONDS_PER_DAY,
  GAME_ROLE_MAPPINGS,
  EXPLOSION_GIFS,
  YOUTUBE_BUTTON_ACTIONS,
  ACCOUNT_AGE_THRESHOLD_MS,
  FORBIDDEN_COMBO_MAX_ACCOUNT_AGE_MS,
  FORBIDDEN_COMBO_MAX_JOIN_AGE_MS,
  MONGO_DB_NAME,
} from "./constants/GameConstants.ts";
export { EXCLUDE_SOFT_DELETED } from "./constants/QueryFilters.ts";

/** The edge of a card that Lupos shows: highlights, heatmaps, word clouds. */
export const WOLF_PURPLE = 0x8b6cf0;

/** Discord's limit on the text of an embed. */
export const EMBED_DESCRIPTION_LIMIT = 4096;
