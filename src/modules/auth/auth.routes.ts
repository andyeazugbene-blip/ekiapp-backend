import { Router } from "express";

import { authenticate, optionalAuthenticate } from "../../middlewares/authenticate";
import { authRateLimiter, signInRateLimiter } from "../../middlewares/rate-limit";
import { requireTurnstile } from "../../middlewares/turnstile";
import { asyncHandler } from "../../shared/utils/async-handler";
import { forgotPassword, login, logout, me, myDestinations, register, resetPassword, switchRole, updateProfile, vendorPortalLogin, verifyEmail } from "./auth.controller";
import { sendOtp, verifyOtp } from "./otp.controller";
import { completeOAuthSignup, continueWithApple, continueWithGoogle, linkOAuthAccount } from "./oauth/oauth.controller";

export const authRouter = Router();

authRouter.post("/register", signInRateLimiter, requireTurnstile, asyncHandler(register));
authRouter.post("/login", signInRateLimiter, asyncHandler(login));
authRouter.post("/vendor-portal-login", signInRateLimiter, asyncHandler(vendorPortalLogin));
authRouter.get("/me", authenticate, asyncHandler(me));
authRouter.patch("/me", authenticate, asyncHandler(updateProfile));
authRouter.get("/me/destinations", authenticate, asyncHandler(myDestinations));
authRouter.post("/forgot-password", authRateLimiter, asyncHandler(forgotPassword));
authRouter.post("/reset-password", authRateLimiter, asyncHandler(resetPassword));
authRouter.post("/verify-email", signInRateLimiter, asyncHandler(verifyEmail));
authRouter.post("/send-otp", authRateLimiter, optionalAuthenticate, asyncHandler(sendOtp));
authRouter.post("/verify-otp", signInRateLimiter, optionalAuthenticate, asyncHandler(verifyOtp));
authRouter.post("/switch-role", authenticate, asyncHandler(switchRole));
authRouter.post("/logout", authenticate, asyncHandler(logout));

// Google/Apple Sign-In (docs/decisions/0008). Rate-limited like every
// other auth entry point; no Turnstile — provider-verified token
// possession is a stronger signal than a captcha, and requireTurnstile
// already no-ops for native app requests anyway (see turnstile.ts).
authRouter.post("/oauth/google", signInRateLimiter, asyncHandler(continueWithGoogle));
authRouter.post("/oauth/apple", signInRateLimiter, asyncHandler(continueWithApple));
authRouter.post("/oauth/link", signInRateLimiter, asyncHandler(linkOAuthAccount));
authRouter.post("/oauth/complete-signup", signInRateLimiter, asyncHandler(completeOAuthSignup));
