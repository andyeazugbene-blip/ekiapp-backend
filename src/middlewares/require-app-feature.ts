import type { NextFunction, Request, Response } from "express";

import { launchSettingsService } from "../modules/admin/launch-settings.service";
import { AppError } from "../shared/errors/app-error";

const OFF = {
  APP_GIFT_CARDS: "Gift cards aren't on sale right now. A card you already have still works.",
  APP_COMMUNITY_BUY: "Community Buy isn't taking new groups or members right now.",
  APP_SUBSCRIPTIONS: "New subscriptions are closed right now. The ones you have carry on.",
} as const;

/** Refuses the start of something new while Admin has that part of the app switched off. Hiding the button is not enough: an older app still shows it. */
export function requireAppFeature(key: keyof typeof OFF) {
  return async (_request: Request, _response: Response, next: NextFunction): Promise<void> => {
    try {
      if (!(await launchSettingsService.isOn(key))) throw new AppError(OFF[key], 409, undefined, "FEATURE_OFF");
      next();
    } catch (error) {
      next(error);
    }
  };
}
