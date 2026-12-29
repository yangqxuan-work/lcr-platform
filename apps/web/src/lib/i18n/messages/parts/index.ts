import { MESSAGES as chat } from "./chat";
import { MESSAGES as errors } from "./errors";
import { MESSAGES as settings } from "./settings";
import type { PartMessages } from "./types";

const PARTS = [chat, errors, settings];

export const PART_MESSAGES: PartMessages = {
  "zh-CN": Object.assign({}, ...PARTS.map((part) => part["zh-CN"])),
  "zh-TW": Object.assign({}, ...PARTS.map((part) => part["zh-TW"])),
  en: Object.assign({}, ...PARTS.map((part) => part.en)),
};
